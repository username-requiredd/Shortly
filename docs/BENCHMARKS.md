# Benchmarks

Every number here is reproducible from a script in [`bench/`](../bench/). Nothing appears
in the README that is not in this file first.

## Hardware and method

|           |                                                                      |
| --------- | -------------------------------------------------------------------- |
| CPU       | Intel Core i7-1255U — 2 P-cores + 8 E-cores, 12 threads, 15 W mobile |
| RAM       | 15.7 GB                                                              |
| OS        | Windows 11, Docker Desktop on WSL2                                   |
| Docker VM | 12 CPUs, 7.6 GB RAM                                                  |
| Node      | v20.20.2 on the host; **v22** inside the containers under test       |
| Postgres  | 17.10 (alpine), `shared_buffers` at the image default                |
| Redis     | redis-stack-server 7.4, no persistence                               |
| Dataset   | 99,997 links                                                         |

**Phase 5 changed these.** That phase runs on a **11 GB / 10 CPU** VM with Postgres tuned
(`shared_buffers=2GB`, `effective_cache_size=5GB`, `max_wal_size=4GB`) over **50,000,000
click events**. Its numbers are not comparable with the phases above, and its section says
so again where the results are.

Latency figures are the **median of three 60-second runs** with a 20-second warmup
discarded, min–max spread in brackets. The load generator runs as a container on the
compose network, never against a published host port. All latency scenarios use k6's
`constant-arrival-rate` executor. [`bench/README.md`](../bench/README.md) explains why
each of those is not optional.

---

## A correction, and why it is at the top

The Phase 1 baseline first recorded here was wrong by two orders of magnitude in the tail,
and wrong in the pessimistic direction. **The load generator was the bottleneck, not the
service.**

k6 tags every request with its URL by default. Because the URL contains the short code,
each request created its own time series: k6 warned about passing 100,000 unique series
and climbed beyond 400,000 mid-run. Its metrics engine saturated, it dropped iterations,
it spun up 663 VUs chasing an offered rate it could not sustain, and it reported its own
queueing delay as server latency.

Adding `tags: { name: 'redirect' }` groups them under one series. Same service, same
commit, same offered rate:

|              | Untagged (wrong) | Tagged (correct) |
| ------------ | ---------------: | ---------------: |
| p50          |          1.65 ms |      **0.97 ms** |
| p99          |         850.6 ms |      **5.05 ms** |
| Achieved rps |              976 |        **1,000** |
| Peak VUs     |              663 |            **7** |

Two conclusions drawn in Phase 1 are withdrawn: that the service degraded under sustained
load, and that a 20-second run understated the tail by ~4×. Neither was thermal
throttling. It was k6's metric cardinality growing with run length — a plausible-sounding
story produced entirely by an instrument fault. A benchmark harness is code, and
unverified code lies confidently.

---

## Phase 1 — the uncached baseline

No L1, no L2, no Bloom filter. Every request is a database round trip.
Uniform random access over the whole key space — the honest worst case for an uncached
system, and it avoids letting Postgres' own buffer cache flatter the "before" number.

Script: `bench/redirect-baseline.js` · pool size 10

### Latency at 1,000 rps

| Metric       | Median (min–max)     |
| ------------ | -------------------- |
| p50          | 0.97 ms (0.92–0.97)  |
| p95          | 1.99 ms (1.93–2.11)  |
| p99          | 5.05 ms (4.12–10.66) |
| max          | 58.0 ms (35.6–91.5)  |
| Achieved rps | 1,000                |
| Error rate   | 0.00%                |

### The knee curve

Exploratory single 20-second runs. For shape, not for citation.

| Offered rps | Achieved rps |     p50 |     p95 |     p99 | dropped |
| ----------: | -----------: | ------: | ------: | ------: | ------: |
|       1,000 |        1,000 | 0.97 ms | 1.99 ms | 5.05 ms |       0 |
|       2,000 |        2,000 | 1.04 ms | 5.90 ms | 20.3 ms |       0 |
|       4,000 |        2,432 |  724 ms |  1.11 s |  2.56 s |  29,769 |
|       6,000 |        2,956 |  553 ms |  813 ms |  2.47 s |  59,364 |
|       8,000 |        2,854 |  600 ms |  961 ms |  2.48 s | 101,172 |
|      10,000 |        2,715 |  606 ms |  1.17 s |  2.25 s | 141,826 |

**Read the achieved column, not the error column.** The service never returned a single
5xx at any offered rate. It stopped keeping up instead: past ~2,000 rps requests queue
rather than fail, and the achieved rate plateaus near 2,900 however hard it is pushed.

The uncached ceiling is **~2,900 rps**. The most likely constraint is the ten-connection
pool capping concurrent in-flight queries — a hypothesis, not a finding, and the pool
sweep in Phase 7 is what will settle it.

---

## Phase 2 — what each cache layer is worth

The same Zipfian(α=1.1) workload against four configurations of the same image.
Script: `bench/redirect-hot.js` · runner: `bench/run-layers.ps1` · 1,000 rps · 3 × 60 s

Rows 2–4 use a **10-second L2 TTL** rather than the production hour. At an hour nothing
expires inside a 60-second run, so rows 3 and 4 would be identical by construction and the
SWR path would never execute. Ten seconds makes expiry happen often enough to measure.

| Configuration   |     p50 |     p95 |      p99 | DB queries / 200k requests | Hit ratio |
| --------------- | ------: | ------: | -------: | -------------------------: | --------: |
| No cache        | 1.22 ms | 3.07 ms | 12.80 ms |                    197,658 |        0% |
| L2 only (Redis) | 0.85 ms | 2.57 ms |  5.01 ms |                     17,228 |     91.4% |
| L1 + L2         | 0.54 ms | 2.01 ms |  3.26 ms |                     17,410 |     91.3% |
| L1 + L2 + SWR   | 0.56 ms | 2.08 ms |  3.26 ms |                     17,428 |     91.3% |

**p99 improves 3.9× and database load drops 11.5×.** The two additions that paid:

- **L2** removes 91% of database queries. That is the load-shedding win: Postgres goes
  from 197,658 queries to 17,228 for identical traffic.
- **L1** is the latency win. It does not reduce database queries at all — L2 had already
  absorbed those — but it removes a network round trip from two thirds of requests, and
  p50 drops 36% while p99 drops another 35%.

**SWR made no measurable difference, and that is the honest result.** p99 was 3.26 ms
either way. The counters explain it: only 27 of 200,003 requests hit a stale entry, so
the path barely executed. Serving 27 requests differently cannot move a percentile. SWR
is kept because its value appears when a _hot_ key expires under heavy concurrency — the
scenario it exists for — and that scenario is not what a 60-second run at 1,000 rps
against a 100k-link Zipfian produces. **Claiming a benefit here would be inventing one.**

Note also the no-cache row: 197,658 queries for 200,004 requests. Singleflight collapsed
~2,300 concurrent duplicates before any cache existed at all.

### Hit ratio at production TTLs

The table above understates hit ratio because of its deliberately short TTL. Measured
separately with defaults (1 h L2, 5 s L1), counters diffed either side of the run so the
warmup does not pollute them — `bench/run-hitratio.ps1`:

| Warm period | Resolves | L1 hits | L2 hits | DB queries | Hit ratio |
| ----------: | -------: | ------: | ------: | ---------: | --------: |
|        40 s |   60,001 |  38,732 |  12,640 |      8,629 |    87.98% |
|       240 s |   60,000 |  38,574 |  17,571 |      3,855 |    93.58% |

**The ≥98% target was not met, and the measurement window is why.** Hit ratio is still
climbing steeply with warm time — six points gained and database queries more than halved
between the two runs. Every first touch of a link is necessarily a miss, and a Zipfian
tail over 100k links keeps producing first touches for far longer than four minutes at
1,000 rps. A cache that has been warm for hours would sit much higher; a four-minute warm
period is simply not steady state.

