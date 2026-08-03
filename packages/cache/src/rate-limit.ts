import type { Redis } from 'ioredis';
import { SLIDING_WINDOW_SCRIPT, TOKEN_BUCKET_SCRIPT } from './rate-limit-scripts';

export type RateLimitAlgorithm = 'token-bucket' | 'sliding-window';

export interface RateLimitRule {
  /** Requests permitted per window. */
  limit: number;
  /** Window length in seconds. */
  windowSeconds: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the limit fully resets — the value for the RateLimit-Reset header. */
  resetSeconds: number;
  /** Seconds the caller should wait — the value for Retry-After. Zero when allowed. */
  retryAfterSeconds: number;
  /**
   * True when Redis could not be reached and the request was let through anyway. The
   * caller should count these: a limiter that is silently failing open looks exactly
   * like a limiter that is never triggered.
   */
  degraded: boolean;
}

export interface RateLimiterOptions {
  redis: Redis | null;
  algorithm?: RateLimitAlgorithm;
  onError?: (message: string) => void;
}

const TOKEN_BUCKET_COMMAND = 'shortlyTokenBucket';
const SLIDING_WINDOW_COMMAND = 'shortlySlidingWindow';

type ScriptResult = [number, number, number, number];

interface RedisWithScripts extends Redis {
  [TOKEN_BUCKET_COMMAND]?: (...args: (string | number)[]) => Promise<ScriptResult>;
  [SLIDING_WINDOW_COMMAND]?: (...args: (string | number)[]) => Promise<ScriptResult>;
}

export class RateLimiter {
  private readonly redis: RedisWithScripts | null;
  private readonly algorithm: RateLimitAlgorithm;
  private readonly onError: (message: string) => void;

  /** Requests allowed through because Redis was unavailable. */
  private degradedCount = 0;

  constructor({ redis, algorithm = 'token-bucket', onError }: RateLimiterOptions) {
    this.redis = redis;
    this.algorithm = algorithm;
    this.onError = onError ?? (() => undefined);

    if (this.redis !== null) {
      // defineCommand registers the script once and uses EVALSHA thereafter, so the
      // script body is not shipped on every request.
      this.redis.defineCommand(TOKEN_BUCKET_COMMAND, {
        numberOfKeys: 1,
        lua: TOKEN_BUCKET_SCRIPT,
      });
      this.redis.defineCommand(SLIDING_WINDOW_COMMAND, {
        numberOfKeys: 1,
        lua: SLIDING_WINDOW_SCRIPT,
      });
    }
  }

  get degraded(): number {
    return this.degradedCount;
  }

  async check(key: string, rule: RateLimitRule, cost = 1): Promise<RateLimitDecision> {
    if (this.redis === null) {
      return this.failOpen(rule);
    }

    try {
      const result =
        this.algorithm === 'token-bucket'
          ? await this.redis[TOKEN_BUCKET_COMMAND]?.(
              key,
              rule.limit,
              rule.limit / rule.windowSeconds,
              cost,
            )
          : await this.redis[SLIDING_WINDOW_COMMAND]?.(key, rule.windowSeconds, rule.limit, cost);

      if (result === undefined) {
        return this.failOpen(rule);
      }

      const [allowed, remaining, retryAfter, reset] = result;

      return {
        allowed: allowed === 1,
        limit: rule.limit,
        remaining: Math.max(0, remaining),
        resetSeconds: Math.max(0, reset),
        retryAfterSeconds: Math.max(0, retryAfter),
        degraded: false,
      };
    } catch (error) {
      // Fail open. A broken limiter must not become an outage: refusing every request
      // because the thing that counts them is down turns a Redis blip into a total
      // failure, which is a strictly worse outcome than briefly not enforcing a quota.
      this.onError(
        `rate limit check failed for ${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return this.failOpen(rule);
    }
  }

  private failOpen(rule: RateLimitRule): RateLimitDecision {
    this.degradedCount += 1;

    return {
      allowed: true,
      limit: rule.limit,
      remaining: rule.limit,
      resetSeconds: rule.windowSeconds,
      retryAfterSeconds: 0,
      degraded: true,
    };
  }
}

/**
 * IETF draft-style headers (draft-ietf-httpapi-ratelimit-headers). Retry-After is only
 * meaningful on a refusal, so it is omitted when the request was allowed.
 */
export function rateLimitHeaders(decision: RateLimitDecision): Record<string, string> {
  const headers: Record<string, string> = {
    'RateLimit-Limit': String(decision.limit),
    'RateLimit-Remaining': String(decision.remaining),
    'RateLimit-Reset': String(decision.resetSeconds),
  };

  if (!decision.allowed) {
    headers['Retry-After'] = String(Math.max(1, decision.retryAfterSeconds));
  }

  return headers;
}

/** Scoped key builder. Scope keeps per-IP, per-key and per-user counters from colliding. */
export function rateLimitKey(scope: string, identifier: string): string {
  return `rl:${scope}:${identifier}`;
}
