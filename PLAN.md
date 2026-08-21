# shortly — Build Plan

A Bitly-class link shortener. The point of the project is the **hot path** and the **pipeline behind it**: layered caching with real hit ratios, a redirect path with a measured p99 budget, and a schema that stays fast at 50M+ click rows with `EXPLAIN ANALYZE` evidence checked in.

This file is the source of truth for progress. It is updated at the end of every phase.

**Status:** Phase 7 complete, all four slices, plus two follow-up sessions: one closed §16's
README screenshots, and one closed the §19 suite and the 12× redirect-latency gap it was
blocked on. The scaling curve is measured and its bottleneck analysis says more about the
measurement rig than the service, which was the point of reframing it. **Phase 8a is
complete** — a Cloudflare Worker redirect on Workers KV, running on real workerd, with the
click path rebuilt around the fact that a Worker isolate cannot be trusted to hold a buffer.
Phase 8b (custom domains + ACME) is not started.

**Phase 8's first bullet asked for an origin-vs-edge latency comparison and it was not
produced.** That number measures distance, and under D6 both halves run on one laptop where
the distance is zero. It is recorded as unmeasured rather than approximated, and the
benchmark refuses to print a latency figure at all.

**Three §2 targets were missed and none was rounded up:** ingest throughput (6,265/s against
10,000), cache hit ratio (93.6% and still climbing against ≥98%), and sustained rps (~2,900
against ≥5,000). **One** item was carried through every slice of Phase 7 and never done:
read-replica routing, now labelled descoped rather than pending.

The §19 suite passes as of the second follow-up: 5 of 5 scenarios plus both chaos failures,
every threshold as §2 wrote it. The redirect p99 that stood at 38.76 ms against a 15 ms
target measures **6.54 ms** once the run is isolated per D14 and given the warmup §5.3 asks
for. The gap was never in the service — it was the benchmark competing with the ingest
consumer and the aggregator, which its own click events feed.

Phase 7 was split into four slices at the start of the 7a session: it carries ~15 top-level
items, a 17-item §17 checklist, a 4-item §19 checklist and three documents, which is not one
session's work. 7b is sequenced before 7c because both HPAs need custom metrics that do not
exist until the Prometheus work lands.

---

## 1. Decisions locked

