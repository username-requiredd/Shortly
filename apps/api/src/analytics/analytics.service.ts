import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@shortly/db';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import type {
  AnalyticsRange,
  BreakdownQuery,
  BreakdownRow,
  TimeseriesPoint,
} from './analytics.dto';

/** Written by the aggregator after every successful flush. */
const LAST_FLUSH_KEY = 'agg:last-flush';

/** Expensive breakdowns are cached briefly; the underlying data moves every few seconds anyway. */
const BREAKDOWN_CACHE_SECONDS = 60;

const DEFAULT_WINDOW_DAYS = 30;

@Injectable()
export class AnalyticsService {
  private readonly logger = new Logger(AnalyticsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Seconds since the aggregator last wrote. Read from Redis rather than computed from
   * the rollups, because `max(updated_at)` over a link with no recent traffic reports the
   * age of its last click, not the age of the pipeline — a quiet link would look stale
   * when the system is perfectly healthy.
   */
  async dataFreshnessSeconds(): Promise<number | null> {
    try {
      const value = await this.redis.client.get(LAST_FLUSH_KEY);
      if (value === null) return null;

      const age = (Date.now() - new Date(value).getTime()) / 1_000;
      return Math.max(0, Math.round(age));
    } catch {
      // Not knowing the freshness is not a reason to fail the request; reporting null
      // says "unknown" rather than implying "current".
      return null;
    }
  }

  private async assertLinkExists(linkId: string): Promise<void> {
    const link = await this.prisma.link.findFirst({
      where: { id: linkId, deletedAt: null },
      select: { id: true },
    });

    if (link === null) {
      throw new NotFoundException({ error: 'link_not_found', id: linkId });
    }
  }

  private window(range: AnalyticsRange): { from: Date; to: Date } {
    const to = range.to ?? new Date();
    const from = range.from ?? new Date(to.getTime() - DEFAULT_WINDOW_DAYS * 24 * 60 * 60 * 1_000);
    return { from, to };
  }

  /**
   * Clicks over time.
   *
   * Two paths, and which one runs is a genuine trade rather than an accident:
   *
   * - Daily grain in UTC reads click_rollups_daily, which is already bucketed that way.
   * - Any other timezone reads click_rollups_hourly and re-buckets with AT TIME ZONE.
   *   A daily rollup keyed on UTC days cannot answer "clicks per day in Tokyo" — the
   *   boundaries are in the wrong place, and no amount of summing fixes it.
   *
   * Both read rollups only. Neither touches click_events.
   */
  async timeseries(
    linkId: string,
    range: AnalyticsRange,
  ): Promise<{ data: TimeseriesPoint[]; source: string }> {
    await this.assertLinkExists(linkId);
    const { from, to } = this.window(range);
    const botFilter = range.includeBots ? Prisma.sql`` : Prisma.sql`AND is_bot = false`;

    if (range.granularity === 'day' && range.timezone === 'UTC') {
      const rows = await this.prisma.$queryRaw<{ bucket: string; clicks: bigint }[]>`
        SELECT bucket_day::text AS bucket, sum(count)::bigint AS clicks
        FROM click_rollups_daily
        WHERE link_id = ${linkId}::uuid
          AND bucket_day >= ${from}::date
          AND bucket_day <= ${to}::date
          ${botFilter}
        GROUP BY bucket_day
        ORDER BY bucket_day
      `;
      return { data: toPoints(rows), source: 'click_rollups_daily' };
    }

    if (range.granularity === 'day') {
      const rows = await this.prisma.$queryRaw<{ bucket: string; clicks: bigint }[]>`
        SELECT (bucket_hour AT TIME ZONE ${range.timezone})::date::text AS bucket,
               sum(count)::bigint AS clicks
        FROM click_rollups_hourly
        WHERE link_id = ${linkId}::uuid
          AND bucket_hour >= ${from}
          AND bucket_hour <= ${to}
          ${botFilter}
        GROUP BY 1
        ORDER BY 1
      `;
      return { data: toPoints(rows), source: 'click_rollups_hourly (timezone-adjusted)' };
    }

    const rows = await this.prisma.$queryRaw<{ bucket: string; clicks: bigint }[]>`
      SELECT to_char(bucket_hour AT TIME ZONE ${range.timezone}, 'YYYY-MM-DD"T"HH24:00:00') AS bucket,
             sum(count)::bigint AS clicks
      FROM click_rollups_hourly
      WHERE link_id = ${linkId}::uuid
        AND bucket_hour >= ${from}
        AND bucket_hour <= ${to}
        ${botFilter}
      GROUP BY 1
      ORDER BY 1
    `;
    return { data: toPoints(rows), source: 'click_rollups_hourly' };
  }

  /** Totals for a link over a window. */
  async stats(
    linkId: string,
    range: AnalyticsRange,
  ): Promise<{ totalClicks: number; uniqueVisitors: number; days: number }> {
    await this.assertLinkExists(linkId);
    const { from, to } = this.window(range);
    const botFilter = range.includeBots ? Prisma.sql`` : Prisma.sql`AND is_bot = false`;

    const [totals] = await this.prisma.$queryRaw<{ clicks: bigint; days: bigint }[]>`
      SELECT coalesce(sum(count), 0)::bigint AS clicks,
             count(DISTINCT bucket_day)::bigint AS days
      FROM click_rollups_daily
      WHERE link_id = ${linkId}::uuid
        AND bucket_day >= ${from}::date
        AND bucket_day <= ${to}::date
        ${botFilter}
    `;

    // Uniques come from the HyperLogLog snapshots. Summing per-day approximations
    // over-counts anyone who visited on more than one day — but the daily salt rotation
    // means cross-day identity does not exist by construction, so a true multi-day unique
    // count is not merely unavailable, it is impossible. See docs/privacy.md.
    const [uniques] = await this.prisma.$queryRaw<{ uniques: bigint }[]>`
      SELECT coalesce(sum(approx_uniques), 0)::bigint AS uniques
      FROM link_uniques
      WHERE link_id = ${linkId}::uuid
        AND bucket_day >= ${from}::date
        AND bucket_day <= ${to}::date
    `;

    return {
      totalClicks: Number(totals?.clicks ?? 0),
      uniqueVisitors: Number(uniques?.uniques ?? 0),
      days: Number(totals?.days ?? 0),
    };
  }

  /** Top values for one dimension. Cached, because it is the most expensive read here. */
  async breakdown(
    linkId: string,
    query: BreakdownQuery,
  ): Promise<{ data: BreakdownRow[]; cached: boolean }> {
    await this.assertLinkExists(linkId);
    const { from, to } = this.window(query);

    // Keyed on every parameter that changes the answer. A cache key that omits one is a
    // cache that serves the wrong result.
    const cacheKey = [
      'analytics:breakdown',
      linkId,
      query.dimension,
      from.toISOString(),
      to.toISOString(),
      query.includeBots ? 'bots' : 'nobots',
      query.limit,
    ].join(':');

    try {
      const cached = await this.redis.client.get(cacheKey);
      if (cached !== null) {
        return { data: JSON.parse(cached) as BreakdownRow[], cached: true };
      }
    } catch {
      // A cache miss and a broken cache are the same thing to the caller.
    }

    const column =
      query.dimension === 'country'
        ? Prisma.sql`country_code`
        : query.dimension === 'device'
          ? Prisma.sql`device_type`
          : Prisma.sql`referrer_host`;
    const botFilter = query.includeBots ? Prisma.sql`` : Prisma.sql`AND is_bot = false`;

    const rows = await this.prisma.$queryRaw<{ value: string; clicks: bigint }[]>`
      SELECT ${column} AS value, sum(count)::bigint AS clicks
      FROM click_rollups_daily
      WHERE link_id = ${linkId}::uuid
        AND bucket_day >= ${from}::date
        AND bucket_day <= ${to}::date
        ${botFilter}
      GROUP BY 1
      ORDER BY clicks DESC
      LIMIT ${query.limit}
    `;

    const total = rows.reduce((sum, row) => sum + Number(row.clicks), 0);
    const data: BreakdownRow[] = rows.map((row) => ({
      value: row.value === '' ? 'unknown' : row.value,
      clicks: Number(row.clicks),
      share: total === 0 ? 0 : Number(row.clicks) / total,
    }));

    try {
      await this.redis.client.set(cacheKey, JSON.stringify(data), 'EX', BREAKDOWN_CACHE_SECONDS);
    } catch (error) {
      this.logger.warn(
        `caching breakdown failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return { data, cached: false };
  }

  /** Approximate unique visitors per day. */
  async uniques(
    linkId: string,
    range: AnalyticsRange,
  ): Promise<{ bucket: string; uniques: number }[]> {
    await this.assertLinkExists(linkId);
    const { from, to } = this.window(range);

    const rows = await this.prisma.$queryRaw<{ bucket: string; uniques: bigint }[]>`
      SELECT bucket_day::text AS bucket, approx_uniques AS uniques
      FROM link_uniques
      WHERE link_id = ${linkId}::uuid
        AND bucket_day >= ${from}::date
        AND bucket_day <= ${to}::date
      ORDER BY bucket_day
    `;

    return rows.map((row) => ({ bucket: row.bucket, uniques: Number(row.uniques) }));
  }

  /** Aggregate across every link the caller owns. Anonymous today; see PLAN.md D9. */
  async workspaceStats(
    range: AnalyticsRange,
  ): Promise<{ totalClicks: number; activeLinks: number; topLinks: unknown[] }> {
    const { from, to } = this.window(range);
    const botFilter = range.includeBots ? Prisma.sql`` : Prisma.sql`AND is_bot = false`;

    // Three coarser-grained reads rather than two scans of click_rollups_daily. That table
    // is keyed by link, so a query with no link_id in the predicate has to read a third of
    // it to answer a question about totals. See the Phase 5 notes in docs/BENCHMARKS.md for
    // what that cost before these grains were split out.
    //
    // Issued together rather than in sequence: they touch different tables and none needs
    // another's result, so serialising them made the endpoint cost the sum of three
    // latencies instead of the largest one.
    const [[totals], [active], topLinks] = await Promise.all([
      this.prisma.$queryRaw<{ clicks: bigint }[]>`
      SELECT coalesce(sum(count), 0)::bigint AS clicks
      FROM click_rollups_workspace_daily
      WHERE bucket_day >= ${from}::date AND bucket_day <= ${to}::date ${botFilter}
    `,
      this.prisma.$queryRaw<{ links: bigint }[]>`
      SELECT count(DISTINCT link_id)::bigint AS links
      FROM click_rollups_link_daily
      WHERE bucket_day >= ${from}::date AND bucket_day <= ${to}::date ${botFilter}
    `,
      this.prisma.$queryRaw<{ link_id: string; short_code: string; clicks: bigint }[]>`
      SELECT r.link_id, l.short_code, r.clicks
      FROM (
        SELECT link_id, sum(count)::bigint AS clicks
        FROM click_rollups_link_daily
        WHERE bucket_day >= ${from}::date AND bucket_day <= ${to}::date ${botFilter}
        GROUP BY link_id
        ORDER BY clicks DESC
        LIMIT 10
      ) r
      -- Joined after the limit, not before: ranking 100k links and then fetching ten short
      -- codes is a different amount of work from fetching 100k short codes and then ranking.
      JOIN links l ON l.id = r.link_id AND l.deleted_at IS NULL
      ORDER BY r.clicks DESC
    `,
    ]);

    return {
      totalClicks: Number(totals?.clicks ?? 0),
      activeLinks: Number(active?.links ?? 0),
      topLinks: topLinks.map((row) => ({
        linkId: row.link_id,
        shortCode: row.short_code,
        clicks: Number(row.clicks),
      })),
    };
  }

  /**
   * CSV rows for export, as an async iterator.
   *
   * A cursor rather than a materialised array: an export of a busy link over a long window
   * is tens of thousands of rows, and buffering it means holding the whole response in
   * memory before writing a byte of it.
   */
  async *exportRows(linkId: string, range: AnalyticsRange): AsyncGenerator<string> {
    await this.assertLinkExists(linkId);
    const { from, to } = this.window(range);
    const botFilter = range.includeBots ? Prisma.sql`` : Prisma.sql`AND is_bot = false`;

    yield 'date,country,device,referrer,clicks\n';

    const rows = await this.prisma.$queryRaw<
      {
        bucket_day: string;
        country_code: string;
        device_type: string;
        referrer_host: string;
        count: bigint;
      }[]
    >`
      SELECT bucket_day::text AS bucket_day, country_code, device_type, referrer_host, count
      FROM click_rollups_daily
      WHERE link_id = ${linkId}::uuid
        AND bucket_day >= ${from}::date
        AND bucket_day <= ${to}::date
        ${botFilter}
      ORDER BY bucket_day, count DESC
    `;

    for (const row of rows) {
      yield [
        row.bucket_day,
        csv(row.country_code),
        csv(row.device_type),
        csv(row.referrer_host),
        String(row.count),
      ].join(',') + '\n';
    }
  }
}

function toPoints(rows: { bucket: string; clicks: bigint }[]): TimeseriesPoint[] {
  return rows.map((row) => ({ bucket: row.bucket, clicks: Number(row.clicks) }));
}

/** A referrer host is attacker-influenced text; it must not be able to break the CSV. */
function csv(value: string): string {
  if (value === '') return 'unknown';
  return /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}
