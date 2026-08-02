import type { FastifyInstance } from 'fastify';
import type { LinkRepository, ResolvedLink } from './link-repository';
import { buildServer } from './server';

function serverWith(resolve: jest.Mock): { server: FastifyInstance; resolve: jest.Mock } {
  const links = {
    resolve,
    ping: jest.fn().mockResolvedValue(undefined),
  } as unknown as LinkRepository;
  return { server: buildServer({ links }), resolve };
}

const activeLink: ResolvedLink = {
  id: '019fc3db-0152-7fce-9314-0685781e082c',
  longUrl: 'https://example.com/destination',
  isActive: true,
};

describe('redirect server', () => {
  let server: FastifyInstance;

  afterEach(async () => {
    await server?.close();
  });

  it('redirects an active link with 302 and a no-store cache directive', async () => {
    const built = serverWith(jest.fn().mockResolvedValue(activeLink));
    server = built.server;

    const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe('https://example.com/destination');
    expect(response.headers['cache-control']).toBe('private, no-store');
  });

  it('never answers a redirect with 301', async () => {
    // Guards the single most consequential decision on this path: a 301 is cached by
    // the browser indefinitely, so the second click never reaches us and is never
    // counted. This test exists to make that regression loud.
    const built = serverWith(jest.fn().mockResolvedValue(activeLink));
    server = built.server;

    const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

    expect(response.statusCode).not.toBe(301);
  });

  it('returns 410 for a deactivated link rather than 404', async () => {
    const built = serverWith(jest.fn().mockResolvedValue({ ...activeLink, isActive: false }));
    server = built.server;

    const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

    expect(response.statusCode).toBe(410);
  });

  it('returns 404 for an unknown code', async () => {
    const built = serverWith(jest.fn().mockResolvedValue(null));
    server = built.server;

    const response = await server.inject({ method: 'GET', url: '/JTcwrPw' });

    expect(response.statusCode).toBe(404);
  });

  it('rejects malformed codes without querying the database at all', async () => {
    const resolve = jest.fn().mockResolvedValue(null);
    const built = serverWith(resolve);
    server = built.server;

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

  it('does still hit the database for a well-formed code that does not exist', async () => {
    // Worth stating plainly: `wp-admin` is a legal custom-alias shape, so the in-process
    // regex cannot reject it and a scanner walking plausible words reaches Postgres on
    // every request. That is precisely the hole the Phase 2 Bloom filter and negative
    // cache close, and this test is the marker for it.
    const resolve = jest.fn().mockResolvedValue(null);
    const built = serverWith(resolve);
    server = built.server;

    const response = await server.inject({ method: 'GET', url: '/wp-admin' });

    expect(response.statusCode).toBe(404);
    expect(resolve).toHaveBeenCalledWith('wp-admin');
  });

  it('serves health probes without shadowing the code route', async () => {
    const resolve = jest.fn().mockResolvedValue(null);
    const built = serverWith(resolve);
    server = built.server;

    const live = await server.inject({ method: 'GET', url: '/health/live' });
    expect(live.statusCode).toBe(200);
    expect(resolve).not.toHaveBeenCalled();
  });
});