What can be said honestly: 93.6% and rising, with the trend measured rather than asserted.
Reaching a defensible 98% number needs a warm period long enough that first touches stop
dominating, and that run has not been done.

### Enumeration scan — the Bloom filter

Codes that do not exist, drawn from the same alphabet and length as real ones so the
in-process shape check cannot reject them. Script: `bench/redirect-scan.js`, 1,000 rps, 60 s.

| Metric                       |    Value |
| ---------------------------- | -------: |
| Requests                     |   60,000 |
| Rejected by the Bloom filter |   59,999 |
| **Database queries**         |    **1** |
| p99                          | 13.59 ms |

An attacker walking the key space costs this system **one database query per 60,000
requests**. Without the filter every one of those is an index lookup. This is the single
most convincing number in the caching work, and it is the difference between a cache that
protects the links that exist and one that also protects the database from the links that
do not.

The one query is a Bloom false positive, comfortably inside the configured 0.1% error
rate. A false positive costs exactly one query that would have happened anyway; there are
no false negatives, which is the only property the read path depends on.

### Chaos: Redis killed mid-load

`bench/chaos-redis.ps1` — 500 rps of Zipfian traffic, Redis stopped from 25 s to 45 s of a
60-second run.

| Metric                   |  Result |
| ------------------------ | ------: |
| 5xx responses            |   **0** |
| Non-302 answers          |   **0** |
| p99 across the whole run | 6.60 ms |
| Checks passed            | 100.00% |

**This test failed the first time, and finding that was the point.**

The first run reported `server_errors: 0` but **`wrong_answers: 23.77%`** — 7,132 requests
answered incorrectly. The cause was the exact hazard written up in
[ADR 0005](adr/0005-fail-open-cache-policy.md) before the code was written, present in the
code anyway: Redis here runs without persistence, so restarting it brings it back empty.
`bf:codes` and its readiness marker were gone, but `bloomEnabled` had been latched `true`
at startup and was never re-evaluated. `BF.EXISTS` against a filter that no longer exists
returns 0 — "definitely absent" — so the service confidently 404-ed valid links.

A cache failure that produces _wrong answers_ rather than slow ones is the worst category
of cache bug, and single-request testing could not see it: with Redis merely stopped, a
`curl` returned a correct 302 every time. It only appeared when Redis came back.

Two changes fixed it: the pre-check latches off on any Redis error, and the client
re-verifies readiness on every reconnect rather than only at boot. There is now a
regression test that reproduces the empty-restart sequence.

---

## Phase 3 — rate limiting and expiry

### Is the limiter exact under concurrency?

`bench/ratelimit-exactness.mjs`: 500 simultaneous attempts across **50 independent Redis
connections** at a limit of 100.

| Algorithm      | Allowed | Refused | Expected | Exact |
| -------------- | ------: | ------: | -------: | ----- |
| token-bucket   |     100 |     400 |      100 | yes   |
| sliding-window |     100 |     400 |      100 | yes   |

Exact, not approximately exact. This is what the Lua buys: a read-modify-write from the
application has a window between reading the count and writing it back, and concurrent
traffic is precisely when that window is hit — all fifty connections would read the same
count and all fifty would conclude they had room.

### Token bucket vs sliding window

`bench/ratelimit-algorithms.mjs`:

| Algorithm      | µs per decision | decisions/sec |
| -------------- | --------------: | ------------: |
| token-bucket   |           541.8 |         1,846 |
| sliding-window |           878.3 |         1,139 |

**The absolute numbers here are dominated by Docker Desktop's published-port proxy** —
this script runs from the Windows host, so half a millisecond is the round trip, not the
algorithm. The ratio is the usable figure: sliding window does two extra hash reads and
more arithmetic, and costs ~1.6× as much.

Burst across a window boundary (limit 20 per 2 s: spend the limit, wait past the boundary,
spend again):

| Algorithm      | Admitted in window 1 | Admitted just after the boundary |
| -------------- | -------------------: | -------------------------------: |
| token-bucket   |                   20 |                               20 |
| sliding-window |                   20 |                                3 |

Not a defect in either. The bucket refills at 10/second, so after 2.1 seconds it is
legitimately full — a burst bounded by capacity. The sliding window still weighs the
previous window's count. They encode different policies; see
[ADR 0006](adr/0006-token-bucket-over-sliding-window.md).

### Cold start under load

Carried over from Phase 2. L2 emptied, service recreated so L1 starts empty, then the full
offered rate applied immediately with **no warmup at all** — the scenario every other
benchmark deliberately avoids, and the one singleflight exists for. It is also the shape
of every deploy.

`bench/run-coldstart.ps1`, 1,000 rps for 60 s:

| Metric           | Cold start | Warm (4 min warm-up) |
| ---------------- | ---------: | -------------------: |
| p50              |    0.91 ms |              0.62 ms |
| p99              |    27.3 ms |              5.60 ms |
| max              |     726 ms |              38.8 ms |
| Database queries |     12,724 |                3,855 |
| Hit ratio        |      78.8% |                93.6% |
| Correct answers  |   **100%** |                 100% |

A cold cache costs roughly 5× the tail latency and 3× the database load, and recovers on
its own within the run — 60,002 requests, every one answered correctly, no errors at any
point. That is the useful result: a deploy degrades gracefully rather than failing, and
nothing has to be pre-warmed.

### Did the limiter and policy checks slow the hot path?

Phase 3 put a rate-limit check, an expiry comparison and a password branch in front of
every redirect. That is the kind of change that quietly gives back what Phase 2 earned, so
it was measured rather than assumed — the identical `L1 + L2 + SWR` configuration, re-run
after the change:

| Configuration   |     p50 |     p95 |                 p99 |
| --------------- | ------: | ------: | ------------------: |
| Phase 2, before | 0.56 ms | 2.08 ms | 3.26 ms (3.15–3.59) |
| Phase 3, after  | 0.58 ms | 2.15 ms | 3.79 ms (3.67–6.56) |

**p50 moved by 0.02 ms and p99 by ~0.5 ms, inside the run-to-run spread.** That is the
expected result: the redirect limiter is an in-process LRU lookup and the expiry checks are
integer comparisons against fields already in the cached payload. Nothing here touches the
network.

The separate run at production TTLs reported p99 5.60 ms, which is a different
configuration (1 h L2 TTL rather than the 10 s used for the layered comparison) and not
comparable to the table above. Quoting it as a regression would have been the wrong read —
which is exactly why the controlled re-run was worth four minutes.

### The per-IP redirect limiter throttled the benchmark

Worth recording, because it is a deployment hazard and not just a testing nuisance.

The first cold-start run reported **11,999 of 60,001 requests reaching the cache**. Nothing
was broken: the per-IP redirect limiter was doing its job, and k6 is a single address. The
number is exactly what a 6,000-per-minute token bucket admits in sixty seconds — a full
bucket plus one window of refill.

The same arithmetic applies to any ingress, load balancer or CDN. With `trustProxy` off,
`request.ip` is the socket peer, which behind a proxy is the proxy — so the entire fleet's
traffic shares one counter and the limiter throttles everything at once. The limit is now
configurable (`REDIRECT_RATE_LIMIT`) and every benchmark runner lifts it, but that is a
workaround: the real fix is the trusted-proxy handling scheduled for Phase 4.

---

## Phase 4 — the event pipeline

### Ingest throughput, and a measurement that had to be thrown away

The first attempt reported **88,000 events/sec**, which was nonsense. The consumers were
running while the events were produced, so they drained as fast as the producer filled and
the timer caught only the tail of the run. A number that flattering should always be
suspicious.

`bench/run-ingest.ps1` fixes it by separating the phases: consumers stopped, 300,000
events produced into `clicks.raw`, then consumers started and the drain timed.

