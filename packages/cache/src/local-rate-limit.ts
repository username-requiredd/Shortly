import { LRUCache } from 'lru-cache';
import type { RateLimitDecision, RateLimitRule } from './rate-limit';

interface Bucket {
  tokens: number;
  ts: number;
}

export interface LocalRateLimiterOptions {
  /** Distinct identifiers tracked before the least recently used are evicted. */
  max?: number;
  /** How long an idle bucket is kept. Should exceed the refill time of a full bucket. */
  ttlMs?: number;
}

/**
 * An in-process token bucket, used for the redirect path only.
 *
 * The redirect path is the reason this exists rather than reusing the Redis limiter. A
 * Redis-backed check costs a network round trip on *every* redirect — including the ones
 * L1 answers with no I/O at all. That would take the fastest path in the system, the one
 * the whole caching phase was built to produce, and put a network hop back in front of
 * it. Measured, an L2 hit costs about 0.3 ms more than an L1 hit; that is roughly what a
 * Redis limiter would add to every single request.
 *
 * The trade is that the limit becomes per-instance: with N pods the effective ceiling is
 * N times the configured value. For the redirect path that is acceptable, because brief
 * §9 asks for redirects to be limited "far more loosely and per-IP only" — this is an
 * abuse guard, not a quota. Anything that needs to be exact (link creation) uses the
 * Redis limiter, where a round trip is 1% of traffic and irrelevant next to the INSERT.
 */
export class LocalRateLimiter {
  private readonly buckets: LRUCache<string, Bucket>;

  constructor({ max = 100_000, ttlMs = 300_000 }: LocalRateLimiterOptions = {}) {
    this.buckets = new LRUCache<string, Bucket>({ max, ttl: ttlMs });
  }

  check(key: string, rule: RateLimitRule, cost = 1): RateLimitDecision {
    const now = Date.now() / 1_000;
    const refillPerSecond = rule.limit / rule.windowSeconds;

    const existing = this.buckets.get(key);
    let tokens = existing?.tokens ?? rule.limit;
    const ts = existing?.ts ?? now;

    // max(0, …) guards against a backwards clock step.
    tokens = Math.min(rule.limit, tokens + Math.max(0, now - ts) * refillPerSecond);

    const allowed = tokens >= cost;
    if (allowed) {
      tokens -= cost;
    }

    this.buckets.set(key, { tokens, ts: now });

    return {
      allowed,
      limit: rule.limit,
      remaining: Math.max(0, Math.floor(tokens)),
      resetSeconds: Math.ceil((rule.limit - tokens) / refillPerSecond),
      retryAfterSeconds: allowed ? 0 : Math.ceil((cost - tokens) / refillPerSecond),
      degraded: false,
    };
  }

  /** Number of identifiers currently tracked. Exposed for tests and metrics. */
  get size(): number {
    return this.buckets.size;
  }
}
