# 0005. The cache fails open, with one deliberate exception

- **Status:** accepted
- **Date:** 2026-08-03
- **Phase:** 2

## Context

Redis now sits in the redirect path. That raises the question every cache eventually
forces: when the cache is unavailable, is the system unavailable?

For a link shortener the stakes are unusually concrete. A short link is not a page that
can show a friendly error — it is a URL printed on a poster, embedded in an email from two
years ago, or pasted into a chat. If it stops resolving, the failure is permanent from the
user's point of view even if the outage is not.

## Options considered

### A — Fail closed: return 503 when Redis is unreachable

The honest argument for this is real. When a cache serving a very high hit ratio
disappears, every request it was absorbing lands on the database at once. If the database
cannot take that load, failing open converts a Redis outage into a Postgres outage, and
now two systems are down instead of one. Shedding load protects the tier that holds the
data.

Rejected because it makes availability strictly worse than having no cache at all. Before
Phase 2 this service answered every request from Postgres and sustained ~2,900 rps doing
it. Adding a cache and then refusing to serve without it would mean the system got _less_
available as a result of an optimisation.

### B — Fail open to Postgres (chosen)

Every Redis interaction is wrapped. A failure is counted, logged, and treated as a cache
miss. The request continues to the database and is answered correctly, just more slowly.

### C — Fail open with a circuit breaker and load shedding

Strictly better than B under a _sustained_ outage: once Postgres is saturated, shedding a
fraction of traffic keeps the rest fast rather than making everything slow.

Deferred, not rejected. It is more machinery, it needs a tuned threshold, and the
threshold cannot be chosen honestly without first measuring what a Redis outage actually
does to this system. The chaos test in `bench/chaos-redis.ps1` is that measurement.

## Decision

Fail open (B), implemented as specific mechanisms rather than as an aspiration:

- **`enableOfflineQueue: false`** on every command connection. ioredis' default is to
  queue commands while disconnected and replay them on reconnect, which turns a Redis
  outage into unbounded latency — requests wait for a cache that is not coming back.
  Failing the command in microseconds is what makes falling through to Postgres possible.
- **No Redis error ever reaches the request handler.** Errors increment `redisErrors` and
  go to the log; the resolve path treats them as a miss.
- **The Bloom filter is off unless a readiness marker says otherwise.** This one is
  subtle and is the most dangerous failure mode in the whole design: `BF.EXISTS` against a
  missing or empty filter returns 0, which reads as "definitely absent". A flushed Redis
  would therefore cause every valid link in the system to return 404 — a cache failure
  producing _wrong answers_ rather than slow ones. Requiring a separate marker, written by
  the backfill only after every code is in, means a flushed Redis degrades to "Bloom
  disabled, more database load" instead.
- **Redis is optional at startup.** No `REDIS_URL` at all, or an unreachable one, and the
  service still boots and serves from L1 plus Postgres.

### The exception: id allocation fails closed

Link _creation_ returns 503 when Redis is unavailable. The short-code allocator reserves
id blocks with `INCRBY`, and there is no safe fallback: guessing risks issuing one code
for two different links, which is data corruption that outlives the outage. Creation is
~1% of traffic and users can retry; a permanently wrong link cannot be retried.

The rule this expresses: **fail open when the cost of being unavailable exceeds the cost
of being slow, and fail closed when the alternative is being wrong.**

## Consequences

- During a Redis outage the redirect path runs at its uncached capacity. That number is
  measured, not assumed — see the knee curve in `docs/BENCHMARKS.md` — and it is the real
  capacity ceiling for the duration of such an outage.
- The per-process L1 keeps working throughout, so the hottest links never reach Postgres
  even with Redis gone. Under a Zipfian workload that absorbs a large share of traffic,
  which is why L1 is not merely a latency optimisation but part of the availability story.
- A cache miss caused by a Redis error is indistinguishable in the counters from an
  ordinary miss unless `redisErrors` is also watched. The Phase 7 alerting must alert on
  `redisErrors > 0`, not on hit ratio alone, or a fully broken Redis will look like a
  merely cold cache.
- `bench/chaos-redis.ps1` asserts the claim rather than trusting it: Redis is stopped
  mid-load and the run fails if a single 5xx or a single non-302 answer appears.
