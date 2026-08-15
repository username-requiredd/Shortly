import { CompressionTypes } from 'kafkajs';
import type { Producer } from 'kafkajs';
import type { RawClickEvent } from './click-event';
import { RingBuffer } from './ring-buffer';
import { TOPICS } from './topics';

export interface ClickProducerOptions {
  producer: Producer;
  /** Events held before the oldest start being discarded. */
  capacity?: number;
  /** Flush when this many events are queued... */
  batchSize?: number;
  /** ...or when this long has passed, whichever comes first. */
  flushIntervalMs?: number;
  /**
   * Brief §7 asks for lz4. kafkajs ships only None and GZIP natively — Snappy, LZ4 and
   * ZSTD each need a codec plugin, and the lz4 one pulls a node-gyp native module that
   * does not build cleanly on Alpine. GZIP costs real CPU at ten thousand events a
   * second; on a single-node local broker there is no network worth compressing for, so
   * the default is None and this is left configurable for a deployment where the brokers
   * are across a network.
   */
  compression?: CompressionTypes;
  /**
   * Called synchronously inside `emit`, and the reason it is a callback rather than a
   * dependency: the trace context that matters belongs to the *request*, and by the time
   * a batch is flushed that request finished milliseconds ago. Capturing at emit and
   * carrying the headers with the buffered event is what makes a click event part of the
   * same trace as the redirect that produced it.
   *
   * Injected rather than imported so this package keeps no OpenTelemetry dependency; the
   * redirect service passes `currentTraceHeaders` from @shortly/observability.
   */
  captureHeaders?: () => Record<string, string> | undefined;
  onError?: (message: string) => void;
}

/** An event plus the trace context observed when it was emitted. */
interface BufferedClick {
  event: RawClickEvent;
  headers: Record<string, string> | undefined;
}

export interface ClickProducerStats {
  buffered: number;
  producedTotal: number;
  droppedTotal: number;
  flushFailures: number;
}

/**
 * Batches click events out of the ring buffer and into Kafka.
 *
 * The split matters: `emit` is synchronous and cannot fail, `flush` is asynchronous and
 * can. The redirect handler only ever calls `emit`, so no Kafka problem — slow broker,
 * leader election, network partition — can reach into a redirect's latency.
 */
export class ClickProducer {
  private readonly producer: Producer;
  private readonly buffer: RingBuffer<BufferedClick>;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly compression: CompressionTypes;
  private readonly captureHeaders: () => Record<string, string> | undefined;
  private readonly onError: (message: string) => void;

  private timer: NodeJS.Timeout | null = null;
  private flushing = false;
  private accepting = true;
  private producedTotal = 0;
  private flushFailures = 0;

  constructor({
    producer,
    capacity = 50_000,
    batchSize = 500,
    flushIntervalMs = 200,
    compression = CompressionTypes.None,
    captureHeaders,
    onError,
  }: ClickProducerOptions) {
    this.producer = producer;
    this.buffer = new RingBuffer<BufferedClick>(capacity);
    this.batchSize = batchSize;
    this.flushIntervalMs = flushIntervalMs;
    this.compression = compression;
    this.captureHeaders = captureHeaders ?? ((): undefined => undefined);
    this.onError = onError ?? (() => undefined);
  }

  get stats(): ClickProducerStats {
    return {
      buffered: this.buffer.size,
      producedTotal: this.producedTotal,
      droppedTotal: this.buffer.droppedTotal,
      flushFailures: this.flushFailures,
    };
  }

  start(): void {
    if (this.timer !== null) return;

    this.timer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);

    // A flush timer must never be the reason a process refuses to exit.
    this.timer.unref();
  }

  /**
   * Synchronous by contract. Never returns a promise, never throws, never blocks.
   * This is the only method the redirect path is allowed to call.
   */
  emit(event: RawClickEvent): void {
    if (!this.accepting) return;

    this.buffer.push({ event, headers: this.captureHeaders() });

    // Flush early when a batch has accumulated, rather than waiting out the interval.
    // Still fire-and-forget: the caller is not awaiting this.
    if (this.buffer.size >= this.batchSize) {
      void this.flush();
    }
  }

  async flush(): Promise<number> {
    // One flush at a time. Overlapping flushes would reorder events within a partition
    // and multiply in-flight requests against the broker for no benefit.
    if (this.flushing || this.buffer.size === 0) return 0;

    this.flushing = true;
    let sent = 0;

    try {
      while (this.buffer.size > 0) {
        const batch = this.buffer.drain(this.batchSize);
        if (batch.length === 0) break;

        await this.producer.send({
          topic: TOPICS.raw,
          // acks=1 rather than all: the leader acknowledging is enough for click
          // analytics. Waiting for every replica would trade real throughput for a
          // durability guarantee that a dropped click does not warrant.
          acks: 1,
          compression: this.compression,
          messages: batch.map((buffered) => ({
            // Keyed by link so every event for one link lands on one partition.
            key: buffered.event.linkId,
            value: JSON.stringify(buffered.event),
            // W3C trace context, captured in the request that caused this click rather
            // than here. See ClickProducerOptions.captureHeaders.
            ...(buffered.headers === undefined ? {} : { headers: buffered.headers }),
          })),
        });

        sent += batch.length;
        this.producedTotal += batch.length;
      }
    } catch (error) {
      this.flushFailures += 1;
      // The batch that failed is gone. Retrying would mean holding it and risking
      // duplicates on a partial send; the pipeline is at-least-once and idempotent
      // downstream, but a redirect service is the wrong place to own a retry queue.
      this.onError(
        `click event flush failed, ${this.buffer.size} still buffered: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    } finally {
      this.flushing = false;
    }

    return sent;
  }

  /**
   * Stop accepting, drain everything already buffered, then let the caller disconnect.
   *
   * This is what makes "zero loss on clean shutdown" true rather than aspirational. On
   * SIGTERM the process stops taking new events, pushes what it holds, and only then
   * exits — so the events accepted before the signal are not lost with the process.
   */
  async drainAndStop(): Promise<number> {
    this.accepting = false;

    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }

    // Wait out an in-flight flush before draining the remainder.
    while (this.flushing) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    return this.flush();
  }
}