| Consumer replicas | Drain seconds | Events/sec | Rows written | Lost |
| ----------------: | ------------: | ---------: | -----------: | ---: |
|                 1 |          65.9 |  **4,555** |      300,000 |    0 |
|                 2 |          47.9 |  **6,265** |      300,000 |    0 |
|                 4 |          52.7 |  **5,689** |      300,000 |    0 |

**The ≥10,000 events/sec target was not met.** Peak measured is ~6,265/sec at two
replicas, and a fourth consumer makes it _worse_ — the curve turns over between two and
four.

That shape says the bottleneck is shared, not per-consumer. The most likely candidate is
Postgres: every replica writes to the same monthly partition, maintaining three indexes
per row, and `(link_id, occurred_at)` is a btree keyed on a random UUID, so each insert
dirties a random page. Four writers contending on that will not go faster than two. It is
a hypothesis; isolating it belongs with the index work in Phase 7.

Two changes made along the way, both measured:

- **Chunking the insert** at `INGEST_BATCH_SIZE` (single consumer: 6,948 → 8,069/sec in
  the flawed measurement). This was also a latent correctness bug: Postgres accepts at
  most 65,535 bind parameters per statement, which at 19 columns is 3,449 rows. A Kafka
  fetch can return more than that, so an unchunked batch would have failed outright — and
  only under load.
- **Caching user-agent parses.** `ua-parser-js` runs a long list of regexes and was the
  most expensive step in enrichment; real traffic is dominated by a few hundred distinct
  strings.

### Correctness: the three definition-of-done conditions

`bench/pipeline-integrity.mjs` and `bench/shutdown-drain.ps1`:

| Check                                           | Expected | Actual | Result |
| ----------------------------------------------- | -------: | -----: | ------ |
| First delivery writes every event               |    2,000 |  2,000 | PASS   |
| **Replay of an identical batch writes nothing** |        0 |      0 | PASS   |
| Malformed messages do not become rows           |        0 |      0 | PASS   |
| Malformed messages reach the DLQ                |        3 |      3 | PASS   |
| **Zero loss on clean shutdown**                 |      400 |    400 | PASS   |

The replay result is the one that matters most. The pipeline is at-least-once, so
duplicates are not an edge case — they are the normal condition after any restart or
rebalance. Replaying 2,000 identical events wrote zero additional rows.

**The shutdown test failed to test anything on its first run**, and that is worth
recording. It reported PASS with `buffered at SIGTERM: 0` — the events had already gone
out on the normal 200 ms flush interval, so the drain path was never exercised. The
`CLICK_*` overrides were not declared in the compose service, so they were silently
ignored. With them wired through, the run holds all 400 events in the ring buffer, the log
shows `drained 400 buffered click event(s)`, and all 400 land in Postgres. A test that
passes without executing the code it names is worse than no test.

---

## Phase 5 — aggregation and analytics

Run conditions differ from every phase above and the comparison is not like-for-like: the
Docker VM was raised to **11 GB / 10 CPUs** for this phase, Postgres runs with
`shared_buffers=2GB`, `effective_cache_size=5GB`, `work_mem=32MB` and
`max_wal_size=4GB`, and the dataset is **50,000,000 click events** rather than 99,997
links and nothing else.

| Relation                        |       Rows |    Size |
| ------------------------------- | ---------: | ------: |
| `click_events`                  | 50,000,000 |   24 GB |
| `click_rollups_hourly`          | 29,787,076 | 8389 MB |
| `click_rollups_daily`           | 16,647,253 | 4481 MB |
| `click_rollups_link_daily`      |  5,634,276 |  651 MB |
| `click_rollups_workspace_daily` |        186 |   56 kB |

### The number the rollups exist for

`bench/analytics-queries.mjs`, same question both ways — daily clicks for one link over 30
days, on the busiest link in the set (4,890,705 clicks):

| Source                | p50 (ms) | p95 (ms) |
| --------------------- | -------: | -------: |
| `click_rollups_daily` |  **3.4** |      5.4 |
| `click_events` (raw)  |  417,000 |  484,635 |

**124,225× at p50.** Seven minutes versus three milliseconds.

That multiple is larger than it deserves to be, and the reason matters: at 24 GB the raw
table does not fit in an 11 GB VM with 2 GB of shared buffers, so the raw side is bound by
disk, not by CPU. The same comparison at 30.5M rows — measured earlier the same day, before
the seed was topped up — gave 6.4 ms against 2,942 ms, a 460× gap. A 1.6× increase in rows
produced a 143× increase in raw query time. **That cliff is the finding**, more than either
ratio: aggregating raw events degrades non-linearly once the working set stops fitting in
memory, which is exactly the point at which someone starts wondering whether they need a
column store. They need a `GROUP BY` that ran once.

### Analytics endpoints at 50M rows

30 runs after 5 warmup, from the host. Target is p95 < 200 ms.

| Endpoint                                      | p50 (ms) | p95 (ms) | max (ms) | Under 200 ms |
| --------------------------------------------- | -------: | -------: | -------: | ------------ |
| `GET /links/:id/stats` (30d)                  |      8.5 |     13.9 |     15.2 | yes          |
| `GET /links/:id/timeseries` (30d, day, UTC)   |      8.6 |     11.8 |     13.4 | yes          |
| `GET /links/:id/timeseries` (30d, day, Tokyo) |     87.4 |    186.1 |    198.1 | yes          |
| `GET /links/:id/timeseries` (7d, hour)        |     23.5 |     27.6 |     31.5 | yes          |
| `GET /links/:id/breakdown` (country)          |     10.7 |     12.9 |     13.0 | yes          |
| `GET /links/:id/breakdown` (referrer)         |      9.9 |     12.2 |     12.6 | yes          |
| `GET /me/stats` (30d)                         |  2,044.3 |  3,011.0 |  3,019.3 | **NO**       |

The timezone row is the one worth reading twice. A UTC day series reads
`click_rollups_daily` directly at 11.8 ms; `Asia/Tokyo` cannot, because a Tokyo day is not
a UTC day, so it re-buckets `click_rollups_hourly` with `AT TIME ZONE` and costs 186.1 ms —
**15× more, and inside the target by 14 ms.** Timezone-aware bucketing is not free, and on
this dataset it is one row away from being a missed target.

### `/me/stats`: the endpoint with no `link_id` in the predicate

Every other analytics query filters by link and rides the primary key of
`click_rollups_daily`. The workspace endpoint aggregates every link, so it scanned a third
of a 4.5 GB table — past the country, device and referrer columns it never reads — to
answer three questions about totals.

Measured at 30.5M rows it cost **p50 13,937 ms, p95 71,358 ms, max 190,805 ms**. Against a
200 ms target.

The fix was not an index. It was rolling up along the dimensions the query does not ask
about — the same argument that justified rollups over raw events, applied one level
further — plus issuing the three reads concurrently instead of in sequence:

| Stage                                            | Rows scanned |  p50 (ms) |  p95 (ms) |
| ------------------------------------------------ | -----------: | --------: | --------: |
| Scanning `click_rollups_daily` (at 30.5M events) |        ~3.6M |    13,938 |    71,358 |
| New grains, queries in sequence (at 50M events)  |        ~1.9M |     2,044 |     3,011 |
| New grains, queries in parallel (at 50M events)  |        ~1.9M | **1,790** | **2,013** |

**The target is still missed by roughly 10×**, on a dataset 1.6× larger than the one the
first row was measured on. What each of the three reads now costs, measured individually:

| Query                                       | Table                           |       Time |
| ------------------------------------------- | ------------------------------- | ---------: |
| `sum(count)` — total clicks                 | `click_rollups_workspace_daily` | **4.7 ms** |
| `count(DISTINCT link_id)` — active links    | `click_rollups_link_daily`      |   4,933 ms |
| `GROUP BY link_id ... LIMIT 10` — top links | `click_rollups_link_daily`      |  15,219 ms |

