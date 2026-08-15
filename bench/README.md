# bench/

Everything here produces a number that appears in [`docs/BENCHMARKS.md`](../docs/BENCHMARKS.md).
Nothing appears in that document without a script here that reproduces it.

## Two measurement traps, both of which bit this project

### 1. Never benchmark through a published host port

k6 is a compose service on the same network as the service under test:

```powershell
docker compose --profile bench run --rm k6 run /bench/redirect-hot.js
```

Docker Desktop publishes container ports through a userspace proxy, which adds a hop on
every request and caps throughput. Measuring through it makes every latency number wrong
in a direction that cannot be corrected afterwards.

### 2. Never let request URLs become metric tags

**Every request must pass `tags: { name: '...' }`.**

k6 tags each request with its URL by default. Because the URL contains the short code,
that produced one time series per code: k6 warned about crossing 100,000 unique series and
climbed past 400,000 mid-run. Its metrics engine saturated, dropped iterations, and
reported its own queueing delay as server latency.

This is not a theoretical concern — it silently corrupted the entire Phase 1 baseline.
Same service, same commit, same offered rate:

|              | Untagged |  Tagged |
| ------------ | -------: | ------: |
| p99          | 850.6 ms | 5.05 ms |
| Achieved rps |      976 |   1,000 |
| Peak VUs     |      663 |       7 |

It also manufactured a plausible-sounding false conclusion — that the service degraded
under sustained load — because k6's cardinality grew with run length. The moral is that a
benchmark harness is code, and unverified code lies confidently.

## Why `constant-arrival-rate`

Every latency scenario uses the `constant-arrival-rate` executor, never `constant-vus`.

A closed-loop executor waits for each response before issuing the next request. When the
server slows down the load generator slows with it, so the requests that _would_ have been
slow are never sent and never measured, and the reported p99 comes out systematically
optimistic. This is coordinated omission.

The knee curve shows what this buys: at 4,000 offered rps the service achieved 2,432 and
dropped 29,769 iterations. A closed-loop test would have reported ~2,400 rps at
comfortable latency and called it a pass.

**This rule applies to the scripts that are not k6, and Phase 7b proved it the hard way.**
`histogram-buckets.mjs` was first written with sixteen closed-loop connections because it is
plain Node rather than k6, and D13 felt like a k6 setting. It reported a true p99 of 43.3 ms
against a service whose p99 is a few milliseconds: an unpaced closed loop offers as much
load as the system will take, so the sample it collects is the queue it created. Rewritten
open-loop, the same service on the same commit measured a p50 of 0.82 ms. The script now
also measures latency **from the moment a request was due**, not from the moment it was
sent, so a driver that falls behind cannot hide its own delay inside the result.

## The measurement protocol

1. k6 on the compose network, one scenario at a time, nothing else running.
2. A 20 s warmup run is discarded.
3. Three 60 s measured runs follow.
4. Report the **median across runs plus the min–max spread**. A wide spread means the
   machine was busy and the run should be repeated, not published.

## Scripts

| File                    | Workload                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `redirect-baseline.js`  | Uniform random over the whole key space. Worst case for a cache; used for the Phase 1 "before" number and as the cold-cache scenario                                |
| `redirect-hot.js`       | Zipfian(α=1.1). The realistic workload, and what hit ratio is measured under                                                                                        |
| `redirect-scan.js`      | Codes that do not exist. Exercises the Bloom filter and negative cache                                                                                              |
| `chaos-redis.js`        | Zipfian load with assertions that no 5xx and no wrong answer appear                                                                                                 |
| `codec.mjs`             | Short-code encode/decode microbenchmark                                                                                                                             |
| `serialization.mjs`     | JSON vs msgpack for the cached payload                                                                                                                              |
| `lib/zipf.js`           | Zipfian sampler shared by the load scripts                                                                                                                          |
| `redirect-cold.js`      | Uniform random against the _cached_ service with a cold L1. The deploy transient, not the Phase 1 "before" number                                                   |
| `create-links.js`       | The write path. Mints a PRO key in `setup()` -- anonymous creation is 10/hour, so without one this measures the limiter                                             |
| `mixed.js`              | 95/4/1 redirects/analytics/creates. The only scenario that is not isolated, because interference is the thing it exists to find                                     |
| `chaos-kafka.js`        | Redirect load while the broker is killed. Stricter than the Redis scenario: the p99 threshold does not move                                                         |
| `histogram-buckets.mjs` | Prometheus bucket resolution: replays real redirect latencies through the default and tuned boundaries and reports the quantile-estimate error against ground truth |

## Runners

```powershell
# Warmup + 3 measured runs of one scenario
powershell -File bench/run-baseline.ps1 -Rate 1000 -Duration 60s -Label baseline-1000

# The four-row cache comparison: no cache -> L2 -> L1+L2 -> L1+L2+SWR
powershell -File bench/run-layers.ps1 -Rate 1000 -Duration 60s

# Stop Redis mid-load and assert the service keeps answering correctly
powershell -File bench/chaos-redis.ps1 -Rate 500

# Both failures in sequence, with a different SLO asserted through each
pnpm bench:chaos

# The whole section 19 set with thresholds as pass/fail. This is what nightly CI runs.
pnpm bench:suite
```

## Two rules learned the expensive way

**Lift the per-IP limiter, or measure it.** Three separate benchmarks in this project have
been ruined by forgetting: Phase 3's cold-start run returned 11,999 of 60,001 requests,
Phase 7b's histogram benchmark reported `302x6638 429x13362`, and Phase 7c's scale test was
refused 53% of the time and concluded the autoscaler did not work. Every runner here sets
`REDIRECT_RATE_LIMIT` and every scenario that can be rate-limited asserts on a `checks{...}`
sub-metric, because a 429 is fast and passes every latency threshold.

**Turn the trace exporter off, or point it at something.** An `OTEL_EXPORTER_OTLP_ENDPOINT`
set while the collector is not running costs **3.4x on the redirect p99**, silently -- the
service starts, logs `tracing enabled`, and every span batch fails and retries on the same
event loop. `.env.example` leaves it empty for this reason.

`summarise.mjs` aggregates k6 `--summary-export` files into the median/spread table that
goes into the docs.

## Prerequisites

```powershell
pnpm build            # codec.mjs imports the built package
pnpm seed             # writes bench/data/codes.txt, fills the Bloom filter, marks it ready
docker compose up -d
```

`pnpm seed` matters for more than the code list: it populates `bf:codes` and writes the
`bf:codes:ready` marker. Without that marker the redirect service leaves the Bloom
pre-check disabled — deliberately, since an unpopulated filter would answer "definitely
absent" for every real link.

## Why the baseline is uniform and the cache tests are Zipfian

A uniform load test over 100k links makes any cache look useless, and a cache benchmarked
under uniform load is measuring the wrong thing. Real link traffic is brutally skewed.

So: the uncached baseline uses uniform access, because that is the honest worst case for a
system with no cache and it avoids letting Postgres' own buffer cache flatter the "before"
number. The cache scenarios use Zipfian, because that is the traffic shape a cache exists
to exploit. Reporting a hit ratio without naming the distribution that produced it is close
to meaningless.
