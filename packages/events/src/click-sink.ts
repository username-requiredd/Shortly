import { CompressionTypes } from 'kafkajs';
import type { Producer } from 'kafkajs';
import type { RawClickEvent } from './click-event';
import { TOPICS } from './topics';

/** An event plus the trace context observed when it was emitted. */
export interface BufferedClick {
  event: RawClickEvent;
  headers: Record<string, string> | undefined;
}

/**
 * Where a drained batch goes. Two implementations, and the second is the whole reason this
 * seam exists rather than a `Producer` being called directly.
 *
 * `DirectSink` encodes and sends on the calling thread, which for the redirect service is
 * the thread serving requests. Measured, that costs the loop 4.41 ms at p99 and up to
 * 20 ms per flush at a 160-event batch — none of it our serialisation (0.14 ms), all of it
 * kafkajs building record batches. Five flushes a second at 800 rps is ~2.2% of wall clock
 * during which no redirect can be answered, which is exactly where a p99 lands.
 *
 * `WorkerSink` moves that work to a worker thread and leaves the calling thread paying only
 * for a structured clone: 0.82 ms at p99, 1.34 ms worst case. See bench/click-flush.mjs.
 */
export interface ClickBatchSink {
  send(batch: BufferedClick[]): Promise<void>;
  /** Release whatever the sink owns. Called after the final drain, never before. */
  close?(): Promise<void>;
}

/**
 * The Kafka message shape, in one place because two threads now build it and a divergence
 * between them would be a partitioning bug rather than a compile error.
 */
export function toKafkaMessages(
  batch: BufferedClick[],
): { key: string; value: string; headers?: Record<string, string> }[] {
  return batch.map((buffered) => ({
    // Keyed by link so every event for one link lands on one partition.
    key: buffered.event.linkId,
    value: JSON.stringify(buffered.event),
    // W3C trace context, captured in the request that caused this click rather than at
    // flush time. See ClickProducerOptions.captureHeaders.
    ...(buffered.headers === undefined ? {} : { headers: buffered.headers }),
  }));
}

/** Encodes and sends on the calling thread. What the service shipped before Phase 7d. */
export class DirectSink implements ClickBatchSink {
  constructor(
    private readonly producer: Producer,
    private readonly compression: CompressionTypes = CompressionTypes.None,
  ) {}

  async send(batch: BufferedClick[]): Promise<void> {
    await this.producer.send({
      topic: TOPICS.raw,
      // acks=1 rather than all: the leader acknowledging is enough for click analytics.
      // Waiting for every replica would trade real throughput for a durability guarantee
      // that a dropped click does not warrant.
      acks: 1,
      compression: this.compression,
      messages: toKafkaMessages(batch),
    });
  }
}
