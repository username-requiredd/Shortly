import type {
  CacheStats,
  LocalRateLimiter,
  RateLimitRule,
  ResolveResult,
  ResolveSource,
} from '@shortly/cache';
import { RATE_LIMIT_POLICIES, rateLimitHeaders } from '@shortly/cache';
import { isLookupCodeShape } from '@shortly/core';
import type { RawClickEvent } from '@shortly/events';
import { rawClickEventSchema } from '@shortly/events';
import type {
  HotPathMetrics,
  RedirectOutcome,
  RedirectSource,
  Registry,
  SampledLogger,
} from '@shortly/observability';
import { trace } from '@shortly/observability';
import { timingSafeEqual } from 'node:crypto';
import type { SecureContext } from 'node:tls';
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

/**
 * Most click events a single edge report may carry.
 *
 * The ring buffer holds 50,000 events and discards the oldest when full, so an unbounded
 * batch is a way to evict every real click in the buffer with one request. The edge posts
 * batches of one (see apps/edge/src/click.ts on why it does not buffer), so this is
 * headroom for a future batching edge rather than a limit anything currently approaches.
 */
const MAX_CLICKS_PER_REPORT = 500;

/** 256 KB. MAX_CLICKS_PER_REPORT events at ~3.5 KB each, which is far above a real one. */
const CLICK_REPORT_BODY_LIMIT = 256 * 1024;

/** Everything the pipeline needs from the request, captured at redirect time. */
export interface ClickContext {
  linkId: string;
  shortCode: string;
  ip: string | null;
  userAgent: string | null;
  referrer: string | null;
  acceptLanguage: string | null;
}

/**
 * What the response was, and which layer produced the answer. Written by the handler,
 * read by the onResponse hook — see the note on that hook for why the measurement does
 * not happen inline.
 */
interface RequestObservation {
  startedAt: bigint;
  outcome: RedirectOutcome;
  source: RedirectSource;
}

declare module 'fastify' {
  interface FastifyRequest {
    observation: RequestObservation | null;
  }
}

/** Collapses the cache's eight-way answer onto the metric label's six-way one. */
function toMetricSource(source: ResolveSource): RedirectSource {
  switch (source) {
    case 'l1':
    case 'l1_negative':
      return 'l1';
    case 'l2':
    case 'l2_negative':
      return 'l2';
    case 'l2_stale':
      return 'l2_stale';
    case 'bloom':
      return 'bloom';
    case 'db':
    case 'db_miss':
      return 'db';
  }
}

export interface RedirectDeps {
  resolve: (code: string) => Promise<ResolveResult>;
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
  /**
   * Accepts click events that happened somewhere other than this process — currently the
   * edge Worker, which serves the redirect itself and reports the click back here.
   *
   * Undefined removes `POST /internal/clicks` from the routing table entirely rather than
   * leaving it mounted and refusing every call. An endpoint that accepts writes to the
   * analytics pipeline should not exist at all in a deployment that has no edge in front
   * of it, and "404" is a better answer to a scanner than "401".
   */
  acceptClicks?: {
    /** Shared secret with the edge. Compared in constant time. */
    token: string;
    /** Hands one event to the same producer buffer `emitClick` writes to. */
    emit: (event: RawClickEvent) => void;
  };
  /**
   * Answers an ACME HTTP-01 challenge, or null if this token is not one we published.
   *
   * The API creates the order and computes the key authorization, but it cannot serve it:
   * the CA connects to the *hostname*, and the hostname resolves here. Undefined leaves the
   * route unregistered, which is the right state for a deployment with no custom domains.
   */
  acmeChallenge?: (token: string) => Promise<string | null>;
  /** Reports what certificates this instance is holding. Undefined leaves the route off. */
  certStats?: () => unknown;
  rateLimiter: LocalRateLimiter;
  metrics: HotPathMetrics;
  /** Serves /metrics. `refreshBridged` runs first; see the route. */
  registry: Registry;
  /** Bridges cache and producer counters into the registry at scrape time. */
  refreshBridged?: () => void;
  logger: SampledLogger;
  /** See config.parseTrustProxy. Defaults to trusting nothing. */
  trustProxy?: boolean | number | string;
  passwordSecret: string;
  passwordTtlSeconds: number;
  /** Overridable so tests need not issue six thousand requests to reach the ceiling. */
  redirectPolicy?: RateLimitRule;
  /** Injectable clock so expiry can be tested without waiting. */
  now?: () => number;
}

