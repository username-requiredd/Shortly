import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url().optional(),
  KAFKA_BROKERS: z.string().default('redpanda:9092'),

  INGEST_GROUP_ID: z.string().default('shortly-ingest'),
  /** Events per database round trip. Swept in Phase 7. */
  INGEST_BATCH_SIZE: z.coerce.number().int().min(1).max(10_000).default(500),
  INGEST_DB_POOL_SIZE: z.coerce.number().int().min(1).max(100).default(10),

  /**
   * Salt for the daily IP hash. No default, deliberately: a fallback compiled into an
   * open-source repo would make every ip_hash in the system trivially reversible by
   * rainbow table, since the IPv4 space is only four billion entries.
   */
  IP_HASH_SECRET: z.string().min(32),

  /**
   * Optional. Without it, geo enrichment is skipped and country/city are null — the
   * pipeline still works. GeoLite2 needs a (free) MaxMind account, so this cannot be
   * shipped in the repo; what is checked in is MaxMind's MIT-licensed *test* database,
   * which resolves only a handful of synthetic ranges. See docs/privacy.md.
   */
  GEOIP_DB_PATH: z.string().optional(),

  /** Health/metrics endpoint. */
  INGEST_PORT: z.coerce.number().int().min(1).max(65535).default(8081),

  /**
   * How often to ask the broker for consumer lag.
   *
   * Two admin round trips per poll, so this is not free, and it is deliberately slower
   * than the 15 s Prometheus scrape: lag is a trend, and sampling it faster than the
   * consumer can meaningfully change it buys nothing but broker traffic.
   */
  INGEST_LAG_POLL_INTERVAL_MS: z.coerce.number().int().min(1_000).default(15_000),
});

export type IngestEnv = Readonly<z.infer<typeof envSchema>>;

export function parseEnv(source: NodeJS.ProcessEnv): IngestEnv {
  const parsed = envSchema.safeParse(source);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');

    throw new Error(`Invalid environment configuration:\n${issues}`);
  }

  return Object.freeze(parsed.data);
}