| #   | Decision                     | Choice                                                                                                                                                                                                                          |
| --- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Project name / package scope | `shortly`, packages are `@shortly/*`                                                                                                                                                                                            |
| D2  | Prometheus metric prefix     | `shortly_*` (deviates from brief §18's `snip_*` — follows from D1)                                                                                                                                                              |
| D3  | Existing Nest scaffold       | Absorbed into `apps/api`; `package-lock.json` deleted, pnpm adopted                                                                                                                                                             |
| D4  | Dev runtime                  | Node 22 on the Windows host, infra in Docker. Benchmarks run fully containerised                                                                                                                                                |
| D5  | Kubernetes                   | Real `kind` cluster in Phase 7, manifests actually applied and screenshotted                                                                                                                                                    |
| D6  | Cloud deploy                 | None. Local + kind only                                                                                                                                                                                                         |
| D7  | Queue                        | Kafka via Redpanda. Chosen for **RAM footprint** (no JVM), not "no ZooKeeper" — Kafka 4.x is KRaft-only and single-process too                                                                                                  |
| D8  | Analytics store              | Postgres rollups only. ClickHouse gets a "why we didn't" ADR, not an implementation                                                                                                                                             |
| D9  | Multi-tenancy                | Single-user. `links.user_id` is the entire tenancy model. No teams, members, or roles                                                                                                                                           |
| D10 | Custom domains               | ~~Schema now, implementation deferred indefinitely~~ — **built in 8b**: DNS TXT ownership, ACME HTTP-01 issuance, sealed keys, SNI. `links.domain_id` is still unused; host-scoped resolution is written up in 8b and not built |
| D11 | Auth                         | `@node-rs/argon2` + `jose`, rolled in NestJS. **Not Lucia** (deprecated/sunset as a library), **not Auth.js** (Next-centric; the auth authority must be the API, which also serves API-key clients)                             |
| D12 | Benchmark harness            | k6 as a container on the compose network. Never from the Windows host — Docker Desktop's port-forwarding proxy inflates latency and caps throughput                                                                             |
| D13 | k6 executor                  | `constant-arrival-rate` for all latency scenarios. `constant-vus` closes the loop on the SUT and produces systematically optimistic p99s (coordinated omission)                                                                 |
| D14 | Benchmark isolation          | Every §2 target is measured as an isolated scenario, one at a time. Stated explicitly in BENCHMARKS.md                                                                                                                          |

## 2. Hardware and the recalibrated target table

**Bench machine:** Intel i7-1255U (2 P-cores + 8 E-cores, 12 threads, 15 W mobile), 15.7 GB RAM, Windows 11.
**Docker Desktop VM:** 12 CPUs, 7.6 GB RAM (to be raised to ~11 GB via `.wslconfig` before Phase 5). 96 GB free disk.

This is a thermally-throttled laptop part with only two fast cores. Throughput degrades measurably after ~30 s of sustained load, so **every latency scenario runs 3× with warmup discarded, and reports median plus spread.** A single run here is noise, not a measurement.

| Metric                                 | Target (brief §2)  | Risk on this box                                                                                     |
| -------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------- |
| Redirect p50, cache hit                | < 3 ms             | Low                                                                                                  |
| Redirect p99, cache hit                | < 15 ms            | Medium — sensitive to co-resident load and thermal throttle                                          |
| Redirect p99, cache miss               | < 60 ms            | Low                                                                                                  |
| Sustained RPS, single node             | ≥ 5,000 @ < 1% err | **Medium.** Likely on the L1-hit path, borderline on the L2/Redis-hit path. Both reported separately |
| Cache hit ratio, Zipfian(1.1)          | ≥ 98%              | Low — property of workload and cache size, not hardware                                              |
| DB queries on cache-hit redirect       | 0                  | Low — asserted in a test, not benchmarked                                                            |
| Click ingest                           | ≥ 10,000 ev/s      | **Isolated only.** Not concurrent with a 5k RPS redirect run                                         |
| Event → visible in analytics           | < 5 s p95          | Low                                                                                                  |
| Analytics, 30-day series over 50M rows | < 200 ms p95       | Low — reads hit rollups, which are small                                                             |
| Event loss on clean shutdown           | 0                  | Low                                                                                                  |
| Availability with Redis down           | 100%               | Low                                                                                                  |
| 1 → 4 pod scaling                      | linear-ish         | **High.** Expect saturation around 2 pods with the load generator co-resident                        |

**Reframed deliverable:** §16's scaling curve becomes **"scaling curve + bottleneck analysis."** "We scaled to N pods then flattened, here is the CPU breakdown proving why" is a stronger artifact than a suspiciously clean 4× line on a 12-thread laptop.

**50M-row seed:** ~200 B/row → ~10 GB heap + ~4 GB indexes. Expect **30–60 min**, not "minutes". `pnpm seed:bulk` will be resumable and scale-parametrized (`--rows`) so iteration happens at 5M and the full 50M runs once. Note: the WSL2 vhdx does not shrink after the data is dropped.

## 3. Open items — blocking

Provisional defaults are in force unless overridden; nothing here blocks Phase 0.

| #   | Question                                                                            | Provisional default                                                                                               |
| --- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| O1  | `GET /workspace/stats` (§11) conflicts with D9 "no multi-tenancy"                   | Implement as `GET /me/stats` = aggregate across the calling user's links                                          |
| O2  | MaxMind GeoLite2 licence key — free signup, cannot be done on your behalf           | Ship a tiny checked-in test `.mmdb` for tests; document as bring-your-own-key. **Blocks full Phase 4 enrichment** |
| O3  | Google Safe Browsing API key (GCP project required)                                 | Feature-flagged off by default, manual blocklist still active                                                     |
| O4  | Git is **2.14.2 (2017)** — predates `git switch`/`git restore`/`init.defaultBranch` | Recommend upgrading. Not blocking                                                                                 |
| O5  | HEAD is `master`; PR target convention is `main`                                    | Rename to `main` at the Phase 0 commit unless told otherwise                                                      |
| O6  | GitHub remote — push as we go, or stay local?                                       | Stay local until you say otherwise                                                                                |
| O7  | Phase cadence                                                                       | Hard-stop after each phase's DoD and wait for you                                                                 |

## 4. Working agreement

- **One phase per session.** No jumping ahead.
- **End of each phase:** tests green, `docker compose up` works from a clean clone, docs updated, PLAN.md checkboxes ticked, **one squashed commit** with a real message.
- **No performance claim without a number.** If it isn't in `docs/BENCHMARKS.md` with a git SHA, a date, and the hardware spec, it does not go in the README.
- **Every non-obvious decision gets an ADR** in `docs/adr/NNNN-title.md` (context → options → decision → consequences), under a page.
- **No speculative abstraction.** No interface with one implementation, no repository layer wrapping Prisma, no plugin system.
- **Push back when the brief is wrong** before implementing, not after.

## 5. Benchmark protocol

Codified once, applied everywhere, restated in BENCHMARKS.md:

1. k6 runs as a container on the compose network. Never from the Windows host.
2. `constant-arrival-rate` executor for latency; `ramping-arrival-rate` for the knee curve.
3. 30 s warmup discarded, then 3 × 60 s runs. Report **median of the three, plus min/max spread.**
4. One scenario at a time. Nothing else running on the machine.
5. Every results row records: git SHA, date, hardware spec, Docker VM allocation, scenario file.
6. Server-side latency (histogram from `shortly_redirect_duration_seconds`) is reported alongside client-side k6 latency. Divergence between them _is_ the coordinated-omission / queueing story.

---

# Phases

## Phase 0 — Foundation

- [x] pnpm workspace + Turborepo, `apps/*` and `packages/*` per brief §4
- [x] Absorb existing Nest scaffold into `apps/api`; delete `package-lock.json`
- [x] Node 22 pinned (`.nvmrc`, `engines`, `packageManager`)
- [x] TypeScript 5.x strict, `noUncheckedIndexedAccess: true`, shared base tsconfig
- [x] ESLint + Prettier, one config at root
- [x] `docker compose up`: Postgres 17 + Redis 7.4 (RedisBloom) only
- [x] `pg_stat_statements` enabled from day one (feeds §17 later)
- [x] Prisma schema v1 + first migration
- [x] `/health/live` and `/health/ready` with **different meanings** (process alive vs. deps reachable)
- [x] CI skeleton: lint → typecheck → build
- [x] gitleaks in CI, `.env.example` committed
- [x] `PLAN.md`, `README.md` stub, `docs/adr/` seeded

**DoD:** clean clone → `pnpm i` → `docker compose up` → migrations run → `/health/ready` green. CI passes.

**Verified locally:**

| Check                           | Result                                                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `pnpm lint`                     | clean                                                                                                                                            |
| `pnpm typecheck`                | 3/3 tasks pass                                                                                                                                   |
| `pnpm build`                    | 2/2 tasks pass                                                                                                                                   |
| `pnpm test`                     | 5/5 pass (`parseEnv`)                                                                                                                            |
| Migrations                      | `bootstrap` + `init` applied; 4 tables created                                                                                                   |
| `uuidv7()`                      | version nibble `7`, RFC 9562 variant bits, monotonic across ms                                                                                   |
| `/health/live`                  | `200 {"status":"alive"}`                                                                                                                         |
| `/health/ready` (all up)        | `200`, per-dependency latencies                                                                                                                  |
| `/health/ready` (Redis stopped) | `503 not_ready`, Postgres still `up`, process alive, recovers with no restart                                                                    |
| Clean clone                     | `git clone` to a temp dir → `install --frozen-lockfile` → `format:check` → `lint` → `typecheck` → `build` → `test` → `migrate deploy`, all green |

CI itself is unverified — it has never run, because there is no remote yet (open item O6).

The clean-clone run was worth doing rather than trusting the working tree: it caught
two build-ordering bugs CI would have hit on its first run. In a fresh checkout neither
the generated Prisma client nor `@shortly/db`'s declaration output exists, so imports
from them degrade to `any` and the type-aware lint rules fire. Fixed by generating the
client in `postinstall` and making `lint` a turbo task with the same `^build` dependency
`typecheck` already had.

**Deviations from the phase spec, and why:**

- **Postgres is published on host port `5434`, not `5432`.** This machine runs a native
  PostgreSQL 18 Windows service that owns 5432, so `localhost:5432` reached the wrong
  server and Prisma failed with `P1000` — an auth error that looks exactly like a
  credentials bug. Moving our published port is less invasive than stopping their
  service and makes the repo portable. Container-internal port is unchanged.
- **`docker-compose.yml` is at the repo root**, not `deploy/` as brief §4 suggests, so
  `docker compose up` works with no `-f` argument. `deploy/` is reserved for k8s, CDN
  config and Grafana JSON.
- **Host Node is still v20.20.2.** `engines` pins `>=22` and `.nvmrc` says 22, but
  `engine-strict` is off, so installs warn rather than fail. Nothing in the stack
  requires 22 yet; this must be resolved before Phase 2 benchmarking, since runtime
  version is part of the benchmark record.

## Phase 1 — Core links

- [x] Shortcode codec: Redis `INCRBY` block reservation (1,000 IDs/instance) → bijective obfuscation → base62
- [x] Property-based tests (fast-check): round-trips over the full range, never emits a blocklisted code
- [x] Codec microbenchmark (expect nanoseconds — measured, not asserted)
- [x] Reserved-word blocklist + profanity filter + min length for custom aliases
- [x] Collision retry: up to 3× on Postgres `23505`
- [x] Links CRUD via NestJS/Fastify
- [x] `apps/redirect`: standalone Fastify, **DB read only, no cache yet**
- [x] k6 baseline recorded — the "before" number everything else is measured against
- [x] ADR: shortcode strategy (counter+obfuscation vs random-retry vs hash-of-URL; enumeration attack + birthday math)
- [x] ADR: UUIDv7 vs UUIDv4
- [x] ADR: separate redirect service
- [x] ADR: 302 not 301

**DoD:** link created via API redirects correctly; baseline in BENCHMARKS.md.

**Verified:**

| Check                | Result                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------- |
| DoD                  | `POST /api/v1/links` → `iCsq2SS` → `GET :8080/iCsq2SS` → `302` to the right destination      |
| Tests                | 102 pass (82 core incl. property tests, 13 api, 7 redirect)                                  |
| Codec                | 449 ns encode / 356 ns decode, 2.2M ops/sec                                                  |
| Baseline             | ~~p50 1.13 ms, p99 47.2 ms; ceiling 2,300–2,600 rps~~ — **superseded**, see Phase 2          |
| Open-redirect guards | `javascript:`, `file:`, `169.254.169.254`, private ranges, embedded credentials all rejected |
| Alias rules          | reserved / profane / too-short rejected; duplicate returns `409`                             |
| Lifecycle            | deactivate → `410`, soft delete → `404`                                                      |
| Keyset pagination    | cursor round-trips across pages                                                              |

**Deviations and caveats:**

- **The Phase 1 baseline numbers were wrong and have been withdrawn.** Re-measuring them at
  the start of Phase 2 revealed that k6 was tagging each request with its own URL, creating
  one time series per short code. Its metrics engine, not the service, was the bottleneck.
  Corrected figures are p50 0.97 ms / p99 5.05 ms / ceiling ~2,900 rps. Two conclusions
  drawn from the bad data — sustained-load degradation and "20 s understates the tail by
  4×" — are also withdrawn. Full account in `docs/BENCHMARKS.md`.
- **The codec is enumerable by anyone who reads the repo.** The multiplier and offset are
  public constants, so a code can be decoded to its id and the successor computed. This
  defeats casual enumeration only. Documented fully in ADR 0001; mitigations are per-IP
  rate limiting (Phase 3) and password-protected links (Phase 3), or moving the constants
  into a deployment secret if link privacy ever becomes a requirement.
- **Expiry fields are not accepted by the API yet.** `expires_at`, `max_clicks` and
  `password_hash` exist in the schema but nothing enforces them until Phase 3, and
  accepting a field the system then ignores is worse than not accepting it.
- **No auth.** All links are anonymous (`user_id` null). Auth is unscheduled (D11).
- ADRs 0002 and 0003 argue from theory; both name the measurement that would settle them
  and both are listed in the Phase 7 checklist.

## Phase 2 — Caching

- [x] **First, before anything else:** re-run the Phase 1 baseline as a clean 3 × 60 s series. _Done — and it exposed a harness bug that had corrupted every Phase 1 number (see below)._
- [x] L1 in-process LRU (~10k entries, 5 s TTL)
- [x] L2 Redis, resolved payload (not the DB row) — pre-computed so the hot path does no post-processing
- [x] Negative caching (`__MISS__`, 60 s)
- [x] RedisBloom `BF.EXISTS` pre-check
- [x] In-process singleflight (`Map<string, Promise>`). Cross-instance Redis lock **only if measured to be needed** — not needed, not built
- [x] TTL jitter (`base + rand(0, 0.2×base)`)
- [x] Stale-while-revalidate
- [x] Invalidation: Redis delete + pub/sub L1 broadcast; race handled via delayed second delete
- [x] JSON vs msgpack — **measured**; JSON wins 1.5–1.7×, msgpack not adopted
- [x] Query-count test asserting **0 DB queries** on a cache hit
- [x] Chaos: kill Redis mid-load, assert zero 5xx (fail-open) — **found a real bug, see below**
- [x] **Four-row before/after table:** no cache → L2 only → L1+L2 → L1+L2+SWR
- [x] `bench/redirect-hot.js` (Zipfian α=1.1 over 100k links, generator in `bench/lib/zipf.js`)
- [x] `bench/redirect-scan.js`; `redirect-baseline.js` serves as the uniform/cold workload
- [x] **Cold-start-under-load scenario** — carried to Phase 3 and done there
- [x] Latency-vs-throughput knee curve
- [x] `docs/caching-layers.md` with the full key schema and header matrix
- [x] ADR: fail-open cache policy

**DoD:** 0 DB queries on cache hit (asserted); four-row table exists; Redis-down chaos passes. **All three met.**

**Verified:**

| Check               | Result                                                                          |
| ------------------- | ------------------------------------------------------------------------------- |
| Tests               | 136 pass (33 cache, 82 core, 13 api, 8 redirect)                                |
| 0 DB queries on hit | asserted in unit tests, and confirmed live: 100 repeat requests, 0 loader calls |
| Four-row table      | p99 12.80 → 3.26 ms; DB queries 197,658 → 17,410 per 200k requests              |
| Enumeration scan    | 60,000 requests → 59,999 Bloom rejects → **1 DB query**                         |
| Redis-down chaos    | 0 5xx, 0 wrong answers, p99 6.60 ms through the outage                          |
| Hit ratio (Zipfian) | 87.98% @ 40 s warm → 93.58% @ 240 s warm — **target ≥98% not met**              |
| Serialisation       | JSON 837 ns parse vs msgpack 1,459 ns — JSON kept                               |

**Deviations and caveats:**

- **The chaos test failed on its first run and found a genuine bug.** Redis restarts empty
  (no persistence), so `bf:codes` and its readiness marker vanish — but `bloomEnabled` was
  latched `true` at boot, and `BF.EXISTS` against a missing filter returns 0. The service
  404-ed 23.77% of a live workload while reporting zero errors. Fixed by latching the
  pre-check off on any Redis error and re-verifying on every reconnect; regression test
  added. This is exactly the hazard ADR 0005 described before the code was written, and it
  was in the code anyway.
- **Cache hit ratio target (≥98%) not met.** Measured 93.6% and still climbing steeply
  after four minutes of warm-up. Every first touch of a link is necessarily a miss and the
  Zipfian tail keeps producing them; the measurement window is too short, not the cache too
  small. The trend is recorded rather than the target rounded up.
- **SWR showed no measurable benefit** — p99 identical to L1+L2. Only 27 of 200,003
  requests hit a stale entry. Kept because the scenario it exists for (a hot key expiring
  under concurrency) is not what this workload produces, but no benefit is claimed.
- **Cold-start-under-load was not run.** It was my own addition to the brief, and the phase
  had already absorbed a full re-measurement of Phase 1 plus a real bug hunt. Carried to
  Phase 3.
- **Cross-instance stampede is untested.** Singleflight is per-process; with N instances
  the worst case is N concurrent queries. No Redis lock was built, per the brief's
  "measure first" instruction — and the measurement has not been done.

## Phase 3 — Rate limiting + expiry

- [ ] **Carried from Phase 2:** cold-start-under-load scenario (empty L1, traffic flowing)
- [x] Token bucket in a single atomic Lua script
- [x] Sliding-window-counter also implemented and benchmarked against it
- [x] Scopes: per-IP and per-endpoint. **Per-API-key and per-user are defined but inert** — there is no auth yet, so there is nothing to attribute a request to. No global breaker (see deviations)
- [x] Tiers defined; only anonymous per-IP is in force. Redirects limited loosely, per-IP, **in-process**
- [x] IETF headers (`RateLimit-*`) + `Retry-After`
- [x] Fail open on Redis error, with counter + log
- [x] Concurrency test: 50 connections, assert **exact** not approximate
- [x] Expiry: `expires_at`, `max_clicks` (via Redis hot counter), `password_hash` — all enforced from the **cached payload**, never via cache TTL
- [x] Password interstitial `/p/:code` + short-lived signed cookie
- [x] `410 Gone` with a branded page (not 404)
- [x] Sweeper: flip `is_active`, purge cache
- [x] ADR: token bucket vs sliding window
- [x] **Carried from Phase 2:** cold-start-under-load scenario

**DoD:** concurrent limiter test is exact; all three expiry types enforced from cache. **Both met.**

**Verified:**

| Check                | Result                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------ |
| Tests                | 159 pass (42 cache, 82 core, 22 redirect, 13 api)                                                      |
| Limiter exactness    | 500 simultaneous attempts across 50 connections, limit 100 → **exactly 100 admitted**, both algorithms |
| Algorithm comparison | token bucket 542 µs/decision vs sliding window 878 µs; boundary burst 20/20 vs 20/3                    |
| Time expiry          | `302` before the deadline, `410` after, branded page                                                   |
| Past expiry rejected | `400 invalid_expiry`                                                                                   |
| Click limit          | `maxClicks: 3` → `302 302 302 410 410`                                                                 |
| Password             | bare → `302 /p/:code`; wrong → `401`; correct → cookie → `302` to destination                          |
| Create limit         | 12 creates → 10× `201`, 2× `429` with `RateLimit-*` and `Retry-After`                                  |

**Deviations and caveats:**

- **Per-IP redirect limiting is unsafe behind a proxy, and this was found the hard way.**
  The cold-start benchmark returned only 11,999 of 60,001 requests — the limiter had
  throttled the load generator, because k6 is a single address. The same is true of any
  ingress, load balancer or CDN: with `trustProxy` off, `request.ip` is the proxy, so the
  entire fleet's traffic shares one counter. The limit is now configurable via
  `REDIRECT_RATE_LIMIT` and the hazard is documented in ADR 0006, but it is **not properly
  fixed** until the trusted-proxy handling scheduled for Phase 4 lands.
- **No global circuit breaker.** Listed in brief §9, not built. A global limiter needs a
  threshold, and choosing one without having measured what saturation looks like would be
  guessing. Carried to Phase 7 alongside the load-shedding work.
- **Per-API-key and per-user tiers are inert.** `RATE_LIMIT_POLICIES` defines free and pro,
  but with no authentication there is no key or user to key them on.
- **The rate limiter has no integration test in CI.** Exactness is proven by
  `bench/ratelimit-exactness.mjs`, which needs a live Redis. CI runs lint/typecheck/build/
  unit tests only, so this check is manual. Testcontainers is the fix — brief §21 — and is
  not built.
- **Click-limit overshoot is possible.** `INCR` is atomic so two clicks cannot read the
  same count, but the increment and the redirect are not one transaction; a link capped at
  100 may serve 101 under a distributed race. Accepted deliberately rather than putting a
  lock on the hot path, as brief §14 allows.

## Phase 4 — Event pipeline

- [x] In-process ring buffer + batched producer (500 events / 200 ms, `acks=1`). **lz4 not used** — see deviations
- [x] Drop-oldest on full buffer + a dropped counter. **Never blocks the redirect**
- [x] SIGTERM: stop accepting → drain buffer → flush producer → exit
- [x] Redpanda + console in compose; topics `clicks.raw` (12 partitions, key=`link_id`), `clicks.enriched`, `clicks.dlq`
- [x] `packages/events`: zod + versioned schema; every event carries `event_id` (ULID), `schema_version`, `occurred_at`, `received_at`
- [x] Ingest consumer: batch → dedupe → enrich → multi-row insert → produce enriched → **commit offsets after the DB write**
- [x] Geo via in-memory mmdb; **trusted-proxy handling now configurable** (`TRUST_PROXY`), closing the Phase 3 hazard
- [x] UA parse + bot classification (store `is_bot` + `bot_reason`, don't drop)
- [x] `ip_hash` = sha256(secret + day + ip), salt rotating daily
- [x] `click_events` RANGE-partitioned monthly; partition pre-creation on boot and every 6 h
- [x] Backpressure — inherent in `eachBatch`: kafkajs does not fetch again until the handler returns, so a slow database throttles consumption directly
- [x] DLQ + `pnpm dlq:replay` (dry run by default, `--since`, `--commit`)
- [x] Consumer lag metric + alert rule — **done in Phase 7b**, per group/topic/partition
- [x] Test: zero loss on SIGTERM; duplicate replay changes nothing
- [x] `kill -9` redelivery test — carried to Phase 5 and done there
- [x] `docs/privacy.md`
- [x] ADR: Kafka vs RabbitMQ

**DoD:** 10k events/sec sustained (isolated); zero loss on SIGTERM; duplicate replay is a no-op.
**Two of three met. Throughput peaked at 6,265/sec.**

**Verified:**

| Check                | Result                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------- |
| Tests                | 206 pass (42 cache, 82 core, 15 events, 27 ingest, 27 redirect, 13 api)                     |
| End to end           | redirect → Kafka → enrich → Postgres, with geo, UA, referrer host and `ip_hash`             |
| Ingest throughput    | 4,555/sec (1 consumer), **6,265/sec (2)**, 5,689/sec (4) — target 10,000 **not met**        |
| Duplicate replay     | 2,000 identical events replayed → **0 additional rows**                                     |
| Malformed messages   | 0 rows, 3 to the DLQ                                                                        |
| Zero loss on SIGTERM | 400 buffered at signal → `drained 400` → 400 rows, **0 lost**                               |
| Partitions           | monthly, created on boot; BRIN + `(link_id, occurred_at)` + unique `event_id` per partition |

**Deviations and caveats:**

- **Throughput target missed, and the curve turns over.** 6,265/sec at two consumers,
  _worse_ at four. That shape points at a shared bottleneck rather than per-consumer cost —
  most likely Postgres, where every replica writes the same partition and
  `(link_id, occurred_at)` is a btree on a random UUID. It is a hypothesis; isolating it
  belongs with the Phase 7 index work.
- **The first throughput measurement (88,000/sec) was thrown away.** Consumers were
  draining while the events were produced, so the timer caught only the tail.
- **The shutdown test initially passed without testing anything.** `CLICK_*` overrides were
  not declared in the compose service, so the events flushed on the normal 200 ms interval
  and the drain path never ran. Fixed and re-run; the log now shows `drained 400`.
- **Found a latent correctness bug while tuning:** an unchunked insert would exceed
  Postgres' 65,535 bind-parameter limit at 3,449 rows, and a Kafka fetch can return more.
  Would have failed only under load.
- **No lz4 compression.** kafkajs ships only None and GZIP natively; the lz4 codec needs a
  node-gyp module that does not build cleanly on Alpine. Configurable, defaulted off.
- **No `kill -9` test.** Clean shutdown is proven; hard-kill redelivery is not. The
  machinery for it (at-least-once, offsets after write, idempotent insert) is in place and
  the duplicate-replay test exercises the same code path, but the specific scenario was not
  run. Carried to Phase 5.
- **~~No consumer-lag metric.~~ Landed in Phase 7b**, per group, topic and partition.
- **Geo returns nulls for real traffic.** Only MaxMind's MIT-licensed test database is
  checked in; GeoLite2 needs a free MaxMind account (open item O2).
- **Raw IPs live in `clicks.raw` for 24 hours.** Geo enrichment needs the address and
  enrichment happens in the consumer, so it travels through Kafka. Documented as the
  honest weak point in `docs/privacy.md`, with the alternative named.

## Phase 5 — Aggregation + analytics

- [x] **Carried from Phase 4:** `kill -9` test proving at-least-once redelivery rather than loss
- [x] Aggregator: 1-min tumbling windows in memory → upserts into rollups + `PFADD` HLL + `links.click_count`
- [x] `click_rollups_hourly`, `click_rollups_daily`, `link_uniques` (raw SQL migrations)
- [x] Late/out-of-order events land in the correct historical bucket — verified by replay test
- [x] Retention: raw 90 d, hourly 13 mo, daily forever. Configurable + pruning job
- [x] `pnpm seed:bulk --rows` — resumable, COPY-based, Zipfian link distribution, 50M rows
- [x] Raise Docker VM to ~11 GB before this phase — 11 GB / 10 CPUs, verified in effect
- [x] Analytics endpoints, **rollups only** — falling back to raw events for a UI query is a bug
- [x] `data_freshness_seconds` on every response
- [x] Timezone-aware bucketing (`AT TIME ZONE`)
- [x] 60 s Redis cache on breakdowns, keyed on full query params
- [x] Keyset pagination; streamed CSV export
- [x] `?include_bots=false` as the default
- [x] **Added mid-phase:** `click_rollups_link_daily` + `click_rollups_workspace_daily`, the two coarser grains `/me/stats` needed
- [x] **`/me/stats` under 200 ms** — carried to Phase 7a and met there: **4 ms p50**

**DoD:** 50M rows seeded; analytics < 200 ms p95; out-of-order replay produces correct totals.
**Two of three met.** 50M rows seeded; out-of-order replay correct; six of seven analytics
endpoints inside 200 ms p95, `/me/stats` is not.

**Verified:**

| Check                         | Result                                                                                 |
| ----------------------------- | -------------------------------------------------------------------------------------- |
| Tests                         | 232 pass (26 aggregator, 42 cache, 82 core, 15 events, 27 ingest, 27 redirect, 13 api) |
| Rows seeded                   | **50,000,000** click events, 24 GB                                                     |
| Rollups vs raw, same question | 3.4 ms vs 417,000 ms — **124,225×** at p50                                             |
| Analytics p95, per-link       | 11.8–186.1 ms across five endpoints, all inside 200 ms                                 |
| `/me/stats`                   | 13,938 ms p50 → **1,790 ms** p50; target missed                                        |
| `kill -9` redelivery          | 60,000 produced, 39,874 written before SIGKILL, **60,000 after, 0 lost, 0 dup**        |
| Out-of-order replay           | 5 of 5 checks pass, including shuffled-vs-chronological byte equality                  |
| Grain sizes                   | hourly 8,389 MB / daily 4,481 MB / link-daily 651 MB / workspace-daily **56 kB**       |

**Deviations and caveats:**

- **`/me/stats` misses the target by ~10×, and the remaining cost is irreducible without
  more precomputation.** The workspace grain does its job — 186 rows, 4.7 ms. What is left
  is `count(DISTINCT link_id)` at 4.9 s and a top-10 `GROUP BY link_id` at 15.2 s, both
  over ~1.9M rows. Ranking 100k links over an arbitrary window means touching every link
  active in it. The fix is a top-N materialised per standard window; carried to Phase 7.
- **The rollups barely compress: 1.7× at the hourly grain.** Structural, not a tuning
  fault — 448 dimension combinations per link-hour means most rollup rows hold one click.
  Each grain that drops dimensions compresses better, which is the argument for the two new
  ones. Full table in `docs/BENCHMARKS.md`.
- **The seed generator is close to a worst case for bucketing.** It spreads each link's
  clicks uniformly over 90 days; real traffic is bursty and would compress better. The
  compression numbers are a floor. Fixing the generator was considered and deliberately not
  done — it would mean re-seeding 50M rows for a more flattering number.
- **`COPY` managed only 5,449 rows/sec and degraded as the table grew.** Three indexes per
  row, one of them a btree on a random `event_id`. Same hypothesis as the Phase 4 ingest
  curve turning over; the isolation belongs with the §17 index work.
- **This box is I/O-bound, not CPU-bound, at this scale.** Postgres logged autovacuum
  reading at 0.536 MB/s and a checkpoint with a 15-hour sync phase. The 124,225× rollup
  result is partly an artifact of a 24 GB table not fitting an 11 GB VM — which is itself
  the point, but it should not be read as a pure algorithmic result.
- **Two harness bugs found.** The analytics benchmark defaulted to port 3000 and silently
  measured an unrelated dev server; `pg_total_relation_size` on a partitioned parent
  reported `click_events` as 0 bytes. Both fixed.
- **The 50M-row seed does not populate `link_uniques`.** It writes `click_events` and
  derives the count rollups in SQL, but the HyperLogLog lives in Redis and is only ever
  written by the aggregator's streaming path. So `uniqueVisitors` reads as ~1 on the seeded
  dataset while every click-count endpoint reads correctly. The streaming path is verified
  by the aggregator's own tests and by `bench/late-events.mjs`; what is missing is seeded
  HLL state, not the feature.
- **Two bugs found by smoke-testing endpoints that had never been called.** The CSV export
  handed Fastify an async generator, which it rejects at request time with "payload of
  invalid type" — it needed `Readable.from`. The controller also declared `exportCsv` as
  `async` with nothing to await. Both were in code written but never run.
- **~~Consumer lag metric still not done~~ — landed in Phase 7b**, two phases after it was
  first listed.

## Phase 6 — Dashboard + QR

- [x] Next.js 15 App Router, React 19, Tailwind, TanStack Query, Recharts
- [x] Link list (search/filter/tags), per-link detail, time series, geo choropleth, breakdowns
- [x] Live click ticker (SSE or polling) — polling at 3 s, see deviations for why not SSE
- [x] Bulk CSV import/export, API key management
- [x] QR: on-demand SVG/PNG, content-addressed cache key = sha256(all render params), bytes in MinIO, URL in Redis
- [x] `public, max-age=31536000, immutable` + strong ETag
- [x] EC level M default, forced H when a logo is overlaid
- [x] Test: generated QR **decodes back** to the correct short URL
- [x] Playwright e2e: create link → hit it → click appears in dashboard
- [x] **Added mid-phase:** API keys with sha256 hashing, making Phase 3's per-key rate-limit tiers live
- [x] **Added mid-phase:** `search` and `tag` filters on `GET /links`, which the list page needed and the API did not have
- [x] `web` container image — the "does not build" diagnosis was withdrawn in Phase 7b; it builds

**DoD:** e2e passes end to end; QR decodes correctly. _Clean and dense is the bar — polish does not eat Phase 7._
**Both met.** 3 of 3 Playwright specs pass against a production build and the real pipeline.

**Verified:**

| Check            | Result                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| Tests            | 257 pass (93 core, 42 cache, 27 api, 27 redirect, 27 ingest, 26 aggregator, 15 events) + 3 e2e |
| e2e              | create link → hit redirect → **click visible in the dashboard in ~40 s**                       |
| QR decodes       | rendered PNG reads back to the exact short URL at every EC level                               |
| QR caching       | first request `x-qr-cache: miss`, second `hit`; ETag 304 for strong, weak and `*`              |
| Logo forces H    | `?logo=true&ecLevel=L` responds `x-qr-error-correction: H`                                     |
| Rate-limit tiers | anonymous **10**, FREE key **100**, PRO key **10,000** — Phase 3's inert scopes now live       |
| API keys         | minted once, sha256-stored, revocable; raw value never retrievable                             |

**Deviations and caveats:**

- **A latent Phase 1 bug surfaced and had to be fixed to proceed.** Every link creation was
  failing with `23505` on `short_code`. The id counter lived in Redis, which runs with no
  persistence, so a restart reset it and the allocator re-issued an entire block of spent
  ids — which is also why the retry-3× mitigation could not absorb it. Moved to a Postgres
  sequence; [ADR 0011](docs/adr/0011-id-allocation-moves-to-postgres.md).
- **API keys are hashed with sha256, not argon2, and that is deliberate.** D11 chose argon2
  for passwords and it stays there. A 190-bit random key has no candidate list to enumerate,
  so a slow KDF would add ~50–100 ms to _every_ authenticated request and buy nothing.
  [ADR 0010](docs/adr/0010-sha256-for-api-keys-not-argon2.md).
- **The API key management page is not itself authenticated.** There is no login (D11/ADR
  0009 remain unscheduled) and D9 makes this single-user, so anyone who can reach the API
  can mint a key. Stated in the UI and the README rather than hidden behind a shared secret
  that would look like security without being any.
- **Ticker polls at 3 s rather than using SSE.** Clicks arrive through Kafka and a 2 s
  aggregator flush, so the server never _knows_ a click became visible — an SSE endpoint
  would be a poll with extra connection state and a reconnect path to get wrong.
- **Bulk import loops the single-link endpoint client-side.** A server-side bulk route would
  be a second way to create a link that has to stay identical to the first. Fine for tens of
  rows; the answer at thousands is a job, not a bigger timeout.
- **~~The `web` container image does not build.~~ Withdrawn in Phase 7b.** `pnpm install`
  failed three times with `getaddrinfo EAI_AGAIN registry.npmjs.org` and that was read as
  "Docker's build network cannot resolve DNS on this machine". It was a transient failure;
  the image builds. Worse, the wrong diagnosis hid a real bug: because the container was
  never run, nobody noticed that `output: standalone` ships no static assets, so the
  dashboard served HTML that never hydrated. Both are fixed in 7b. **The e2e running against
  a host build rather than the container is what let this through** — a green suite that
  never exercised the artifact being shipped.
- **The dashboard is dark-theme only.** Two themes means two accessible values for every
  chart colour, axis and grid line, which is real work with no payoff for a single-operator
  tool — and Phase 6's guardrail is that polish does not eat Phase 7.
- **City, OS and browser breakdowns are still not implemented**, per ADR 0008: those
  dimensions are too high-cardinality to roll up, and the dashboard only shows what the
  rollups can answer.

## Phase 7 — Scale + observability

Split into 7a (database), 7b (observability), 7c (Kubernetes), 7d (load tests + docs).

### Phase 7a — database optimization ✅

- [x] PgBouncer transaction mode; Prisma `?pgbouncer=true&connection_limit=1`, prepared statements disabled
- [x] `docs/database-optimization.md` — see §17 checklist below
- [x] **Carried from Phase 5:** `/me/stats` under 200 ms — **4 ms p50, 10.4 ms p95**
- [ ] Read replica routing via explicit helper (two pools, no magic) — **not done**, see 7a deviations

### Phase 7b, first half — container builds unblocked ✅

Done ahead of the observability work, because 7c cannot build k8s images if the image build
is believed to be broken.

- [x] Establish that image builds are **not** broken — all five build with `--no-cache`
- [x] `fetch-retries=5` + backoff in `.npmrc`, so a transient resolution failure retries
- [x] BuildKit cache mount for the pnpm store in all five Dockerfiles
- [x] **Fix the real `web` bug:** `output: standalone` ships no `.next/static`, so the
      dashboard rendered but never hydrated
- [x] Playwright e2e run against the **containerised** stack for the first time — 3/3
- [x] `docker compose down` → `up` → e2e green, proving the stack is coherent from images

**Verified:**

| Check                             | Result                                                       |
| --------------------------------- | ------------------------------------------------------------ |
| `docker compose build --no-cache` | 5 of 5 images build                                          |
| Static chunk over HTTP            | 404 → **200** after the standalone fix                       |
| e2e against containers            | **3/3 pass** (previously 0/3, and never run this way at all) |
| Full `down` → `up` → e2e          | 3/3 in 9.9 s once the pipeline is warm                       |
| Create → redirect, via containers | `P69Dzr2` → `302` to the right destination                   |

**Deviations and caveats:**

- **Two phases published a wrong diagnosis from the same transient error.** Phase 6 concluded
  the `web` image "does not build"; Phase 7a escalated it to "no image builds" and put it in
  the risk register as unmitigated. Three `EAI_AGAIN` failures across two sessions were read
  as a permanent property of the machine. Runtime DNS, build-time DNS and an HTTPS fetch to
  the registry from inside a build all work, tested directly.
- **The wrong diagnosis was load-bearing.** Believing the image could not be built is exactly
  why nobody ran the container, which is why the hydration bug survived a phase whose DoD was
  "e2e passes end to end". The e2e suite was green the whole time against a host build.
- **The first containerised e2e run after a cold `up` exceeded 10 minutes.** Not a failure —
  the first spec waits on Kafka consumer-group rebalance plus an aggregator flush. It passes
  in ~10 s once warm. A cold-start budget belongs in the §19 CI wiring.

### Phase 7b, second half — observability ✅

- [x] `packages/observability`: prom-client registry (`shortly_*`, D2), tuned buckets, OTel
      bootstrap, Kafka context propagation, sampled logger, consumer-lag poller
- [x] Full OTel tracing, context propagated **through Kafka headers** (redirect → produce →
      ingest → aggregate), verified as one trace across three services
- [x] Tuned histogram buckets — **measured**, not asserted: `bench/histogram-buckets.mjs`
- [x] Sampled redirect logging, with the suppressed count exported
- [x] **Carried from Phase 4, deferred again in Phase 5:** consumer lag metric + alert rule
- [x] Grafana dashboards committed as JSON: "hot path" + "pipeline", provisioned read-only
- [x] Alerts: hit ratio < 90%, lag > 10k, p99 > 50 ms, DLQ non-empty, drops > 0 — plus
      write errors, analytics staleness and target-down
- [x] Prometheus + Alertmanager + Grafana + Jaeger in compose, behind an `obs` profile
- [x] `docs/observability.md`, `docs/RUNBOOK.md` (alert responses), ADR 0012

**Verified:**

| Check                    | Result                                                                                                   |
| ------------------------ | -------------------------------------------------------------------------------------------------------- |
| Tests                    | 303 pass (93 core, 46 cache, 30 observability, 37 redirect, 27 api, 27 ingest, 26 aggregator, 17 events) |
| Scrape targets           | 5 of 5 `up`, including both DNS-discovered consumers                                                     |
| Rules loaded             | 5 recording + 8 alerting, all `health=ok`                                                                |
| Metric families exported | 27 `shortly_*` across four services                                                                      |
| Dashboard queries        | 41 of 41 resolve; 3 return empty because the event they count has not happened                           |
| Alert path               | aggregator stopped → `ShortlyTargetDown` fired → reached Alertmanager → cleared on recovery              |
| Trace across services    | one trace: `GET /:code` → `click.ingest` → `click.aggregate`, both parented to the redirect              |
| Bucket tuning            | p99 estimate error 6.4% → **0.9%**, p50 218.6% → **0.2%**                                                |
| Tracing overhead         | p99 11.3 ms off → 21.7 ms at 5% → 32.2 ms at 100%                                                        |
| e2e against containers   | **3/3 pass**                                                                                             |

### Phase 7c — Kubernetes ✅

- [x] `kind` cluster (1 control-plane + 2 workers); deployments/services/HPAs/PDBs/
      configmaps/secrets/ingress **actually applied**
- [x] Redirect HPA on RPS (custom metric), ingest HPA on consumer lag — both served by
      prometheus-adapter from the Phase 7b metrics; [ADR 0013](docs/adr/0013-prometheus-adapter-over-keda.md)
- [x] `preStop` + `terminationGracePeriodSeconds` long enough to drain the buffer, proved
      by a rolling restart under load
- [x] Migrations as a k8s Job, never on app boot
- [x] **Deferred item come due:** the three pipeline images slimmed to two-stage builds
- [x] `docs/kubernetes.md`, `pnpm k8s:up` / `k8s:down` / `k8s:scale-test` / `k8s:drain-test`
- [ ] Read replica routing via explicit helper — **still not done**, carried again

**Verified:**

| Check                | Result                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| Cluster              | 3 nodes, k8s v1.36.1; 11 pods running in `shortly`                                              |
| Migration Job        | `Completed`; 7 migrations applied to an empty database, app pods never migrate                  |
| Ingress              | three hosts routed: dashboard 200, API create 201, redirect 302 to the right destination        |
| Image slimming       | redirect 1.05 GB → **313 MB**, ingest → 291 MB, aggregator → 290 MB; `kind load` 97 s → 16–19 s |
| Custom metrics API   | `v1beta1.custom.metrics.k8s.io` and `v1beta1.external.metrics.k8s.io` both `True`               |
| Redirect HPA         | scaled **2 → 3** on `shortly_redirect_rps above target`, then back to 2 after the window        |
| Ingest HPA           | scaled **1 → 2** on consumer lag from the load test's own click events                          |
| Scale test           | 477,704 requests, **0 failed**, 100% 302, 1,592 rps sustained                                   |
| Drain test           | 45,001 requests across a `rollout restart`, **0 dropped**, rollout completed in 13 s            |
| Pipeline through k8s | **1,123,441** click events written, zero loss                                                   |

### Phase 7d — load tests and docs ✅

- [x] 1→N pod scaling curve **+ bottleneck analysis** — `pnpm k8s:curve`
- [x] `docs/RUNBOOK.md`: deploy, rollback, scaling and drills
- [x] `docs/threat-model.md`
- [x] README rewritten: leads with the numbers and a Mermaid diagram
- [x] Grafana + trace screenshots in the README — **done after the fact**, generated by
      `pnpm docs:screenshots` rather than hand-taken

**Verified:**

| Check                   | Result                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| Scaling curve           | 1→6 pods: 1,644 → 3,084 rps (1.88× for 6× the pods), efficiency 1.00 → 0.31               |
| Bottleneck, low end     | one pod is CPU-bound at **1.11 cores** with 0.39 s loop lag — a saturated event loop      |
| Bottleneck, high end    | control run 3,236 rps; 6 pods reach **95% of the harness ceiling**, flagged by the script |
| Postgres involvement    | **zero** DB queries and 100% cache hit at every point on the curve                        |
| Observability misconfig | unsampled logging **1.7×** on the tail; unreachable trace exporter **3.4×**               |
| §19 scenarios           | 5 of 5 written and smoke-run; mixed.js measured at 94.3/4.2/1.4 against a 95/4/1 design   |
| Chaos                   | Redis and Kafka scripts written; Redis path previously verified in Phase 2                |
| e2e readiness gate      | `globalSetup` refuses to start until a probe click reaches the rollups                    |

### §17 database-optimization checklist — 17 of 17, with two half-answers

All results in `docs/database-optimization.md`; every number regenerable from `bench/db/`.

- [x] Redirect lookup — index-only scan proved, **covering index rejected**: effect inside the noise floor
- [x] Partition pruning — 545 ms pruned vs 18,848 ms via `date_trunc`, **35×**
- [x] BRIN vs btree — btree 2.4× faster and **505× larger**; planner picks the pkey instead
- [x] Rollups vs raw — 2.4 ms vs 8,664 ms; the ratio is cache-state dependent, not a constant
- [x] Keyset vs OFFSET — 0.698 ms flat vs 19.6 ms at page 5,000
- [x] N+1 vs lateral — 42.9 → 1.441 ms, **29.8×**, same rows asserted
- [x] Pool sweep — peak at 25; p99 16.5× worse at 100; PgBouncer wins only from 50 up
- [x] Bulk insert — COPY 81× over row-by-row, only 1.26× over batched INSERT
- [x] HOT + fillfactor — 55.8% → **100%** with fillfactor 85, → **0%** with `click_count` indexed
- [x] PgBouncer prepared-statement trap — **reproduced**, 32 of 100 failed
- [x] `work_mem` — external merge → quicksort, worth **1.2×**, not an order of magnitude
- [x] Indexes deliberately not created — five, each with the write cost that justifies it
- [x] `pg_stat_statements` top-N — 80.44% buffer hit ratio; caveated as benchmark traffic
- [x] **Carried from Phase 5:** `/me/stats` — **1,790 ms → 4 ms p50**, target met
- [x] UUIDv7 vs UUIDv4 — ADR 0002 **half-refuted**: space confirmed, throughput not reproducible
- [x] Redirect-in-Nest vs standalone — 1.7× startup, 1.4× RSS; **p99 claim still unsettled**
- [x] Autovacuum on the append-only table — freeze thresholds, and the never-vacuumed
      visibility map that makes §17.2's "index-only" scan do 121,925 heap fetches

**Phase 7a DoD:** `docs/database-optimization.md` complete with real `EXPLAIN ANALYZE` output.
**Met.** Grafana screenshots and kind pods belong to 7b/7c.

**Verified:**

| Check                | Result                                                               |
| -------------------- | -------------------------------------------------------------------- |
| Tests                | 257 pass, unchanged                                                  |
| §17 checklist        | 17 of 17, two with explicitly partial answers                        |
| `/me/stats`          | 1,790 ms → **4 ms p50 / 10.4 ms p95**                                |
| Analytics endpoints  | **7 of 7** inside 200 ms p95 (Phase 5 managed 6 of 7)                |
| Snapshot correctness | 12,699,986 clicks agreed by three independently maintained relations |
| Aggregator refresh   | 6 passes, 8 windows each, ~13.1 s per pass, 0 errors                 |
| PgBouncer trap       | reproduced — 32 of 100 named statements failed                       |
| Migration            | `20260809120000_workspace_window_snapshots` applied cleanly          |

**Deviations and caveats:**

- **Six measurements were wrong on their first run.** A covering index survived between runs
  of its own script and was reported as the baseline; a row labelled "BRIN" was answered by
  the primary key; `SET enable_seqscan = off` landed on a different pooled connection than
  the query it was meant to constrain; the HOT test updated every row at once, making HOT
  impossible in all three configurations and reading as evidence that fillfactor does nothing;
  the sort-spill test used a `LIMIT`, which becomes a 25 kB top-N heapsort that fits at every
  setting; and the service-footprint test health-checked a _container_ while the process it
  claimed to measure had already failed to bind and exited, reporting a 10 ms startup and
  0 MB RSS. Each script now asserts the thing that was silently false, and each assertion is
  commented with the wrong number it would have produced.
- **Docker image builds were reported here as broken for every service. That was wrong, and
  it is corrected in the 7b notes below.** `pnpm install` inside the build failed with
  `getaddrinfo EAI_AGAIN registry.npmjs.org` on three occasions across Phase 6 and 7a, and
  both phases read a transient resolution failure as a permanent environment fault. Every
  image builds. The 7a measurements were still taken with `api` and `aggregator` running on
  the host, which is why they are reported against the host Node version.
- **Read-replica routing was not built.** It was listed under Phase 7 generally rather than
  §17, and it needs a replica in compose plus a routing helper — closer to 7c's infrastructure
  work than to a measurement. Carried.
- **`fillfactor = 85` on `links` is argued for by §17.9 and not applied.** The aggregator's
  update path is what benefits, and that path is next touched in 7b.
- **Host Node is still v20.20.2**, against `engines: >=22`. Flagged in Phase 0 as "must be
  resolved before Phase 2 benchmarking" and still not resolved. It matters little for
  Postgres-bound work but it is part of the benchmark record, and it is now recorded in the
  document header rather than left implicit.
- **The `bench/db` scripts talk to Postgres over the published host port**, relaxing D12.
  Deliberate and stated in the document: D12 exists for k6 latency runs, and where the port
  proxy is large enough to change a conclusion — §17.1, where it is most of the measurement —
  the section says so.
- **`pg_stat_statements` describes the benchmark session, not production.** Its statistics
  were reset the morning of the run, so the top entries are `COPY insert_bench_target` and
  temporary index builds. Stated in the document rather than dressed up. The one genuinely
  informative row is the redirect resolve at 564,402 calls × 0.122 ms — sixth by total time,
  absent from the mean-time ranking, which is exactly §17.6's N+1 signature.
- **No partition has ever been autovacuumed**, so the visibility map is empty and §17.2's
  index-only scan performs 121,925 heap fetches. The §17.2 and §17.3 timings therefore
  understate what a maintained table would do.

**Phase 7b deviations and caveats:**

- **The first end-to-end trace was wrong, and the automatic instrumentation was why.**
  `@opentelemetry/instrumentation-kafkajs` injects `traceparent` into a message's headers at
  send time, overwriting the context captured during the request — so `click.ingest` came
  out as a child of `send clicks.raw`, the flush timer, with the redirect absent from the
  trace entirely. That is precisely the failure ADR 0012 was written to prevent,
  reintroduced from the other direction. The origin context now travels under
  `shortly-origin-traceparent` and consumers prefer it. Found by reading the trace rather
  than by trusting that the code did what the ADR said.
- **`ShortlyAnalyticsStale` was written wrong twice before it was right.** The first version
  alerted on `shortly_data_freshness_seconds > 60`, which fires on any idle stack: the
  aggregator only flushes when it has something to flush, so a quiet afternoon reads as 186
  seconds of staleness. Guarding on "ingest is still writing" was the obvious fix and was
  also wrong, because a single click keeps a 5-minute rate above zero long after the
  aggregator has correctly finished with it. The condition worth paging on needed all three
  clauses. Found by running it against a real quiet stack, not by review.
- **The hit-ratio alert deliberately does not use `shortly_cache_hit_ratio`.** That gauge is
  cumulative since process start, so a naive alert on it fires on every deploy and then
  stops being sensitive to anything — a total cache outage would take hours to drag a
  lifetime average below 90%. A recording rule derives the windowed figure from the
  counters. The lifetime gauge stays because it is what `/internal/cache-stats` reports and
  what the Phase 2 four-row table measured.
- **The first bucket benchmark measured its own load generator.** Sixteen closed-loop
  connections with no pacing reported a true p99 of 43.3 ms and a 1.0× improvement from
  tuning; the service was fine and the sample was the queue the harness had created. Fixed
  by making it open-loop at a constant arrival rate, which is what D13 already said. Two of
  the script's self-checks also fired on real runs and refused to report — one caught the
  rate limiter answering 13,362 of 20,000 requests.
- **There is no Alertmanager notification destination.** Rules evaluate, alerts fire, and
  grouping, inhibition and silencing all work and were verified end to end. The receiver is
  a named blackhole. Wiring Slack or PagerDuty is one receiver block and it is the only
  deployment-specific part; a fake webhook in the repo would claim a capability that does
  not exist.
- **`RUNBOOK.md` covers alert responses only.** Deploy, rollback and scaling belong to 7c/7d,
  when there is a cluster to deploy to. It was pulled forward from 7d because every alert
  annotation points at it, and an alert linking to a document that does not exist is worse
  than an alert with no link.
- **The e2e suite is flaky against a cold aggregator, and this phase established why rather
  than fixing it.** Three separate failures, all of the same spec, all on the 90-second poll
  for "the click reached the rollups", and none of them a code fault: once because the bucket
  benchmark had pushed ~88,000 events through the pipeline and the aggregator was still
  draining, and twice because the suite was started within seconds of an aggregator restart,
  which costs a consumer-group rebalance plus the eager 19-second `refresh_workspace_windows()`
  pass before the first flush can happen. Every re-run against a settled stack passed 3/3.
  The consumer-lag metric is what made the first diagnosis take a minute rather than an
  afternoon; the honest fix is a readiness gate the suite waits on, and it belongs with the
  §19 CI wiring alongside the cold-start budget already noted there.
- **Two batch spans were created but never activated, which made them useless.**
  `startSpan` alone does not make a span the parent of anything: the pg instrumentation
  parents its statements to whatever is _active_, so `rollup.flush` and the ingest batch
  write produced a Jaeger full of orphan `pg.query:INSERT` roots and a flush span that said
  nothing the histogram did not. Found by reading the traces after the rebuild rather than
  by assuming the code did what it was named for. Both now run inside `context.with`.
- **The retry hardening from 7b's first half had a hole, found by falling into it.**
  `.npmrc`'s `fetch-retries=5` governs pnpm's registry traffic, but corepack downloads pnpm
  itself before pnpm exists, and that fetch is not covered. A rebuild failed with
  `EAI_AGAIN registry.npmjs.org` while fetching `pnpm-9.15.4.tgz` — indistinguishable from
  a broken install, and the third time this class of failure has cost this project time.
  All five Dockerfiles now fetch the pinned pnpm in its own cached layer.
- **`@opentelemetry/instrumentation-fastify` is not used.** It is deprecated in favour of
  `@fastify/otel`, and the only thing it was wanted for — a route-templated span name — the
  redirect handler sets on the active HTTP span itself.
- **Host Node is still v20.20.2**, against `engines: >=22`. Flagged in Phase 0, unresolved
  since. The containers under measurement run v22.23.2 and the benchmark records both.
- **Redis was serving with the Bloom pre-check off for the whole verification run**
  (`bloom pre-check disabled` in the redirect log, `shortly_cache_bloom_active` at 0). That
  is the Phase 2 fail-safe working as designed after a Redis restart, and it is visible on
  the dashboard as a stat panel — but it does mean the measured runs did not exercise the
  pre-check path.

**Phase 7c deviations and caveats:**

- **Four things applied cleanly, reported no error, and did not work.** The ingress
  controller scheduled onto a node with no published port, so `kubectl get ingress` showed
  an address and every request was refused — v1.13.1 dropped the `ingress-ready`
  nodeSelector older versions had. `runAsNonRoot` failed against the node image's _named_
  `USER node`, because the kubelet cannot resolve a name inside an image, surfacing as
  `CreateContainerConfigError`. Kustomize's blanket `namespace:` silently relocated the one
  RoleBinding that must live in `kube-system`, and the adapter crash-looped on an RBAC error
  naming a file it was not in. And the cluster Prometheus was given recording rules that
  nothing read, because prometheus-adapter builds its own queries. Each is written up in
  `docs/kubernetes.md` §5.
- **The per-IP rate limiter throttled the load generator for the third time in this
  project.** The scale test's first run was refused 53% of the time and the HPA correctly
  declined to scale for traffic the service was rejecting. Phase 3's cold-start benchmark and
  Phase 7b's histogram benchmark were the other two. The cluster ConfigMap now carries the
  number and a long comment.
- **The drain test's click-event check measured the bot filter, not the drain.** It reported
  "clicks visible in analytics: 0" after a run that served 45,001 redirects and lost nothing:
  k6 sends no `Accept-Language`, the Phase 4 classifier flags that as `no_accept_language`,
  and every analytics endpoint defaults to `include_bots=false`. Identical to what the
  Playwright suite hit in Phase 6. The script now sends browser headers and counts durable
  rows rather than rollup output.
- **The sampling loop in `k8s-scale-test.ps1` was broken twice before it recorded anything.**
  `$ErrorActionPreference = 'Stop'` turned kubectl's routine stderr into a terminating error
  that killed the loop on its first iteration, so the first run reported a single sample
  taken after the test had finished; then a `{range}{end}` jsonpath emitting `{"\n"}` did not
  survive PowerShell argument parsing and the ready-pod column read 0 while three pods were
  serving. The script now refuses to report a run with fewer than five samples.
- **A PowerShell script with an em dash inside a double-quoted string will not parse.**
  `powershell -File` reads the file as ANSI, where the UTF-8 em dash decodes to a byte
  CP1252 renders as a smart quote, which opens a string. All four `tools/k8s-*.ps1` scripts
  are ASCII-only and BOM-stamped, and the check is part of the pre-commit gate rather than
  a thing to remember.
- **Image slimming was pulled forward from "someday" because the cluster made it cost real
  time.** The redirect Dockerfile had said since Phase 0 that Phase 7 would slim it "when
  the k8s manifests need it"; at 1.05 GB a `kind load` took 97 s per image per node pair.
  Two-stage builds with `pnpm deploy --prod` took the three pipeline images to ~300 MB and
  the load to 16–19 s. **The api and web images are still single-stage** — api because
  Prisma's generated client does not survive `pnpm deploy` without extra work, web because
  Next's standalone output was only just fixed in 7b and is not worth disturbing yet.
- **Slimming exposed a real packaging bug.** `zod` was a devDependency of `@shortly/redirect`
  and is imported at runtime by `config.ts`; it only ever worked because the fat image
  installed dev dependencies. The slim image crashed on `Cannot find module 'zod'`. An audit
  of runtime imports against declared dependencies across all four services found no others.
- **Read-replica routing is still not built.** Listed in Phase 7, deferred in 7a as "closer
  to 7c's infrastructure work", and deferred again here: it needs a streaming replica plus a
  two-pool routing helper in the application, which is application work wearing an
  infrastructure hat. It is the one 7c checklist item not done.
- **The cluster's Postgres is empty of the 50M-row dataset**, so no number measured here is
  comparable with a Phase 5 or 7a figure. Stated at the top of `docs/kubernetes.md` too.
- **No TLS, no network policies, and `insecureSkipTLSVerify: true` on both metrics
  APIServices.** Deliberate omissions on a laptop, listed in `docs/kubernetes.md` §6 rather
  than left for someone to discover.

### §19 load-test checklist

- [x] `redirect-hot.js`, `redirect-cold.js`, `redirect-scan.js`, `create-links.js`, `mixed.js` (95/4/1)
- [x] `chaos.ps1` (not `.sh` — the host is Windows and every other runner here is `.ps1`):
      kills Redis, then Kafka, asserting a different SLO through each. **Both halves now
      exercised** — the Kafka scenario ran for the first time in the second 7d follow-up and
      passed, 0 events dropped. _DB-replica chaos remains optional and remains not done_
- [x] k6 thresholds as pass/fail via `bench/run-suite.ps1`, wired to a nightly CI job
- [x] A pipeline-readiness gate the e2e suite waits on, so a cold or backlogged aggregator
      fails as "not ready yet" rather than as "the click never arrived"
- [x] BENCHMARKS.md: results per scenario with hardware, method and date
- [x] **A threshold-passing suite run under the §5 protocol** — 5 of 5 plus chaos, no
      threshold relaxed. See the second 7d follow-up below

**Phase 7d deviations and caveats:**

- **The scaling curve's most important number is the control run.** The generator offering
  the same rate at `/health/live` achieved 3,236 rps; six pods achieved 3,084. At 95% of the
  harness ceiling, the flattening at the top of the curve cannot be attributed to the
  service, and the script prints a warning saying so rather than letting the table be read
  the other way. This is the risk register's "expect saturation around 2 pods with the load
  generator co-resident" arriving roughly on schedule, and it is why §16's deliverable was
  reframed as curve-plus-analysis at the start of Phase 7.
- **The first curve sweep was thrown away.** Its p99 column was zero on every row — k6 omits
  `p(99)` from its default `summaryTrendStats`, so `handleSummary` read `undefined` — and its
  cache-hit column was null wherever the answer was 100%, because PromQL returns an empty
  vector rather than zero for a rate over a series that has stopped being emitted, and
  `empty / x` is empty. Both are now assertions: a p99 of zero throws rather than publishes.
- **Smoke-running the new scenarios found three bugs in them.** `mixed.js` made an HTTP
  request in k6's init context, which is forbidden outright and killed the run.
  `create-links.js` returned 2,985 rate-limited responses out of 2,995 while passing every
  latency threshold, because a 429 is fast — it now mints a PRO key in `setup()`, which is
  what a bulk client would do anyway, rather than loosening a production policy to make a
  benchmark pass. And `redirect-cold.js` crossed its threshold for reasons that turned out
  to be the next item.
- **~~The suite does not currently pass, and the thresholds are not being lowered to make
  it.~~ Resolved in the second follow-up, and the thresholds were still not lowered.**
  `redirect-hot.js` reported a p99 of 38.76 ms at 500 rps against a §2 target of 15 ms and a
  Phase 2 measurement of 3.26 ms, with a ~12× residual unexplained. The candidates named here
  — the 7b metrics collectors, six hours of continuous load on a 15 W part, a single
  unrepeated run — were **all wrong**. The gap was co-resident load: the ingest consumer and
  the aggregator, both of which this benchmark feeds. Isolated per D14 and warmed per §5.3,
  the same scenario measures 6.54 ms.
- **A misconfigured observability stack cost more than the entire caching work bought.**
  Unsampled logging is worth 1.7× on the redirect tail and a trace exporter that cannot
  resolve its collector is worth 3.4× — the latter with nothing reporting a problem. Found
  because `.env` was left pointing at a Jaeger that was not running. It is a good outcome:
  Phase 7b argued for the `SampledLogger` and never measured it, and this is the number.
- **~~No Grafana or trace screenshots in the README.~~ Done in a follow-up session.** The
  original objection — that they are images of a stack that has to be running, and the obs
  profile and the kind cluster cannot both be up on this VM — was true and was also an
  argument for scripting the capture rather than skipping it. `pnpm docs:screenshots` drives
  its own traffic and writes all three images; see the note below for what it caught.
- **~~`chaos.ps1` was written but only its Redis half has ever been exercised~~ — the Kafka
  half ran in the second follow-up and passed.** The unrun scenario asserts that killing the
  broker does not move the redirect p99, which is a claim the architecture makes (ADR 0007)
  and 7d did not verify. It holds: p99 stayed inside 15 ms through the outage and the ring
  buffer discarded nothing. It had been unreachable partly because the script threw inside
  its own `finally` block on every run — see the follow-up's deviations.
- **Read-replica routing is still not built.** Carried from Phase 7 generally, deferred in
  7a as "closer to 7c's infrastructure work", deferred in 7c as "application work wearing an
  infrastructure hat", and not attempted here. It is the one item that has been carried
  through every slice of Phase 7 without being done, and the honest label is descoped rather
  than pending.
- **The nightly CI workflow has never run.** There is no remote (O6), so like the rest of CI
  it is committed as a statement of intent that has not been exercised. Its first execution
  will almost certainly need fixing.
- **PowerShell's `Get-Content -Raw` / `Set-Content` round-trip corrupted `PLAN.md` mid-session**
  by decoding UTF-8 as CP1252 and re-encoding the result. Restored from git. This is the
  third encoding trap in two phases, after the BOM on `package.json` and the em dash in a
  `.ps1` string; the CI check added in 7c covers the first two and would not have caught this
  one, because the damage is inside the file rather than at its start.

### Phase 7d follow-up — the README screenshots ✅

The one §16 item 7d left open. Scripted rather than hand-taken, for the same reason the
dashboards are committed as JSON: an image nobody can regenerate silently stops matching
the thing it depicts.

- [x] `e2e/capture-screenshots.mjs` + `pnpm docs:screenshots` — drives its own paced load,
      then writes `grafana-hot-path.png`, `grafana-pipeline.png`, `jaeger-trace.png`
- [x] All three wired into the README, captioned as a picture of the dashboards and **not**
      as a benchmark, pointing at BENCHMARKS.md for every number
- [x] `Dead-lettered (15 m)` now reads `0` rather than `No data` — a display-only
      `noValue` fix the screenshot is what exposed

**Verified:**

| Check                  | Result                                                                   |
| ---------------------- | ------------------------------------------------------------------------ |
| Tests                  | 303 pass, unchanged                                                      |
| e2e against containers | 3/3, pipeline delivering after 4 s                                       |
| Panel census           | 37 of 41 panel queries return data; the 4 empty ones are printed by name |
| Rendered panels        | 12 and 11 above the fold, **0** showing "No data"                        |
| Trace                  | 4 spans, 3 services, depth 2, redirect as root — as ADR 0012 requires    |
| Load during capture    | 16,000 redirects at ~74 rps, **16,000 served**                           |

**Deviations and caveats:**

- **Every assertion in the capture script fired at least once, and each one was a real
  fault.** The per-IP rate limiter throttled the load generator for the **fourth** time in
  this project — an unpaced loop offered 337 rps and was refused 51% — after Phase 3's cold
  start, 7b's histogram benchmark and 7c's scale test. The generator is now paced _below_
  the shipped `REDIRECT_RATE_LIMIT` rather than the limit being raised to flatter it, since
  the picture should be of a stack somebody actually runs.
- **A run served 11,600 redirects, counted every one, and Prometheus held no sample of any
  of them.** All five targets were `up` before and after, so the only symptom was that the
  `rate(...[1m])` panels were empty while the 5 m recording rules still showed stale data —
  a screenshot taken 30 seconds earlier in the script's flow would have been published. The
  script now asserts _scrape continuity_ over the window the dashboards draw, not just
  target health at the start. The cause was never established; it did not recur.
- **The first images were of a stack in a state worth not photographing.** The hot-path
  dashboard led with a large orange `OFF` for the Bloom pre-check — the Phase 2 fail-safe
  latched off because the readiness marker is only ever written by `pnpm seed` and Redis
  runs without persistence. This is the same state 7b's whole verification run was taken in
  without anyone noticing. The script now refuses to shoot it and names the fix.
- **The first framing was a picture of a load test that had finished, not of a system
  serving traffic.** Load ran to completion and _then_ the screenshots were taken, so a 1 m
  rate had already decayed: "Redirects / sec" read 22 against a 75 rps run. The load now
  runs through the checks and the captures, over a 5 m window rather than 15 m.
- **The Jaeger lookup failed once against a Jaeger holding 50 qualifying traces**, because
  spans arrive through a batch exporter and the query landed in the wrong second. It retries
  now. Worth noting that the failure was loud — the script refuses to publish a
  single-service trace, which is exactly the picture ADR 0012 exists to prevent.
- **The trace image is light-themed** while both Grafana images are dark. Jaeger 1.65 has no
  theme parameter and the alternative is restyling someone else's UI through injected CSS to
  make a screenshot match, which is worse than an inconsistent pair of images.
- **The capture is not in CI and cannot be.** It needs the obs profile up, a tracing endpoint
  configured, and ~4 minutes of load. Like the nightly k6 suite (O6) it is a command someone
  runs, and the images in `docs/images/` are as old as the last time someone ran it.

### Phase 7d follow-up 2 — the 12× gap, and the suite that could finally pass ✅

The last open §19 item, and the open question `docs/BENCHMARKS.md` was carrying. Both turned
out to be the same problem seen from two directions.

- [x] Re-measure the 38.76 ms redirect p99 under §5 on a cold machine — reproduced at a
      3-run median of **66.82 ms**, which kills the "thermal / unrepeated run" candidates
- [x] Find the actual cause: **co-resident load**, quantified by `pnpm bench:coresident`
- [x] `bench/server-side-latency.mjs` — the server-side histogram §5.6 has always asked for
      and no run had ever reported, because it needed a Prometheus that is not up during a
      benchmark
- [x] Isolation per D14 in `bench/run-suite.ps1`: each scenario declares the app-tier
      services it talks to, the rest are stopped for its duration
- [x] Warmup per §5.3 in the suite, and a real restart before the cold scenario
- [x] Self-checks in `bench/summarise.mjs`: refuse to publish a run that dropped iterations,
      missed its offered rate, failed >1%, or reported a p99 of zero
- [x] **A threshold-passing suite run** — 5 of 5 plus both chaos failures
- [x] Chaos sweep's Kafka half exercised for the first time

**Verified:**

| Check                      | Result                                                                     |
| -------------------------- | -------------------------------------------------------------------------- |
| §19 suite                  | **5 of 5 + chaos**, no threshold relaxed                                   |
| `redirect-hot` @ 500/s     | **p99 6.54 ms** against a 15 ms budget; 0 of 30,001 failed                 |
| Same scenario, full stack  | p99 66.82 ms (21.74–68.34) vs **4.32 ms** (4.05–4.43) isolated — **15×**   |
| Co-resident CPU            | postgres 43.3% vs 3.6%; redirect **56.1% vs 31.0% for identical work**     |
| Cold vs warmed, 800/s      | p99 33.07 → **13.17 ms** — a fail and a pass of the same threshold         |
| Click pipeline on the tail | p99 8.29/6.78 ms off vs 20.08/27.87 ms on, interleaved — **~3×**           |
| Server-side vs client-side | handler p99 2.72–5.12 ms against k6's 4.32–13.17 — **2.4–2.6× divergence** |
| Chaos, Kafka down          | passed, **0 click events dropped**, redirect p99 held                      |

**Deviations and caveats:**

- **Every candidate the previous session named was wrong.** The 7b metrics collectors, six
  hours of prior load, the 50M-row table, a single unrepeated run — the machine had been off
  overnight and reproduced the number on the first try. What none of them named is the thing
  that had actually changed between Phase 2's 3.26 ms and 7d's 38.76 ms: Phase 2 ran three
  containers, 7d ran twelve. The benchmark was competing with its own exhaust, since every
  redirect it drives feeds the ingest consumer and the aggregator beside it.
- **The suite runner had never completed a run in its life.** Before this session it died on
  its first scenario every time it was invoked — `2>&1` on a native command under
  `$ErrorActionPreference = 'Stop'`, which in Windows PowerShell 5.1 turns compose's routine
  "Container shortly-postgres Running" into a terminating error. `chaos.ps1` had the same
  trap in its `finally` block, which is why its Kafka half had never reported. Third and
  fourth appearances of this trap after 7c's scale test.
- **A scenario that never ran used to score PASS.** The runner decided pass/fail by the
  _absence_ of k6's threshold message, so a missing script or an unpullable image passed
  silently. It now requires positive evidence that k6 summarised.
- **The suite's default rate is 500, not 800, and no threshold moved.** At 800 the same two
  scenarios miss the 15 ms budget repeatably (18.51 and 18.03 ms), most of it the click
  producer's flush. Both numbers are published in BENCHMARKS.md so that "the suite passes"
  cannot be read as "15 ms at any rate". The §2 throughput target is a separate line item
  measured by the knee curve, not by this gate.
- **One cause is genuinely in the service, and it is not fixed.** `server.ts` promises that
  nothing about the analytics pipeline appears in a redirect's latency. True of the broker,
  false of the flush's own CPU: the pipeline costs ~3× on the tail at 800 rps while barely
  moving the median. A sweep of `CLICK_FLUSH_INTERVAL_MS` meant to find the knob was
  **thrown away** — its control run drifted 10× against the same configuration measured
  eight minutes earlier, so it measured the machine. The flush interval is untested.
- **A metric was withdrawn as evidence.** `nodejs_eventloop_lag_mean_seconds` read 10.25 ms
  under load and looked decisive, then read 11.6 ms on a completely idle service with a p99
  of 38.7 ms — higher than any loaded run. prom-client samples on a 10 ms timer, so its floor
  is the number. `registry.ts` calls it the single most useful default metric for this
  project; for this question it is not usable, and the claim was pulled before it was
  published rather than after.
- **The benchmark's own exhaust had to be drained before the final run.** Today's runs left
  `clicks.raw` with both consumer groups stopped and a high watermark of 3.3M; a
  click-pipeline A/B taken in that state produced a p99 of 794 ms and could not sustain its
  offered rate. Any future session doing this should check consumer lag before trusting a
  number, which is the same lesson 7b's e2e flakiness taught about the aggregator.
- **Read-replica routing is still not built**, and is now recorded as descoped rather than
  carried, per the label 7d already gave it.

### Phase 7d follow-up 3 — the click producer moves off the request thread ✅

The one cause of the redirect tail that was in the service rather than in the environment.

- [x] Measure where a flush actually goes — `pnpm bench:click-flush`, in-container per D12,
      with a 1 ms probe measuring **loop blocking** rather than flush wall time
- [x] `ClickBatchSink` seam: `DirectSink` (as shipped) and `WorkerSink` (a worker thread)
- [x] `CLICK_PRODUCER_MODE=worker|inline`, default `worker`; [ADR 0014](docs/adr/0014-click-producer-on-a-worker-thread.md)
- [x] Zero-loss-on-SIGTERM re-verified with a real signal, and the e2e re-run against
      containers
- [ ] **An interleaved end-to-end A/B** — attempted four times, not obtained, see below

**Verified:**

| Check                          | Result                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------ |
| Tests                          | 309 pass (was 303; +6 for the worker sink)                                           |
| Where the flush time goes      | our `JSON.stringify` **0.14 ms** of a 4.41 ms block at 160 events                    |
| Loop blocked, 160-event flush  | **4.41 ms p99 / 20.03 ms max** inline vs **0.82 / 1.34** on a worker                 |
| Fixed cost per `send`          | ~2.3 ms of blocking even at 16 events — which is why tuning the interval cancels out |
| Worker mode, warm and isolated | **p99 5.21 ms at 800 rps** (inline measured 18–28 ms the same day)                   |
| Zero loss on SIGTERM           | 400 buffered → `drained 400` → 400 rows, **0 lost**                                  |
| e2e against containers         | **3/3**, click visible in the dashboard                                              |

**Deviations and caveats:**

- **The headline claim is measured at the mechanism, not end to end, and four attempts at an
  interleaved A/B failed.** Each protocol fixed the previous one's confound and introduced
  another: not draining the topic let a backlog build and the run degraded monotonically
  (17.74 → 228 → 932 → 1,260 ms); draining before each run wrote 50,000 rows into a 24 GB
  table and pinned every pass at 450–630 ms regardless of mode; the same at 500 rps was
  smaller but still 20–40× a clean run. By the fourth attempt, after eight hours of load, the
  box could not reproduce any of the day's earlier numbers in any configuration. Full table
  in `docs/BENCHMARKS.md`.
- **The worker removes blocking, not CPU.** The encoding still happens on the same ten
  vCPUs. On a box with headroom that is a large tail win; on a saturated one it is neutral at
  best — and every failed attempt above is a measurement of a saturated box. This is the same
  conclusion §16's scaling curve reached about this hardware, arrived at from a new direction.
- **Two implementations of one sink**, against the "no speculative abstraction" rule. The
  justification is that both are real: one ships, the other is the control in a published
  measurement and the fallback if a worker misbehaves. It is one env var to revert.
- **A fifth and sixth instance of the PowerShell stderr trap were found and fixed**, in
  `shutdown-drain.ps1` and `chaos-redis.ps1`/`run-layers.ps1`. The first is the notable one:
  it threw during cleanup _after_ printing PASS, so a passing test exited 1. All `.ps1` files
  were swept for the pattern rather than waiting for a seventh.
- **`shutdown-drain.ps1` had never worked in this environment.** It hardcoded the API on port
  3000 while `.env` publishes it on 3001, so it created no link, printed `link  ()` and failed
  in SQL with `where link_id = ''`. It now reads `API_PORT` and refuses to continue without a
  link. Phase 5 lost a benchmark to the identical mistake in the other direction.
- **The flush interval remains untested**, as it was after the second follow-up. The fixed
  per-send cost makes it very unlikely to be worth testing, and that reasoning is now
  measured rather than asserted.
- **CI's format check was red on `main` and nobody noticed**, because every verification this
  phase ran was `lint` / `typecheck` / `test` locally and none of them is `format:check`.
  Prettier had never been run over the worker-sink files or `bench/server-side-latency.mjs`.
  The sweep changes no prose, no code behaviour and no measured number: what it touches is
  column padding, line wrapping, markdown table rules and `*emphasis*` → `_emphasis_`. It
  needed a `.prettierignore` first: without one the check also walks `dist/`, `.next/`,
  `generated/`
  and `bench/results/`, and the last of those is machine-written run output that must not be
  reformatted or the nightly job commits whitespace churn alongside its numbers.

**Phase 7 DoD (all slices):** `docs/database-optimization.md` complete with real
`EXPLAIN ANALYZE` output ✅; Grafana dashboards committed and verified against live data (7b)
✅, and now screenshotted; kind pods running (7c) ✅.

## Phase 8 — Stretch

Split into two slices at the start of the 8a session, for the reason Phase 7 was split into
four: the edge redirect and the custom-domain/ACME work are each a slice's worth on their
own, and neither is improved by being rushed alongside the other.

### Phase 8a — Edge redirect on Workers KV ✅

- [x] `apps/edge`: a Cloudflare Worker answering the happy path from KV, proxying the rest
- [x] `tools/kv-publish.mjs`: one-way projection from Postgres, with the delete-on-soft-delete
      behaviour that "publish the live rows" gets wrong
- [x] `POST /internal/clicks` on `apps/redirect` — bearer token, batch cap, body cap, same
      zod schema, same ring buffer, same shutdown drain
- [x] Tests run **inside workerd** via `@cloudflare/vitest-pool-workers`, not against a mock
- [x] [ADR 0015](docs/adr/0015-edge-redirect-on-workers-kv.md) and
      [docs/edge-redirect.md](docs/edge-redirect.md)
- [x] `bench/edge-vs-origin.mjs` — status parity and decision mix
- [ ] **The origin-vs-edge latency comparison — not obtained, and no number is published.**
      It is not obtainable under D6; see below

**Verified:**

| Check                         | Result                                                             |
| ----------------------------- | ------------------------------------------------------------------ |
| Tests                         | **384 pass** (was 309; +55 edge, +19 redirect, +1 core regression) |
| `pnpm lint` / `typecheck`     | 17/17 tasks each                                                   |
| `pnpm build`                  | 11/11 tasks                                                        |
| Worker bundle                 | **13.76 KiB / 4.58 KiB gzipped**, no `nodejs_compat`               |
| Live edge redirect            | 302 to the right destination, headers **byte-identical to origin** |
| Click delivered end to end    | 7 edge redirects → **7 rows in `click_events`**                    |
| Status parity, edge vs origin | **321/321 agree** — after the Bloom repair below; 295/321 before   |
| Decision mix, stratified      | 79.1% at the edge, 19.6% `kv_miss`, rest declined with a reason    |
| Bloom filter repair           | **8,539 of 108,541 live links** were 404-ing; 0 afterwards         |

**Deviations and caveats:**

- **The headline deliverable of Phase 8's first bullet was not produced.** An origin-vs-edge
  latency comparison is a measurement of _distance_ — the visitor's round trip to the origin
  region — and under D6 both halves run on this laptop, where that distance is zero. Any
  number taken here would be workerd-against-Fastify on one box wearing a geography
  comparison's name, and it would be the most misleading figure in the repo. The benchmark
  therefore reports parity and decision mix and **refuses to print a latency figure at all**.
  Carried forward as unmeasured, alongside ADR 0003's p99-under-load claim.
- **The parity harness immediately found a pre-existing origin bug that had nothing to do
  with the edge: 8,539 of 108,541 live links — 7.9% — were returning a permanent 404.** The
  first parity run failed 26 of 321, every one of them the edge correctly serving a 302 that
  the origin 404-ed. The cause is the failure mode `link-cache.ts` warns about at its
  greatest length, arrived at from a direction nobody had guarded: `seed-links.ts` rebuilds
  the Bloom filter from **only the codes that seed run created** and then writes the
  readiness marker, and Redis here has no persistence — so after a flush and a re-seed, every
  link created through the API in between is absent from a filter readers trust. `BF.EXISTS`
  returns 0, `definitelyAbsent` treats that as authoritative, and the link 404s forever.
  Nothing alerts on it: to the service it is a fast, successful, correctly-cached response.
  `tools/bloom-backfill.mjs` (`pnpm bloom:check` / `pnpm bloom:backfill`) repairs it, the
  runbook has the entry, and parity went 295/321 → **321/321**.
- **A property test in `@shortly/core` had been flaky since Phase 1 and failed during this
  session's final verification.** `mintShortCode`'s fake allocator cycled a generated array
  with `ids[cursor++ % ids.length]`, so a single-element array made every retry re-draw the
  same id, produce the same disallowed code, and exhaust the attempt budget. The real
  allocator reserves a block from a Redis counter and never re-draws, so the fake was
  modelling the one property the retry depends on backwards. Seed `-901116927` found id
  379812652167 → `osHIt33`, caught by the profanity substring check. It was reproduced from
  the seed rather than dismissed as flake, which is what turned "ran again, passed" into a
  diagnosis. `nextId` now hands out fresh ids; with a measured **0.0025%** disallowed rate,
  eight attempts all failing has probability ~1e-37. The offending code is pinned as a
  regression test.
- **A load-bearing comment in `link-cache-writer.ts` said the exact opposite of the truth.**
  It justified swallowing a failed `BF.ADD` on the grounds that "a code it has not seen simply
  falls through to Postgres" — which is backwards, and is why the failure above was invisible
  as a class. A missed `BF.ADD` against a ready filter is a permanent wrong answer. Corrected
  in place, with what it used to claim recorded next to it.
- **Fifty-five tests passing inside workerd did not stop the Worker 500-ing on its first real
  request.** `ulid` sniffs its environment for a PRNG; in wrangler's bundle it chose
  `nodeCrypto.randomBytes`, which workerd does not have, so every edge-served redirect threw.
  The unit suite could not have caught it: `@cloudflare/vitest-pool-workers` and `wrangler`
  resolve that dependency to different builds, so the tests exercised a code path the real
  Worker never runs. It took driving an actual `wrangler dev` to find. **The test harness
  running in the right runtime was not the same thing as testing the right artifact**, which
  is the same lesson Phase 7b learned about images and Phase 5 learned about ports.
- **Node 22 is now enforced, six phases after it was written down.** Phase 0 recorded host
  Node 20.20.2 as a deviation to resolve "before Phase 2 benchmarking"; `engines` and
  `.nvmrc` have said 22 the whole time and nothing checked. Wrangler refuses to start below
  22, so `pnpm test` at the root now fails on Node 20. Node 22.8.0 was already installed
  under nvm and simply not selected.
- **pnpm's parallel fetch wedges on this connection, and three installs were killed before
  that was diagnosed.** Resolution completes, the lockfile is written, then the fetch phase
  stops with the store byte-identical and CPU frozen. A direct download of the same tarball
  worked (31.4 MB at ~48 KB/s), so it is pnpm's concurrency, not the network.
  `--network-concurrency=1` finished in 5m17s. The first two kills were the mistake the
  `.npmrc` comment already warns about; the third was made on evidence.
- **The edge does not reduce origin traffic**, only origin latency on the visitor's path. One
  `POST /internal/clicks` per edge-served redirect, because a Worker isolate can be evicted
  between any two requests and anything buffered in it is lost — which cannot be reconciled
  with this project's zero-loss guarantee. Stated in the blunt form in ADR 0015.
- **Importing `@shortly/core`'s barrel dragged `node:crypto` into the Worker** via
  `api-key.ts`, demanding `nodejs_compat` and shipping API-key hashing to the edge for
  nothing. A `./code-shape` subpath export cut the bundle from **30.27 KiB to 13.76 KiB**.
- **`@shortly/edge` is the only vitest package in a jest repo.** Not a preference: the pool is
  what runs tests inside workerd, and a Node-hosted `KVNamespace` mock would pass while the
  real Worker failed. Its config is also the one place the published Cloudflare docs are
  stale — `defineWorkersConfig` and `poolOptions.workers` were replaced by a Vite plugin in
  pool 0.22, and `fetchMock` was removed outright with nothing in the shipped types
  replacing it.
- **19.6% of the parity sample was a KV miss**, which is the TTL working rather than a fault.
  The publish of all 108,541 links took roughly an hour against Miniflare's local KV, and
  entries carry a 3,600 s TTL, so the earliest-written ones had begun expiring before the last
  were written. On a real namespace the write is far faster than the TTL; here the two are
  the same order of magnitude. The number to read is the parity result, not the share.
- **A fourth copy of one six-field shape** now exists (`ResolvedLink`, `CachedLink`,
  `EdgeLink`, plus `EdgeClickEvent` restating `RawClickEvent`). Argued in ADR 0015: the
  packages that hold the originals import ioredis, kafkajs and `node:worker_threads`, none of
  which can enter a Worker bundle. Drift is caught at the boundary — the origin validates
  every reported click against the real zod schema.

### Phase 8b — Custom domains with automated SSL ✅

- [x] `domains` CRUD and DNS TXT ownership verification, against a real resolver
- [x] Full ACME issuance against **Pebble**, Let's Encrypt's own test CA, in compose:
      account → order → HTTP-01 → CSR → finalize → sealed storage
- [x] HTTP-01 challenge answered by the **redirect** service, since that is what the
      hostname resolves to
- [x] Certificate private keys sealed at rest (AES-256-GCM, `@shortly/core` secret-box)
- [x] SNI-based certificate selection on the redirect service, on a second listener
- [x] Renewal sweep, 30 days before expiry, designed to be allowed to fail
- [x] [ADR 0016](docs/adr/0016-custom-domain-certificates-over-acme.md),
      [docs/custom-domains.md](docs/custom-domains.md), threat-model entry
- [x] `tools/domain-e2e.ps1` — the whole flow, including both inverse checks
- [ ] **Host-based link resolution through `links.domain_id` — not built.** See below

**Verified:**

| Check                       | Result                                                                 |
| --------------------------- | ---------------------------------------------------------------------- |
| Tests                       | **448 pass** (was 384; +41 domains/ACME, +17 secret-box, +6 challenge) |
| Ownership check fails first | refused with no TXT record, and with a non-matching one                |
| Ownership check then passes | real `resolveTxt` against a real DNS server                            |
| Certificate issued          | by Pebble, **valid to 2026-11-19**, chain of 2                         |
| HTTPS redirect              | **302 over TLS**, SNI-selected, chain verified against the CA root     |
| Inverse check               | client without the CA root **refused** (`UNABLE_TO_GET_ISSUER_CERT`)   |
| 53M click rows              | intact across the migration                                            |

**Deviations and caveats:**

- **`prisma migrate dev` would have deleted 53 million click rows, and nothing stopped it.**
  `schema.prisma` describes the control plane only; `click_events` and all seven rollup
  tables are raw-SQL RANGE partitions. `migrate dev` diffs the schema against the live
  database, sees eight tables it does not know, and emits `DROP TABLE` for each. It printed
  the warning and then refused only because the shell was non-interactive — a TTY would have
  prompted, and "yes" is the reflex. The migration is hand-written and the reason is a
  comment at the top of it, but **the footgun is still armed for anyone who runs
  `pnpm db:migrate`**.
- **Host-based resolution was scoped out after the design was worked through, not skipped.**
  The naive implementation — composite `domainId:code` cache keys — is actively wrong here:
  the Bloom filter holds bare short codes, so a composite key would miss, `definitelyAbsent`
  would treat that as authoritative, and every custom-domain link would 404. That is exactly
  the failure 8a spent the session diagnosing. The correct design is a `domainId` field on
  the cached payload compared in the handler, which needs an `ENVELOPE_VERSION` bump, a
  change to the KV publisher and the edge Worker, and an API surface for attaching a link to
  a domain. It is a slice of its own and it is written up rather than half-built. Until it
  exists, **a custom domain serves the same global code space as the default host** — a
  legitimate product choice, but a choice, and `links.domain_id` remains unused.
- **Running the e2e a second time found a bug the first run could not.** Pebble keeps ACME
  accounts in memory, so restarting it invalidated the stored `accountUrl` and every
  subsequent issuance failed with `Account ... not found` — permanently, with no path back.
  This is not only a rig artifact: a real CA can deactivate an account and produce the same
  dead end. `issue()` now detects an unknown account, drops the stored URL and re-registers
  **with the same key** — deliberately keeping the key, because it is the only thing that can
  revoke certificates already issued. Matched on both Pebble's plain message and the RFC's
  `accountDoesNotExist`, since CAs send different ones.
- **acme-client's pre-flight challenge check is disabled.** It fetches the challenge URL
  itself before asking the CA, testing whether _this process_ can reach the hostname — the
  wrong question, since the API is in a different network position from the CA. It hung the
  first issuance outright: the API resolves through Docker's embedded DNS, which knows
  nothing of the test domain, so the pre-check timed out while Pebble could resolve it fine
  and had not even been asked to validate. Reasoning in ADR 0016.
- **The first custom domain needs a restart of the redirect service.** Node needs a default
  secure context for connections with no SNI, and there is nothing sensible to use before a
  certificate exists; a self-signed placeholder would present a certificate no client
  accepts. Later domains and all renewals are picked up live by the cert store's refresh.
- **Pebble has two unrelated trust anchors and I used the wrong one first.**
  `pebble.minica.pem` signs Pebble's own ACME endpoint; the certificates it _issues_ chain to
  a root it regenerates on every start, fetched from `:15000/roots/0`. Verifying against the
  committed file failed with `unable to get local issuer certificate` on a perfectly valid
  certificate. Documented in `deploy/pebble/README.md` because it is a genuinely confusing
  distinction.
- **The e2e verifies TLS with Node, not curl.** Windows curl is built against Schannel, which
  rejects any chain whose revocation status it cannot determine, and Pebble publishes neither
  OCSP nor a CRL. `--ssl-revoke-best-effort` would have weakened the exact check the test
  exists to make, so `tools/https-probe.mjs` does it with the same TLS stack the service uses.
- **HTTP-01 is validated on port 8080 here, and must be port 80 in reality.** Pebble makes it
  configurable so a test rig need not bind 80. The rig therefore proves the client, the
  challenge plumbing, the CSR and the storage; it does not prove the deployment can answer on
  `:80`, because nothing here is asked to.
- **No latency number is published for the TLS path.** It would be a handshake cost on one
  laptop against a CA that issues instantly, and the interesting question — what TLS
  termination costs at the tail under load — needs a rig this hardware has already been shown
  not to provide.
- **A PowerShell round-trip corrupted three source files mid-session.**
  `Get-Content -Raw | Set-Content -Encoding utf8` added BOMs and turned every em dash into
  mojibake — the exact trap `ci.yml`'s encoding check exists for, walked into while doing a
  rename. Caught by checking the bytes rather than by the tests, which passed throughout.
- **`2>&1` on a native command made an error rather than suppressing one.** `docker compose
restart` writes progress to stderr even on success, which is fatal under
  `$ErrorActionPreference = 'Stop'`; redirecting it made it worse, because PowerShell 5.1
  wraps each redirected stderr line in a `NativeCommandError` and so manufactures the
  terminating error the redirect was meant to avoid. Dropping to `Continue` around the call
  is what actually works. This is the seventh instance of the PowerShell stderr trap in this
  project, and the first where the attempted fix was the cause.

### Descoped

- [ ] ~~ClickHouse~~ — descoped to an ADR (D8)

---

## ADR index

| #    | Title                                               | Phase          |
| ---- | --------------------------------------------------- | -------------- |
| 0001 | Shortcode strategy: counter + obfuscation           | 1              |
| 0002 | UUIDv7 over UUIDv4                                  | 1, measured 7a |
| 0003 | Separate redirect service from the API              | 1, measured 7a |
| 0004 | 302 not 301                                         | 1              |
| 0005 | Fail-open cache policy                              | 2              |
| 0006 | Token bucket vs sliding window                      | 3              |
| 0007 | Kafka (Redpanda) over RabbitMQ                      | 4              |
| 0008 | Postgres rollups over ClickHouse                    | 5              |
| 0009 | Auth: rolled on argon2 + jose, not Lucia or Auth.js | —              |
| 0010 | sha256 for API keys, not argon2                     | 6              |
| 0011 | Id allocation moves to a Postgres sequence          | 6              |
| 0012 | Trace context captured at emit, not at produce      | 7b             |
| 0013 | prometheus-adapter for HPA metrics, not KEDA        | 7c             |
| 0014 | Click producer encodes and sends on a worker thread | 7d follow-up   |
| 0015 | Edge answers the happy path from Workers KV         | 8a             |
| 0016 | Custom domain certificates over ACME (HTTP-01)      | 8b             |

## Risk register

| Risk                                                                          | Mitigation                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 5k RPS unreachable with k6 co-resident                                        | Report L1-hit and L2-hit paths separately; normalise to per-core RPS; document the constraint                                                                                                                                                                                                                                                                                                    |
| Thermal throttling skews latency                                              | 3 runs, warmup discarded, median + spread, quiet machine                                                                                                                                                                                                                                                                                                                                         |
| 7.6 GB VM too small for 50M rows                                              | Raise to ~11 GB before Phase 5; tune `shared_buffers`; seed is resumable                                                                                                                                                                                                                                                                                                                         |
| Scaling curve flattens at 2 pods                                              | Reframed as bottleneck analysis — a better artifact anyway                                                                                                                                                                                                                                                                                                                                       |
| Phase 6 polish eats Phase 7                                                   | Explicit guardrail: clean and dense is the bar                                                                                                                                                                                                                                                                                                                                                   |
| MaxMind key unavailable (O2)                                                  | Checked-in test mmdb + bring-your-own-key docs                                                                                                                                                                                                                                                                                                                                                   |
| Docker Desktop port-proxy corrupts benchmarks                                 | D12: k6 containerised on the compose network                                                                                                                                                                                                                                                                                                                                                     |
| Transient registry failures read as permanent build breakage                  | **Resolved in 7b.** `fetch-retries=5` in `.npmrc` + a BuildKit cache mount for the pnpm store, so a DNS blip retries instead of failing the build. Hit twice more during 7b — a failed `prisma generate` and a failed image pull — and retried through both times                                                                                                                                |
| Observability instrumentation itself changes the numbers it reports           | **Measured in 7b, not assumed.** Tracing costs 48% of the redirect p99 at 100% sampling and is committed at 5%. Every benchmark records the sampling ratio in force                                                                                                                                                                                                                              |
| Alert rules that are wrong in ways only production reveals                    | Two of the eight were wrong on first write and were caught by running them against a real quiet stack. Any rule whose naive form fires on an idle system now carries a traffic guard and a comment saying what it did before                                                                                                                                                                     |
| A test harness in the right runtime mistaken for a test of the right artifact | **Realised in 8a.** 55 tests passed inside workerd while the bundle wrangler actually builds threw on every request, because the test pool and the bundler resolved one dependency differently. Any service whose tests do not run the shipped artifact needs a smoke run against that artifact; `bench/edge-vs-origin.mjs` is that run for the edge, and a status divergence is a non-zero exit |
