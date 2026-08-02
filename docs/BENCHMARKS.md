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

**This is a thermally throttled laptop, not a server.** Sustained throughput degrades
after roughly 30 seconds of load. Every latency figure below is therefore the median of
three 60-second runs with a 20-second warmup discarded, and the min–max spread is reported
alongside. A single run on this machine is noise.

The load generator runs as a container on the compose network. It is never pointed at a
published host port, because Docker Desktop proxies those through userspace and the added
hop would corrupt every latency number here.

All latency scenarios use k6's `constant-arrival-rate` executor. See
[`bench/README.md`](../bench/README.md) for why that choice is not optional.

---

## Phase 1 — the uncached baseline

This is the "before" number. Every redirect is a database round trip: no in-process
cache, no Redis, no Bloom filter, no singleflight. Phase 2's caching work is measured
against this and nothing here may change once recorded.

- **Workload:** uniform random over 99,997 seeded links
- **Service:** `apps/redirect`, single container, `REDIRECT_DB_POOL_SIZE=10`
- **Script:** `bench/redirect-baseline.js`
- **Commit:** Phase 1

### Latency at 1,000 rps

**2 × 60 s runs, not the 3 the protocol calls for.** The third run was lost when the
Docker daemon stopped responding partway through the series; the two that completed are
reported as-is rather than being quietly presented as a full series. This should be re-run
as a clean three-run series before Phase 2's comparison is drawn against it.

| Metric       | Median (min–max)       |
| ------------ | ---------------------- |
| p50 latency  | 1.13 ms (1.07–1.19)    |
| p95 latency  | 4.81 ms (3.60–6.01)    |
| p99 latency  | 47.19 ms (35.56–58.83) |
| max latency  | 185.9 ms (117.1–254.7) |
| Achieved rps | 1,000 (999–1,000)      |
| Error rate   | 0.00%                  |

**The p99 spread is the story here.** The 20-second exploratory run at this same rate
reported a p99 of 10 ms. Over 60 seconds it degrades to 47 ms, and the two runs disagree
by a factor of 1.7 (35.6 vs 58.8 ms). That is thermal throttling and sustained-load
behaviour on a 15 W laptop part, and it is exactly why the protocol discards a warmup and
reports spread rather than a single number. A 20-second benchmark on this machine would
have published a number 4.7× better than the system actually sustains.

p50 is stable and genuinely fast — a single indexed lookup with no cache costs about a
millisecond. The tail is where an uncached design shows.

### The knee curve

Exploratory single 20-second runs at increasing offered rates, used to locate where the
uncached service falls over. Not the three-run protocol — these are for shape, not for
citation, and as the previous section shows, 20 seconds understates the tail by roughly
4× on this hardware. Treat the achieved-rps column as meaningful and the latency columns
as optimistic.

| Offered rps | Achieved rps |     p50 |     p95 |     p99 |    max | errors |
| ----------: | -----------: | ------: | ------: | ------: | -----: | -----: |
|       1,000 |        1,000 | 1.00 ms | 2.43 ms | 10.0 ms | 108 ms |     0% |
|       2,000 |        1,967 | 2.51 ms |  155 ms |  259 ms | 584 ms |     0% |
|       3,000 |        2,255 |  441 ms |  1.20 s |  2.27 s | 2.75 s |     0% |
|       4,000 |        2,595 |  652 ms |  1.01 s |  2.22 s | 2.63 s |     0% |

**Read this table for the achieved column, not the error column.** The service never
returned a single 5xx at any offered rate. It simply stopped keeping up: at 3,000 offered
it delivered 2,255, and the requests that could not be served promptly queued instead of
failing. Latency, not errors, is the signal that the system is past its limit.

The ceiling is roughly **2,300–2,600 rps uncached**, against a project target of 5,000.
The p99 target of 60 ms on a cache miss holds comfortably at 1,000 rps and is violated by
a factor of four at 2,000.

The most likely constraint is the connection pool: ten pooled connections cap the system
at ten concurrent in-flight queries, so beyond ~2,000 rps requests wait for a connection
rather than for Postgres. That is a hypothesis, not a finding — the pool-size sweep in
Phase 7 (`docs/database-optimization.md`) is what will confirm or refute it.

---

## Short code codec

`bench/codec.mjs`, 2,000,000 iterations after a 200,000-iteration warmup, on the host
(Node v20.20.2).

| Operation         | ns/op |   ops/sec |
| ----------------- | ----: | --------: |
| `encodeShortCode` |   449 | 2,228,022 |
| `decodeShortCode` |   356 | 2,808,448 |

Sub-microsecond, but not the single-digit nanoseconds the brief anticipated. The cost is
BigInt arithmetic, which is unavoidable here: the keyspace is 62⁷ and the multiplier is
of similar magnitude, so the product exceeds 2⁵³ and cannot be computed in doubles.

This does not matter. The codec runs once per link _creation_, roughly 1% of traffic, and
449 ns sits next to a database INSERT three orders of magnitude larger. A Feistel network
over Numbers with cycle-walking would be several times faster and considerably harder to
prove bijective. See [ADR 0001](adr/0001-shortcode-strategy.md).

---

## Not yet measured

Recorded here so that the gaps are visible rather than implied:

- **UUIDv7 vs UUIDv4 insert throughput.** [ADR 0002](adr/0002-uuidv7-over-uuidv4.md) argues
  from theory. Needs 50M rows to show the difference — Phase 7.
- **The separate-service claim.** [ADR 0003](adr/0003-separate-redirect-service.md) asserts
  a latency and footprint benefit over serving redirects from the Nest app. No
  like-for-like comparison has been run — Phase 7.
- **Connection pool sizing.** The knee-curve bottleneck above is a hypothesis — Phase 7.
- **Cache hit ratio, stampede behaviour, Redis-down degradation** — Phase 2.
