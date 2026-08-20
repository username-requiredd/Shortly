# 0015. The edge answers the happy path from Workers KV, and proxies everything else

- **Status:** accepted
- **Date:** 2026-08-20
- **Phase:** 8a

## Context

[ADR 0003](0003-separate-redirect-service.md) considered running the redirect at the CDN edge
and deferred it rather than rejecting it:

> Fastest possible, and genuinely attractive. Deferred to Phase 8 rather than rejected: it
> needs a cache to be worth building, and it changes the click-event path from "in-process
> buffer" to "asynchronous post to origin", which is a different reliability story.

The cache now exists and is measured. What that deferral did not say, and what turns out to
be the whole argument, is **which latency an edge actually removes**.

Every redirect number this project has ever published is measured from a load generator on
the same Docker network as the service — 6.54 ms p99 isolated, 66.82 ms in the full stack.
None of those include the thing a real visitor pays most of: the round trip to wherever the
origin happens to live. A visitor in Sydney hitting an origin in Frankfurt spends ~250 ms on
the network before Fastify has read a byte, and no amount of work on a 6.54 ms p99 touches
it. That is the number an edge deployment is for, and it is a property of distance rather
than of code.

## Options considered

### A — Do nothing, keep the origin-only redirect

Free, and the honest baseline. The service is fast where it is measured. The cost is
invisible in every benchmark in this repo and invisible in the metrics too: the origin's
histogram starts when the request arrives, so the time a visitor spends crossing an ocean is
structurally unobservable from inside the service.

### B — Full redirect at the edge, including passwords and click limits

Everything in the Worker: argon2 verification, an atomic click counter, the HTML
interstitials. The edge would answer 100% of traffic and the origin would exist only for the
API.

Rejected on three counts, any one of which is sufficient. Argon2 verification needs the
password hash, and putting credential material in KV spreads it into a datastore with a
different backup, eviction and access-control story — the same trade `link-cache.ts` already
refuses for Redis. A click limit needs an atomic increment, which KV cannot do at all; it is
eventually consistent and has no counters, so "at most 100 clicks" would degrade from a
bounded overshoot to an unbounded one. And the 404/410/password pages would exist twice, in
two languages, drifting independently, with the copy that is hardest to observe running in
front of the copy that is tested.

### C — Happy path at the edge, everything else proxied (chosen)

The Worker answers exactly one case: an active, unexpired, unlimited, password-free link
whose payload is in KV. Every other request — miss, unparseable payload, deactivated,
expired, password-protected, click-limited, non-GET, multi-segment path — is proxied to the
origin unchanged, with a header saying why.

The case it answers is the overwhelming majority of real traffic. The cases it declines are
exactly the ones that need state or secrets the edge should not have.

### D — Cache the 302 itself at the CDN

No Worker at all: a Cache Rule that stores the redirect response.

This is the option that looks cheapest and is actually incompatible with the product.
[ADR 0004](0004-302-not-301.md) chose 302 over 301 precisely so that every click reaches us
and can be counted, and the redirect sets `cache-control: private, no-store` to enforce it.
Caching the response at the edge reintroduces the exact failure 302 was chosen to avoid: the
second visitor's click is never seen, so it is never counted and the destination can never be
changed. Click data is the product.

## Decision

Option C.

The boundary is drawn at "does this need state the edge does not have", and it is drawn in
one place — `decide()` in `apps/edge/src/decide.ts` — so that the rule is a single function
with a unit test per branch rather than a shape that emerges from the control flow.

**Not deployed.** Per D6 this stays local: the Worker runs on `workerd` through
`wrangler dev`, and its tests run inside `workerd` too, via
`@cloudflare/vitest-pool-workers`. That is real in every respect except the one the option
exists for.

## Consequences

### The click path changes, exactly as ADR 0003 predicted

An origin-served redirect pushes the click into an in-process ring buffer, and Phase 7d moved
the Kafka encoding for it onto a worker thread. An edge-served redirect has neither: a Worker
isolate can be evicted between any two requests, with no notice and no shutdown hook, so
anything buffered inside one is lost. This project's stated guarantee is zero event loss on
clean shutdown, and a design whose failure mode is "silently drop whatever was in the buffer"
cannot be reconciled with it.

