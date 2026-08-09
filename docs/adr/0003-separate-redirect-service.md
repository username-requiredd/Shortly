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
- The redirect service writes with raw SQL and owns its own query text. Phase 7 measured
  the covering index this anticipated and **did not build it** — it made no difference
  outside the noise floor, and would have cost HOT updates on `click_count` if extended to
  cover the link list. See
  [database-optimization.md §17.1](../database-optimization.md#171-the-redirect-lookup-and-a-covering-index-that-was-not-worth-building).
  The point about owning the query text stands; the specific optimisation it was pointing at
  did not survive measurement.
- Cache invalidation now crosses a process boundary: the API updates a link, and the
  redirect service's caches must hear about it. Phase 2 handles this with Redis pub/sub.
  In a single process it would have been a function call. This is the genuine cost of the
  split and it should be stated plainly.

## Measured in Phase 7 — two claims of three

`bench/db/service-footprint.mjs`, full results in
[database-optimization.md §17.16](../database-optimization.md#1716-redirect-in-nest-versus-standalone--settling-adr-0003).
Median of 3 boots each.

| service                              | time to healthy |         RSS |
| ------------------------------------ | --------------: | ----------: |
| `apps/redirect` (standalone Fastify) |      **557 ms** | **70.6 MB** |
| `apps/api` (NestJS)                  |          957 ms |     97.1 MB |

Nest boots **1.7× slower** and holds **1.4× the resident memory**. Both effects are real and
reproducible, and both are more modest than this ADR's framing implied.

Two things to be precise about. This compares the standalone redirect service against the
_whole_ API — every controller, the QR renderer, the analytics module, Prisma's client. That
is the right counterfactual for the decision actually taken, one service or two, and the wrong
one for "what does Nest cost per request"; a Nest app with only a redirect route would land
between these numbers and nothing measured says where.

**The p99-under-load claim remains unmeasured.** It needs a redirect implemented in Nest to
load-test against, and there isn't one. Writing a throwaway implementation and reporting its
latency as the counterfactual would manufacture the number rather than measure it. Carried
forward.

What the measured numbers do support is the argument this ADR led with in its Decision
section: the split is justified by **blast radius and scaling independence**, and the
footprint numbers matter mainly because Phase 7's HPA work scales the redirect tier
separately — 1.4× the memory per pod is a real constraint on how many fit on a node, and 1.7×
the startup is a real constraint on how fast the tier recovers.
