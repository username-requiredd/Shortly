import { factory } from 'ulid';

/**
 * ULID randomness from Web Crypto, which is what workerd actually has.
 *
 * `ulid`'s default export sniffs its environment for a PRNG and, in a bundle esbuild has
 * marked as Node-ish, settles on `nodeCrypto.randomBytes`. That function does not exist in
 * workerd, so every edge-served redirect threw `TypeError: nodeCrypto.randomBytes is not a
 * function` and returned a 500.
 *
 * The unit suite did not catch it and could not have: `@cloudflare/vitest-pool-workers`
 * resolves this dependency to a different build than `wrangler`'s bundler picks, so the
 * tests exercised a code path the deployed Worker never runs. It was caught by driving a
 * real `wrangler dev`, which is now what `bench/edge-vs-origin.mjs` does on every run — a
 * 500 at the edge against a 302 at the origin is precisely the status-parity failure it
 * exists to report.
 *
 * `factory()` takes the detection out of the loop while keeping ulid's own encoding, which
 * is the part worth not reimplementing.
 */
const randomFraction = (): number => crypto.getRandomValues(new Uint32Array(1))[0]! / 0x1_0000_0000;

const ulid = factory(randomFraction);

/**
 * The click event as the rest of the pipeline already defines it — `RawClickEvent` in
 * `@shortly/events`, schema version 1.
 *
 * Restated here rather than imported because `@shortly/events` pulls in kafkajs, zod and a
 * `node:worker_threads` sink, none of which belongs in a Worker bundle. The origin
 * validates every field of this against the real zod schema on arrival, so a drift between
 * the two definitions fails loudly at `POST /internal/clicks` rather than silently
 * corrupting analytics — which is the same guarantee an import would have given, obtained
 * at the boundary where the data actually crosses.
 */
export interface EdgeClickEvent {
  eventId: string;
  schemaVersion: 1;
  linkId: string;
  shortCode: string;
  occurredAt: string;
  ip: string | null;
  userAgent: string | null;
  referrer: string | null;
  acceptLanguage: string | null;
}

export interface ClickInput {
  linkId: string;
  shortCode: string;
  request: Request;
  now?: Date;
}

/**
 * The ULID is minted here, at the edge, rather than at the origin on arrival.
 *
 * `click-event.ts` calls the event id "the idempotency key for the whole pipeline". That is
 * only true if it is assigned where the event happens: if the origin minted it, a retried
 * POST would produce two ids for one click and the deduplication the ingest consumer does
 * would have nothing to work with. Same reason `occurredAt` is the edge's clock — it is
 * when the visitor clicked, not when the origin heard about it.
 */
export function buildClickEvent({ linkId, shortCode, request, now }: ClickInput): EdgeClickEvent {
  const headers = request.headers;

  return {
    eventId: ulid(),
    schemaVersion: 1,
    linkId,
    shortCode,
    occurredAt: (now ?? new Date()).toISOString(),
    // Cloudflare sets this and strips any client-supplied copy, so unlike an
    // X-Forwarded-For read off the socket it is not attacker-controlled. Absent under
    // `wrangler dev`, which is why the null branch is not dead code.
    ip: headers.get('cf-connecting-ip'),
    userAgent: headers.get('user-agent'),
    referrer: headers.get('referer'),
    acceptLanguage: headers.get('accept-language'),
  };
}

/**
 * Posts one click to the origin's internal ingest endpoint.
 *
 * One request per redirect, deliberately un-batched. A Worker isolate can hold module-scope
 * state and flush it on a timer, and that would cut this traffic by two orders of magnitude
 * — but an isolate can be evicted between any two requests with no notice and no shutdown
 * hook, so anything buffered in it is lost. This project's stated guarantee is zero event
 * loss on clean shutdown; a design whose failure mode is "silently drop whatever was in the
 * buffer" is not compatible with that. The cost is stated plainly in ADR 0015: the edge
 * removes the origin round trip from the *visitor's* path, it does not remove the origin
 * request.
 *
 * Fire-and-forget via waitUntil: the visitor's 302 has already been returned by the time
 * this runs, so a slow or unreachable origin cannot appear in redirect latency.
 */
export async function reportClick(
  event: EdgeClickEvent,
  originUrl: string,
  token: string,
): Promise<void> {
  await fetch(`${trimTrailingSlash(originUrl)}/internal/clicks`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ events: [event] }),
  });
}

export function trimTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value;
}
