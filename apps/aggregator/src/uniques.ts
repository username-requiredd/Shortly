import type { Redis } from 'ioredis';
import type { Pool } from 'pg';

/** 30 days of history is well past the point where the number stops changing. */
const HLL_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * Approximate unique visitors, per link per day.
 *
 * Exact distinct counts would mean keeping every ip_hash for every link for every day.
 * That is both large and precisely the per-visitor dataset docs/privacy.md exists to avoid
 * accumulating — an exact set can be interrogated for whether a particular person was in
 * it, and a HyperLogLog cannot.
 *
 * A HLL holds ~0.81% standard error in a fixed 12 KB regardless of cardinality, which for
 * "roughly how many people clicked this" is far more precision than the question deserves.
 */
export class UniqueVisitors {
  constructor(
    private readonly redis: Redis | null,
    private readonly pool: Pool,
    private readonly onError: (message: string) => void = () => undefined,
  ) {}

  /** Adds a window's distinct hashes. One PFADD per key, not per visitor. */
  async record(uniques: Map<string, Set<string>>): Promise<number> {
    if (this.redis === null || uniques.size === 0) return 0;

    try {
      const pipeline = this.redis.pipeline();

      for (const [key, hashes] of uniques) {
        pipeline.pfadd(key, ...hashes);
        pipeline.expire(key, HLL_TTL_SECONDS);
      }

      await pipeline.exec();
      return uniques.size;
    } catch (error) {
      // Unique counts are the softest number in the product. Losing some is not worth
      // failing a window and reprocessing the rollups, which are the hard numbers.
      this.onError(
        `recording unique visitors failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 0;
    }
  }

  /**
   * Copies the current cardinalities into Postgres.
   *
   * Redis here runs without persistence, so without a snapshot every unique count in the
   * product would vanish on a restart. This also means the number can be read by an
   * ordinary SQL join alongside the rollups instead of requiring the analytics API to talk
   * to two datastores mid-query.
   */
  async snapshot(keys: Iterable<string>): Promise<number> {
    if (this.redis === null) return 0;

    const wanted = [...new Set(keys)];
    if (wanted.length === 0) return 0;

    try {
      const pipeline = this.redis.pipeline();
      for (const key of wanted) {
        pipeline.pfcount(key);
      }
      const results = await pipeline.exec();

      const rows: { linkId: string; day: string; key: string; count: number }[] = [];

      wanted.forEach((key, index) => {
        const entry = results?.[index];
        if (entry === undefined || entry[0] !== null) return;

        // hll:link:{uuid}:{yyyy-mm-dd}
        const parts = key.split(':');
        const linkId = parts[2];
        const day = parts[3];
        if (linkId === undefined || day === undefined) return;

        rows.push({ linkId, day, key, count: Number(entry[1]) });
      });

      if (rows.length === 0) return 0;

      await this.pool.query(
        `INSERT INTO link_uniques (link_id, bucket_day, hll_key, approx_uniques)
         SELECT unnest($1::uuid[]), unnest($2::date[]), unnest($3::text[]), unnest($4::bigint[])
         ON CONFLICT (link_id, bucket_day)
         DO UPDATE SET approx_uniques = EXCLUDED.approx_uniques, updated_at = now()`,
        [
          rows.map((row) => row.linkId),
          rows.map((row) => row.day),
          rows.map((row) => row.key),
          rows.map((row) => row.count),
        ],
      );

      return rows.length;
    } catch (error) {
      this.onError(
        `snapshotting unique visitors failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return 0;
    }
  }
}
