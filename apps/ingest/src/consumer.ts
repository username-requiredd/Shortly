import type { EnrichedClickEvent, RawClickEvent } from '@shortly/events';
import { TOPICS, rawClickEventSchema } from '@shortly/events';
import type { Consumer, EachBatchPayload, Producer } from 'kafkajs';
import type { ClickWriter } from './click-writer';
import type { Deduplicator } from './deduplicator';
import type { Enricher } from './enricher';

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
  onError: (message: string) => void;
}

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
    const { writer, enricher, deduplicator, onError } = this.options;

    if (!payload.isRunning() || payload.isStale()) return;

    const valid: RawClickEvent[] = [];
    const poison: { value: string; reason: string }[] = [];

    for (const message of batch.messages) {
      const body = message.value?.toString('utf8') ?? '';

      try {
        const parsed = rawClickEventSchema.safeParse(JSON.parse(body));
        if (parsed.success) {
          valid.push(parsed.data);
        } else {
          poison.push({ value: body, reason: parsed.error.issues[0]?.message ?? 'schema' });
        }
      } catch {
        poison.push({ value: body, reason: 'malformed_json' });
      }
    }

    this.stats.consumed += batch.messages.length;
    this.stats.invalid += poison.length;

    // A message we cannot parse will never parse. Retrying it forever blocks the
    // partition behind it, so it goes to the DLQ with its reason and the batch moves on.
    if (poison.length > 0) {
      await this.sendToDlq(poison);
    }

    // Redis pre-filter. The database is still the authority; this only saves the round
    // trip for redeliveries we have already handled.
    const unseen = await deduplicator.unseen(valid.map((event) => event.eventId));
    const toProcess = valid.filter((event) => unseen.has(event.eventId));
    this.stats.dedupeFiltered += valid.length - toProcess.length;

    if (toProcess.length > 0) {
      const receivedAt = new Date();
      const enriched: EnrichedClickEvent[] = toProcess.map((event) =>
        enricher.enrich(event, receivedAt),
      );

      try {
        const result = await writer.insert(enriched);
        this.stats.inserted += result.inserted;
        this.stats.duplicatesSkipped += result.duplicates;

        // Only after the write. Marking earlier would lose events whose insert failed.
        await deduplicator.markSeen(enriched.map((event) => event.eventId));

        await this.publishEnriched(enriched);
      } catch (error) {
        // Do not resolve offsets. The batch is redelivered, and idempotency makes the
        // retry safe — that is the whole point of at-least-once plus ON CONFLICT.
        onError(
          `batch write failed, offsets not committed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        throw error;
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
  }

  private async publishEnriched(events: EnrichedClickEvent[]): Promise<void> {
    if (events.length === 0) return;

    try {
      await this.options.producer.send({
        topic: TOPICS.enriched,
        acks: 1,
        messages: events.map((event) => ({
          key: event.linkId,
          value: JSON.stringify(event),
        })),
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
    } catch (error) {
      this.options.onError(
        `could not write to DLQ: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