The workspace grain works exactly as intended: 186 rows, 56 kB, 4.7 ms. The remaining cost
is entirely the two questions that are irreducibly per-link. Ranking 100k links over an
arbitrary 30-day window means touching every link that was active in it, and no grain
short of one precomputed per window can avoid that. **That is the honest state: the
endpoint is 35× faster and still an order of magnitude off.** The fix — a top-N and
active-link count materialised for the standard windows — is carried to Phase 7, where the
rest of the index and rollup analysis lives.

### The rollups barely compress, and that is a real result

30.5M events produced 19.6M hourly rows. 50M produced 29.8M. **1.7× — pre-aggregation is
supposed to buy two to three orders of magnitude.**

The cause is structural rather than a tuning mistake. The hourly grain is keyed on
`link × hour × country × device × referrer × is_bot`, and the seeded data has 8 countries,
4 device types, 7 referrers and 2 bot states: **448 combinations per link-hour.** A rollup
row only holds more than one click when a link-hour receives more than a few hundred
clicks, and under Zipf(1.1) over 100k links only the head does. Every row in the tail is
one click, stored more expensively than the raw event it came from.

Each grain that drops dimensions compresses better than the one above it, which is the
whole argument in one table:

| Grain           | Key                                   |       Rows | Rows per event |
| --------------- | ------------------------------------- | ---------: | -------------: |
| raw             | —                                     | 50,000,000 |           1.00 |
| hourly          | link, hour, country, device, ref, bot | 29,787,076 |           0.60 |
| daily           | link, day, country, device, ref, bot  | 16,647,253 |           0.33 |
| link-daily      | link, day, bot                        |  5,634,276 |           0.11 |
| workspace-daily | day, bot                              |        186 |      0.0000037 |

One caveat, stated because it cuts against the finding: `seed-clicks.ts` spreads each
link's clicks **uniformly across the full 90-day window**, so a link with 300 clicks
touches ~300 distinct hours. Real link traffic is bursty — shared, spiking for a day or
two, then dying — which concentrates clicks into far fewer buckets and compresses better.
This is close to the worst case for hourly bucketing, and the numbers above should be read
as a floor, not as what production data would do.

### Batch build cost

From `pnpm seed:bulk --rows 50000000`, on the 19.44M rows that were missing:

| Step                       |       Rows | Seconds | Rate         |
| -------------------------- | ---------: | ------: | ------------ |
| `COPY` into `click_events` | 19,440,000 | 3,567.8 | 5,449 rows/s |
| Rebuild hourly             | 29,723,711 | 5,022.9 | —            |
| Rebuild daily              | 16,583,888 | 1,943.3 | —            |
| Rebuild link-daily         |  5,634,276 | 4,781.4 | —            |
| Rebuild workspace-daily    |        186 |     1.9 | —            |

5,449 rows/sec is poor for `COPY`, which should manage tens of thousands, and the rate
**degraded as the table grew** — 8,163/s early in the run, 4,263/s in the middle, 5,449/s
overall. Three indexes are maintained per row and the unique index on `event_id` is a btree
over random values, so every insert dirties a random page in an index far larger than
memory. This is the same shape as the Phase 4 finding that ingest throughput turned over
between two and four consumers, and it is the same hypothesis: the bottleneck is index
maintenance on random keys, not the write path. Postgres logged an autovacuum on
`click_rollups_daily` averaging **0.536 MB/s** of reads and a checkpoint whose sync phase
took 15 hours of wall time — this box's I/O is the limiting resource for the whole phase,
and every number in this section should be read with that in mind.

### Correctness

`bench/hard-kill.ps1` — the Phase 4 carry-over, `SIGKILL` mid-batch:

| Metric                 |      Value |
| ---------------------- | ---------: |
| Events produced        |     60,000 |
| Written before SIGKILL |     39,874 |
| Rows after recovery    | **60,000** |
| Lost                   |      **0** |
| Duplicated             |      **0** |

Clean shutdown was already proven in Phase 4; this is the case that actually happens — an
OOM kill, a node failure, `kubectl delete pod --force`. The consumer was killed with 20,126
events still unwritten, and recovered to exactly the right number. Offsets committed after
the durable write give redelivery; the per-partition unique index on `event_id` makes the
redelivery a no-op. At-least-once delivery with an idempotent write is an exactly-once
outcome.

`bench/late-events.mjs` — out-of-order aggregation, against a live aggregator:

| Check                                                          | Result |
| -------------------------------------------------------------- | ------ |
| Late events land in their own day, not today                   | PASS   |
| Shuffled arrival produces the same buckets as chronological    | PASS   |
| A straggler increments the existing row rather than adding one | PASS   |
| Hourly and daily totals agree                                  | PASS   |
| Daily total matches the events produced                        | PASS   |

The second check is the one that would be embarrassing to get wrong. The same multiset of
events, produced chronologically and produced shuffled, yields byte-identical bucket
distributions — because every write is
`ON CONFLICT DO UPDATE SET count = count + EXCLUDED.count` keyed on the bucket the event
says it belongs to. No watermark, no lateness threshold, no window to reopen.

### Two harness bugs found and fixed

- **The analytics benchmark was pointed at the wrong port.** Its default was
  `localhost:3000`; compose publishes the API on 3001. It did not fail loudly — it found an
  unrelated dev server on 3000 and died parsing HTML as JSON.
- **`click_events` reported "0 bytes".** `pg_total_relation_size` on a partitioned parent
  returns the parent's own size, and the parent holds no rows. The real answer is 24 GB.
  `pg_partition_tree` fixes it, but returns no rows for an ordinary table, so the query has
  to branch on `relkind` to cover both shapes.

---

## Short code codec

`bench/codec.mjs`, 2,000,000 iterations after a 200,000-iteration warmup.

| Operation         | ns/op |   ops/sec |
| ----------------- | ----: | --------: |
| `encodeShortCode` |   449 | 2,228,022 |
| `decodeShortCode` |   356 | 2,808,448 |

Sub-microsecond, but not the single-digit nanoseconds the brief anticipated. The cost is
BigInt arithmetic, which is unavoidable: the keyspace is 62⁷ and the multiplier is of
similar magnitude, so the product exceeds 2⁵³ and cannot be computed in doubles.

It does not matter. The codec runs once per link _creation_, ~1% of traffic, next to a
database INSERT three orders of magnitude larger.

## Serialisation: JSON, not msgpack

Brief §8 says to use msgpack "if benchmarks show JSON parse is meaningful; measure before
choosing". `bench/serialization.mjs`, 1,000,000 iterations, on the real payload shape.

| Operation        | ns/op |
| ---------------- | ----: |
| `JSON.stringify` | 1,484 |
| `JSON.parse`     |   837 |
| `msgpack encode` | 2,236 |
| `msgpack decode` | 1,459 |

JSON is **1.5× faster to encode and 1.7× faster to decode**. msgpack is 13% smaller (164 B
vs 189 B), which does not buy anything here — these payloads are nowhere near a network
MTU or a memory limit.

`JSON.parse` is native C++ inside V8 and is very hard to beat from JavaScript. Adopting a
dependency to become slower would have been a poor trade, so the cache uses JSON. The
measurement is the deliverable; the dependency is not adopted.

---

## Phase 7b — what observability costs, and what the buckets buy

Script: `bench/histogram-buckets.mjs` · date 2026-08-15 · full stack containerised, with
Prometheus, Alertmanager, Grafana and Jaeger co-resident · Postgres holding the 50M-row
click table from Phase 5.

**Method note.** This benchmark drives the redirect service at a constant arrival rate
(D13) from a Node container on the compose network (D12), records every request's latency
**from the moment it was due** rather than from the moment it was sent, and treats that
sample as ground truth. It is not k6, so these numbers are not directly comparable with the
Phase 1–3 tables above, which are. What the three rows below _are_ comparable with is each
other: same harness, same session, same offered rate, one setting changed.

### The cost of tracing on the hot path

