# 0011. Short-code id allocation moves from Redis to a Postgres sequence

- **Status:** accepted — amends [ADR 0001](0001-shortcode-strategy.md)
- **Date:** 2026-08-08
- **Phase:** 6

## Context

[ADR 0001](0001-shortcode-strategy.md) chose counter-plus-obfuscation for short codes and
put the counter in Redis, reserving ids a thousand at a time so link creation costs one
round trip per thousand links rather than one per link.

In Phase 6, every link creation started failing with Postgres `23505` — a unique-constraint
violation on `short_code`. Not occasionally. Every single one.

## What actually happened

Redis runs here with **no persistence** — stated plainly in the compose file and in
`docs/BENCHMARKS.md`, and correct for every other thing Redis holds in this system, all of
which is a cache.

`seq:link-id` was not a cache. It was the durable record of which ids had been issued. When
the Redis container restarted, the counter went with it. The seed script then set it to
100,000, and the allocator confidently reserved a block starting at an id that had already
been spent in an earlier phase — so `encodeShortCode(100000)` produced `iCsq2SS`, which
already pointed at a link created in Phase 1.

Two details made this worse than it sounds:

- **The whole block collided, not one id in it.** Phase 1's retry-3×-on-23505 was designed
  for a birthday collision between concurrent writers, where the next id is almost certainly
  free. Against 1,000 consecutively-spent ids, three retries land on three more taken codes.
  The mitigation was aimed at a different failure.
- **It is silent until it is total.** Nothing warns that the counter went backwards. The
  first symptom is a 500 on every create.

## Options considered

### A — Enable Redis persistence

Turn on AOF and the counter survives a restart. Rejected: it makes the correctness of a
never-repeating id sequence depend on a durability setting in a component chosen and
configured as a cache, and on that setting surviving every future change to the compose
file, the Helm values and the k8s manifests. It also does not help when Redis is flushed
deliberately, which `pnpm dev:reset` does on purpose.

### B — Reconcile the counter from the database on boot

Read the highest id ever issued and raise the counter to match. Rejected because the ids are
not stored — only their base62 encodings are, and recovering an id means decoding a code
through a bijection that lives in TypeScript, over every row. A reconciliation step that
expensive and that easy to skip is a worse guarantee than not needing one.

### C — A Postgres sequence (chosen)

`CREATE SEQUENCE link_id_seq INCREMENT BY 1000`. One `nextval()` reserves a block; the
returned value `n` gives the caller `[n, n+999]`.

## Decision

Option C. **The block-reservation pattern from ADR 0001 is unchanged and was never the
problem.** Only the counter's home changes.

The cost profile is identical — one round trip per thousand links, on a path that is already
doing an `INSERT` — and it now goes to the same database that enforces the uniqueness the
counter exists to avoid violating. A crashed process still abandons its block, exactly as it
did with Redis, because `nextval()` does not roll back. The keyspace is 3.5 trillion;
abandoned blocks cost nothing.

The sequence starts at 1,000,000, an order of magnitude above every id this database has
ever issued, because the already-spent ids cannot be recovered in SQL. Burning 900,000 ids
out of 3.5 trillion is not a trade worth thinking about twice.

## Consequences

- **The general rule, which is the part worth keeping:** a monotonic counter that must never
  repeat is durable state, and durable state does not belong in a cache. "Redis is fast and
  we need this to be fast" is how the original decision was reached, and the speed was real
  — the durability assumption was the unexamined half.
- **Redis is now purely a cache in this system.** Every key it holds can be lost without
  affecting correctness, which is what ADR 0005's fail-open policy already assumed and what
  the ADR 0001 counter quietly violated.
- **ADR 0001's analysis stands.** Enumeration resistance, the birthday maths and the choice
  of counter-plus-obfuscation over random-retry are unaffected; only the storage claim in
  its "Decision" section is superseded by this one.
- **The seed script advances the sequence with `setval(..., GREATEST(last_value, n), true)`**
  rather than setting it, so re-running a smaller seed cannot move it backwards — the exact
  motion that caused the outage.
- **Not yet measured:** whether `nextval()` per thousand creates is measurably different
  from `INCRBY`. It should be lost in the noise of the `INSERT` it accompanies, but that is
  reasoning, not a number, and it is not one the Phase 7 §17 checklist currently plans to
  produce.
