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
});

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
