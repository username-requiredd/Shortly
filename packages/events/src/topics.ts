export const TOPICS = {
  /**
   * What the redirect service produces. Keyed by link_id, so every event for one link
   * lands on one partition: per-link ordering holds, and the aggregator's per-link window
   * state stays partition-local and needs no coordination between consumers.
   */
  raw: 'clicks.raw',

  /** Output of the ingest service: geo, user-agent and bot classification resolved. */
  enriched: 'clicks.enriched',

  /** Poison messages, with the original payload and the reason it failed. */
  dlq: 'clicks.dlq',
} as const;

/**
 * Twelve partitions caps the aggregator consumer group at twelve pods. That is far more
 * headroom than this workload needs and the number is cheap to over-provision now:
 * increasing it later re-hashes keys across partitions, which breaks the per-link
 * ordering guarantee for events that straddle the change.
 */
export const RAW_PARTITIONS = 12;

/**
 * Raw events carry the visitor's IP address, which is the only place in this system it
 * touches disk. Retention is deliberately short — long enough to replay a bad deploy,
 * short enough that the log is not an archive of who visited what. See docs/privacy.md.
 */
export const RAW_RETENTION_MS = 24 * 60 * 60 * 1_000;

/** Enriched events carry only the hashed IP, so they can be kept longer. */
export const ENRICHED_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;

/** Never expire poison messages automatically; somebody has to look at them. */
export const DLQ_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
