/**
 * Retention.
 *
 * The two prune functions have existed since their tables were created, and until now
 * nothing called them — a retention policy that is written down but never runs is not a
 * retention policy, it is a comment. This is the job that runs them.
 *
 * It lives in the aggregator rather than the ingest consumer because the aggregator is the
 * service that owns the analytics data lifecycle: it writes the rollups, it knows what a
 * rollup is for, and it already holds a connection pool and a timer loop. The ingest
 * consumer's relationship with click_events is "insert rows as fast as possible", and
 * putting a DROP TABLE on that path buys nothing.
 *
 * Three tiers, and they are deliberately different mechanisms:
 *
 *   raw click_events   90 days   DROP TABLE on a whole partition — metadata only, instant
 *   hourly rollups     13 months DELETE — small table, partitioning it would be premature
 *   daily rollups      forever   nothing to do; this is the tier that answers "last year"
 */
import type { Pool } from 'pg';

/**
 * Any 64-bit constant; it only has to be the same in every replica and different from
 * every other advisory lock in the system. Derived from 'shortly:retention' by hand so it
 * is stable across restarts and greppable.
 */
const RETENTION_LOCK_KEY = 0x5348_5254_4e00_0001n;

export interface RetentionOptions {
  rawDays: number;
  hourlyMonths: number;
}

export interface RetentionResult {
  /** False when another replica held the lock; nothing was pruned and that is correct. */
  ran: boolean;
  droppedPartitions: string[];
  hourlyRowsDeleted: number;
  durationMs: number;
}

/**
 * One pruning pass.
 *
 * Guarded by a session-level advisory lock because the aggregator is meant to be scaled
 * across the consumer group, and N replicas all waking up on the same 6-hour timer would
 * otherwise run N concurrent DROP TABLEs against the same partitions. The loser of that
 * race does not fail gracefully — it blocks on the lock the winner holds, and a connection
 * parked on a DDL lock is a connection not writing rollups. Try-and-skip is the right
 * shape: this work is idempotent and periodic, so a replica that skips one round loses
 * nothing.
 */
export async function pruneOnce(pool: Pool, options: RetentionOptions): Promise<RetentionResult> {
  const startedAt = Date.now();
  const client = await pool.connect();

  try {
    const lock = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS acquired',
      [RETENTION_LOCK_KEY.toString()],
    );

    if (lock.rows[0]?.acquired !== true) {
      return { ran: false, droppedPartitions: [], hourlyRowsDeleted: 0, durationMs: 0 };
    }

    try {
      // Not in a transaction. Each statement stands alone deliberately: if the rollup
      // DELETE fails there is no reason to resurrect a partition that was dropped
      // successfully, and wrapping a DROP TABLE in a long transaction holds an ACCESS
      // EXCLUSIVE lock on the parent for the duration.
      const dropped = await client.query<{ prune_click_events_partitions: string }>(
        'SELECT prune_click_events_partitions($1)',
        [options.rawDays],
      );

      const rollups = await client.query<{ prune_click_rollups: string }>(
        'SELECT prune_click_rollups($1)',
        [options.hourlyMonths],
      );

      return {
        ran: true,
        droppedPartitions: dropped.rows.map((row) => row.prune_click_events_partitions),
        hourlyRowsDeleted: Number(rollups.rows[0]?.prune_click_rollups ?? 0),
        durationMs: Date.now() - startedAt,
      };
    } finally {
      // Released explicitly rather than left to the session ending, because the connection
      // goes back to the pool still holding it otherwise and the next pass — on that same
      // connection — would find the lock already taken by itself.
      await client.query('SELECT pg_advisory_unlock($1)', [RETENTION_LOCK_KEY.toString()]);
    }
  } finally {
    client.release();
  }
}

/** Human-readable summary for the log line. */
export function describeRetention(result: RetentionResult): string {
  if (!result.ran) return 'retention: skipped, another replica holds the lock';

  const partitions =
    result.droppedPartitions.length === 0
      ? 'no partitions past retention'
      : `dropped ${result.droppedPartitions.join(', ')}`;

  return (
    `retention: ${partitions}; ` +
    `${result.hourlyRowsDeleted.toLocaleString()} hourly rollup row(s) removed ` +
    `(${result.durationMs}ms)`
  );
}