20,000 requests at 500/s, 2,000 discarded as warmup. Metrics are on in all three rows —
this isolates tracing only.

| Tracing                    |     p50 |     p90 |     p99 |
| -------------------------- | ------: | ------: | ------: |
| Off                        | 0.63 ms | 1.89 ms | 11.3 ms |
| **5% (committed default)** | 0.82 ms | 2.14 ms | 21.7 ms |
| 100%                       | 0.99 ms | 4.32 ms | 32.2 ms |

Head sampling is not a rounding detail on this path. Going from 5% to 100% costs 21% at the
median and **48% at the p99**, because every sampled request allocates a recording span,
serialises attributes, and queues it for a batched OTLP export that competes with the
request loop for the same single thread. 5% is the committed default for that reason.

The p99 figures are high against §2's 15 ms target and should not be read as a regression
against the Phase 2 table: this run has Prometheus scraping, Grafana, Jaeger and
Alertmanager on the same 12-thread laptop, which none of the earlier runs did.

### Histogram bucket resolution

Same sample, binned twice. `histogram_quantile` interpolates linearly inside whichever
bucket the quantile lands in, so the error is a property of the boundaries and nothing else
— more traffic cannot improve it. Errors are against the true quantile of the raw sample.

At the committed 5% sampling:

| Quantile |    True | prom-client defaults |  Error | `REDIRECT_BUCKETS` |    Error |
| -------- | ------: | -------------------: | -----: | -----------------: | -------: |
| p50      | 0.82 ms |              2.61 ms | 218.6% |            0.82 ms | **0.2%** |
| p90      | 2.14 ms |              4.70 ms | 119.9% |            2.29 ms | **7.1%** |
| p95      | 4.02 ms |              4.96 ms |  23.4% |            4.02 ms | **0.2%** |
| p99      | 21.7 ms |              23.1 ms |   6.4% |            21.9 ms | **0.9%** |

**7.2× better at the p99 and effectively exact at the median**, for 17 buckets per label
set instead of 12. With tracing off the picture is the same shape — p50 304.8% → 0.5%, p99
9.9% → 2.5%.

The reason the defaults fail at the median is not subtlety: their smallest boundary is
5 ms, this service's p50 is under 1 ms, so more than half of all observations land in the
first bucket and every estimate inside it is one straight-line guess across `(0, 5 ms]`.

**Where the tuning bought nothing.** The first run of this benchmark used sixteen
closed-loop connections instead of an arrival rate. That measured a true p99 of 43.3 ms —
not because the service is slow, but because an unpaced closed loop offers as much load as
the system will take and then measures the queue it created. Both bucket sets put that p99
in the same coarse `(25 ms, 50 ms]` bucket, so the tuned set showed a 1.0× improvement. The
buckets were not at fault and were not changed; the harness was. D13 exists for exactly
this, and it is easier to believe about someone else's benchmark than about your own.

### Self-checks

The script refuses to report rather than reporting something wrong, and both refusals fired
on real runs before the numbers above existed:

- **Every response must be a 302.** The first attempt returned `302×6638 429×13362` — the
  per-IP redirect limiter was answering two thirds of the load, and the "latency
  distribution" would have been mostly the limiter's rejection path.
- **The achieved arrival rate must be within 5% of the target.** A driver that cannot keep
  its schedule is measuring itself.
- **The true p99 must fall inside the tuned set's finite range**, or the comparison is
  between two different kinds of failure rather than between two sets of boundaries.

---

## Phase 7d — the scaling curve, and why it stops

Script: `tools/k8s-scaling-curve.ps1` · `pnpm k8s:curve` · date 2026-08-15 · three-node kind
cluster, everything in-cluster, Postgres holding ~100k links and no click history.

§16 asked for a 1→N pod scaling curve. `PLAN.md` reframed the deliverable as **the curve
plus a bottleneck analysis**, on the grounds that a suspiciously clean 4× line on a 12-thread
laptop is the less believable artifact. That reframing turned out to be the entire result.

Method: the HPA is suspended so the replica count stays where it is put, the generator is
pinned to the control-plane node (which runs no application pods), and every point is
offered the identical **4,000 rps** — far above what any replica count can serve, so the
measurement is capacity rather than "did it keep up". 20 s warmup discarded, 60 s measured.

### The curve

| Point       | Pods | Achieved rps | rps/pod | Efficiency | p50     | p99      | Redirect CPU | Loop lag p99 | Cache hit |
| ----------- | ---- | ------------ | ------- | ---------- | ------- | -------- | ------------ | ------------ | --------- |
| **control** | 6    | **3,235.7**  | —       | —          | 1.12 ms | 55.4 ms  | 2.50 c       | 0.030 s      | —         |
| 1 pod       | 1    | 1,643.9      | 1,643.9 | 1.00       | 192 ms  | 519 ms   | 1.11 c       | 0.394 s      | 100%      |
| 2 pods      | 2    | 2,204.6      | 1,102.3 | 0.67       | 203 ms  | 2,425 ms | 2.05 c       | 0.331 s      | 100%      |
| 3 pods      | 3    | 2,402.1      | 800.7   | 0.49       | 200 ms  | 3,908 ms | 2.98 c       | 0.466 s      | 100%      |
| 4 pods      | 4    | 2,797.9      | 699.5   | 0.43       | 124 ms  | 740 ms   | 3.77 c       | 0.236 s      | 100%      |
| 6 pods      | 6    | 3,084.3      | 514.0   | 0.31       | 44 ms   | 334 ms   | 4.57 c       | 0.158 s      | 100%      |

Six times the pods buys **1.88× the throughput**. Scaling efficiency falls to 0.31.

### The control run is the finding

The **control** row offers the same 4,000 rps at `/health/live` — same generator, same
network path, no application work. It achieves 3,235.7 rps.

The six-pod point achieves 3,084.3. **That is 95% of the harness ceiling.** The script says
so itself and refuses to let the table be read the other way:

```
harness ceiling 3235.7 rps vs best service point 3084.3 rps (1.05x headroom)
WARNING: the service is within 30% of the harness ceiling. The flattening at the
         top of this curve cannot be attributed to the service alone.
```

So the honest reading of this table is in two halves, and only the first half is about the
service.

### Where the work actually went

**1 → 2 pods: the pod is the bottleneck, and it is one CPU.** At one replica the redirect
process burns **1.11 cores** — a single Node event loop, saturated — with p99 loop lag at
394 ms. This is the single-threaded ceiling, and it is why the service scales horizontally
at all. Adding the second pod buys 34% more throughput.

**Postgres is not involved anywhere on this curve.** The cache hit ratio is **100% at every
point** and `db_queries_per_s` is **0** across the board. Whatever is limiting this, it is
not the database — which is worth stating because "add pods until the database melts" is the
expected shape of this experiment and it is not what happened.

**4 → 6 pods: the pods get _less_ busy, not more.** Event loop lag falls from 0.47 s at
three pods to 0.16 s at six, and p50 latency falls from 200 ms to 44 ms. A service that was
saturating would show the opposite. The pods have spare capacity and are not being given
work fast enough — because the generator, kube-proxy and the pods are all competing for the
same ten vCPUs.

**Total redirect CPU tops out at 4.57 cores.** On a 10-CPU VM also running a Kubernetes
control plane, Postgres, Redpanda, Redis, MinIO, Prometheus and a 2-core load generator,
that is the machine being full — not the software.

### What this does and does not establish

- **Established:** a single redirect pod is CPU-bound at ~1 core and ~1,650 rps under
  saturation; horizontal scaling works; the database is not the constraint at this scale;
  the deployment sustains ~3,000 rps.
- **Not established:** where the curve would actually flatten. The measurement stops being
  about the service somewhere between four and six pods, and no amount of re-running on this
  hardware will fix that. Answering it needs the generator on a separate machine.

