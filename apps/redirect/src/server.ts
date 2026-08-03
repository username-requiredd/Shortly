import type { CachedLink, CacheStats } from '@shortly/cache';
import { isLookupCodeShape } from '@shortly/core';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';

/**
 * The server depends on functions, not on the cache class. That keeps the hot path
 * testable without a Redis container and makes it obvious that routing knows nothing
 * about how a link is found.
 */
export interface RedirectDeps {
  resolve: (code: string) => Promise<CachedLink | null>;
  ping: () => Promise<void>;
  stats: () => { cache: CacheStats; hitRatio: number; bloomActive: boolean };
}

export function buildServer({ resolve, ping, stats }: RedirectDeps): FastifyInstance {
  const server = Fastify({
    logger: false,
    // Per-request logging at five thousand requests a second is its own outage. Phase 7
    // adds sampled structured logging; until then the redirect path writes nothing.
    disableRequestLogging: true,
    // Trust no forwarding headers by default. Phase 4 needs the client IP for geo
    // enrichment and will enable this only for a validated proxy chain — an unvalidated
    // X-Forwarded-For is attacker-controlled input.
    trustProxy: false,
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

  /**
   * Cache counters, so the hit ratio in docs/BENCHMARKS.md is read from the service
   * rather than inferred from database logs. Superseded by a real Prometheus /metrics
   * endpoint in Phase 7; this is the smallest thing that makes the Phase 2 number
   * measurable.
   */
  server.get('/internal/cache-stats', () => stats());

  server.get<{ Params: { code: string } }>('/:code', async (request, reply) => {
    const { code } = request.params;

    // In-process shape check first. A scanner walking /wp-admin, /.env and
    // /../../etc/passwd should cost one regex each, not a cache lookup each.
    if (!isLookupCodeShape(code)) {
      return reply.status(404).send({ error: 'not_found' });
    }

    const link = await resolve(code);

    if (link === null) {
      return reply.status(404).send({ error: 'not_found' });
    }

    if (!link.isActive) {
      // 410, not 404. The link existed and the requester should know the difference
      // between "never was" and "no longer is".
      return reply.status(410).send({ error: 'gone' });
    }

    // 302, never 301.
    //
    // A 301 is cached by the browser essentially forever. The user's second click never
    // reaches us, so the click is never counted and the destination can never be
    // changed. Click data is the product; giving it away to save one round trip is the
    // single most common mistake in this genre. See docs/adr/0004-302-not-301.md.
    return reply
      .status(302)
      .header('location', link.longUrl)
      .header('cache-control', 'private, no-store')
      .header('referrer-policy', 'unsafe-url')
      .send();
  });

  server.setNotFoundHandler((_request, reply) => reply.status(404).send({ error: 'not_found' }));

  return server;
}

function elapsedMs(startedAt: bigint): number {
  return Number(process.hrtime.bigint() - startedAt) / 1_000_000;
}
