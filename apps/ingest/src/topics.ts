import {
  DLQ_RETENTION_MS,
  ENRICHED_RETENTION_MS,
  RAW_PARTITIONS,
  RAW_RETENTION_MS,
  TOPICS,
} from '@shortly/events';
import type { Admin } from 'kafkajs';

/**
 * Creates the topics if they are absent.
 *
 * Auto-creation is disabled on every client in this system deliberately. With it on, a
 * typo in a topic name silently produces a brand-new single-partition topic that nothing
 * consumes, and the failure surfaces days later as missing analytics. Explicit creation
 * with explicit partition counts and retention makes the topology a decision rather than
 * an accident.
 */
export async function ensureTopics(admin: Admin, log: (message: string) => void): Promise<void> {
  const existing = new Set(await admin.listTopics());

  const wanted = [
    {
      topic: TOPICS.raw,
      numPartitions: RAW_PARTITIONS,
      replicationFactor: 1,
      configEntries: [{ name: 'retention.ms', value: String(RAW_RETENTION_MS) }],
    },
    {
      topic: TOPICS.enriched,
      numPartitions: RAW_PARTITIONS,
      replicationFactor: 1,
      configEntries: [{ name: 'retention.ms', value: String(ENRICHED_RETENTION_MS) }],
    },
    {
      topic: TOPICS.dlq,
      // One partition: the DLQ should be small enough for a person to read, and ordering
      // across it is more useful than parallelism.
      numPartitions: 1,
      replicationFactor: 1,
      configEntries: [{ name: 'retention.ms', value: String(DLQ_RETENTION_MS) }],
    },
  ].filter((topic) => !existing.has(topic.topic));

  if (wanted.length === 0) {
    return;
  }

  await admin.createTopics({ topics: wanted, waitForLeaders: true });
  log(`created topics: ${wanted.map((t) => t.topic).join(', ')}`);
}
