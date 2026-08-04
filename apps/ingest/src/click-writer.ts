import type { EnrichedClickEvent } from '@shortly/events';
import type { Pool } from 'pg';

const COLUMNS = [
  'event_id',
  'link_id',
  'occurred_at',
  'received_at',
  'ip_hash',
  'country_code',
  'region',
  'city',
  'latitude',
  'longitude',
  'referrer_host',
  'referrer_full',
  'device_type',
  'os',
  'browser',
  'browser_version',
  'is_bot',
  'bot_reason',
  'user_agent_hash',
] as const;

export interface WriteResult {
  attempted: number;
  inserted: number;
  /** Rows the database recognised as already present. */
  duplicates: number;
}

/**
 * Batch-writes enriched clicks.
 *
 * Multi-row INSERT rather than COPY, and the reason is idempotency. COPY is meaningfully
 * faster but has no ON CONFLICT: it cannot express "skip rows we already have". This
 * pipeline is at-least-once by design, so the same event *will* arrive twice, and the
 * per-partition unique index on event_id combined with ON CONFLICT DO NOTHING is what
 * turns that into a no-op rather than a double count.
 *
 * ON CONFLICT without a named target is deliberate: a partitioned table cannot take a
 * conflict target unless the constraint exists on the parent, and putting it there would
 * force the partition key into it. Untargeted DO NOTHING respects each partition's own
 * unique index, which is exactly what is wanted.
 *
 * COPY still wins where dedupe is not needed — the 50M-row seed — and Phase 7 measures
 * both.
 */
export class ClickWriter {
  constructor(
    private readonly pool: Pool,
    /**
     * Rows per statement. This is a hard correctness bound, not just a tuning knob:
     * Postgres accepts at most 65,535 bind parameters per statement, and at 19 columns
     * that is 3,449 rows. A Kafka fetch can easily return more than that, so a batch
     * arriving unchunked would fail outright — and only under load, which is the worst
     * time to discover it.
     */
    private readonly chunkSize = 500,
  ) {}

  async insert(events: EnrichedClickEvent[]): Promise<WriteResult> {
    if (events.length === 0) {
      return { attempted: 0, inserted: 0, duplicates: 0 };
    }

    let inserted = 0;
    for (let i = 0; i < events.length; i += this.chunkSize) {
      inserted += await this.insertChunk(events.slice(i, i + this.chunkSize));
    }

    return { attempted: events.length, inserted, duplicates: events.length - inserted };
  }

  private async insertChunk(events: EnrichedClickEvent[]): Promise<number> {
    const values: unknown[] = [];
    const rows: string[] = [];

    events.forEach((event, index) => {
      const base = index * COLUMNS.length;
      rows.push(`(${COLUMNS.map((_, i) => `$${base + i + 1}`).join(',')})`);

      values.push(
        event.eventId,
        event.linkId,
        event.occurredAt,
        event.receivedAt,
        event.ipHash,
        event.countryCode,
        event.region,
        event.city,
        event.latitude,
        event.longitude,
        event.referrerHost,
        event.referrerFull,
        event.deviceType,
        event.os,
        event.browser,
        event.browserVersion,
        event.isBot,
        event.botReason,
        event.userAgentHash,
      );
    });

    const sql = `INSERT INTO click_events (${COLUMNS.join(', ')}) VALUES ${rows.join(', ')} ON CONFLICT DO NOTHING`;
    const result = await this.pool.query(sql, values);

    return result.rowCount ?? 0;
  }

  /** Creates any missing monthly partitions. Cheap, and safe to call repeatedly. */
  async ensurePartitions(monthsAhead = 2): Promise<string[]> {
    const result = await this.pool.query<{ ensure_click_events_partitions: string }>(
      'SELECT ensure_click_events_partitions($1)',
      [monthsAhead],
    );
    return result.rows.map((row) => row.ensure_click_events_partitions);
  }
}
