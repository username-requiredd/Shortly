import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  REDIRECT_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  DATABASE_URL: z.string().url(),
  /** Upper bound on pooled connections. Swept in Phase 7; see docs/database-optimization.md. */
  REDIRECT_DB_POOL_SIZE: z.coerce.number().int().min(1).max(200).default(10),

  /**
   * Optional by design: with no Redis the service degrades to L1 + Postgres. An empty
   * string counts as absent, because that is how Compose passes "unset this" through.
   */
  REDIS_URL: z.preprocess(
    // 'none' is an explicit opt-out. An empty string cannot be used for this: PowerShell
    // deletes an environment variable when you assign '' to it, so Compose falls back to
    // its default and the cache silently stays on — which is exactly how the first
    // attempt at the four-row benchmark produced a "no cache" row with 171,000 L2 hits.
    (value) => (value === '' || value === 'none' ? undefined : value),
    z.string().url().optional(),
  ),

  CACHE_L1_MAX: z.coerce.number().int().min(1).default(10_000),
  /** 0 disables L1 entirely — used by the before/after benchmark to isolate each layer. */
  CACHE_L1_TTL_MS: z.coerce.number().int().min(0).default(5_000),
  CACHE_L2_TTL_SECONDS: z.coerce.number().int().min(1).default(3_600),
  CACHE_NEGATIVE_TTL_SECONDS: z.coerce.number().int().min(1).default(60),

  /**
   * Fraction of the L2 TTL after which an entry is refreshed in the background. Exposed
   * as configuration purely so the before/after benchmark can turn stale-while-revalidate
   * off (ratio 1.0 = refresh only once the entry has already expired) and measure what it
   * is worth.
   */
  CACHE_REFRESH_AFTER_RATIO: z.coerce.number().min(0.1).max(1).default(0.8),

  /**
   * Signs the cookie proving a visitor already entered a link's password.
   *
   * Deliberately has no default. A fallback secret compiled into an open-source repo is
   * a published secret: anyone could forge an unlock cookie for any protected link. The
   * local development value lives in .env.example, where it is obviously a local value.
   */
  PASSWORD_COOKIE_SECRET: z.string().min(32),
  PASSWORD_COOKIE_TTL_SECONDS: z.coerce.number().int().min(60).default(3_600),

  /**
   * Per-IP redirect ceiling, configurable because the right value depends entirely on
   * network topology.
   *
   * Read this before deploying behind a load balancer or CDN. With trustProxy off,
   * `request.ip` is the socket peer — which behind an ingress is the ingress, not the
   * visitor. Every request in the fleet then shares one counter and the limiter throttles
   * all traffic at once. Until the trusted-proxy handling in Phase 4 lands, this must be
   * raised to effectively unlimited in any proxied deployment.
   *
   * A load generator hits the same problem for the same reason: it is one address.
   */
  REDIRECT_RATE_LIMIT: z.coerce.number().int().min(1).default(6_000),
  REDIRECT_RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),

  /**
   * Which proxies may set X-Forwarded-For, and therefore whose word we take for the
   * client's address.
   *
   * `false` (the default) means trust nobody: `request.ip` is the socket peer. That is
   * the only safe default, because an unvalidated X-Forwarded-For is attacker-controlled
   * — a client can name any address it likes, which both poisons the geo data and makes
   * the per-IP rate limit trivially bypassable.
   *
   * Behind an ingress this MUST be set to the ingress's address or CIDR, or every request
   * in the fleet shares one apparent client IP. Accepts `false`, `true`, a hop count, or
   * a comma-separated list of addresses/CIDRs, per Fastify's trustProxy.
   */
  TRUST_PROXY: z.string().default('false'),

  KAFKA_BROKERS: z.string().default('redpanda:9092'),
  /** Events held in memory before the oldest are discarded. */
  CLICK_BUFFER_CAPACITY: z.coerce.number().int().min(100).default(50_000),
  CLICK_BATCH_SIZE: z.coerce.number().int().min(1).default(500),
  CLICK_FLUSH_INTERVAL_MS: z.coerce.number().int().min(10).default(200),
  /** Set to 'false' to run the redirect service with no event pipeline at all. */
  CLICK_EVENTS_ENABLED: z
    .string()
    .default('true')
    .transform((value) => value !== 'false'),

  /**
   * Which thread encodes and sends click batches.
   *
   * `worker` is the default and what the service is measured with: kafkajs's record-batch
   * encoding runs on a worker thread, so it cannot hold the event loop that answers
   * redirects. `inline` is the pre-Phase-7d behaviour, kept for two reasons — it is the
   * "before" half of the measurement in docs/BENCHMARKS.md, runnable against this same
   * image, and it is the fallback if the worker ever misbehaves in a way a redirect should
   * not have to care about.
   *
   * The difference is not subtle: at a 160-event batch, inline holds the loop for 4.41 ms
   * at p99 and up to 20 ms, against 0.82 ms on a worker.
   */
  CLICK_PRODUCER_MODE: z.enum(['worker', 'inline']).default('worker'),

  /**
   * Shared secret the edge Worker presents on `POST /internal/clicks`.
   *
   * Unset — the default — means no edge is deployed, and the endpoint is not registered at
   * all rather than registered and refusing. There is deliberately no fallback value, for
   * the same reason PASSWORD_COOKIE_SECRET has none: this token authorises writes into the
   * analytics pipeline, and a default compiled into an open repository is a published
   * credential that would let anyone forge click events for any link.
   *
   * The 32-character floor is what stops it being set to something like `changeme` in a
   * deployment where somebody wanted the endpoint on quickly.
   */
  CLICK_INGEST_TOKEN: z.preprocess(
    (value) => (value === '' || value === 'none' ? undefined : value),
    z.string().min(32).optional(),
  ),

  /**
   * Serve HTTPS for custom domains, picking the certificate by SNI (Phase 8b).
   *
   * Off by default. With it off nothing about this service changes: no TLS listener is
   * started, no certificate is read, and the plain HTTP path is byte-for-byte what Phase 8a
   * measured.
   */
  CUSTOM_DOMAINS_ENABLED: z
    .string()
    .default('false')
    .transform((value) => value === 'true'),

  REDIRECT_TLS_PORT: z.coerce.number().int().min(1).max(65535).default(8443),

  /**
   * Opens the certificate private keys the API sealed. Must be byte-identical to the API's
   * CERT_ENCRYPTION_KEY or every certificate fails to load and the TLS listener starts with
   * nothing to serve.
   */
  CERT_ENCRYPTION_KEY: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().optional(),
  ),

  /**
   * How often the SNI cache re-reads certificates from Postgres.
   *
   * This is what makes a renewal take effect without restarting the service: the API writes
   * the new certificate, and within one interval every redirect instance is serving it.
   * Sixty seconds is far below any renewal urgency and costs one small query per instance
   * per minute.
   */
  CERT_REFRESH_INTERVAL_MS: z.coerce.number().int().min(1_000).default(60_000),

  /**
   * Write one redirect log line in every N.
   *
   * The default is not a compromise between "some logging" and "not too much": at the
   * measured ceiling of ~2,900 rps a per-request line is roughly three thousand
   * synchronous writes a second to a pipe whose reader we do not control, and a blocked
   * write blocks the event loop. 1,000 gives a line every few seconds under load and
   * every request under manual testing, which is the shape you actually want. Set to 1 to
   * log everything while debugging.
   */
  REDIRECT_LOG_SAMPLE_EVERY: z.coerce.number().int().min(1).default(1_000),
});

/** Fastify's trustProxy takes several shapes; the env var is always a string. */
export function parseTrustProxy(value: string): boolean | number | string {
  if (value === 'false') return false;
  if (value === 'true') return true;

  const hops = Number(value);
  if (Number.isInteger(hops) && hops > 0) return hops;

  return value;
}

export type RedirectEnv = Readonly<z.infer<typeof envSchema>>;

export function parseEnv(source: NodeJS.ProcessEnv): RedirectEnv {
  const parsed = envSchema.safeParse(source);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');

    throw new Error(`Invalid environment configuration:\n${issues}`);
  }

  return Object.freeze(parsed.data);
}