export interface BuildOptions {
  /**
   * Passed straight to Fastify to start a TLS-terminating instance instead of a plain one.
   *
   * The routes are identical either way, which is the point: `main.ts` calls `buildServer`
   * twice with the same deps, once for `:8080` and once for `:8443`, so there is no
   * possibility of the two listeners disagreeing about what a redirect does. The
   * alternative — one server and a separate proxy — would put a second implementation of
   * the hot path in front of the measured one.
   */
  https?: HttpsOptions;
}

/**
 * The subset of `tls.SecureContextOptions` this service actually sets. `SNICallback` is the
 * one that matters: it is what picks a certificate per hostname at handshake time.
 */
export interface HttpsOptions {
  key?: string | Buffer;
  cert?: string | Buffer;
  SNICallback?: (
    servername: string,
    callback: (error: Error | null, context?: SecureContext) => void,
  ) => void;
}

export function buildServer(deps: RedirectDeps, options: BuildOptions = {}): FastifyInstance {
  const {
    resolve,
    consumeClick,
    verifyPassword,
    ping,
    stats,
    emitClick,
    acceptClicks,
    acmeChallenge,
    certStats,
    rateLimiter,
    metrics,
    registry,
    refreshBridged,
    logger,
    trustProxy = false,
    passwordSecret,
    passwordTtlSeconds,
    redirectPolicy = RATE_LIMIT_POLICIES.redirect,
    now = () => Date.now(),
  } = deps;

  // The cast is load-bearing rather than lazy: Fastify's instance type is generic over the
  // underlying server, so the https variant is FastifyInstance<https.Server> and the plain
  // one FastifyInstance<http.Server>. Every route below is identical across both, and
  // threading two generics through this file to express that would obscure it.
  const server = Fastify({
    // No framework logger at all — request logging is the SampledLogger's job, in the
    // onResponse hook. (`disableRequestLogging` used to be set alongside this; with
    // `logger: false` it was already a no-op, and Fastify 5 deprecates it.)
    logger: false,
    ...(options.https === undefined ? {} : { https: options.https }),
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

  // Fastify 5 wants a shared primitive here; the per-request object is assigned in the
  // hook below. Decorating with an object literal would hand every request the same one.
  server.decorateRequest('observation', null);

  /**
   * Routes that exist to be scraped or probed, and would otherwise dominate every metric.
   *
   * `/internal/clicks` is here for a sharper reason than the others. It is a POST, so it has
   * no outcome or source label that means anything, and every call would therefore be
   * recorded as `outcome="error", source="none"` — into the one histogram this whole project
   * is measured by. One edge-served redirect produces exactly one of these, so at the edge
   * hit rates the design is aiming for they would be the _majority_ of observations in
   * `shortly_redirect_duration_seconds`. That is not a small distortion: it would invalidate
   * every redirect latency number taken while an edge is in front of the service.
   */
  const UNMEASURED = new Set([
    '/health/live',
    '/health/ready',
    '/metrics',
    '/internal/cache-stats',
    '/internal/clicks',
    '/internal/cert-stats',
    '/.well-known/acme-challenge/:token',
  ]);

  server.addHook('onRequest', (request, _reply, done) => {
    if (!UNMEASURED.has(request.routeOptions.url ?? '')) {
      // Defaults to `error`: every path that completes normally overwrites this, so a
      // request that falls out of the handler some other way is counted as what it is
      // rather than silently attributed to the last outcome someone remembered to set.
      request.observation = {
        startedAt: process.hrtime.bigint(),
        outcome: 'error',
        source: 'none',
      };
    }
    done();
  });

  /**
   * Measurement and logging both happen here, after the response has been sent.
   *
   * That placement is the point. An observe() and a log line inline in the handler are
   * work the client waits for; in onResponse they are work that happens once the socket
   * has been written to. It also means there is exactly one place that records latency
   * rather than one per return path, and the handler has eight of those.
   */
  server.addHook('onResponse', (request, reply, done) => {
    const observation = request.observation;
    if (observation === null) {
      done();
      return;
    }

    const seconds = Number(process.hrtime.bigint() - observation.startedAt) / 1e9;
    metrics.duration.observe({ outcome: observation.outcome, source: observation.source }, seconds);

    logger.sampled(
      () =>
        `redirect code=${String(request.params && (request.params as { code?: string }).code)} ` +
        `status=${reply.statusCode} outcome=${observation.outcome} ` +
        `source=${observation.source} ms=${(seconds * 1_000).toFixed(3)}`,
    );

    done();
  });

  server.get('/metrics', async (_request, reply) => {
    // Bridged counters are refreshed here rather than through prom-client's per-metric
    // collect() hooks, which run in registration order and would let one metric publish a
    // value the refresh has not reached yet.
    refreshBridged?.();
    return reply.type(registry.contentType).send(await registry.metrics());
  });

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

  if (certStats !== undefined) {
    server.get('/internal/cert-stats', () => certStats());
  }

  if (acmeChallenge !== undefined) {
    /**
     * The ACME HTTP-01 challenge response.
     *
     * Deliberately plain: no rate limiting, no shape validation beyond the token being a
     * path segment, and served over HTTP rather than HTTPS. All three are required by
     * RFC 8555 §8.3 — this endpoint exists to be fetched by a CA that has no credentials,
     * over a connection that cannot be TLS because the certificate it is validating does
     * not exist yet.
     *
     * The response is the key authorization and nothing else: no trailing newline, and
     * `text/plain` per the RFC. A JSON wrapper or a pretty error page here fails validation
     * in a way whose error message names the domain rather than the payload.
     */
    server.get<{ Params: { token: string } }>(
      '/.well-known/acme-challenge/:token',
      async (request, reply) => {
        const keyAuthorization = await acmeChallenge(request.params.token);

        if (keyAuthorization === null) {
          return reply.status(404).type('text/plain; charset=utf-8').send('not found');
        }

        return reply.type('text/plain; charset=utf-8').send(keyAuthorization);
      },
    );
  }

  if (acceptClicks !== undefined) {
    /**
     * Clicks for redirects this process did not serve.
     *
     * When the edge answers a redirect, the click still has to reach the same Kafka topic
     * the in-process path writes to, or analytics quietly lose exactly the traffic the edge
     * is best at serving. This is that door, and it is the one place in the service where
     * an outside caller can write to the analytics pipeline — hence the bearer token, the
     * batch cap, and the body limit.
     *
     * Events arrive fully formed: the edge mints the ULID and stamps `occurredAt` from its
     * own clock, because that is where and when the click happened. Re-minting either here
     * would break the idempotency key the ingest consumer deduplicates on.
     */
    server.post<{ Body: unknown }>(
      '/internal/clicks',
      { bodyLimit: CLICK_REPORT_BODY_LIMIT },
      async (request, reply) => {
        if (!authorised(request.headers.authorization, acceptClicks.token)) {
          return reply.status(401).send({ error: 'unauthorized' });
        }

        const body = request.body;
        const events =
          typeof body === 'object' && body !== null
            ? (body as { events?: unknown }).events
            : undefined;

        if (!Array.isArray(events)) {
          return reply
            .status(400)
            .send({ error: 'bad_request', detail: 'events must be an array' });
        }

        if (events.length > MAX_CLICKS_PER_REPORT) {
          return reply.status(413).send({ error: 'too_many_events', limit: MAX_CLICKS_PER_REPORT });
        }

        // Validated against the same zod schema the producer's own events satisfy, and
        // all-or-nothing. A partially accepted batch would leave the edge with no way to
        // tell what to retry, and `strict()` on the schema means an unrecognised field is
        // a rejection rather than a silent drop — which is the point of versioning the
        // event at all.
        const parsed: RawClickEvent[] = [];
        for (const candidate of events) {
          const result = rawClickEventSchema.safeParse(candidate);
          if (!result.success) {
            return reply.status(400).send({
              error: 'bad_request',
              detail: result.error.issues[0]?.message ?? 'invalid click event',
            });
          }
          parsed.push(result.data);
        }

        for (const event of parsed) {
          acceptClicks.emit(event);
        }

        // 202, not 200: the events are buffered, not durably written. Claiming otherwise
        // would be a lie about a pipeline whose whole design is asynchronous.
        return reply.status(202).send({ accepted: parsed.length });
      },
    );
  }

  server.get<{ Params: { code: string } }>('/p/:code', async (request, reply) => {
    const { code } = request.params;
    if (!isLookupCodeShape(code)) {
      return notFound(request, reply);
    }

    const { link, source } = await resolve(code);
    record(request, 'password_required', toMetricSource(source));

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
        metrics.rateLimited.inc({ scope: 'password' });
        record(request, 'rate_limited', 'none');
        return reply
          .status(429)
          .headers(rateLimitHeaders(attempts))
          .type('text/html; charset=utf-8')
          .send(passwordPage(code, 'Too many attempts. Please wait and try again.'));
      }

      const password = typeof request.body?.password === 'string' ? request.body.password : '';

      if (password === '' || !(await verifyPassword(code, password))) {
        record(request, 'password_required', 'none');
        return reply
          .status(401)
          .type('text/html; charset=utf-8')
          .send(passwordPage(code, 'That password is not correct.'));
      }

      record(request, 'redirect', 'none');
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
      metrics.rateLimited.inc({ scope: 'redirect' });
      record(request, 'rate_limited', 'none');
      return reply.status(429).headers(rateLimitHeaders(limit)).send({ error: 'rate_limited' });
    }

    const { link, source } = await resolve(code);
    const metricSource = toMetricSource(source);

    // On the trace rather than as a metric label: `code` is exactly the high-cardinality
    // field that must never become a time series, and exactly the field that makes a trace
    // worth opening. The active span here is the HTTP server span, so this also gives the
    // trace a name better than a bare "GET".
    const span = trace.getActiveSpan();
    if (span !== undefined) {
      span.setAttributes({
        'http.route': '/:code',
        'shortly.short_code': code,
        'shortly.cache_source': source,
      });
      span.updateName('GET /:code');
    }

    if (link === null) {
      record(request, 'not_found', metricSource);
      return notFound(request, reply);
    }

    if (!link.isActive) {
      record(request, 'gone', metricSource);
      return gone(request, reply, 'deactivated');
    }

    // Evaluated from the cached payload, not from the cache's own TTL. A link that
    // expires at noon stops working at noon regardless of how fresh its cache entry is.
    if (link.expiresAt !== null && now() >= link.expiresAt) {
      record(request, 'gone', metricSource);
      return gone(request, reply, 'expired');
    }

    if (link.hasPassword) {
      const token = readCookie(request.headers.cookie, passwordCookieName(code));

      if (token === undefined || !verifyPasswordToken(token, code, passwordSecret)) {
        record(request, 'password_required', metricSource);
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
      record(request, 'gone', metricSource);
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

    record(request, 'redirect', metricSource);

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

/** No-op when the route is one of the unmeasured ones, which is why it takes the request. */
function record(request: FastifyRequest, outcome: RedirectOutcome, source: RedirectSource): void {
  if (request.observation === null) return;
  request.observation.outcome = outcome;
  request.observation.source = source;
}

function notFound(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  // Reached both from the code route (a shape rejection, before any lookup) and from the
  // not-found handler, so it sets the outcome itself rather than trusting every caller.
  record(request, 'not_found', request.observation?.source ?? 'none');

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

/**
 * Constant-time bearer check.
 *
 * `timingSafeEqual` throws on a length mismatch, so the lengths are compared first — and
 * that comparison necessarily leaks the token's length. That is an acceptable leak and the
 * standard one; what must not leak is how many leading bytes of a guess were correct, which
 * is exactly what a plain `===` on a string would give away.
 */
function authorised(header: string | undefined, expected: string): boolean {
  if (header === undefined) return false;

  const prefix = 'Bearer ';
  if (!header.startsWith(prefix)) return false;

  const supplied = Buffer.from(header.slice(prefix.length), 'utf8');
  const token = Buffer.from(expected, 'utf8');

  if (supplied.length !== token.length) return false;
  return timingSafeEqual(supplied, token);
}
