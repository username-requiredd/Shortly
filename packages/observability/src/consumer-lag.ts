import type { Gauge } from 'prom-client';

/**
 * The slice of kafkajs's Admin this needs, declared structurally so the package does not
 * take a dependency on kafkajs to publish one gauge.
 */
export interface LagAdmin {
  fetchTopicOffsets(
    topic: string,
  ): Promise<{ partition: number; offset: string; high?: string; low?: string }[]>;
  fetchOffsets(options: {
    groupId: string;
    topics?: string[];
  }): Promise<{ topic: string; partitions: { partition: number; offset: string }[] }[]>;
}

export interface ConsumerLagPollerOptions {
  admin: LagAdmin;
  groupId: string;
  topic: string;
  gauge: Gauge<'group' | 'topic' | 'partition'>;
  intervalMs?: number;
  onError?: (message: string) => void;
}

/**
 * Publishes consumer lag on a timer.
 *
 * Lag is the one pipeline metric the consumer cannot report about itself: a consumer that
 * has fallen behind is, by definition, not seeing the messages that would tell it so. It
 * has to be asked of the broker, by comparing each partition's high watermark against the
 * group's committed offset.
 *
 * This has been outstanding since Phase 4 — it was listed there, deferred to Phase 5,
 * deferred again — for the mundane reason that there was nowhere to put the number. It is
 * also what the ingest HPA in 7c scales on, which is why 7b is sequenced before 7c.
 */
export class ConsumerLagPoller {
  private readonly intervalMs: number;
  private readonly onError: (message: string) => void;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(private readonly options: ConsumerLagPollerOptions) {
    this.intervalMs = options.intervalMs ?? 15_000;
    this.onError = options.onError ?? ((): void => undefined);
  }

  start(): void {
    if (this.timer !== null) return;
    void this.pollOnce();
    this.timer = setInterval(() => void this.pollOnce(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Returns total lag across partitions, so a test can assert on it. */
  async pollOnce(): Promise<number> {
    // Two admin round trips per poll. Overlapping them under a slow broker would queue
    // requests on the same connection and make the metric describe an older moment than
    // its timestamp claims.
    if (this.polling) return 0;
    this.polling = true;

    const { admin, groupId, topic, gauge } = this.options;

    try {
      const [watermarks, committed] = await Promise.all([
        admin.fetchTopicOffsets(topic),
        admin.fetchOffsets({ groupId, topics: [topic] }),
      ]);

      const committedByPartition = new Map<number, bigint>();
      for (const entry of committed) {
        if (entry.topic !== topic) continue;
        for (const partition of entry.partitions) {
          committedByPartition.set(partition.partition, BigInt(partition.offset));
        }
      }

      let total = 0n;

      for (const watermark of watermarks) {
        const high = BigInt(watermark.high ?? watermark.offset);
        const low = BigInt(watermark.low ?? '0');
        const position = committedByPartition.get(watermark.partition) ?? -1n;

        // -1 is kafkajs for "this group has never committed here". The unread backlog is
        // then everything the broker still retains, not everything it has ever seen —
        // using 0 would report the lag of a fresh group as the topic's whole history.
        const lag = position < 0n ? high - low : high - position;
        const clamped = lag > 0n ? lag : 0n;
        total += clamped;

        gauge.set(
          { group: groupId, topic, partition: String(watermark.partition) },
          Number(clamped),
        );
      }

      return Number(total);
    } catch (error) {
      // A failed poll leaves the previous values in place rather than zeroing them. A gauge
      // that drops to zero because the *poller* broke reads as "lag resolved", which is the
      // most misleading thing this metric could possibly do during an incident.
      this.onError(
        `consumer lag poll failed for ${groupId}/${topic}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 0;
    } finally {
      this.polling = false;
    }
  }
}
