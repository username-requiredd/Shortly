import type { CachedLink, CacheStats, LocalRateLimiter, RateLimitRule } from '@shortly/cache';
import { RATE_LIMIT_POLICIES, rateLimitHeaders } from '@shortly/cache';
import { isLookupCodeShape } from '@shortly/core';
import Fastify from 'fastify';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { gonePage, notFoundPage, passwordPage, prefersHtml } from './pages';
import {
  issuePasswordToken,
  passwordCookieName,
  readCookie,
  serialiseCookie,
  verifyPasswordToken,
} from './password-gate';

/** Password guessing is limited far more tightly than anything else on this service. */
const PASSWORD_ATTEMPT_POLICY = { limit: 10, windowSeconds: 600 };

/** Everything the pipeline needs from the request, captured at redirect time. */
export interface ClickContext {
  linkId: string;
  shortCode: string;
  ip: string | null;
  userAgent: string | null;
  referrer: string | null;
  acceptLanguage: string | null;
}

export interface RedirectDeps {
  resolve: (code: string) => Promise<CachedLink | null>;
  consumeClick: (linkId: string, maxClicks: number) => Promise<boolean>;
  verifyPassword: (code: string, password: string) => Promise<boolean>;
  ping: () => Promise<void>;
  stats: () => { cache: CacheStats; hitRatio: number; bloomActive: boolean };
  /**
   * Fire-and-forget. Must be synchronous: nothing about the analytics pipeline is
   * allowed to appear in a redirect's latency, so this pushes to an in-memory buffer
   * and returns.
   */
  emitClick: (input: ClickContext) => void;
  rateLimiter: LocalRateLimiter;
  /** See config.parseTrustProxy. Defaults to trusting nothing. */
  trustProxy?: boolean | number | string;
  passwordSecret: string;
  passwordTtlSeconds: number;
  /** Overridable so tests need not issue six thousand requests to reach the ceiling. */
  redirectPolicy?: RateLimitRule;
  /** Injectable clock so expiry can be tested without waiting. */
  now?: () => number;
}

