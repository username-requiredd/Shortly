import type { EnrichedClickEvent, RawClickEvent } from '@shortly/events';
import { TOPICS, rawClickEventSchema } from '@shortly/events';
import type { IngestMetrics } from '@shortly/observability';
import { SpanKind, context, contextFromHeaders, trace } from '@shortly/observability';
import type { Consumer, EachBatchPayload, IHeaders, Producer } from 'kafkajs';
import type { ClickWriter } from './click-writer';
import type { Deduplicator } from './deduplicator';
import type { Enricher } from './enricher';

/** An event and the trace context the redirect service attached to it. */
interface Carried {
  event: RawClickEvent;
  headers: IHeaders | undefined;
}

export interface IngestStats {
  batches: number;
  consumed: number;
  inserted: number;
  duplicatesSkipped: number;
  dedupeFiltered: number;
  invalid: number;
  dlqSent: number;
  lastBatchMs: number;
}

export interface IngestConsumerOptions {
  consumer: Consumer;
  producer: Producer;
  writer: ClickWriter;
  enricher: Enricher;
  deduplicator: Deduplicator;
  metrics: IngestMetrics;
  onError: (message: string) => void;
}

const tracer = trace.getTracer('shortly-ingest');

export class IngestConsumer {
  readonly stats: IngestStats = {
    batches: 0,
    consumed: 0,
    inserted: 0,
    duplicatesSkipped: 0,
    dedupeFiltered: 0,
    invalid: 0,
    dlqSent: 0,
    lastBatchMs: 0,
  };

  constructor(private readonly options: IngestConsumerOptions) {}

  async start(): Promise<void> {
    const { consumer } = this.options;

    await consumer.subscribe({ topic: TOPICS.raw, fromBeginning: true });

    await consumer.run({
      // Manual offset resolution. Auto-resolve would mark the batch consumed as soon as
      // the handler returns, including on the path where the database write threw — the
      // events would be gone with nothing written.
      eachBatchAutoResolve: false,
      eachBatch: (payload) => this.handleBatch(payload),
    });
  }

