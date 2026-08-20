// The subpath, not the barrel. `@shortly/core` re-exports api-key.ts, which imports
// node:crypto — harmless in a Node service, but in a Worker it demands the nodejs_compat
// flag and bundles API-key hashing into the edge for nothing. See the note in that
// package's exports map.
import { isLookupCodeShape } from '@shortly/core/code-shape';
import { buildClickEvent, reportClick, trimTrailingSlash } from './click';
import { decide } from './decide';
import { kvKey, parseEnvelope } from './payload';

/** Declared in env.d.ts, in the namespace `cloudflare:test` and `wrangler types` both use. */
export type Env = Cloudflare.Env;

/**
 * Names the decision on every response.
 *
 * A Worker has no /metrics endpoint and nothing scrapes it, so unlike every other service
 * here its behaviour is only observable through what it returns. `edge` means this response
 * was produced at the edge; `origin:<reason>` means it was proxied and says why. The
 * benchmark counts these, and it is the only way to prove a load test measured the path it
 * claims to have measured — the lesson three of this project's benchmarks learned the hard
 * way.
 */
const DECISION_HEADER = 'x-shortly-edge';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Anything that is not a plain read of a single path segment belongs to the origin:
    // the API, /p/:code's form post, /health, /metrics, the dashboard.
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return proxy(request, env, 'method');
    }

    const url = new URL(request.url);
    const code = url.pathname.slice(1);

    if (code === '' || code.includes('/')) {
      return proxy(request, env, 'not_a_redirect');
    }

    // In-process shape check, before any I/O at all — the same first move `server.ts`
    // makes, one layer further out. This is the one thing the edge can do that the origin
    // structurally cannot: a scanner enumerating codes is answered without a KV read, an
    // origin request, or a connection to our infrastructure.
    //
    // Deliberate divergence: origin renders a styled HTML 404 for a browser that asks for
    // one, and this does not. A path that cannot be a short code is not a human's typo, it
    // is a scanner, and the JSON body is exactly what origin serves such a client anyway.
    // The parity suite asserts status codes match, not bodies. ADR 0015 records this.
    if (!isLookupCodeShape(code)) {
      return json({ error: 'not_found' }, 404, 'not_a_code');
    }

    let raw: unknown;
    try {
      raw = await env.LINKS.get(kvKey(code), { type: 'json' });
    } catch {
      // Fail open to origin, never to a 404. An unavailable cache must degrade to a slower
      // correct answer — the same fail-open policy ADR 0005 sets for Redis.
      return proxy(request, env, 'kv_error');
    }

    if (raw === null || raw === undefined) {
      // KV is a cache, not the source of truth. A miss is a slower redirect, not a 404.
      return proxy(request, env, 'kv_miss');
    }

    const envelope = parseEnvelope(raw);
    if (envelope === null) {
      return proxy(request, env, 'kv_unreadable');
    }

    const decision = decide(envelope.link, Date.now());
    if (decision.kind === 'origin') {
      return proxy(request, env, decision.reason);
    }

    const link = decision.link;

    if (env.EDGE_CLICKS_ENABLED !== 'false') {
      const event = buildClickEvent({ linkId: link.id, shortCode: code, request });
      // After the response is constructed and before it is returned, so the visitor never
      // waits on it. waitUntil keeps the isolate alive until the POST settles.
      ctx.waitUntil(
        reportClick(event, env.ORIGIN_URL, env.CLICK_INGEST_TOKEN).catch(() => {
          // Swallowed on purpose. A click that cannot be reported is a lost analytics
          // event; a click that throws here would be a failed redirect. Those are not
          // remotely the same cost, and the visitor's link must work regardless.
        }),
      );
    }

    // Byte-identical to the origin's redirect headers, and for the same reasons — 302 so
    // the second click still reaches us (ADR 0004), no-store so it is never cached, and
    // unsafe-url so the destination still receives a referrer.
    return new Response(null, {
      status: 302,
      headers: {
        location: link.longUrl,
        'cache-control': 'private, no-store',
        'referrer-policy': 'unsafe-url',
        [DECISION_HEADER]: 'edge',
      },
    });
  },
} satisfies ExportedHandler<Env>;

/**
 * Hands the request to the origin unchanged and labels why.
 *
 * The response is copied rather than returned directly because a `fetch` response's headers
 * are immutable, and the decision header is the only thing making this measurable.
 */
async function proxy(request: Request, env: Env, reason: string): Promise<Response> {
  const url = new URL(request.url);
  const target = new URL(url.pathname + url.search, trimTrailingSlash(env.ORIGIN_URL) + '/');

  const response = await fetch(new Request(target, request));
  const headers = new Headers(response.headers);
  headers.set(DECISION_HEADER, `origin:${reason}`);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function json(body: unknown, status: number, reason: string): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      [DECISION_HEADER]: `edge:${reason}`,
    },
  });
}
