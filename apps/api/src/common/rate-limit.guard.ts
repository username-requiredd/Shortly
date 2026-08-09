import { HttpException, Injectable, Logger } from '@nestjs/common';
import type { CanActivate, ExecutionContext } from '@nestjs/common';
import { RATE_LIMIT_POLICIES, RateLimiter, rateLimitHeaders, rateLimitKey } from '@shortly/cache';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { WithApiKey } from './api-key.guard';

/**
 * Per-IP limit on link creation.
 *
 * Uses the Redis limiter, not the in-process one the redirect path uses. Creation is
 * about 1% of traffic and already costs a database INSERT, so a Redis round trip is
 * irrelevant to its latency — and unlike the redirect limit, this one needs to be exact
 * and shared across instances. A per-instance quota would multiply by the pod count,
 * which for an abuse control is the wrong direction to be wrong in.
 *
 * Scoped `ip-create` rather than by IP alone so this counter cannot collide with any
 * other limit applied to the same address.
 */
@Injectable()
export class CreateRateLimitGuard implements CanActivate {
  private readonly logger = new Logger(CreateRateLimitGuard.name);

  constructor(private readonly limiter: RateLimiter) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<FastifyRequest>();
    const reply = http.getResponse<FastifyReply>();

    // Phase 3 defined per-API-key tiers and left them inert, because there was nothing to
    // attribute a request to. There is now: OptionalApiKeyGuard resolves a presented key
    // before this runs, so an authenticated caller is limited by *key* and an anonymous one
    // by address.
    //
    // Scoping by key rather than by IP is the point of having keys at all. A team behind
    // one NAT shares an address, so a per-IP quota tuned for abuse punishes them for each
    // other's traffic; a key identifies the caller regardless of where they connect from.
    const apiKey = (request as FastifyRequest & WithApiKey).apiKey;

    const [scope, identifier, policy] =
      apiKey === undefined
        ? (['ip-create', request.ip, RATE_LIMIT_POLICIES.anonymousCreate] as const)
        : ([
            'key-create',
            apiKey.id,
            apiKey.tier === 'PRO' ? RATE_LIMIT_POLICIES.proCreate : RATE_LIMIT_POLICIES.freeCreate,
          ] as const);

    const decision = await this.limiter.check(rateLimitKey(scope, identifier), policy);

    // Headers on every response, not only refusals: a client that can see it has three
    // creates left does not need to discover the limit by hitting it.
    void reply.headers(rateLimitHeaders(decision));

    if (decision.degraded) {
      // Fail-open is deliberate, but it must be visible. A limiter silently letting
      // everything through looks identical to one that is simply never triggered.
      this.logger.warn('rate limiter degraded: request allowed without a quota check');
    }

    if (!decision.allowed) {
      throw new HttpException(
        {
          error: 'rate_limited',
          limit: decision.limit,
          retryAfterSeconds: decision.retryAfterSeconds,
        },
        429,
      );
    }

    return true;
  }
}