export function buildServer(deps: RedirectDeps): FastifyInstance {
  const {
    resolve,
    consumeClick,
    verifyPassword,
    ping,
    stats,
    emitClick,
    rateLimiter,
    trustProxy = false,
    passwordSecret,
    passwordTtlSeconds,
    redirectPolicy = RATE_LIMIT_POLICIES.redirect,
    now = () => Date.now(),
  } = deps;

  const server = Fastify({
    logger: false,
    disableRequestLogging: true,
    // Configured, not hard-coded, and defaulting to trusting nothing. An unvalidated
    // X-Forwarded-For is attacker-controlled: a client can claim any address, which both
    // poisons geo data and makes the per-IP rate limit trivially bypassable. Behind an
    // ingress this must name the ingress explicitly. See config.parseTrustProxy.
    trustProxy,
  });

  // Just enough to read the interstitial's form post. @fastify/formbody would do the same
  // thing and register a plugin the hot path does not need.
  server.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string' },
    (_request, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    },
  );

  server.get('/health/live', () => ({
    status: 'alive',
    uptimeSeconds: Math.round(process.uptime()),
  }));

  server.get('/health/ready', async (_request, reply) => {
    const startedAt = process.hrtime.bigint();

    try {
      await ping();
      return {
        status: 'ready',
        checks: { postgres: { status: 'up', latencyMs: elapsedMs(startedAt) } },
      };
    } catch (error) {
      return reply.status(503).send({
        status: 'not_ready',
        checks: {
          postgres: {
            status: 'down',
            latencyMs: elapsedMs(startedAt),
            error: error instanceof Error ? error.message : String(error),
          },
        },
      });
    }
  });

  server.get('/internal/cache-stats', () => stats());

  server.get<{ Params: { code: string } }>('/p/:code', async (request, reply) => {
    const { code } = request.params;
    if (!isLookupCodeShape(code)) {
      return notFound(request, reply);
    }

    const link = await resolve(code);
    if (link === null || !link.hasPassword) {
      // Nothing to unlock. Send them to the link and let the normal path decide.
      return reply
        .status(302)
        .header('location', `/${encodeURIComponent(code)}`)
        .send();
    }

    return reply.status(200).type('text/html; charset=utf-8').send(passwordPage(code));
  });

  server.post<{ Params: { code: string }; Body: Record<string, string> }>(
    '/p/:code',
    async (request, reply) => {
      const { code } = request.params;
      if (!isLookupCodeShape(code)) {
        return notFound(request, reply);
      }

      // Tight per-IP limit: this endpoint is the one place an attacker can guess a
      // secret, and argon2 verification is expensive enough to be a DoS vector on its own.
      const attempts = rateLimiter.check(`pw:${request.ip}`, PASSWORD_ATTEMPT_POLICY);
      if (!attempts.allowed) {
        return reply
          .status(429)
          .headers(rateLimitHeaders(attempts))
          .type('text/html; charset=utf-8')
          .send(passwordPage(code, 'Too many attempts. Please wait and try again.'));
      }

      const password = typeof request.body?.password === 'string' ? request.body.password : '';

      if (password === '' || !(await verifyPassword(code, password))) {
        return reply
          .status(401)
          .type('text/html; charset=utf-8')
          .send(passwordPage(code, 'That password is not correct.'));
      }

      return reply
        .status(302)
        .header('location', `/${encodeURIComponent(code)}`)
        .header(
          'set-cookie',
          serialiseCookie(
            passwordCookieName(code),
            issuePasswordToken(code, passwordSecret, passwordTtlSeconds),
            passwordTtlSeconds,
          ),
        )
        .send();
    },
  );

  server.get<{ Params: { code: string } }>('/:code', async (request, reply) => {
    const { code } = request.params;

    // In-process shape check first. A scanner walking /wp-admin, /.env and
    // /../../etc/passwd should cost one regex each, not a cache lookup each.
    if (!isLookupCodeShape(code)) {
      return notFound(request, reply);
    }

    // In-process, so an L1 hit still costs zero I/O. See LocalRateLimiter for why this
    // is not the Redis limiter.
    const limit = rateLimiter.check(request.ip, redirectPolicy);
    if (!limit.allowed) {
      return reply.status(429).headers(rateLimitHeaders(limit)).send({ error: 'rate_limited' });
    }

    const link = await resolve(code);

    if (link === null) {
      return notFound(request, reply);
    }

    if (!link.isActive) {
      return gone(request, reply, 'deactivated');
    }

    // Evaluated from the cached payload, not from the cache's own TTL. A link that
    // expires at noon stops working at noon regardless of how fresh its cache entry is.
    if (link.expiresAt !== null && now() >= link.expiresAt) {
      return gone(request, reply, 'expired');
    }

    if (link.hasPassword) {
      const token = readCookie(request.headers.cookie, passwordCookieName(code));

      if (token === undefined || !verifyPasswordToken(token, code, passwordSecret)) {
        return reply
          .status(302)
          .header('location', `/p/${encodeURIComponent(code)}`)
          .send();
      }
    }

    // Only links that set a limit pay for this round trip; the rest never touch it.
    // Checked after the password gate so failed unlock attempts cannot burn a link's
    // remaining clicks.
    if (link.maxClicks !== null && !(await consumeClick(link.id, link.maxClicks))) {
      return gone(request, reply, 'click_limit');
    }

    // Fire and forget, synchronously, immediately before the response. No await, so a
    // slow or unreachable broker cannot appear in this request's latency — the event
    // goes into an in-memory ring buffer and a separate flusher deals with Kafka.
    emitClick({
      linkId: link.id,
      shortCode: code,
      ip: request.ip,
      userAgent: request.headers['user-agent'] ?? null,
      referrer: request.headers.referer ?? null,
      acceptLanguage: request.headers['accept-language'] ?? null,
    });

    // 302, never 301.
    //
    // A 301 is cached by the browser essentially forever. The user's second click never
    // reaches us, so the click is never counted and the destination can never be
    // changed. Click data is the product. See docs/adr/0004-302-not-301.md.
    return reply
      .status(302)
      .header('location', link.longUrl)
      .header('cache-control', 'private, no-store')
      .header('referrer-policy', 'unsafe-url')
      .send();
  });

  server.setNotFoundHandler((request, reply) => notFound(request, reply));

  return server;
}

function notFound(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  if (prefersHtml(request.headers.accept)) {
    return reply.status(404).type('text/html; charset=utf-8').send(notFoundPage());
  }
  return reply.status(404).send({ error: 'not_found' });
}

function gone(
  request: FastifyRequest,
  reply: FastifyReply,
  reason: 'expired' | 'click_limit' | 'deactivated',
): FastifyReply {
  if (prefersHtml(request.headers.accept)) {
    return reply.status(410).type('text/html; charset=utf-8').send(gonePage(reason));
  }
  return reply.status(410).send({ error: 'gone', reason });
}

function elapsedMs(startedAt: bigint): number {
  return Number(process.hrtime.bigint() - startedAt) / 1_000_000;
}
