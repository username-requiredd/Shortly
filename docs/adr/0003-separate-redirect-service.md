# 0003. Run the redirect path as a separate service from the API

- **Status:** accepted
- **Date:** 2026-08-02
- **Phase:** 1

## Context

Two workloads share one product and have almost nothing else in common.

The redirect path is ~95% of all traffic, does one indexed lookup, has a p99 budget of
15 ms, and must keep serving when Redis is down. The control plane handles link CRUD,
auth, and analytics aggregation: low traffic, heavy dependencies, no latency budget worth
naming, and queries that are allowed to take 200 ms.

## Options considered

### A — One application serving both

Simplest thing that works. One deploy, one image, one set of health checks, shared
configuration.

The cost is that every redirect runs inside a process that also contains the Prisma
client, the Nest DI container, argon2, and eventually a Kafka producer and the analytics
query layer. None of that is on the redirect path, but all of it is in the same heap,
competing for the same event loop and the same GC.

The scaling problem is worse than the memory one. The two workloads want different
autoscaling signals — redirects scale on requests per second, the API on CPU — and merging
them means a redirect traffic spike spawns pods that each open a Prisma connection pool
against Postgres.

### B — Separate redirect service (chosen)

A small Fastify process with two dependencies: `pg` and the shared codec package. No
Prisma, no Nest, no ORM anywhere on the path.

### C — Redirect at the CDN edge

Fastest possible, and genuinely attractive. Deferred to Phase 8 rather than rejected: it
needs a cache to be worth building, and it changes the click-event path from "in-process
buffer" to "asynchronous post to origin", which is a different reliability story.

## Decision

Option B. The deciding argument is not latency — it is **blast radius and scaling
independence**. An expensive analytics query, a memory leak in the CSV exporter, or a
mistake in link CRUD cannot make redirects slower, because they are not in the same
process. That property is worth more than the milliseconds.

## Consequences

- Two deploy artifacts, two Dockerfiles, two health-probe implementations, two config
  parsers. Real duplication, accepted.
- Anything both services need has to move to `packages/`, which is why the code-shape
  validator lives in `@shortly/core` rather than being inlined twice. That pressure is
  healthy; it keeps a single definition of what a valid code looks like.
- The redirect service writes with raw SQL and owns its own query text. When Phase 7 adds
  a covering index for the index-only scan, that query is the thing being tuned, and it is
  in one file rather than buried in a query builder.
- Cache invalidation now crosses a process boundary: the API updates a link, and the
  redirect service's caches must hear about it. Phase 2 handles this with Redis pub/sub.
  In a single process it would have been a function call. This is the genuine cost of the
  split and it should be stated plainly.
- **The latency benefit is asserted, not yet measured.** What has been measured so far is
  the Phase 1 baseline for the redirect service itself. A like-for-like comparison against
  the same endpoint served from the Nest app — process RSS, startup time, p99 under load —
  belongs in Phase 7 and would turn this ADR's central claim into a number.
