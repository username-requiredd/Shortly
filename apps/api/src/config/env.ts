import { z } from 'zod';

// Validation at the process boundary. Every other boundary (HTTP bodies, query params,
// Kafka payloads) gets the same treatment as it arrives in later phases.
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  // Origin the redirect service answers on. Used to build shortUrl in responses, and to
  // refuse links that point back at us.
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:8080'),

  /**
   * ACME directory URL. Unset means no CA is configured, and issuance is refused with a
   * clear error rather than attempted — domain CRUD and DNS ownership verification still
   * work, because neither of them needs a certificate authority.
   *
   * Local: `https://pebble:14000/dir`. Let's Encrypt staging and production URLs are in
   * docs/custom-domains.md; do not point this at production while testing, the rate limits
   * are per-registrable-domain and a week long.
   */
  ACME_DIRECTORY_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().url().optional(),
  ),

  /** Contact address on the ACME account. CAs use it for expiry warnings. */
  ACME_CONTACT_EMAIL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().email().optional(),
  ),

  /**
   * Seals certificate and ACME account private keys at rest (AES-256-GCM). 32 bytes of
   * base64, and no default, for the same reason PASSWORD_COOKIE_SECRET has none: a key
   * committed to a repository is a published key, and this one protects every TLS private
   * key the deployment holds.
   *
   *   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   *
   * The redirect service must be given the identical value or it cannot open what this
   * service sealed.
   */
  CERT_ENCRYPTION_KEY: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().optional(),
  ),

  /**
   * Where `_shortly-challenge` TXT lookups are sent, as `host:port`.
   *
   * Unset uses the system resolver, which is correct for real domains. The local rig points
   * it at pebble-challtestsrv so a hostname nobody owns can still publish a real TXT record
   * and be genuinely verified rather than stubbed.
   */
  DNS_RESOLVER: z.preprocess((value) => (value === '' ? undefined : value), z.string().optional()),

  /**
   * How long before expiry a certificate is renewed. 30 days is Let's Encrypt's own
   * recommendation against a 90-day lifetime: it leaves four weeks of daily retries before
   * anything breaks, which is what makes a transient CA outage a non-event.
   */
  CERT_RENEW_BEFORE_DAYS: z.coerce.number().int().min(1).max(80).default(30),
});

export type Env = Readonly<z.infer<typeof envSchema>>;

/**
 * Parses and validates process environment. Throws with every problem listed at once —
 * fixing env vars one error per restart is miserable.
 */
export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const parsed = envSchema.safeParse(source);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');

    throw new Error(
      `Invalid environment configuration:\n${issues}\n\nSee .env.example for the expected shape.`,
    );
  }

  return Object.freeze(parsed.data);
}
