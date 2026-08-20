import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from './index';
import { EDGE_ENVELOPE_VERSION, kvKey, type EdgeLink } from './payload';

const LINK_ID = '019fc3db-0152-7fce-9314-0685781e082c';
const DESTINATION = 'https://example.com/destination';

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

let calls: RecordedCall[] = [];
let respond: (request: Request) => Response;

/**
 * Outbound `fetch` is stubbed rather than intercepted through the pool.
 *
 * `@cloudflare/vitest-pool-workers` used to export a `fetchMock` undici MockAgent from
 * `cloudflare:test`; it is gone as of 0.22 with nothing in the shipped types replacing it.
 * Stubbing the global is not a workaround for that so much as the more honest tool for what
 * these assertions are about — which URL, which method, which headers, which body — none of
 * which is a claim about undici. The tests still execute inside workerd, which is the part
 * that matters.
 */
beforeEach(() => {
  calls = [];
  respond = () => new Response('served by origin', { status: 200 });

  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const body = request.method === 'POST' ? await request.clone().text() : null;

    calls.push({
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers),
      body,
    });

    return respond(request);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Everything posted to the origin's click endpoint. */
const clickReports = (): RecordedCall[] =>
  calls.filter((call) => call.url.endsWith('/internal/clicks'));

/** Everything proxied through to the origin as a redirect request. */
const proxied = (): RecordedCall[] =>
  calls.filter((call) => !call.url.endsWith('/internal/clicks'));

/** The single reported click event, parsed. */
function reportedEvent(): Record<string, unknown> {
  const report = clickReports()[0];
  expect(report, 'expected exactly one click report').toBeDefined();
  const parsed = JSON.parse(report?.body ?? '{}') as { events: Record<string, unknown>[] };
  return parsed.events[0] ?? {};
}

async function publish(code: string, overrides: Partial<EdgeLink> = {}): Promise<void> {
  await env.LINKS.put(
    kvKey(code),
    JSON.stringify({
      v: EDGE_ENVELOPE_VERSION,
      publishedAt: Date.now(),
      link: {
        id: LINK_ID,
        longUrl: DESTINATION,
        isActive: true,
        expiresAt: null,
        maxClicks: null,
        hasPassword: false,
        ...overrides,
      },
    }),
  );
}

async function call(
  path: string,
  init: RequestInit = {},
  overrides: Partial<typeof env> = {},
): Promise<Response> {
  const request = new Request(`http://edge.test${path}`, init);
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, { ...env, ...overrides }, ctx);
  // Waits for everything handed to waitUntil — the click report — so assertions about it
  // are not racing the end of the test.
  await waitOnExecutionContext(ctx);
  return response;
}

describe('the redirect the edge answers itself', () => {
  it('302s a plain active link straight from KV', async () => {
    await publish('JTcwrPw');

    const response = await call('/JTcwrPw');

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(DESTINATION);
    expect(response.headers.get('x-shortly-edge')).toBe('edge');
    expect(proxied()).toHaveLength(0);
  });

  it('sets the same cache and referrer headers the origin sets', async () => {
    // Parity that matters: 302 rather than 301 so the second click still reaches us
    // (ADR 0004), no-store so nothing caches the destination, and unsafe-url so the
    // destination still receives a referrer. A divergence here is a silent analytics bug
    // rather than a visible failure.
    await publish('JTcwrPw');

    const response = await call('/JTcwrPw');

    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('referrer-policy')).toBe('unsafe-url');
  });

  it('answers a HEAD the same way it answers a GET', async () => {
    await publish('JTcwrPw');

    const response = await call('/JTcwrPw', { method: 'HEAD' });

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(DESTINATION);
  });
});

describe('what the edge refuses to answer', () => {
  it('404s a path that cannot be a short code, without touching KV or origin', async () => {
    const response = await call('/wp-admin.php');

    expect(response.status).toBe(404);
    expect(response.headers.get('x-shortly-edge')).toBe('edge:not_a_code');
    expect(await response.json()).toEqual({ error: 'not_found' });
    // The point of doing the shape check here at all: a scanner never reaches origin.
    expect(calls).toHaveLength(0);
  });

  it('proxies a KV miss to origin rather than 404ing it', async () => {
    // KV is a cache, not the source of truth. This is the single most important behaviour
    // in the service: a cold or evicted KV must produce slower redirects, never wrong ones.
    const response = await call('/neverpub');

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('served by origin');
    expect(response.headers.get('x-shortly-edge')).toBe('origin:kv_miss');
    expect(proxied()[0]?.url).toBe('http://origin.test/neverpub');
  });

  it('proxies a payload it cannot parse rather than guessing at it', async () => {
    await env.LINKS.put(kvKey('JTcwrPw'), JSON.stringify({ v: 99, link: {} }));

    const response = await call('/JTcwrPw');

    expect(response.headers.get('x-shortly-edge')).toBe('origin:kv_unreadable');
  });

  it.each([
    ['a deactivated link', { isActive: false }, 'origin:inactive'],
    ['an expired link', { expiresAt: 1_000 }, 'origin:expired'],
    ['a password-protected link', { hasPassword: true }, 'origin:password'],
    ['a click-limited link', { maxClicks: 100 }, 'origin:click_limit'],
  ])('proxies %s and says why', async (_label, overrides, expected) => {
    await publish('JTcwrPw', overrides);

    const response = await call('/JTcwrPw');

    expect(response.headers.get('x-shortly-edge')).toBe(expected);
    expect(proxied()).toHaveLength(1);
  });

  it('proxies a POST, which belongs to the password form', async () => {
    const response = await call('/p/JTcwrPw', { method: 'POST' });

    expect(response.headers.get('x-shortly-edge')).toBe('origin:method');
    expect(proxied()[0]?.method).toBe('POST');
  });

  it('proxies a multi-segment path without treating it as a code', async () => {
    const response = await call('/p/JTcwrPw');

    expect(response.headers.get('x-shortly-edge')).toBe('origin:not_a_redirect');
    expect(proxied()[0]?.url).toBe('http://origin.test/p/JTcwrPw');
  });

  it('proxies the root path', async () => {
    const response = await call('/');

    expect(response.headers.get('x-shortly-edge')).toBe('origin:not_a_redirect');
  });

  it('preserves the query string when proxying', async () => {
    await call('/neverpub?utm_source=x');

    expect(proxied()[0]?.url).toBe('http://origin.test/neverpub?utm_source=x');
  });

  it('passes the origin status and body through unchanged', async () => {
    // The proxy must not turn origin's 410 into something else on the way past.
    respond = () => new Response('<html>gone</html>', { status: 410 });

    const response = await call('/neverpub');

    expect(response.status).toBe(410);
    expect(await response.text()).toBe('<html>gone</html>');
  });
});