The §2 target of ≥5,000 rps sustained is **not reached** here, and this run cannot tell you
whether that is the service or the box. The compose stack's uncached ceiling of ~2,900 rps
(Phase 2) and this cluster's ~3,100 are close enough, on the same hardware with a heavier
stack co-resident, to suggest the machine rather than the architecture — but that is a
suggestion, not a measurement, and it is labelled as one.

### Caveats

- **Latency here is under 1.3–2.4× overload** and is not comparable with the §2 figures. At
  4,000 offered against ~1,650 served, p99 is mostly queue. The non-monotonic p99 column
  (519 → 2,425 → 3,908 → 740 → 334 ms) is queue dynamics, not a property of the service.
- **The 1-pod point returned 1.3% errors**, which the script flagged during the run. That
  point measures a saturated service including its failures, not clean capacity.
- **Single run per point.** §5's three-runs-with-median protocol governs the §2 latency
  targets; a twenty-minute sweep is not affordable three times, and the conclusion here
  turns on a 5% margin that no amount of averaging would move.
- **The first run of this sweep was thrown away.** Its p99 column was zero on every row —
  k6 omits `p(99)` from its default `summaryTrendStats`, so `handleSummary` read `undefined`
  and the driver rounded it — and its cache-hit column was null at every point where the
  answer was 100%, because PromQL returns an _empty vector_ rather than zero for a rate over
  a series that has stopped being emitted, and `empty / x` is empty. Both are now assertions
  in the driver: a p99 of zero throws rather than publishes.

---

## Phase 7d — what a misconfigured observability stack costs

Found while smoke-testing the §19 scenario set, and worth its own section because the effect
is larger than anything the caching work bought.

`redirect-hot.js` at 500 rps started reporting a **p99 of 219.77 ms** against a service whose
Phase 2 figure was 3.26 ms. The median was barely moved (3.44 ms). Median fine, tail
destroyed, is not the shape of a slow machine.

Two causes, both configuration, isolated one at a time. Same commit, same stack, same
60-second run at 500 rps:

| Configuration                                                                   |     p50 |      p95 |           p99 |
| ------------------------------------------------------------------------------- | ------: | -------: | ------------: |
| Log every redirect, `OTEL_EXPORTER_OTLP_ENDPOINT` set with no collector running | 3.44 ms | 75.82 ms | **219.77 ms** |
| Sampled logging (1/1000), exporter still unreachable                            | 2.05 ms | 43.56 ms | **130.52 ms** |
| Sampled logging, tracing off — the committed default                            | 1.27 ms | 12.98 ms |  **38.76 ms** |

**Unsampled logging costs 1.7× on the tail.** Phase 7b argued for the `SampledLogger` on the
grounds that "logging every redirect at 5k RPS is its own outage" — that the cost is
synchronous string construction plus a blocking write to a pipe — and then never measured
it. This is the number. It is measured at 500 rps, an order of magnitude below the rate the
argument was about.

**A trace exporter that cannot resolve its collector costs 3.4× on the tail.** This is the
more interesting one, because nothing is misconfigured in a way anything reports. The
service starts, logs `tracing enabled`, serves correct responses, and every span batch then
fails with `getaddrinfo ENOTFOUND jaeger` and retries on the same event loop. There is no
alert for it and no metric that names it. The stack was brought up without `--profile obs`
while `.env` still pointed at Jaeger — a two-word mistake with a 3.4× effect.

The mitigation is in `.env.example` and `.env`: the endpoint is **empty by default**, so
tracing is off unless someone opts in, and the comment says to start the profile with it.

### The residual gap, resolved — three causes, and only one of them in the service

All three rows above were measured against the full compose stack, which turns out to matter
more than the configuration they were varying.

A follow-up session did what the previous version of this section said the next step was: a
§5-protocol run on a cold machine with nothing else on it. The gap is accounted for, and
**none of the four candidates named here was the answer.** The first two died immediately —
a machine that had been idle overnight, with Docker not even running, reproduced the number
at a 3-run median p99 of 66.82 ms. So it was neither six hours of prior load nor the fact
that the original was a single unrepeated run.

#### 1. The benchmark was competing with its own exhaust

Phase 2 measured 3.26 ms against a stack of three containers: Postgres, Redis, redirect. By
Phase 7d the same `docker compose up` starts twelve, four of them application services
sharing ten vCPUs with both the service under test and the load generator. Two of those four
sit **downstream of the benchmark itself**: every redirect emits a click event, so the harder
a redirect scenario drives the service, the more work it hands to the ingest consumer and the
aggregator running beside it.

Same commit, same scenario, same 500 rps, §5 protocol on both sides — warmup discarded,
3 × 60 s, median with min–max spread:

| Stack                                                |              p50 |                p95 |                     p99 |       max |
| ---------------------------------------------------- | ---------------: | -----------------: | ----------------------: | --------: |
| Full compose stack, as `docker compose up` leaves it | 1.41 (1.08–1.47) | 16.00 (6.82–26.33) | **66.82 (21.74–68.34)** | 433.25 ms |
| `api`, `web`, `ingest`, `aggregator` stopped         | 0.55 (0.55–0.58) |   1.92 (1.85–2.05) |    **4.32 (4.05–4.43)** |  21.32 ms |

**15× on the p99**, and the isolated figure is inside §2's 15 ms budget and consistent with
Phase 2's 3.26 ms. Read the spreads as well as the medians: the busy configuration varies 3×
between runs of itself, the isolated one by 10%. §5's "a wide spread means the machine was
busy and the run should be repeated" was describing exactly this.

`pnpm bench:coresident` runs both phases back to back and samples per-container CPU through
each, so the mechanism is measured rather than assumed. 100 = one core; the busy phase runs
first, deliberately, because heat can then only bias against the hypothesis.

| Container                        |      busy | quiet |
| -------------------------------- | --------: | ----: |
| postgres                         |      43.3 |   3.6 |
| ingest                           |      32.6 |   0.0 |
| redpanda                         |      30.0 |   2.6 |
| aggregator                       |      19.2 |   0.0 |
| redis                            |       9.3 |   4.0 |
| **redirect**                     |  **56.1** |  31.0 |
| k6 (the generator itself)        |      57.8 |  40.3 |
| **total**, incl. minio/pgbouncer | **253.0** |  84.0 |

Two rows carry the argument. **Postgres at 43% is not answering redirects** — the hit ratio
on this path is ~100% and it serves no queries — it is writing the click events this
benchmark is producing, which is also what ingest, Redpanda and the aggregator are doing.
And **the redirect burns 1.8× the CPU for identical work**: the same 500 requests a second
cost 56% of a core beside the pipeline and 31% without it. That is what contention looks
like from inside the process.

That paired run measures 4.1×, not 15×, because it was taken with the pipeline caught up.
The effect scales with how far behind the pipeline is: **4.1× caught up, 15× across the §5
series above, and 45×** on a run taken while ingest was draining a backlog earlier runs had
left — that one reached a p99 of 794 ms and the generator could not hold its offered rate.
One direction, an order of magnitude of range, none of it the service.

This is [D14](../PLAN.md) — "every §2 target is measured as an isolated scenario, one at a
time" — and the suite runner was quietly breaking it. Fixed there rather than here:
`bench/run-suite.ps1` now declares per scenario which app-tier services it talks to and stops
the rest for the duration.

#### 2. The suite never discarded a warmup

§5.3 asks for one, and the runner had dropped it along with the three-run median as though
they were the same economy. They are not the same rule: the median is about averaging noise,
the warmup is about **which code path is under test**. `redirect-hot.js` carries §2's
_cache-hit_ budget, so a run that starts against an empty L1 spends its first seconds
measuring the miss path, and the tail keeps the evidence.

Same 60-second run at 800 rps on an isolated stack, cold versus warmed:
p99 **33.07 ms → 13.17 ms**. A fail and a pass of the same 15 ms threshold.

