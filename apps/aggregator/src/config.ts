import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url().optional(),
  KAFKA_BROKERS: z.string().default('redpanda:9092'),

  AGGREGATOR_GROUP_ID: z.string().default('shortly-aggregator'),

  /**
   * How often the in-memory window is written out.
   *
   * Brief §10 says "1-minute tumbling windows", but brief §2 requires an event to be
   * visible in analytics within 5 seconds at p95, and those two cannot both be true — a
   * 60-second window means a click is invisible for up to a minute. Freshness wins, so
   * the default is 2 seconds and the window length is configuration rather than a
   * constant. The aggregation itself is unchanged; only how long events accumulate before
   * being flushed. A longer window trades freshness for fewer, larger upserts.
   */
  AGGREGATOR_FLUSH_INTERVAL_MS: z.coerce.number().int().min(100).default(2_000),

  /** Flush early once the window holds this many distinct dimension cells. */
  AGGREGATOR_MAX_CELLS: z.coerce.number().int().min(100).default(20_000),

  /** How often HyperLogLog cardinalities are copied from Redis into Postgres. */
  AGGREGATOR_SNAPSHOT_INTERVAL_MS: z.coerce.number().int().min(1_000).default(30_000),

  /**
   * How often the materialised /me/stats windows are recomputed.
   *
   * Much slower than the rollup flush, and the interval is set from a measurement rather
   * than from taste. Over the 50M-row dataset one full pass costs, per window (both bot
   * modes): 1 day 0.1 s, 7 days 0.8 s, 30 days 6.8 s, 90 days 6.9 s — about 15 s in total.
   * At the 30 s that seemed reasonable before measuring, the refresh would occupy a backend
   * half the time, permanently, to serve one endpoint. Five minutes puts it at ~5%.
   *
   * The cost is staleness: workspace totals can be five minutes behind while a link's own
   * detail page is two seconds behind. That is visible rather than hidden — /me/stats
   * reports the snapshot's own age in `dataFreshnessSeconds`, not the pipeline's.
   */
  AGGREGATOR_WINDOW_REFRESH_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(1_000)
    .default(5 * 60 * 1_000),

  AGGREGATOR_DB_POOL_SIZE: z.coerce.number().int().min(1).max(100).default(10),
  AGGREGATOR_PORT: z.coerce.number().int().min(1).max(65535).default(8082),

  /**
   * Retention, configurable because the right window is a policy decision and not a
   * property of the code. The defaults are the brief's: raw events for 90 days, hourly
   * rollups for 13 months (a full year plus the month you are in, so year-on-year
   * comparisons work), daily rollups forever.
   */
  RETENTION_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  RETENTION_RAW_DAYS: z.coerce.number().int().min(1).default(90),
  RETENTION_HOURLY_MONTHS: z.coerce.number().int().min(1).default(13),
  /** Six hours. Retention is not urgent work; running it often only wastes locks. */
  RETENTION_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(60_000)
    .default(6 * 60 * 60 * 1_000),
});

export type AggregatorEnv = Readonly<z.infer<typeof envSchema>>;

export function parseEnv(source: NodeJS.ProcessEnv): AggregatorEnv {
  const parsed = envSchema.safeParse(source);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');

    throw new Error(`Invalid environment configuration:\n${issues}`);
  }

  return Object.freeze(parsed.data);
}