So the edge posts **one request to the origin per redirect it serves**, through
`ctx.waitUntil` so the visitor never waits on it, into a new authenticated
`POST /internal/clicks` that feeds the same ring buffer, the same topic and the same shutdown
drain as the in-process path.

The consequence is worth stating in the bluntest available terms, because it is the opposite
of what "edge redirect" suggests:

> **The edge does not reduce origin traffic. It removes the origin round trip from the
> visitor's path, and replaces it with one the visitor does not wait for.**

Origin request volume is unchanged. What changes is that the request is no longer in front of
the redirect.

### Invalidation gets weaker, and the publisher carries the correctness

Redis has pub/sub invalidation and a double-delete; KV has neither, and reaches global
consistency somewhere under a minute. Two things follow, and both are in
`tools/kv-publish.mjs` because there is nowhere else for them to live:

- **Soft-deleted links are deleted from KV, not skipped.** Skipping them leaves the last
  published payload in place, and the edge keeps redirecting a link the origin now 404s.
  "Publish the live rows" is the intuitive implementation and it is the broken one.
- **Deactivated and expired links are published, not omitted**, so the edge has a current
  payload that tells it to send the request home.

Every entry carries an expiration TTL, so a publisher that silently stops running degrades
into "everything proxies to origin" rather than "the edge serves last week's link table".

### The edge's 404 body deliberately differs from the origin's

A path that cannot be a short code is rejected at the edge with a bare JSON 404 and never
reaches KV or the origin. The origin would render a styled HTML page for a client that asked
for one; the edge does not.

This is a considered divergence rather than an oversight. A request for `/wp-admin.php` is
not a human's typo, it is a scanner, and the JSON body is exactly what the origin serves such
a client anyway. Rejecting it at the edge is the one thing this service can do that the
origin structurally cannot — the scanner never reaches our infrastructure. The parity suite
therefore asserts **status-code** parity, not body parity, and this paragraph is why.

### KV holds no credential material

`EdgeLink` carries `hasPassword: boolean` and never the hash, matching `CachedLink`.
`parseEnvelope` rebuilds the link field by field rather than passing the parsed object
through, so a future publisher bug that put a hash in KV still could not get one into
anything the Worker holds. There is a test for that.

### A fourth copy of one shape

`ResolvedLink` (redirect), `CachedLink` (cache), and now `EdgeLink` (edge) are structurally
identical, and `EdgeClickEvent` restates `RawClickEvent`. This is real duplication and it is
against the "no speculative abstraction" rule only in appearance — the rule forbids inventing
an abstraction for one caller, and the alternative here is worse than the duplication.

`@shortly/cache` imports ioredis and lru-cache and `@shortly/events` imports kafkajs, zod and
`node:worker_threads`. None of that can be in a Worker bundle, and none of it is optional in
those packages. Extracting a shared types-only package to hold six fields would be the
speculative abstraction the rule is actually about.

The drift is caught where it would do damage rather than where it is written: the origin
validates every reported click against the real zod schema, so a divergence between
`EdgeClickEvent` and `RawClickEvent` fails loudly at `POST /internal/clicks`.

### The measurement this ADR exists for was not taken

The origin-vs-edge latency comparison Phase 8 asks for is **not in `docs/BENCHMARKS.md`,
and no number is published for it.** It cannot be obtained under D6: both halves would run
on the same laptop, so the distance the edge removes would be zero in the measurement and
whatever it is in reality. What could be measured that way is workerd-against-Fastify on one
box, which is a runtime comparison wearing a geography comparison's name — and publishing it
under this ADR's heading would be the most misleading number in the repo.

`bench/edge-vs-origin.mjs` therefore measures what is local and true — decision mix, KV hit
rate, and the edge's own handler cost — and states in its own output that it is not a
latency comparison. The comparison is carried forward as unmeasured, the same way ADR 0003's
p99-under-load claim is.