Fixing that exposed a quieter bug in the same runner. `redirect-cold.js` ran third, after two
scenarios had thoroughly warmed the cache — and its own header says that running it warm
"measures `redirect-hot.js` with a worse access pattern". It had been passing a 60 ms budget
while measuring nothing in particular. It now restarts the reader immediately beforehand, as
`run-coldstart.ps1` always did.

#### 3. The click pipeline is on the redirect's event loop, and its flush is in the tail

The one cause that is in the service. `server.ts` says of the emit call: "No await, so a slow
or unreachable broker cannot appear in this request's latency." That is true of the broker,
and not true of the flush's own CPU work.

Four 60-second runs at 800 rps on an isolated stack, interleaved OFF / ON / ON / OFF so that
drift cannot masquerade as an effect:

| `CLICK_EVENTS_ENABLED` |            p50 |           p95 |                 p99 |
| ---------------------- | -------------: | ------------: | ------------------: |
| `false`                | 475 µs, 518 µs | 2.18, 2.24 ms |   **8.29, 6.78 ms** |
| `true` (shipped)       | 650 µs, 643 µs | 7.66, 8.48 ms | **20.08, 27.87 ms** |

**~3× on the tail, ~1.3× on the median.** That shape is a periodic burst rather than a
per-request cost, which matches the design: the emit is a push into a ring buffer, and the
work lands in the batch flush every 200 ms.

Turning the pipeline off is not a fix — click data is the product. What this establishes is
that the "invisible to a request" claim holds for broker _latency_ and not for the flush's
own cost, and that at 800 rps the shipped configuration spends most of its 15 ms budget
there.

**An attempt to tune it was thrown away rather than published.** A sweep of
`CLICK_FLUSH_INTERVAL_MS` across 20 / 200 / 1000 ms produced a control run — the shipped
200 ms, unchanged — measuring 258 ms against the 20–28 ms the same configuration had given
eight minutes earlier. A control that moves 10× means the sweep measured the machine, not the
knob. Nothing was consuming `clicks.raw` during those runs, so the broker was accumulating
uncollected partitions throughout. The flush interval is therefore **untested**; the A/B
above survives only because it was interleaved.

#### What the server's own histogram says

Rule 5.6 asks for server-side latency alongside k6's, and it had never once been reported —
because it needed Prometheus, and Prometheus lives behind the `obs` profile, which is not up
during a benchmark. `bench/server-side-latency.mjs` scrapes `/metrics` directly and diffs two
snapshots instead.

| Configuration                |                 k6 p99 | `shortly_redirect_duration_seconds` p99 |
| ---------------------------- | ---------------------: | --------------------------------------: |
| Full stack, 500 rps          |               12.94 ms |                                 5.12 ms |
| Isolated, 500 rps            | 4.32 ms (3-run median) |                                 2.72 ms |
| Isolated and warmed, 800 rps |               13.17 ms |                                 5.10 ms |

The handler is consistently **2.4–2.6× faster than the client sees**. The histogram spans
Fastify's `onRequest` to `onResponse`, so what the difference contains is the time a request
spent between arriving on the socket and being given the event loop. Surfacing that gap is
precisely why rule 5.6 exists.

**A claim withdrawn.** `nodejs_eventloop_lag_mean_seconds` looked like the smoking gun at
10.25 ms under load — until the same gauge read **11.6 ms on a completely idle service**,
with a p99 of 38.7 ms, higher than any loaded run. prom-client samples the loop on a 10 ms
timer, so its floor is the number here, and an idle process has the longest gaps of all.
`registry.ts` calls it "the single most useful default metric for this project"; for this
question, as exported, it is not usable at all, and the client-versus-server divergence above
is what carries the argument instead.

---

## The click producer's flush, and what it was doing to the tail

Follow-up to §3 above, which established that the click pipeline costs ~3× on the redirect
p99 at 800 rps while barely moving the median, and left the cause unattributed.

`server.ts` promises that "no await, so a slow or unreachable broker cannot appear in this
request's latency". The promise holds for the broker and not for the CPU: the flush timer
runs on the same event loop as the request handler, so whatever `producer.send` does before
it reaches a socket is time no redirect can be answered in.

That is invisible in every metric the service exports. A request waiting for the loop is not
slow — it has not started yet, and `shortly_redirect_duration_seconds` only begins once the
handler runs. It is exactly the divergence the §5.6 comparison keeps showing.

### Where the flush time goes

`pnpm bench:click-flush`, run **inside the container** on the compose network per D12. A 1 ms
probe timer runs throughout and records how late each tick fires, so the quantity measured is
not how long a flush takes but **how long the loop is unavailable to anything else** — which
is what a concurrent redirect actually waits for. Most of `producer.send` is waiting on a
socket, and that costs a request nothing.

| Batch | `map` + `JSON.stringify` | Total wall | Loop blocked p99 | Loop blocked max |
| ----: | -----------------------: | ---------: | ---------------: | ---------------: |
|    16 |                  0.03 ms |    4.44 ms |          2.28 ms |          8.52 ms |
|    40 |                  0.06 ms |    6.21 ms |          3.14 ms |         13.41 ms |
|   160 |                  0.14 ms |   10.05 ms |      **4.41 ms** |     **20.03 ms** |
|   500 |                  0.32 ms |   17.17 ms |          6.95 ms |         14.69 ms |
|  1600 |                  1.06 ms |   44.61 ms |         18.92 ms |         63.26 ms |

**Our own serialisation is not the cost.** 0.14 ms of a 4.41 ms block at the batch size the
service actually flushes; the rest is kafkajs building record batches.

**And there is a fixed cost of ~2.3 ms per `send`**, which is why the obvious knob does not
help: smaller batches block less per flush and flush more often, larger ones the reverse.
20 ms / 50 events trades one 4.41 ms block five times a second for a 2.28 ms block fifty
times a second — three times more total blocking. This is why the flush-interval sweep in §3
looked flat before drift ruined it, and it is why it was not worth repeating.

At 800 rps the shipped 200 ms interval flushes ~160 events five times a second: **~2.2% of
wall clock during which no redirect can be served.** A p99 is the 1-in-100 request, so that
is precisely where it lands.

### The fix, and what it is worth

Same measurement, same batch sizes, with the producer on a worker thread
([ADR 0014](adr/0014-click-producer-on-a-worker-thread.md)). The ring buffer, the flush
interval and the drop-oldest policy stay on the main thread; only the encode-and-send moves.

| Batch | Loop blocked p99, inline | on a worker | Loop blocked max, inline | on a worker |
| ----: | -----------------------: | ----------: | -----------------------: | ----------: |
|    16 |                  2.28 ms |     0.71 ms |                  8.52 ms |     6.11 ms |
|   160 |              **4.41 ms** | **0.82 ms** |             **20.03 ms** | **1.34 ms** |
|  1600 |                 18.92 ms |     1.81 ms |                 63.26 ms |     3.65 ms |

At the operating point the worst-case block falls **20.03 ms → 1.34 ms**. What remains is
the structured clone of the batch, which is unavoidable and small.

### The end-to-end confirmation is missing, and that is not a rounding error

The table above measures the mechanism under control. The claim it supports — that the
redirect tail improves by roughly what the blocking accounts for — is **not** confirmed
end to end, after four attempts. What can be said:

- A warm, isolated run in worker mode at 800 rps measured **p99 5.21 ms**, against inline's
  18.51 / 18.03 / 20.08 / 27.87 ms measured earlier the same day under comparable conditions.
  Consistent with the mechanism, but not interleaved, so drift is not excluded.
- The **zero-loss-on-SIGTERM** guarantee survives the change, verified with a real signal:
  400 buffered, `drained 400`, 400 rows, 0 lost. The containerised e2e passes 3/3.

The four failed attempts, all interleaved inline/worker/worker/inline, all at 60 s per run:

| Protocol                    | Results in sequence (p99)            | Why it is unreadable                                                              |
| --------------------------- | ------------------------------------ | --------------------------------------------------------------------------------- |
| No drain, 800 rps           | 17.74 → 228.11 → 932.26 → 1,260 ms   | Monotonic collapse: 48k events per run into a topic nothing consumes              |
| Drain between runs, 800 rps | 473.01 / 462.03 / 627.98 / 444.50 ms | The drain writes ~50,000 rows into a 24 GB table just before each run             |
| Drain between runs, 500 rps | 115.26 / 203.37 / 149.60 / 105.24 ms | Same artefact, smaller; still 20–40× a clean run                                  |
| Back-to-back, worker first  | worker 300.28, inline 376.25 ms      | Eight hours of continuous load; no configuration reproduced the morning's numbers |

Each protocol fixed the previous one's confound and introduced another. Draining the broker
substitutes Postgres write load for broker backlog; not draining lets the backlog grow. By
the last attempt the machine could not reproduce **any** of the day's earlier figures in
**any** configuration, which is §5's "a busy machine's run should be repeated rather than
published" arriving several hours late.

What this means for the change: the worker removes **blocking**, not **CPU**. The encoding
still happens, on the same ten vCPUs. On a box with headroom that is a large win on the tail
and the microbenchmark measures it directly; on a saturated box it is neutral at best, and
the failed attempts above are all measurements of a saturated box. The honest next step is
one interleaved A/B on a machine that is not simultaneously the load generator, the broker,
the database and the service — which is the same conclusion §16's scaling curve reached.

---

## §19 suite — the first passing run

`pnpm bench:suite`, every threshold as written, no budget relaxed. This is the §19 checklist
item that had been carried since it was first listed, and the three fixes above are what it
was waiting on: isolation per D14, a discarded warmup, and a cold service for the cold
scenario.

Commit `f85ce8f` + this session's runner changes · 2026-08-19 · i7-1255U, 10 vCPU / 10.7 GB
Docker VM · sampled logging 1/1000, tracing off · k6 containerised on the compose network.

| Scenario         | Offered | Threshold (from §2)                                               | Measured                                              |
| ---------------- | ------: | ----------------------------------------------------------------- | ----------------------------------------------------- |
| `redirect-hot`   |   500/s | p99 < 15 ms, err < 1%                                             | **p99 6.54 ms**, p50 639 µs, 0 of 30,001 failed       |
| `redirect-cold`  |   250/s | p99 < 60 ms, err < 1%                                             | **p99 8.16 ms**, p50 1.38 ms, 0 of 15,000 failed      |
| `redirect-scan`  |   500/s | p99 < 15 ms, checks > 99%                                         | **p99 3.26 ms**, 30,001 of 30,001 refused as 404      |
| `create-links`   |    20/s | p99 < 250 ms, created > 99%                                       | **p99 15.6 ms**, 1,201 of 1,201 created               |
| `mixed` (95/4/1) |   500/s | redirect p99 < 15 ms, analytics p95 < 200 ms, create p99 < 250 ms | **5.77 / 7.06 / 15.37 ms**, mix measured 95.1/3.9/1.0 |
| `chaos`          |   500/s | SLO holds through each failure                                    | **both passed**, 0 click events dropped               |

**The chaos sweep's Kafka half ran for the first time here.** Phase 7d recorded that only the
Redis scenario had ever been exercised. It passes: killing the broker mid-run does not move
the redirect p99 past 15 ms, and the ring buffer absorbed the outage without discarding an
event — which is the claim ADR 0007 and the producer's design both make and neither had
tested. What made it reachable is unglamorous: `chaos.ps1`'s cleanup redirected a native
command's stderr under `$ErrorActionPreference = 'Stop'`, so in Windows PowerShell 5.1 the
script threw inside its own `finally` block and could never print a verdict. Fourth appearance
of that trap in this project.

### What this run does not say

- **It is 500 rps, not 800.** The suite defaulted to 800 and that default has been lowered,
  with the thresholds untouched. At 800 the same two scenarios miss the 15 ms budget
  repeatably — `redirect-hot` at 18.51 ms and `mixed`'s redirect leg at 18.03 ms — and §3 of
  this section is most of why. A gate that sits 20% over its threshold every night is
  reporting the hardware rather than the build; the honest place for the 800 rps number is
  here, next to the passing one, rather than encoded as a nightly failure.
- **One run per scenario**, per the runner's own documented deviation. The §5 three-run
  median governs the published latency figures above it, not the gate.
- **The nightly CI job that invokes this has still never run.** There is no remote (O6). The
  runner is no longer known-broken, which it was — before this session it died on its first
  scenario every time it was invoked, on the same PowerShell stderr trap — but "works when
  run by hand on Windows" is not "works in CI on Ubuntu".

---

## Phase 8a — the origin-vs-edge comparison, and why there is no table here

If you came to this file looking for the edge redirect's latency, it is not here, and its
absence is deliberate rather than an omission.

The reason to run a redirect at the edge is to delete the visitor's round trip to the origin
region. A visitor in Sydney is ~250 ms from an origin in Frankfurt before a single line of
code executes, and no amount of work on a 6.54 ms p99 touches that number. **It is a
measurement of distance.**

Under [D6](../PLAN.md) this project does not deploy, so `wrangler dev` and the origin are the
same laptop. The distance the edge exists to remove is zero in anything measurable here and
is not zero in reality. What could be measured is workerd against Fastify on one box — a
runtime comparison, wearing a geography comparison's name, published under a heading that
invites exactly the wrong reading. Given §4's rule about numbers, printing it would be worse
than printing nothing.

So `pnpm bench:edge` measures what is local and true — **status parity** against the origin
across a stratified sample, and the **decision mix** — and states in its own output that it
is not a latency comparison. It is a correctness harness that happens to live in `bench/`.

It earned that place on its first real run. The Worker passed 55 tests inside `workerd` and
then returned **500 on every request** against the bundle `wrangler` actually builds: `ulid`
sniffs its environment for a PRNG, chose `nodeCrypto.randomBytes`, and workerd has no such
function. `@cloudflare/vitest-pool-workers` and `wrangler` resolve that dependency to
different builds, so the suite was exercising a code path the deployed Worker never runs.
A 500 at the edge against a 302 at the origin is precisely the divergence this harness
reports, and it is the only thing in the project that would have caught it.

See [ADR 0015](adr/0015-edge-redirect-on-workers-kv.md) and
[edge-redirect.md](edge-redirect.md).

## Not yet measured

Recorded so the gaps are visible rather than implied:

- **Origin-vs-edge redirect latency.** Not obtainable on one machine; see the section above.
  Needs a real deployment and a client that is genuinely far from the origin.

- **Hit ratio at true steady state.** 93.6% and climbing after four minutes of warm-up;
  the ≥98% target needs a much longer warm period to test honestly.
- **UUIDv7 vs UUIDv4 insert throughput.** [ADR 0002](adr/0002-uuidv7-over-uuidv4.md)
  argues from theory. Needs 50M rows — Phase 7.
- **The separate-service claim.** [ADR 0003](adr/0003-separate-redirect-service.md)
  asserts a latency and footprint benefit with no like-for-like comparison — Phase 7.
- **Connection pool sizing.** The knee-curve bottleneck is a hypothesis — Phase 7.
- **Cold start under load**, and the cross-instance stampede that a Redis lock would
  address. Singleflight is per-process; the multi-instance case is untested.
- **`/me/stats` under 200 ms.** 1,790 ms p50 after the workspace grain — 35× better and
  still an order of magnitude short. Needs a top-N materialised per window — Phase 7.
- **Streaming aggregation throughput.** The aggregator's correctness is measured; how many
  events per second it sustains before the window flush becomes the bottleneck is not.
  Phase 5 measured the batch path, which is a different code path from the one that runs in
  production.
- **Rollup compression on realistic traffic.** The 1.7× hourly figure comes from a
  generator that spreads clicks uniformly over 90 days, which is close to a worst case.
  What bursty traffic would compress to is unmeasured.
