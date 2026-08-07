import type { Pool } from 'pg';
import type { RollupCell, WindowContents } from './window';

const HOURLY_COLUMNS = 7;

/** One link's clicks on one day, with the dimension cross-product summed away. */
export interface LinkDailyCell {
  bucketDay: string;
  linkId: string;
  isBot: boolean;
  count: number;
}

/** Every link's clicks on one day. Two of these per day at most. */
export interface WorkspaceDailyCell {
  bucketDay: string;
  isBot: boolean;
  count: number;
}

export interface FlushResult {
  hourlyRows: number;
  dailyRows: number;
  linkDailyRows: number;
  workspaceRows: number;
  linksTouched: number;
  events: number;
}

/**
 * Writes an accumulated window into the rollup tables.
 *
 * Everything here is `INSERT ... ON CONFLICT DO UPDATE SET count = count + EXCLUDED.count`,
 * and that single choice is what makes late and out-of-order events a non-problem. An
 * event that turns up an hour after its bucket "closed" simply adds to the row that is
 * already there. There is no watermark to tune, no lateness threshold to breach, no
 * side-channel for stragglers, and no window to reopen. The correctness of the totals
 * does not depend on arrival order at all — which is exactly what you want from a
 * pipeline whose delivery guarantee is at-least-once and whose consumers rebalance.
 */
export class RollupWriter {
  constructor(
    private readonly pool: Pool,
    private readonly chunkSize = 1_000,
  ) {}

