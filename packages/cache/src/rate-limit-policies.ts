import type { RateLimitRule } from './rate-limit';

const HOUR = 3_600;
const DAY = 86_400;

/**
 * Product policy, in one place. Brief §9.
 *
 * Creation limits are deliberately tight — an anonymous caller shortening ten links an
 * hour is a person, one shortening ten thousand is a phishing campaign. The redirect
 * limit is deliberately loose for the opposite reason: a whole office behind one NAT
 * address shares an IP, and a limit tuned for abuse would break links for everyone in the
 * building. Refusing a redirect is a much worse failure than refusing a create.
 */
export const RATE_LIMIT_POLICIES = {
  /** Anonymous link creation, per IP. */
  anonymousCreate: { limit: 10, windowSeconds: HOUR },
  /** Free tier, per API key or user. */
  freeCreate: { limit: 100, windowSeconds: DAY },
  /** Pro tier, per API key or user. */
  proCreate: { limit: 10_000, windowSeconds: DAY },
  /**
   * Redirects, per IP, enforced in-process. 100/second sustained is far above any human
   * or any reasonable embed, and far below what a single instance can serve, so it
   * catches a scraper without ever touching legitimate traffic.
   */
  redirect: { limit: 6_000, windowSeconds: 60 },
} as const satisfies Record<string, RateLimitRule>;

export type RateLimitPolicyName = keyof typeof RATE_LIMIT_POLICIES;