describe('click reporting', () => {
  it('posts one fully-formed event to the origin, with the bearer token', async () => {
    await publish('JTcwrPw');

    await call('/JTcwrPw', {
      headers: {
        'user-agent': 'Mozilla/5.0 (Macintosh)',
        referer: 'https://news.example.com/story',
        'accept-language': 'en-GB,en;q=0.9',
        'cf-connecting-ip': '203.0.113.9',
      },
    });

    const report = clickReports()[0];
    expect(report?.url).toBe('http://origin.test/internal/clicks');
    expect(report?.method).toBe('POST');
    expect(report?.headers['authorization']).toBe(
      'Bearer test-click-ingest-token-at-least-32-chars',
    );

    expect(reportedEvent()).toMatchObject({
      schemaVersion: 1,
      linkId: LINK_ID,
      shortCode: 'JTcwrPw',
      ip: '203.0.113.9',
      userAgent: 'Mozilla/5.0 (Macintosh)',
      referrer: 'https://news.example.com/story',
      acceptLanguage: 'en-GB,en;q=0.9',
    });
  });

  it('mints a 26-character ULID, because the origin validates the length', async () => {
    await publish('JTcwrPw');

    await call('/JTcwrPw');

    expect(String(reportedEvent()['eventId'])).toHaveLength(26);
  });

  it('mints a different id for every click', async () => {
    // eventId is the pipeline's idempotency key. Two clicks sharing one would be
    // deduplicated down to a single click by the ingest consumer.
    await publish('JTcwrPw');

    await call('/JTcwrPw');
    const first = reportedEvent()['eventId'];
    calls = [];
    await call('/JTcwrPw');

    expect(reportedEvent()['eventId']).not.toBe(first);
  });

  it('stamps occurredAt as an ISO timestamp from the edge clock', async () => {
    await publish('JTcwrPw');

    await call('/JTcwrPw');

    const occurredAt = String(reportedEvent()['occurredAt']);
    expect(occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.now() - Date.parse(occurredAt)).toBeLessThan(10_000);
  });

  it('reports nulls rather than omitting headers the visitor did not send', async () => {
    // The origin's schema is `.strict()` with nullable fields, so a missing key is a 400
    // and a null is fine. Getting this backwards would mean every click from a client with
    // no Referer header is silently rejected at the origin.
    await publish('JTcwrPw');

    await call('/JTcwrPw');

    expect(reportedEvent()).toMatchObject({
      ip: null,
      userAgent: null,
      referrer: null,
      acceptLanguage: null,
    });
  });

  it('does not report a click for a redirect it did not serve', async () => {
    // If the proxy path reported a click, the origin would count it twice — once from the
    // edge and once from its own emitClick on the very same request.
    await publish('JTcwrPw', { hasPassword: true });

    await call('/JTcwrPw');

    expect(clickReports()).toHaveLength(0);
  });

  it('reports nothing for a KV miss, which the origin will count itself', async () => {
    await call('/neverpub');

    expect(clickReports()).toHaveLength(0);
  });

  it('reports nothing when reporting is switched off', async () => {
    await publish('JTcwrPw');

    const response = await call('/JTcwrPw', {}, { EDGE_CLICKS_ENABLED: 'false' });

    expect(response.status).toBe(302);
    expect(clickReports()).toHaveLength(0);
  });

  it('still redirects when the origin refuses the click report', async () => {
    // The visitor's link must work even when analytics is down. Otherwise an ingest
    // outage becomes an outage of the product.
    await publish('JTcwrPw');
    respond = () => new Response('ingest is having a bad day', { status: 500 });

    const response = await call('/JTcwrPw');

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(DESTINATION);
  });

  it('still redirects when the click report throws outright', async () => {
    await publish('JTcwrPw');
    respond = () => {
      throw new Error('connection refused');
    };

    const response = await call('/JTcwrPw');

    expect(response.status).toBe(302);
  });
});
