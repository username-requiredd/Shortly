# 0006. Token bucket for rate limiting, and an in-process limiter on the redirect path

- **Status:** accepted
- **Date:** 2026-08-03
- **Phase:** 3

## Context

Two different things need limiting and they are not the same problem.

**Link creation** is ~1% of traffic, already costs a database INSERT, and is the endpoint
an abuser actually wants: bulk-shortening is how phishing campaigns and traffic laundering
work. This limit must be exact and shared across instances.

**Redirects** are ~95% of traffic with a p99 budget of 15 ms, and after Phase 2 an L1 hit
costs zero I/O. A limit here is an abuse guard, not a quota — and the people behind a
single IP are frequently a whole office behind one NAT address.

## Options considered

### A — Fixed window counter

One integer per key per window. Cheapest possible, and wrong in a well-known way: a caller
can spend the whole limit at the end of one window and the whole limit at the start of the
next, admitting 2× the nominal rate across the boundary.

### B — Sliding window counter

Keeps the current and previous window counts and weights the previous one by how much of
it still overlaps. Smooths the boundary problem at the cost of a second counter and an
approximation — it assumes the previous window's requests were evenly spread, so a burst
clustered at its end is under-counted.

### C — Token bucket (chosen for the Redis limiter)

Continuous refill up to a capacity. No windows, therefore no boundary to game. Bursts are
permitted up to capacity, which for an API is usually the desired behaviour rather than a
flaw: a client that has been idle should be allowed to catch up.

Both B and C were implemented and measured, because the brief asked for the comparison and
because "token bucket is better" is an assertion until there are numbers.

## Measurements

`bench/ratelimit-algorithms.mjs`, against local Redis:

| Algorithm      | µs per decision | decisions/sec |
| -------------- | --------------: | ------------: |
| token-bucket   |           541.8 |         1,846 |
| sliding-window |           878.3 |         1,139 |

**Caveat on the absolute numbers:** this script runs from the Windows host through Docker
Desktop's published port, which proxies through userspace and dominates the measurement.
Half a millisecond is the round trip, not the script. The _ratio_ is the meaningful part,
and it is consistent: the sliding-window script does two extra hash field reads and more
arithmetic, and costs about 1.6× as much.

Burst behaviour at a window boundary (limit 20 per 2 s, spend the limit, wait past the
boundary, spend again):

| Algorithm      | Admitted in window 1 | Admitted just after the boundary |
| -------------- | -------------------: | -------------------------------: |
| token-bucket   |                   20 |                               20 |
| sliding-window |                   20 |                                3 |

This is the interesting result, and it is not "token bucket wins". The bucket refills at
10/second, so after a 2.1-second wait it is legitimately full and admits 20 again — a
burst bounded by capacity. The sliding window admits 3, because the previous window's
count still weighs on the estimate.

They encode different policies. The bucket says "you may burst up to capacity, then you
are metered". The sliding window says "your trailing-window average must stay under the
limit". Neither is more correct in the abstract.

## Decision

**Token bucket for the Redis-backed limiter**, on the strength of the throughput
difference and because burst-then-meter is the friendlier contract for an API client. Both
implementations are kept; the algorithm is a constructor option, so the comparison stays
reproducible and switching is a one-line change.

Both are single Lua scripts. A read-modify-write from the application has a window between
the read and the write, and concurrent traffic is exactly when that window is hit — every
concurrent caller would read the same count and every one would conclude it had room.
`bench/ratelimit-exactness.mjs` fires 500 simultaneous attempts across 50 connections at a
limit of 100: both admit exactly 100.

Both read the clock with `redis.call('TIME')` rather than accepting a timestamp from the
caller. With several instances sharing one limiter, client clock skew would place a request
in the wrong window depending on which pod handled it.

### The redirect path uses an in-process limiter instead

This is the more consequential half of the decision. A Redis-backed check costs a network
round trip on **every** redirect, including the ones L1 answers with no I/O at all. Phase 2
measured an L2 hit at 0.85 ms against an L1 hit at 0.54 ms; a Redis limiter would put
roughly that difference back in front of every single request — undoing a large part of
what the caching phase was built to achieve.

So the redirect path uses a per-process token bucket over an LRU. The limit becomes
per-instance: with N pods the effective ceiling is N × the configured value.

## Consequences

- **The redirect limit is approximate and that is the point.** It is sized at 6,000 per
  minute per IP — far above any human or embed, far below what one instance serves — so
  multiplying it by the pod count changes nothing that matters. Refusing a legitimate
  redirect is a much worse failure than admitting an extra scraper request.
- Anything needing exactness uses the Redis limiter, where the round trip is irrelevant.
- Both limiters **fail open**, consistent with [ADR 0005](0005-fail-open-cache-policy.md).
  A broken limiter must not become an outage. Fail-open events are counted and logged,
  because a limiter silently admitting everything looks identical to one that is never
  triggered — Phase 7 must alert on that counter, not on rejection rate.
- The password interstitial gets its own much tighter limit (10 attempts per 10 minutes
  per IP). It is the one endpoint where a secret can be guessed, and argon2 verification is
  expensive enough to be a denial-of-service vector by itself.
- `RateLimit-*` headers are attached to every API response but only to redirect
  _refusals_. Three headers on every 302 is ~60 bytes per request; at 5,000 rps that is
  bandwidth spent describing a quota no browser will approach.
- Per-API-key and per-user tiers (free 100/day, pro 10,000/day) are defined in
  `RATE_LIMIT_POLICIES` but not wired: there is no authentication yet, so there is no key
  or user to attribute a request to. Anonymous per-IP is the only tier in force.
