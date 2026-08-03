# Caching layers

Every cache in this system, what it holds, and what happens when it is not there.

## The resolve path

```
GET /:code
 ├─ 1. shape check, in process, no I/O          → 404 if malformed
 ├─ 2. L1: per-process LRU                      → hit: answer, zero I/O
 ├─ 3. L2: Redis GET link:{code}
 │      ├─ "__MISS__"                           → 404, negative cache hit
 │      ├─ payload, fresh                       → answer, populate L1
 │      └─ payload, past refreshAfter           → answer STALE, refresh behind (SWR)
 ├─ 4. Bloom BF.EXISTS bf:codes                 → 0 means definitely absent: 404, no DB
 ├─ 5. singleflight → Postgres                  → N concurrent misses, one query
 └─ 6. write back to L2 (TTL + jitter) and L1
```

Step ordering is deliberate. The shape check is first because it is free. The Bloom check
comes _after_ L2 rather than before, because an L2 hit already answers the question and a
Bloom lookup is a Redis round trip that would be pure overhead on the common path.

## Layer 1 — in-process LRU

|                |                                                                |
| -------------- | -------------------------------------------------------------- |
| Implementation | `lru-cache`, 10,000 entries, 5 s TTL                           |
| Scope          | One process. Not shared, not coherent across instances         |
| Cost of a hit  | Zero I/O — a `Map` lookup                                      |
| Invalidated by | Redis pub/sub broadcast, or the 5 s TTL, whichever comes first |

The 5-second TTL is doing more work than it appears to. It is the backstop for
invalidation: even if a pub/sub message is dropped — the subscriber is reconnecting, the
process just started, Redis is down — no instance can serve a stale link for longer than
five seconds. That bound is what makes a best-effort invalidation broadcast acceptable
rather than a correctness hole.

L1 being per-instance and self-healing is also why the service is horizontally scalable
with no coordination: a new pod starts with an empty L1 and fills it from traffic. There
is nothing to warm, migrate, or replicate.

## Layer 2 — Redis

| Key                        | Type                   | TTL                    | Purpose                                   |
| -------------------------- | ---------------------- | ---------------------- | ----------------------------------------- |
| `link:{code}`              | String (JSON envelope) | 1 h + up to 20% jitter | Resolved link payload                     |
| `link:{code}` = `__MISS__` | String                 | 60 s + jitter          | Negative cache                            |
| `bf:codes`                 | Bloom filter           | none                   | Existence pre-check                       |
| `bf:codes:ready`           | String                 | none                   | Marks the filter fully populated          |
| `seq:link-id`              | String (counter)       | none                   | Short-code id block allocation            |
| `ctr:link:{id}`            | String (counter)       | none                   | Click count, for click-limited links only |
| `rl:{scope}:{id}`          | Hash                   | window-derived         | Rate limiter state                        |
| `shortly:link-invalidated` | Pub/sub channel        | —                      | Fleet-wide L1 invalidation                |

Keys are built in exactly one place, `packages/cache/src/keys.ts`. A key schema that lives
as string literals across services is how you end up with two spellings of the same key
and a cache that silently never hits.

### What is stored

The **resolved payload**, not the database row — everything the redirect needs,
pre-computed, so a cache hit does no post-processing at all: no date parsing, no column
mapping, no policy evaluation.

That includes the expiry policy: `expiresAt` (as epoch milliseconds, so the hot path
compares two numbers rather than parsing a date), `maxClicks`, and `hasPassword`. **Cache
TTL is never the mechanism enforcing expiry** — a link that expires at noon stops working
at noon whether or not its cache entry happens to be fresh, because the payload carries
the deadline and the request evaluates it.

One field is deliberately absent: the argon2 password hash. Caching it would spread
credential material into a second datastore with different backup, eviction and
access-control properties, to save one query on a path that runs only when somebody
actually submits a password. The payload carries `hasPassword: boolean`; verification
reads the hash from Postgres.

Click limits are the one policy that cannot be evaluated purely locally, since counting
requires shared state. `ctr:link:{id}` is incremented only for links that actually set
`maxClicks` — a small minority — so the overwhelming majority of redirects never pay for
that round trip.

The envelope carries a version number. When the payload shape changes, the version is
bumped and old entries are ignored rather than misread; they simply look like misses and
are overwritten. This is cheaper and safer than a migration, because a cache is by
definition reconstructible.

