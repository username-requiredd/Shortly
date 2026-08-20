# The edge redirect

`apps/edge` is a Cloudflare Worker that answers the redirect hot path from Workers KV,
proxying anything it will not answer to the origin. The reasoning behind its shape is
[ADR 0015](adr/0015-edge-redirect-on-workers-kv.md); this document is how to run it and what
to expect from it.

**It is not deployed.** Per D6 this project stays local, so the Worker runs on `workerd` via
`wrangler dev`, and its test suite runs inside `workerd` too. Everything below works on a
laptop with no Cloudflare account. What that costs is stated bluntly in
[§ What this cannot show](#what-this-cannot-show).

## What it answers, and what it refuses

The Worker answers exactly one case: an **active, unexpired, unlimited, password-free** link
whose payload is in KV. That case is the overwhelming majority of real traffic.

Everything else is proxied to the origin with a header saying why:

| `x-shortly-edge`        | Meaning                                                         |
| ----------------------- | --------------------------------------------------------------- |
| `edge`                  | Answered at the edge. A 302 straight from KV                    |
| `edge:not_a_code`       | Path cannot be a short code. Rejected without touching KV       |
| `origin:kv_miss`        | Not published yet, or the TTL expired                           |
| `origin:kv_unreadable`  | Payload present but a version or shape the Worker will not read |
| `origin:inactive`       | Link is deactivated                                             |
| `origin:expired`        | `expiresAt` has passed                                          |
| `origin:password`       | Needs the interstitial and an argon2 verification               |
| `origin:click_limit`    | Needs an atomic counter KV cannot provide                       |
| `origin:method`         | Not a GET or HEAD — the password form's POST                    |
| `origin:not_a_redirect` | Root, or a multi-segment path like `/p/:code`                   |
| `origin:kv_error`       | KV itself failed. Fails open to origin, never to a 404          |

That header is the only observability this service has. A Worker cannot be scraped by
Prometheus, so if the decision does not travel on the response it is not measurable at all.

## Running it

Four things have to be true, and the third is the one people forget.

```powershell
# 1. The origin stack, including a redirect service that will accept edge clicks.
#    CLICK_INGEST_TOKEN must be set in .env or POST /internal/clicks is not registered.
docker compose up -d

# 2. The Worker's own secret, matching .env's CLICK_INGEST_TOKEN.
Copy-Item apps\edge\.dev.vars.example apps\edge\.dev.vars

# 3. Publish link payloads into the local KV. Without this every request is a kv_miss and
#    the edge is an expensive proxy. Re-run it whenever links change.
pnpm edge:publish

# 4. The Worker itself, on http://127.0.0.1:8787.
pnpm edge:dev
```

Then:

```powershell
curl.exe -i http://127.0.0.1:8787/<code>     # x-shortly-edge: edge
pnpm bench:edge                              # parity + decision mix
```

### Keeping KV current

`tools/kv-publish.mjs` is a one-way projection from Postgres, and it is always safe to
re-run. Two of its behaviours are correctness rather than housekeeping:

- **Soft-deleted links are deleted from KV**, not skipped. Skipping leaves the last published
  payload in place and the edge keeps redirecting a link the origin now 404s.
- **Deactivated and expired links are published**, not omitted, so the edge holds a current
  payload telling it to send the request home.

Entries are written with a TTL (default 3600s) so a publisher that stops running degrades
into "everything proxies to origin" rather than "the edge serves last week's link table".
Run it more often than the TTL.

```powershell
pnpm edge:publish:dry                                  # print, change nothing
node tools/kv-publish.mjs --local --code <code>         # one link
node tools/kv-publish.mjs --local --ttl 600             # shorter TTL
```

## The click path, which is the interesting part

An origin-served redirect pushes its click into an in-process ring buffer, and Phase 7d moved
the Kafka encoding off the request thread. An edge-served redirect can do neither: a Worker
isolate can be evicted between any two requests with no notice and no shutdown hook, so
anything buffered inside one is lost — which is irreconcilable with this project's zero-loss
guarantee.

So the edge posts **one request per redirect it serves** to `POST /internal/clicks` on the
origin, through `ctx.waitUntil` so the visitor never waits for it. That endpoint feeds the
same ring buffer, the same topic and the same shutdown drain as the in-process path, so by
the time a click reaches Kafka you cannot tell which path served it.

The consequence is the opposite of what "edge redirect" suggests, and it is worth being blunt
about:

> The edge does **not** reduce origin traffic. It removes the origin round trip from the
> visitor's path and replaces it with one the visitor does not wait for.

`POST /internal/clicks` is guarded by a bearer token compared in constant time, caps a batch
at 500 events, caps the body at 256 KB, and validates every event against the same zod schema
the in-process producer's events satisfy — all-or-nothing, so a partially accepted batch can
never leave the edge unsure what to retry. It is also in the redirect service's `UNMEASURED`
set: it is a POST with no meaningful outcome label, so every call would otherwise land in
`shortly_redirect_duration_seconds` as `outcome="error"`, and at a high edge hit rate those
would outnumber the real redirect observations in the one histogram this project is measured
by.

## What this cannot show

The reason to put a redirect at the edge is to delete the visitor's round trip to the origin
region. A visitor in Sydney and an origin in Frankfurt are ~250 ms apart before any code runs,
and no amount of work on a 6.54 ms p99 touches that.

Here, `wrangler dev` and the origin are the same laptop. **The distance the edge exists to
remove is zero in this measurement and is not zero in reality.** Any latency number taken this
way would be workerd-against-Fastify on one box wearing a geography comparison's name.

So `pnpm bench:edge` reports **status parity** and **decision mix**, and refuses to print a
latency figure. The origin-vs-edge latency comparison Phase 8 asks for is carried as
unmeasured, the same way ADR 0003's p99-under-load claim is.

What the parity harness does catch is the failure this design is genuinely most exposed to:
two implementations of one policy drifting apart. It compares status codes and, for a 302,
the `Location`, across a sample of real links plus codes that cannot exist. Bodies are
excluded on purpose — the edge's 404 is JSON where the origin may render HTML, which ADR 0015
records as a deliberate divergence.

## Tests

`apps/edge` is the only package in this repo that uses vitest rather than jest, because
`@cloudflare/vitest-pool-workers` runs each test **inside workerd** — the same runtime
Cloudflare executes Workers on — with real KV bindings from `wrangler.toml`.

That is not a preference. A Node-hosted mock of `KVNamespace` would let the suite pass while
a deployed Worker failed on any of the things Node and workerd genuinely disagree about:
which globals exist, that `Response` bodies are streams, that a proxied response's headers are
immutable, and that anything not awaited or handed to `waitUntil` is killed the moment the
response returns.

```powershell
pnpm --filter @shortly/edge test
```
