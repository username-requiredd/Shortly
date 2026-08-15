import type { CachedLink, CacheStats, ResolveResult, ResolveSource } from '@shortly/cache';
import { LocalRateLimiter } from '@shortly/cache';
import {
  SampledLogger,
  createHotPathMetrics,
  createRegistry,
  type HotPathMetrics,
  type Registry,
} from '@shortly/observability';
import type { FastifyInstance } from 'fastify';
import { issuePasswordToken, passwordCookieName } from './password-gate';
import { buildServer } from './server';
import type { RedirectDeps } from './server';

const SECRET = 'test-secret-that-is-at-least-32-characters-long';

const activeLink: CachedLink = {
  id: '019fc3db-0152-7fce-9314-0685781e082c',
  longUrl: 'https://example.com/destination',
  isActive: true,
  expiresAt: null,
  maxClicks: null,
  hasPassword: false,
};

const emptyStats = (): CacheStats => ({
  resolves: 0,
  l1Hits: 0,
  l1Negatives: 0,
  l2Hits: 0,
  l2Negatives: 0,
  l2Stale: 0,
  bloomRejects: 0,
  dbQueries: 0,
  dbHits: 0,
  dbMisses: 0,
  revalidations: 0,
  redisErrors: 0,
});

type ResolveMock = jest.Mock<Promise<ResolveResult>, [string]>;

const resolves = (value: CachedLink | null, source: ResolveSource = 'l1'): ResolveMock =>
  jest.fn<Promise<ResolveResult>, [string]>().mockResolvedValue({ link: value, source });

let registry: Registry;
let metrics: HotPathMetrics;

function build(overrides: Partial<RedirectDeps> = {}): FastifyInstance {
  // A fresh registry per server, so one test's counters cannot be read by the next.
  registry = createRegistry({ service: 'redirect-test', defaultMetrics: false });
  metrics = createHotPathMetrics(registry);

  return buildServer({
    resolve: resolves(activeLink),
    consumeClick: jest.fn<Promise<boolean>, [string, number]>().mockResolvedValue(true),
    verifyPassword: jest.fn<Promise<boolean>, [string, string]>().mockResolvedValue(false),
    emitClick: jest.fn(),
    ping: () => Promise.resolve(),
    stats: () => ({ cache: emptyStats(), hitRatio: 0, bloomActive: false }),
    rateLimiter: new LocalRateLimiter(),
    metrics,
    registry,
    logger: new SampledLogger({ sampleEvery: 1_000_000, write: () => undefined }),
    passwordSecret: SECRET,
    passwordTtlSeconds: 3_600,
    ...overrides,
  });
}

/** Sum of the histogram's observations for one label pair. */
async function observed(outcome: string, source: string): Promise<number> {
  const metric = await metrics.duration.get();
  return (
    metric.values.find(
      (value) =>
        value.metricName === 'shortly_redirect_duration_seconds_count' &&
        value.labels.outcome === outcome &&
        value.labels.source === source,
    )?.value ?? 0
  );
}