### Serialisation: JSON, measured not assumed

The brief suggested msgpack if JSON parsing proved significant. It was benchmarked before
being adopted — see `docs/BENCHMARKS.md`. For payloads of this size and shape, V8's JSON
implementation is native C++ and hard to beat from JavaScript; adopting a dependency to be
slower would have been a poor trade.

### TTL jitter

Every TTL gets up to 20% extra, randomly. Without it a batch of links cached together —
everything a crawler touched in one pass, everything requested in the minute after a
deploy — expires in the same second and hits the database as one synchronised wave.

Jitter only ever extends, never shortens.

## Negative caching

A miss is cached under the same key as a hit, using a sentinel, for 60 seconds.

This exists for the adversarial case. Without it, the cache protects only links that
_exist_, so an attacker enumerating codes converts cheap HTTP requests directly into
database queries — the protection is absent precisely where it is most needed.
`bench/redirect-scan.js` is the workload that measures this.

## The Bloom filter, and its dangerous failure mode

`BF.EXISTS` has no false negatives, so a negative answer is authoritative and a scan can be
refused without ever reaching Postgres. A false positive costs one database query that was
going to happen anyway.

The trap: **`BF.EXISTS` against a missing or empty filter returns 0.** Taken at face value,
a flushed Redis would make every valid link in the system return 404 — a cache failure
producing wrong answers rather than slow ones.

The pre-check is therefore off by default and enabled only when a separate `bf:codes:ready`
marker exists, written by the seed/backfill _after_ every existing code has been added. A
flushed Redis degrades to "Bloom disabled, more database load", which is the correct
direction to fail. See [ADR 0005](adr/0005-fail-open-cache-policy.md).

## Stampede protection

Per-process singleflight: N concurrent misses for the same code produce one database
query, and the other N−1 callers await the same promise. Across M instances the worst case
is M queries rather than one — a different order of problem entirely.

A cross-instance Redis lock would close that gap and is deliberately not built. It adds a
round trip to the miss path to solve something that has not been shown to be a problem at
this scale. Brief §7 says to add it only if benchmarks show it is needed; they have not.

## Invalidation

On update or delete the control plane:

1. deletes `link:{code}` from Redis,
2. publishes the code on `shortly:link-invalidated`, so every instance drops its L1 entry,
3. deletes `link:{code}` again after 500 ms.

Step 3 addresses a genuine race: a reader that missed just _before_ the first delete may
still be in flight with the pre-update row and will write it back afterwards. The delayed
second delete removes that write-back. It is not a proof — it is a bound on how long a
stale entry can survive — and the 5-second L1 TTL bounds it again independently.

## HTTP cache headers

| Route                       | `Cache-Control`     | Why                                                                                |
| --------------------------- | ------------------- | ---------------------------------------------------------------------------------- |
| `GET /:code`                | `private, no-store` | Must reach origin. Clicks are the product; see [ADR 0004](adr/0004-302-not-301.md) |
| `GET /health/*`             | none                | Never cached                                                                       |
| `GET /internal/cache-stats` | none                | Diagnostic                                                                         |

The redirect route is the one thing in this system that is deliberately uncacheable at the
HTTP layer, which is exactly why the layered cache behind it has to be good. Phase 6's QR
endpoint is the counterweight: content-addressed and cacheable forever.

## Memory

A cached payload is roughly 150–200 bytes of JSON plus Redis overhead, call it ~300 bytes
of resident memory per link including the key. Extrapolating:

| Links cached | Approximate Redis memory |
| ------------ | ------------------------ |
| 100,000      | ~30 MB                   |
| 1,000,000    | ~300 MB                  |
| 10,000,000   | ~3 GB                    |

The Bloom filter is separate and much cheaper: 1M codes at a 0.1% false-positive rate is
roughly 1.8 MB, and it scales logarithmically in the error rate rather than linearly in
payload size.

`maxmemory-policy` should be `allkeys-lru` in any deployment where the working set can
exceed memory: every key here is reconstructible, so evicting the coldest is always safe.

## What happens when Redis is gone

L1 keeps serving. Everything else falls through to Postgres. Links keep resolving, more
slowly. Link _creation_ fails with 503, deliberately, because the id allocator has no safe
fallback. The full argument is in [ADR 0005](adr/0005-fail-open-cache-policy.md) and the
behaviour is asserted by `bench/chaos-redis.ps1`.