  async flush(contents: WindowContents): Promise<FlushResult> {
    if (contents.cells.length === 0) {
      return {
        hourlyRows: 0,
        dailyRows: 0,
        linkDailyRows: 0,
        workspaceRows: 0,
        linksTouched: 0,
        events: contents.events,
      };
    }

    const client = await this.pool.connect();

    try {
      // One transaction per window. Either the hourly rollups, the daily rollups and the
      // link counters all move together, or none of them do — otherwise a failure between
      // the two grains leaves the daily totals disagreeing with the hourly ones, which is
      // the kind of discrepancy nobody notices until a customer does.
      await client.query('BEGIN');

      let hourlyRows = 0;
      for (let i = 0; i < contents.cells.length; i += this.chunkSize) {
        hourlyRows += await this.upsertHourly(client, contents.cells.slice(i, i + this.chunkSize));
      }

      const daily = collapseToDaily(contents.cells);
      let dailyRows = 0;
      for (let i = 0; i < daily.length; i += this.chunkSize) {
        dailyRows += await this.upsertDaily(client, daily.slice(i, i + this.chunkSize));
      }

      // Both coarser grains are folded from `daily` rather than from the raw events, so
      // they cannot disagree with it: same numbers, summed one more time.
      const linkDaily = collapseToLinkDaily(daily);
      let linkDailyRows = 0;
      for (let i = 0; i < linkDaily.length; i += this.chunkSize) {
        linkDailyRows += await this.upsertLinkDaily(client, linkDaily.slice(i, i + this.chunkSize));
      }

      const workspace = collapseToWorkspaceDaily(linkDaily);
      const workspaceRows = await this.upsertWorkspaceDaily(client, workspace);

      await this.bumpLinkCounters(client, contents.linkCounts);

      await client.query('COMMIT');

      return {
        hourlyRows,
        dailyRows,
        linkDailyRows,
        workspaceRows,
        linksTouched: contents.linkCounts.size,
        events: contents.events,
      };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  private async upsertHourly(
    client: { query: (sql: string, values: unknown[]) => Promise<{ rowCount: number | null }> },
    cells: RollupCell[],
  ): Promise<number> {
    const values: unknown[] = [];
    const rows = cells.map((cell, index) => {
      const base = index * HOURLY_COLUMNS;
      values.push(
        cell.linkId,
        cell.bucketHour,
        cell.countryCode,
        cell.deviceType,
        cell.referrerHost,
        cell.isBot,
        cell.count,
      );
      return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`;
    });

    const result = await client.query(
      `INSERT INTO click_rollups_hourly
         (link_id, bucket_hour, country_code, device_type, referrer_host, is_bot, count)
       VALUES ${rows.join(', ')}
       ON CONFLICT (link_id, bucket_hour, country_code, device_type, referrer_host, is_bot)
       DO UPDATE SET count = click_rollups_hourly.count + EXCLUDED.count,
                     updated_at = now()`,
      values,
    );

    return result.rowCount ?? 0;
  }

  private async upsertDaily(
    client: { query: (sql: string, values: unknown[]) => Promise<{ rowCount: number | null }> },
    cells: RollupCell[],
  ): Promise<number> {
    const values: unknown[] = [];
    const rows = cells.map((cell, index) => {
      const base = index * HOURLY_COLUMNS;
      values.push(
        cell.linkId,
        cell.bucketHour.slice(0, 10),
        cell.countryCode,
        cell.deviceType,
        cell.referrerHost,
        cell.isBot,
        cell.count,
      );
      return `($${base + 1}, $${base + 2}::date, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`;
    });

    const result = await client.query(
      `INSERT INTO click_rollups_daily
         (link_id, bucket_day, country_code, device_type, referrer_host, is_bot, count)
       VALUES ${rows.join(', ')}
       ON CONFLICT (link_id, bucket_day, country_code, device_type, referrer_host, is_bot)
       DO UPDATE SET count = click_rollups_daily.count + EXCLUDED.count,
                     updated_at = now()`,
      values,
    );

    return result.rowCount ?? 0;
  }

  private async upsertLinkDaily(
    client: { query: (sql: string, values: unknown[]) => Promise<{ rowCount: number | null }> },
    rows: LinkDailyCell[],
  ): Promise<number> {
    const values: unknown[] = [];
    const tuples = rows.map((row, index) => {
      const base = index * 4;
      values.push(row.bucketDay, row.linkId, row.isBot, row.count);
      return `($${base + 1}::date, $${base + 2}::uuid, $${base + 3}, $${base + 4})`;
    });

    const result = await client.query(
      `INSERT INTO click_rollups_link_daily (bucket_day, link_id, is_bot, count)
       VALUES ${tuples.join(', ')}
       ON CONFLICT (bucket_day, link_id, is_bot)
       DO UPDATE SET count = click_rollups_link_daily.count + EXCLUDED.count,
                     updated_at = now()`,
      values,
    );

    return result.rowCount ?? 0;
  }

  /**
   * Two rows per day at most, so this never needs chunking — but it does need ordering.
   * Every aggregator replica writes the same handful of rows on every flush, which makes
   * this the most contended statement in the service; sorting the tuples gives all of them
   * the same lock order and keeps that contention from becoming a deadlock.
   */
  private async upsertWorkspaceDaily(
    client: { query: (sql: string, values: unknown[]) => Promise<{ rowCount: number | null }> },
    rows: WorkspaceDailyCell[],
  ): Promise<number> {
    if (rows.length === 0) return 0;

    const ordered = [...rows].sort(
      (a, b) =>
        (a.bucketDay < b.bucketDay ? -1 : a.bucketDay > b.bucketDay ? 1 : 0) ||
        Number(a.isBot) - Number(b.isBot),
    );

    const values: unknown[] = [];
    const tuples = ordered.map((row, index) => {
      const base = index * 3;
      values.push(row.bucketDay, row.isBot, row.count);
      return `($${base + 1}::date, $${base + 2}, $${base + 3})`;
    });

    const result = await client.query(
      `INSERT INTO click_rollups_workspace_daily (bucket_day, is_bot, count)
       VALUES ${tuples.join(', ')}
       ON CONFLICT (bucket_day, is_bot)
       DO UPDATE SET count = click_rollups_workspace_daily.count + EXCLUDED.count,
                     updated_at = now()`,
      values,
    );

    return result.rowCount ?? 0;
  }

  /**
   * The denormalised counter on links.
   *
   * Ordered by id, because concurrent aggregator instances updating the same set of rows
   * in different orders is a textbook deadlock. Sorting gives every writer the same lock
   * acquisition order.
   */
  private async bumpLinkCounters(
    client: { query: (sql: string, values: unknown[]) => Promise<unknown> },
    counts: Map<string, number>,
  ): Promise<void> {
    if (counts.size === 0) return;

    const entries = [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const ids = entries.map(([id]) => id);
    const deltas = entries.map(([, delta]) => delta);

    await client.query(
      `UPDATE links AS l
       SET click_count = l.click_count + d.delta,
           updated_at = now()
       FROM (SELECT unnest($1::uuid[]) AS id, unnest($2::int[]) AS delta) AS d
       WHERE l.id = d.id`,
      [ids, deltas],
    );
  }
}

/**
 * Sums daily cells per link, dropping country, device and referrer.
 *
 * Takes the already-collapsed daily cells rather than the hourly ones so that each grain is
 * derived from the one above it. A bug in the daily collapse then shows up as all three
 * grains agreeing on the wrong number, which a test can catch, instead of as three grains
 * disagreeing in ways that depend on which dimension was involved.
 */
export function collapseToLinkDaily(cells: RollupCell[]): LinkDailyCell[] {
  const byLinkDay = new Map<string, LinkDailyCell>();

  for (const cell of cells) {
    const bucketDay = cell.bucketHour.slice(0, 10);
    const key = `${cell.linkId}${bucketDay}${cell.isBot ? '1' : '0'}`;

    const existing = byLinkDay.get(key);
    if (existing === undefined) {
      byLinkDay.set(key, { bucketDay, linkId: cell.linkId, isBot: cell.isBot, count: cell.count });
    } else {
      existing.count += cell.count;
    }
  }

  return [...byLinkDay.values()];
}

/** Sums the per-link daily totals across every link. */
export function collapseToWorkspaceDaily(cells: LinkDailyCell[]): WorkspaceDailyCell[] {
  const byDay = new Map<string, WorkspaceDailyCell>();

  for (const cell of cells) {
    const key = `${cell.bucketDay}${cell.isBot ? '1' : '0'}`;

    const existing = byDay.get(key);
    if (existing === undefined) {
      byDay.set(key, { bucketDay: cell.bucketDay, isBot: cell.isBot, count: cell.count });
    } else {
      existing.count += cell.count;
    }
  }

  return [...byDay.values()];
}

/** Sums the hourly cells into daily ones so the two grains stay consistent by construction. */
export function collapseToDaily(cells: RollupCell[]): RollupCell[] {
  const byDay = new Map<string, RollupCell>();

  for (const cell of cells) {
    const day = cell.bucketHour.slice(0, 10);
    const key = [
      cell.linkId,
      day,
      cell.countryCode,
      cell.deviceType,
      cell.referrerHost,
      cell.isBot ? '1' : '0',
    ].join('');

    const existing = byDay.get(key);
    if (existing === undefined) {
      byDay.set(key, { ...cell, bucketHour: `${day}T00:00:00.000Z` });
    } else {
      existing.count += cell.count;
    }
  }

  return [...byDay.values()];
}