describe('redirect server', () => {
  let server: FastifyInstance;

  afterEach(async () => {
    await server?.close();
  });

  describe('the redirect itself', () => {
    it('redirects an active link with 302 and a no-store cache directive', async () => {
      server = build();

      const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe('https://example.com/destination');
      expect(response.headers['cache-control']).toBe('private, no-store');
    });

    it('never answers a redirect with 301', async () => {
      // Guards the single most consequential decision on this path: a 301 is cached by
      // the browser indefinitely, so the second click never reaches us and is never
      // counted. This test exists to make that regression loud.
      server = build();

      const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(response.statusCode).not.toBe(301);
    });

    it('returns 404 for an unknown code', async () => {
      server = build({ resolve: resolves(null) });

      const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(response.statusCode).toBe(404);
    });

    it('rejects malformed codes without consulting the cache at all', async () => {
      const resolve = resolves(null);
      server = build({ resolve });

      const malformed = [
        '/.env',
        '/has.dot',
        '/has%20space',
        `/${'a'.repeat(40)}`,
        '/wp-admin/setup-config.php',
        '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
      ];

      for (const path of malformed) {
        const response = await server.inject({ method: 'GET', url: path });
        expect(response.statusCode).toBe(404);
      }

      expect(resolve).not.toHaveBeenCalled();
    });
  });

  describe('click events', () => {
    it('emits exactly one event per successful redirect, with the request context', async () => {
      const emitClick = jest.fn();
      server = build({ emitClick });

      await server.inject({
        method: 'GET',
        url: '/JTcwrPw',
        headers: {
          'user-agent': 'Mozilla/5.0 (Macintosh)',
          referer: 'https://news.example.com/story',
          'accept-language': 'en-GB,en;q=0.9',
        },
      });

      expect(emitClick).toHaveBeenCalledTimes(1);
      expect(emitClick).toHaveBeenCalledWith(
        expect.objectContaining({
          linkId: activeLink.id,
          shortCode: 'JTcwrPw',
          userAgent: 'Mozilla/5.0 (Macintosh)',
          referrer: 'https://news.example.com/story',
          acceptLanguage: 'en-GB,en;q=0.9',
        }),
      );
    });

    it.each([
      ['a 404', null, {}],
      ['a deactivated link', { ...activeLink, isActive: false }, {}],
      ['an expired link', { ...activeLink, expiresAt: 1_000 }, { now: () => 2_000 }],
    ])('emits nothing for %s', async (_label, link, extra) => {
      // A click that did not result in a redirect is not a click. Counting them would
      // inflate every number in the analytics.
      const emitClick = jest.fn();
      server = build({ emitClick, resolve: resolves(link), ...extra });

      await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(emitClick).not.toHaveBeenCalled();
    });

    it('emits nothing when the click limit refuses the request', async () => {
      const emitClick = jest.fn();
      server = build({
        emitClick,
        resolve: resolves({ ...activeLink, maxClicks: 1 }),
        consumeClick: jest.fn<Promise<boolean>, [string, number]>().mockResolvedValue(false),
      });

      await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(emitClick).not.toHaveBeenCalled();
    });
  });

  describe('expiry, all three mechanisms, all from the cached payload', () => {
    it('410s a deactivated link rather than 404', async () => {
      server = build({ resolve: resolves({ ...activeLink, isActive: false }) });

      const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(response.statusCode).toBe(410);
      expect(response.json()).toMatchObject({ reason: 'deactivated' });
    });

    it('410s a time-expired link', async () => {
      server = build({
        resolve: resolves({ ...activeLink, expiresAt: 1_000 }),
        now: () => 2_000,
      });

      const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(response.statusCode).toBe(410);
      expect(response.json()).toMatchObject({ reason: 'expired' });
    });

    it('still serves a link whose expiry has not arrived', async () => {
      server = build({
        resolve: resolves({ ...activeLink, expiresAt: 5_000 }),
        now: () => 4_999,
      });

      expect((await server.inject({ method: 'GET', url: '/JTcwrPw' })).statusCode).toBe(302);
    });

    it('expires exactly at the boundary, not after it', async () => {
      server = build({
        resolve: resolves({ ...activeLink, expiresAt: 5_000 }),
        now: () => 5_000,
      });

      expect((await server.inject({ method: 'GET', url: '/JTcwrPw' })).statusCode).toBe(410);
    });

    it('410s once the click limit is spent', async () => {
      const consumeClick = jest.fn<Promise<boolean>, [string, number]>().mockResolvedValue(false);
      server = build({ resolve: resolves({ ...activeLink, maxClicks: 5 }), consumeClick });

      const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(response.statusCode).toBe(410);
      expect(response.json()).toMatchObject({ reason: 'click_limit' });
      expect(consumeClick).toHaveBeenCalledWith(activeLink.id, 5);
    });

    it('never touches the click counter for links without a limit', async () => {
      // The overwhelming majority of links. They must not pay for a Redis round trip
      // that exists for a feature they do not use.
      const consumeClick = jest.fn<Promise<boolean>, [string, number]>().mockResolvedValue(true);
      server = build({ consumeClick });

      await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(consumeClick).not.toHaveBeenCalled();
    });
  });

  describe('password protection', () => {
    const locked: CachedLink = { ...activeLink, hasPassword: true };

    it('sends an unauthenticated visitor to the interstitial', async () => {
      server = build({ resolve: resolves(locked) });

      const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe('/p/JTcwrPw');
    });

    it('lets a visitor with a valid token straight through', async () => {
      server = build({ resolve: resolves(locked) });
      const token = issuePasswordToken('JTcwrPw', SECRET, 3_600);

      const response = await server.inject({
        method: 'GET',
        url: '/JTcwrPw',
        headers: { cookie: `${passwordCookieName('JTcwrPw')}=${encodeURIComponent(token)}` },
      });

      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe('https://example.com/destination');
    });

    it('rejects a token minted for a different link', async () => {
      // Unlocking one protected link must not unlock the rest.
      server = build({ resolve: resolves(locked) });
      const token = issuePasswordToken('OTHERaa', SECRET, 3_600);

      const response = await server.inject({
        method: 'GET',
        url: '/JTcwrPw',
        headers: { cookie: `${passwordCookieName('JTcwrPw')}=${encodeURIComponent(token)}` },
      });

      expect(response.headers.location).toBe('/p/JTcwrPw');
    });

    it('rejects a forged token', async () => {
      server = build({ resolve: resolves(locked) });
      const forged = issuePasswordToken(
        'JTcwrPw',
        'a-different-secret-of-sufficient-length!!',
        3_600,
      );

      const response = await server.inject({
        method: 'GET',
        url: '/JTcwrPw',
        headers: { cookie: `${passwordCookieName('JTcwrPw')}=${encodeURIComponent(forged)}` },
      });

      expect(response.headers.location).toBe('/p/JTcwrPw');
    });

    it('serves the interstitial form', async () => {
      server = build({ resolve: resolves(locked) });

      const response = await server.inject({ method: 'GET', url: '/p/JTcwrPw' });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/html');
      expect(response.body).toContain('type="password"');
    });

    it('sets a cookie and redirects on the correct password', async () => {
      const verifyPassword = jest.fn<Promise<boolean>, [string, string]>().mockResolvedValue(true);
      server = build({ resolve: resolves(locked), verifyPassword });

      const response = await server.inject({
        method: 'POST',
        url: '/p/JTcwrPw',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'password=hunter2',
      });

      expect(response.statusCode).toBe(302);
      expect(response.headers.location).toBe('/JTcwrPw');
      expect(response.headers['set-cookie']).toContain('HttpOnly');
      expect(verifyPassword).toHaveBeenCalledWith('JTcwrPw', 'hunter2');
    });

    it('401s on a wrong password without setting a cookie', async () => {
      server = build({ resolve: resolves(locked) });

      const response = await server.inject({
        method: 'POST',
        url: '/p/JTcwrPw',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        payload: 'password=wrong',
      });

      expect(response.statusCode).toBe(401);
      expect(response.headers['set-cookie']).toBeUndefined();
    });

    it('rate limits password guessing', async () => {
      server = build({ resolve: resolves(locked) });

      const attempt = () =>
        server.inject({
          method: 'POST',
          url: '/p/JTcwrPw',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          payload: 'password=guess',
        });

      for (let i = 0; i < 10; i += 1) {
        expect((await attempt()).statusCode).toBe(401);
      }

      // The eleventh is refused outright rather than costing another argon2 verification.
      const blocked = await attempt();
      expect(blocked.statusCode).toBe(429);
      expect(blocked.headers['retry-after']).toBeDefined();
    });
  });

  describe('rate limiting the redirect path', () => {
    it('429s past the per-IP ceiling and advertises the limit', async () => {
      server = build({ redirectPolicy: { limit: 3, windowSeconds: 60 } });

      for (let i = 0; i < 3; i += 1) {
        expect((await server.inject({ method: 'GET', url: '/JTcwrPw' })).statusCode).toBe(302);
      }

      const blocked = await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(blocked.statusCode).toBe(429);
      expect(blocked.headers['ratelimit-limit']).toBe('3');
      expect(blocked.headers['ratelimit-remaining']).toBe('0');
      expect(blocked.headers['retry-after']).toBeDefined();
    });

    it('omits rate-limit headers on a successful redirect, deliberately', async () => {
      // The API attaches RateLimit-* to every response so a client can see its remaining
      // quota without hitting the limit. The redirect path does not: three extra headers
      // on every 302 is ~60 bytes per request, and at five thousand requests a second
      // that is bandwidth spent telling browsers about a quota no browser will ever
      // approach. They appear on refusals, where they are actionable.
      server = build({ redirectPolicy: { limit: 10, windowSeconds: 60 } });

      const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(response.statusCode).toBe(302);
      expect(response.headers['ratelimit-limit']).toBeUndefined();
    });
  });

  describe('content negotiation', () => {
    it('serves a branded page to browsers and JSON to everyone else', async () => {
      server = build({ resolve: resolves({ ...activeLink, isActive: false }) });

      const browser = await server.inject({
        method: 'GET',
        url: '/JTcwrPw',
        headers: { accept: 'text/html,application/xhtml+xml' },
      });
      expect(browser.statusCode).toBe(410);
      expect(browser.headers['content-type']).toContain('text/html');
      expect(browser.body).toContain('no longer available');

      const client = await server.inject({ method: 'GET', url: '/JTcwrPw' });
      expect(client.headers['content-type']).toContain('application/json');
    });
  });

  describe('metrics', () => {
    it('labels the latency histogram with the outcome and the layer that answered', async () => {
      server = build({ resolve: resolves(activeLink, 'l2_stale') });

      await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(await observed('redirect', 'l2_stale')).toBe(1);
      expect(await observed('redirect', 'l1')).toBe(0);
    });

    it.each([
      ['a 404', null, 'not_found'],
      ['a deactivated link', { ...activeLink, isActive: false }, 'gone'],
      ['a protected link', { ...activeLink, hasPassword: true }, 'password_required'],
    ])('records %s under its own outcome', async (_label, link, outcome) => {
      server = build({ resolve: resolves(link, 'db') });

      await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(await observed(outcome, 'db')).toBe(1);
    });

    it('records a rate-limited request without a cache source, because there was none', async () => {
      server = build({ redirectPolicy: { limit: 1, windowSeconds: 60 } });

      await server.inject({ method: 'GET', url: '/JTcwrPw' });
      await server.inject({ method: 'GET', url: '/JTcwrPw' });

      expect(await observed('rate_limited', 'none')).toBe(1);
      const limited = await metrics.rateLimited.get();
      expect(limited.values.find((v) => v.labels.scope === 'redirect')?.value).toBe(1);
    });

    it('does not measure its own scrape or the health probes', async () => {
      // Otherwise every dashboard is dominated by Prometheus and the container runtime,
      // and the redirect p99 quietly becomes the p99 of "mostly /health/live".
      server = build();

      await server.inject({ method: 'GET', url: '/health/live' });
      await server.inject({ method: 'GET', url: '/metrics' });
      await server.inject({ method: 'GET', url: '/internal/cache-stats' });

      const metric = await metrics.duration.get();
      expect(metric.values).toHaveLength(0);
    });

    it('exposes the exposition on /metrics', async () => {
      server = build();
      await server.inject({ method: 'GET', url: '/JTcwrPw' });

      const response = await server.inject({ method: 'GET', url: '/metrics' });

      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toContain('text/plain');
      expect(response.body).toContain('shortly_redirect_duration_seconds_bucket');
      // D2: every metric this project defines carries the project's own prefix.
      expect(response.body).not.toMatch(/^snip_/m);
    });

    it('refreshes bridged counters before rendering, not after', async () => {
      // The bug this prevents is a dashboard that is always exactly one scrape stale, which
      // looks like nothing at all until you are watching a graph during an incident.
      let refreshed = 0;
      server = build({
        refreshBridged: () => {
          refreshed += 1;
          metrics.cacheHitRatio.set(0.987);
        },
      });

      const response = await server.inject({ method: 'GET', url: '/metrics' });

      expect(refreshed).toBe(1);
      expect(response.body).toContain('shortly_cache_hit_ratio{service="redirect-test"} 0.987');
    });
  });

  describe('sampled logging', () => {
    it('writes one line per sample interval and counts the rest', async () => {
      const lines: string[] = [];
      const logger = new SampledLogger({ sampleEvery: 3, write: (line) => lines.push(line) });
      server = build({ logger, redirectPolicy: { limit: 100, windowSeconds: 60 } });

      for (let i = 0; i < 9; i += 1) {
        await server.inject({ method: 'GET', url: '/JTcwrPw' });
      }

      expect(lines).toHaveLength(3);
      expect(lines[0]).toContain('code=JTcwrPw');
      expect(lines[0]).toContain('status=302');
      expect(lines[0]).toContain('outcome=redirect');
      expect(logger.stats.suppressed).toBe(6);
    });

    it('does not log the scrape endpoint', async () => {
      const lines: string[] = [];
      server = build({
        logger: new SampledLogger({ sampleEvery: 1, write: (l) => lines.push(l) }),
      });

      await server.inject({ method: 'GET', url: '/metrics' });

      expect(lines).toEqual([]);
    });
  });

  it('serves health probes without shadowing the code route', async () => {
    const resolve = resolves(null);
    server = build({ resolve });

    const live = await server.inject({ method: 'GET', url: '/health/live' });
    expect(live.statusCode).toBe(200);
    expect(resolve).not.toHaveBeenCalled();
  });
});