  // Not destructured: kafkajs supplies these as bound standalone functions, but pulling
  // them off the payload trips the unbound-method rule, and disabling a correctness lint
  // is a worse trade than one extra property access per call.
  private async handleBatch(payload: EachBatchPayload): Promise<void> {
    const startedAt = Date.now();
    const { batch } = payload;
    const { writer, enricher, deduplicator, metrics, onError } = this.options;

    if (!payload.isRunning() || payload.isStale()) return;

    const valid: Carried[] = [];
    const poison: { value: string; reason: string }[] = [];

    for (const message of batch.messages) {
      const body = message.value?.toString('utf8') ?? '';

      try {
        const parsed = rawClickEventSchema.safeParse(JSON.parse(body));
        if (parsed.success) {
          valid.push({ event: parsed.data, headers: message.headers });
        } else {
          poison.push({ value: body, reason: parsed.error.issues[0]?.message ?? 'schema' });
        }
      } catch {
        poison.push({ value: body, reason: 'malformed_json' });
      }
    }

    this.stats.consumed += batch.messages.length;
    this.stats.invalid += poison.length;
    metrics.batchSize.observe(batch.messages.length);
    metrics.events.inc({ result: 'consumed' }, batch.messages.length);
    metrics.events.inc({ result: 'invalid' }, poison.length);

    // A message we cannot parse will never parse. Retrying it forever blocks the
    // partition behind it, so it goes to the DLQ with its reason and the batch moves on.
    if (poison.length > 0) {
      await this.sendToDlq(poison);
    }

    // Redis pre-filter. The database is still the authority; this only saves the round
    // trip for redeliveries we have already handled.
    const unseen = await deduplicator.unseen(valid.map(({ event }) => event.eventId));
    const toProcess = valid.filter(({ event }) => unseen.has(event.eventId));
    this.stats.dedupeFiltered += valid.length - toProcess.length;
    metrics.events.inc({ result: 'deduped' }, valid.length - toProcess.length);

    if (toProcess.length > 0) {
      const receivedAt = new Date();

      // One span per event, parented to the redirect that produced it via the message's
      // own headers rather than to this batch. The batch is an artefact of how Kafka
      // delivers; the causal parent is the request, and it is what someone reading a trace
      // is actually trying to follow. Parent-based sampling means an unsampled redirect
      // produces a non-recording span here, so this costs an object allocation, not a span.
      const spans = toProcess.map(({ event, headers }) => {
        const span = tracer.startSpan(
          'click.ingest',
          { kind: SpanKind.CONSUMER },
          contextFromHeaders(headers),
        );
        if (span.isRecording()) {
          span.setAttributes({
            'shortly.link_id': event.linkId,
            'shortly.short_code': event.shortCode,
            'shortly.event_id': event.eventId,
          });
        }
        return span;
      });

      const enriched: EnrichedClickEvent[] = toProcess.map(({ event }) =>
        enricher.enrich(event, receivedAt),
      );

      // A span for the batch write, made active so the pg instrumentation's statements nest
      // under it. The per-event spans above deliberately do not wrap this: one multi-row
      // INSERT serves the whole batch, so attributing it to any single event would be a
      // lie about where the time went.
      const batchSpan = tracer.startSpan('clicks.batch', {
        attributes: { 'shortly.events': enriched.length },
      });

      try {
        const result = await context.with(trace.setSpan(context.active(), batchSpan), () =>
          writer.insert(enriched),
        );
        this.stats.inserted += result.inserted;
        this.stats.duplicatesSkipped += result.duplicates;
        metrics.events.inc({ result: 'inserted' }, result.inserted);
        metrics.events.inc({ result: 'duplicate' }, result.duplicates);

        // Measured after the write, not before: the number that matters is how old an
        // event was when it became durable, and the write is most of the gap.
        const writtenAt = Date.now();
        for (const event of enriched) {
          metrics.eventAge.observe((writtenAt - Date.parse(event.occurredAt)) / 1_000);
        }

        // Only after the write. Marking earlier would lose events whose insert failed.
        await deduplicator.markSeen(enriched.map((event) => event.eventId));

        await this.publishEnriched(enriched, toProcess);
      } catch (error) {
        // Do not resolve offsets. The batch is redelivered, and idempotency makes the
        // retry safe — that is the whole point of at-least-once plus ON CONFLICT.
        metrics.writeErrors.inc();
        batchSpan.recordException(error as Error);
        for (const span of spans) span.recordException(error as Error);
        onError(
          `batch write failed, offsets not committed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        throw error;
      } finally {
        batchSpan.end();
        for (const span of spans) span.end();
      }
    }

    // Resolve everything only once the durable write has happened.
    for (const message of batch.messages) {
      payload.resolveOffset(message.offset);
    }

    await payload.heartbeat();
    await payload.commitOffsetsIfNecessary();

    this.stats.batches += 1;
    this.stats.lastBatchMs = Date.now() - startedAt;
    metrics.batchDuration.observe(this.stats.lastBatchMs / 1_000);
  }

  private async publishEnriched(events: EnrichedClickEvent[], carried: Carried[]): Promise<void> {
    if (events.length === 0) return;

    try {
      await this.options.producer.send({
        topic: TOPICS.enriched,
        acks: 1,
        messages: events.map((event, index) => {
          // The *original* headers are forwarded, not this consumer's context. The
          // aggregator's parent should be the redirect, the same as ours: hanging it off
          // the ingest span would make the trace's shape depend on how many hops the
          // pipeline happens to have rather than on what caused what.
          const headers = carried[index]?.headers;
          return {
            key: event.linkId,
            value: JSON.stringify(event),
            ...(headers === undefined ? {} : { headers }),
          };
        }),
      });
    } catch (error) {
      // The durable write already succeeded, so this is not worth failing the batch and
      // reprocessing over. The aggregator can rebuild from click_events if it has to.
      this.options.onError(
        `publishing enriched events failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private async sendToDlq(poison: { value: string; reason: string }[]): Promise<void> {
    try {
      await this.options.producer.send({
        topic: TOPICS.dlq,
        acks: 1,
        messages: poison.map((entry) => ({
          value: JSON.stringify({
            failedAt: new Date().toISOString(),
            reason: entry.reason,
            originalTopic: TOPICS.raw,
            payload: entry.value,
          }),
        })),
      });
      this.stats.dlqSent += poison.length;
      for (const entry of poison) {
        // The reason is a label, so it has to stay a closed set. `malformed_json` and
        // `schema` are the only two the parser produces; a zod issue message would put
        // attacker-influenced text into a metric name space.
        this.options.metrics.dlq.inc({
          reason: entry.reason === 'malformed_json' ? 'malformed_json' : 'schema',
        });
      }
    } catch (error) {
      this.options.onError(
        `could not write to DLQ: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
