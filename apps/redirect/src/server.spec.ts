import type { CachedLink, CacheStats } from '@shortly/cache';
import type { FastifyInstance } from 'fastify';
import { buildServer } from './server';

const activeLink: CachedLink = {
  id: '019fc3db-0152-7fce-9314-0685781e082c',
  longUrl: 'https://example.com/destination',
  isActive: true,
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

type ResolveMock = jest.Mock<Promise<CachedLink | null>, [string]>;

/** Typed factory so the mocks are not `Mock<any, any>` at every call site. */
const resolves = (value: CachedLink | null): ResolveMock =>
  jest.fn<Promise<CachedLink | null>, [string]>().mockResolvedValue(value);

function serverWith(resolve: ResolveMock): FastifyInstance {
  return buildServer({
    resolve,
    ping: () => Promise.resolve(),
    stats: () => ({ cache: emptyStats(), hitRatio: 0, bloomActive: false }),
  });
}

describe('redirect server', () => {
  let server: FastifyInstance;

  afterEach(async () => {
    await server?.close();
  });

  it('redirects an active link with 302 and a no-store cache directive', async () => {
    server = serverWith(resolves(activeLink));

    const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('https://example.com/destination');
    expect(response.headers['cache-control']).toBe('private, no-store');
  });

  it('never answers a redirect with 301', async () => {
    // Guards the single most consequential decision on this path: a 301 is cached by
    // the browser indefinitely, so the second click never reaches us and is never
    // counted. This test exists to make that regression loud.
    server = serverWith(resolves(activeLink));

    const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

    expect(response.statusCode).not.toBe(301);
  });

  it('returns 410 for a deactivated link rather than 404', async () => {
    server = serverWith(resolves({ ...activeLink, isActive: false }));

    const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

    expect(response.statusCode).toBe(410);
  });

  it('returns 404 for an unknown code', async () => {
    server = serverWith(resolves(null));

    const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

    expect(response.statusCode).toBe(404);
  });

  it('rejects malformed codes without consulting the cache at all', async () => {
    const resolve = resolves(null);
    server = serverWith(resolve);

    const malformed = [
      '/.env',
      '/has.dot',
      '/has%20space',
      `/${'a'.repeat(40)}`, // longer than any alias may be
      '/wp-admin/setup-config.php', // multi-segment
      '/%2e%2e%2f%2e%2e%2fetc%2fpasswd',
    ];

    for (const path of malformed) {
      const response = await server.inject({ method: 'GET', url: path });
      expect(response.statusCode).toBe(404);
    }

    expect(resolve).not.toHaveBeenCalled();
  });

  it('does still consult the cache for a well-formed code that does not exist', async () => {
    // `wp-admin` is a legal custom-alias shape, so the in-process regex cannot reject it.
    // Closing that hole is what the Bloom filter and negative cache are for.
    const resolve = resolves(null);
    server = serverWith(resolve);

    const response = await server.inject({ method: 'GET', url: '/wp-admin' });

    expect(response.statusCode).toBe(404);
    expect(resolve).toHaveBeenCalledWith('wp-admin');
  });

  it('serves health probes without shadowing the code route', async () => {
    const resolve = resolves(null);
    server = serverWith(resolve);

    const live = await server.inject({ method: 'GET', url: '/health/live' });
    expect(live.statusCode).toBe(200);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('exposes cache counters for the benchmark to read', async () => {
    server = serverWith(resolves(activeLink));

    const response = await server.inject({ method: 'GET', url: '/internal/cache-stats' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ hitRatio: 0, bloomActive: false });
  });
});
