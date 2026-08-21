# shortly

A Bitly-class link shortener, built to demonstrate three things with evidence rather than
adjectives: **layered caching**, a **measured redirect hot path**, and a **schema that
stays fast at 50M+ click rows**.

> **Status: Phases 0–8 complete** — 8a an edge redirect on Workers KV, 8b custom domains with
> certificates issued over ACME.
>
> The rule for this repo: if a number is not in [`docs/BENCHMARKS.md`](docs/BENCHMARKS.md)
> with hardware, method, and a reproducible script in [`bench/`](bench/), it does not appear
> here. That rule is why 8a ships a working edge redirect and **no origin-vs-edge latency
> figure** — that comparison measures distance, and this laptop has none to measure. See
> [`PLAN.md`](PLAN.md) for the full plan, the target table, and an honest list of what was
> missed.

## The numbers

Measured on an i7-1255U laptop (2 P-cores + 8 E-cores, 15 W), Docker Desktop on WSL2.
Method for every figure is in [BENCHMARKS.md](docs/BENCHMARKS.md).

|                                            | Result                     | §2 target             |
| ------------------------------------------ | -------------------------- | --------------------- |
| Redirect p99, cache hit                    | **3.26 ms**                | < 15 ms               |
| DB queries on a cache hit                  | **0**                      | 0                     |
| 60,000-code enumeration scan               | **1 database query**       | —                     |
| Rollups vs raw over 50M rows               | **124,225× faster**        | —                     |
| Analytics p95, all 7 endpoints             | **4–186 ms**               | < 200 ms              |
| `/me/stats` over 50M rows                  | **4 ms** (from 13,938 ms)  | < 200 ms              |
| Zero loss on clean shutdown                | **0 lost** of 400 buffered | 0                     |
| Availability with Redis down               | **0 wrong answers, 0 5xx** | 100%                  |
| Redirect p99 estimate error, tuned buckets | **0.9%** (from 6.4%)       | —                     |
| Ingest throughput                          | 6,265 ev/s                 | ≥ 10,000 — **missed** |
| Cache hit ratio, Zipfian(1.1)              | 93.6% and climbing         | ≥ 98% — **missed**    |
| Sustained rps, single node                 | ~2,900                     | ≥ 5,000 — **missed**  |

The three misses are the interesting ones and none of them is rounded up. Full accounting
in [PLAN.md](PLAN.md).

## How it fits together

```mermaid
flowchart LR
  visitor([visitor]) -->|GET /:code| R[redirect<br/>Fastify, no ORM]
  R -->|L1 LRU 5s| R
  R -->|L2 + Bloom| RD[(Redis)]
  R -.->|miss only| PG[(Postgres)]
  R -->|302| visitor

  R ==>|ring buffer,<br/>never blocks| K{{Kafka<br/>clicks.raw}}
  K --> I[ingest<br/>enrich, dedupe]
  I --> PG
  I --> K2{{clicks.enriched}}
  K2 --> A[aggregator<br/>1-min windows]
  A -->|rollups| PG

  user([operator]) --> W[dashboard] --> API[api<br/>NestJS]
  API --> PG
  API --> RD
  API --> M[(MinIO<br/>QR bytes)]
```

The load-bearing decision is the double line: a click event is pushed into an in-process
ring buffer **synchronously** and flushed by a separate timer, so no broker problem — slow,
partitioned, or dead — can appear in a redirect's latency. Killing Kafka mid-load leaves the
redirect p99 unchanged; what moves instead is a counter that says events were dropped.

## What the cache is worth

The same Zipfian workload against four configurations of the same image. 1,000 rps,
median of three 60-second runs.

| Configuration | p50     | p99      | DB queries / 200k requests |
| ------------- | ------- | -------- | -------------------------- |
| No cache      | 1.22 ms | 12.80 ms | 197,658                    |
| L2 only       | 0.85 ms | 5.01 ms  | 17,228                     |
| L1 + L2       | 0.54 ms | 3.26 ms  | 17,410                     |
| L1 + L2 + SWR | 0.56 ms | 3.26 ms  | 17,428                     |

**p99 improves 3.9× and database load drops 11.5×.** L2 does the load shedding; L1 does
the latency. Stale-while-revalidate made no measurable difference at this scale and is
[reported as such](docs/BENCHMARKS.md) rather than credited with a benefit it did not
demonstrate.

Two other results worth pulling out:

- **An enumeration scan of 60,000 non-existent codes costs one database query.** The Bloom
  filter rejected 59,999 of them. Without it, every one is an index lookup.
- **Redis can be killed mid-load with zero wrong answers and zero 5xx** — verified by
  `bench/chaos-redis.ps1`, which failed the first time and found a real bug: a Redis
  restart brought back an empty Bloom filter, and the cached "filter is ready" flag made
  the service 404 valid links. See [ADR 0005](docs/adr/0005-fail-open-cache-policy.md).

Not met: the ≥98% cache hit ratio target. Measured 93.6% and still climbing after four
minutes of warm-up — the window is too short for a Zipfian tail over 100k links, and
`docs/BENCHMARKS.md` shows the trend rather than rounding up.

## Expiry and limits

Links expire three independent ways — a deadline, a click limit, or a password — and all
three are evaluated **from the cached payload**, never from the cache's own TTL. A link
that expires at noon stops working at noon whether or not its cache entry is fresh.

```bash
curl -X POST localhost:3000/api/v1/links -H 'content-type: application/json' \
  -d '{"longUrl":"https://example.com/x","maxClicks":3}'
# 302 302 302 410 410 — exactly three, then Gone
```

Expired links answer **410 Gone** with a branded page, not 404: the link existed, and the
difference matters to whoever followed it. Password-protected links bounce to an
interstitial and issue a short-lived signed cookie scoped to that one code.

## The click pipeline

Every redirect emits an event. It must not cost the redirect anything, and it must not be
lost when a pod restarts — those two requirements pull in opposite directions.

```
redirect ──emit()──> ring buffer ──batched──> Redpanda ──> ingest ──> Postgres
          synchronous,             500 / 200ms          enrich,      partitioned
          never awaited                                 dedupe       by month
```

`emit()` is synchronous by contract: it pushes to a bounded in-memory buffer and returns.
If the broker is slow or gone, the buffer fills and the **oldest** events are discarded —
a link shortener that stops redirecting because its analytics are unhealthy has failed at
the only thing it must do. On `SIGTERM` the service stops accepting, drains the buffer, and
only then exits.

| Property                         | Measured                                                 |
| -------------------------------- | -------------------------------------------------------- |
| Ingest throughput                | 4,555/sec (1 consumer), **6,265/sec (2)**, 5,689/sec (4) |
| Replaying 2,000 identical events | **0 additional rows**                                    |
| Events lost on clean shutdown    | **0** of 400 buffered                                    |
| Malformed messages               | 0 rows written, all routed to the DLQ                    |

The ≥10,000/sec target was **not met** — throughput peaks at two consumers and degrades at
four, which points at a shared bottleneck rather than per-consumer cost.
[`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) has the curve and the hypothesis, along with an
account of the first measurement that reported 88,000/sec and had to be thrown away.

No raw IP address is ever stored: what is persisted is a hash whose salt rotates daily, so
unique-visitor counting works within a day and the same person on two days is two unrelated
hashes. The costs of that choice, and the one place raw addresses do touch disk, are in
[`docs/privacy.md`](docs/privacy.md).

Rate limiting is two different implementations for two different problems, argued in
[ADR 0006](docs/adr/0006-token-bucket-over-sliding-window.md). Link creation uses an
atomic Lua token bucket in Redis — **exactly 100 admitted out of 500 simultaneous attempts
across 50 connections**. The redirect path uses an in-process limiter instead, because a
Redis round trip on every redirect would undo most of what the caching phase bought.

## Analytics over 50 million clicks

Click events are pre-aggregated into rollup tables by a separate aggregator service, so no
analytics query ever reads `click_events`. Falling back to raw events to answer a dashboard
question is treated as a bug, not a slow path.

The same question — daily clicks for one link over 30 days — asked both ways against
50,000,000 rows:

| Source                |        p50 |
| --------------------- | ---------: |
| `click_rollups_daily` | **3.4 ms** |
| `click_events` (raw)  | 417,000 ms |

**124,225×.** Three milliseconds against seven minutes. The gap is that wide partly because
a 24 GB table does not fit in an 11 GB VM, so the raw side is disk-bound — at 30.5M rows the
same comparison gave 460×. A 1.6× increase in rows made raw aggregation 143× slower, and
that cliff is the more useful number.

Six of seven analytics endpoints sit inside the 200 ms p95 target, between 11.8 ms and
186.1 ms. **`GET /me/stats` does not** — it aggregates every link with no `link_id` to filter
on, and after adding two coarser rollup grains it still costs 1,790 ms p50, down from
13,938 ms. What is left is ranking 100k links over an arbitrary window, which needs a top-N
materialised per window. That is carried to Phase 7 and recorded as a missed target rather
than quietly dropped.

Late and out-of-order events need no special handling: every write is
`ON CONFLICT DO UPDATE SET count = count + EXCLUDED.count` keyed on the bucket the event
says it belongs to, so a straggler increments its historical row. There is no watermark and
no window to reopen. The same multiset of events, produced chronologically and shuffled,
produces byte-identical buckets.

A consumer killed with `SIGKILL` mid-batch, holding 20,126 unwritten events, recovered to
**exactly 60,000 rows — none lost, none duplicated.** Offsets are committed after the
durable write, and the unique index on `event_id` makes the redelivery a no-op.

One result worth stating against interest: **the hourly rollups barely compress — 1.7×.**
The grain is keyed on 448 dimension combinations per link-hour, so in the Zipfian tail most
rollup rows hold a single click. Each grain that drops dimensions compresses better, down to
186 rows and 56 kB for the whole-workspace daily totals.
[`docs/BENCHMARKS.md`](docs/BENCHMARKS.md) has the full table and the caveat that the seed
generator is close to a worst case for bucketing.

## Dashboard, QR codes, and API keys

A Next.js 15 dashboard on the App Router: link list with search and tag filters, per-link
detail with a Recharts time series, breakdowns, and a geo choropleth projected with `d3-geo`
into plain SVG. The live click counter polls every three seconds rather than using SSE —
clicks arrive through Kafka and a two-second aggregator flush, so the server never _knows_
a click became visible, and an SSE endpoint would be a poll with extra connection state and
a reconnect path to get wrong.

**QR codes are content-addressed.** The cache key is the sha256 of every parameter that
affects a pixel; the bytes live in MinIO, the object name in Redis. That is what makes
`public, max-age=31536000, immutable` an honest promise rather than a bet — change any
parameter and you are asking for a different ETag, so the bytes behind a given URL can never
change. A conditional request is answered from the hash alone, without touching the object
store.

Error correction defaults to level M and is **forced to H whenever a logo is overlaid**. A
logo destroys the modules underneath it; at level M there is not enough redundancy to
reconstruct them, and the result is a code that scans on one phone and not another — an
intermittent failure nobody tests for. The response says `x-qr-error-correction: H` rather
than silently returning something other than what was asked for.

The test that matters is that a generated QR **decodes back** to the correct short URL —
rasterised and read with `jsQR`, at every error-correction level. Producing an image that
looks like a QR code proves nothing.

API keys are hashed with **sha256, not argon2**, and
[ADR 0010](docs/adr/0010-sha256-for-api-keys-not-argon2.md) argues why: a 190-bit random key
has no candidate list to enumerate, so a slow KDF adds ~50–100 ms to every authenticated
request and buys nothing. Argon2 stays where it belongs, on passwords. Keys make Phase 3's
rate-limit tiers real for the first time — anonymous 10/hour, FREE 100/day, PRO 10,000/day,
attributed to the key instead of the address.

> **The key management page is not itself authenticated.** There is no login yet (D11, ADR 0009) and the deployment is single-user by D9, so anyone who can reach the API can mint a
> key. Do not expose the API port.

A Playwright e2e proves the whole thing is connected: create a link in the dashboard, hit
the redirect, and watch the click arrive through Kafka, the ingest consumer and the
aggregator into the rollups and back out to the browser — **in about 40 seconds.**

That test also found something worth keeping. Its simulated click was classified as a bot
and filtered straight out of the analytics, because it sent a Chrome user-agent with no
`Accept-Language` header — exactly what an API client spoofing a UA string looks like. The
classifier was right; the test was faking a browser badly.

## Seeing what it is doing

```bash
docker compose --profile obs up -d
```

Grafana on :3003 (two committed dashboards, "hot path" and "pipeline"), Prometheus on
:9090, Alertmanager on :9093, Jaeger on :16686. Metrics need none of it — every service
exposes `/metrics` unconditionally — and tracing stays off until
`OTEL_EXPORTER_OTLP_ENDPOINT` is set.

![The hot-path dashboard serving live traffic](docs/images/grafana-hot-path.png)

![The pipeline dashboard, redirect through to rollup](docs/images/grafana-pipeline.png)

**These three images are generated, not taken.** `pnpm docs:screenshots` drives its own
traffic, then queries every panel expression in the committed dashboard JSON and refuses to
write a file unless the panels it is about to photograph have data — the same reflex as the
rest of the repo, because a screenshot of empty panels fails silently and a stale one fails
invisibly. Its first run caught the per-IP limiter throttling its own load generator, and a
later one caught Prometheus having missed every scrape across a run the service had served
in full.

The rate here (~75 rps) is what keeps the capture under the shipped
`REDIRECT_RATE_LIMIT` — it is a picture of the dashboards, **not** a benchmark. Every
performance number in this README comes from [BENCHMARKS.md](docs/BENCHMARKS.md), measured
under the [§5 protocol](PLAN.md) with k6 on the compose network.

Two things here are worth more than the dashboards.

**The latency histogram is labelled with the cache layer that answered.** A p99 of 40 ms is
unremarkable for a database read and an emergency for an in-process cache hit, and a single
unlabelled line cannot tell you which you are looking at. `source="l1" | "l2" | "l2_stale" |
"bloom" | "db"` can, and the runbook's first instruction for a latency alert is to break the
quantile down by it.

**A click is one trace across three services.** The redirect service cannot produce to Kafka
during a request — it pushes to a ring buffer and a timer flushes a batch up to 200 ms later
— so automatic instrumentation parents every click to the flush timer. The W3C context is
captured inside the request instead and carried with the buffered event:

```
shortly-redirect    GET /:code        root                1,386 µs
shortly-ingest      click.ingest      parent = GET /:code    48,072 µs
shortly-aggregator  click.aggregate   parent = GET /:code        14 µs
```

![One click as a single trace across redirect, ingest and aggregator](docs/images/jaeger-trace.png)

The aggregator's parent is the redirect, not ingest: a trace should show what caused what,
not how many hops the pipeline happens to have.
[ADR 0012](docs/adr/0012-trace-context-captured-at-emit.md) has the full argument, including
the run where the automatic kafkajs instrumentation quietly overwrote the header and proved
the point from the other direction.

The histogram buckets are tuned rather than default, and that claim is measured:
`histogram_quantile` error at the p99 drops from 6.4% to **0.9%**, and at the median from
218.6% to **0.2%**, for five extra buckets. Tracing is not free either — the redirect p99 is
11.3 ms with tracing off, 21.7 ms at the committed 5% sampling, and 32.2 ms at 100%. Both
tables are in [BENCHMARKS.md](docs/BENCHMARKS.md#phase-7b--what-observability-costs-and-what-the-buckets-buy);
[observability.md](docs/observability.md) explains the design and
[RUNBOOK.md](docs/RUNBOOK.md) says what to do when an alert fires.

## Running it on Kubernetes

```powershell
pnpm k8s:up          # kind cluster, images loaded, everything applied
```

A real three-node `kind` cluster with the manifests actually applied — not a directory of
YAML nobody has run. Dashboard at `app.shortly.localtest.me:8088`, API at `api.`, redirects
at `go.` (`*.localtest.me` resolves to 127.0.0.1, so no hosts-file edit).

Two things are worth more than the manifest count.

**Both autoscalers scale on the metrics Phase 7b built**, not on CPU — which here tracks the
cache hit ratio as much as it tracks load, so scaling on it means scaling after latency has
already gone. prometheus-adapter serves `shortly_redirect_rps` as a per-pod custom metric and
`shortly_consumer_lag` as an external one ([ADR 0013](docs/adr/0013-prometheus-adapter-over-keda.md)).
`pnpm k8s:scale-test` drives it and watches:

```
141s   940585m/800   desired 3   ready 2   <- SuccessfulRescale
152s   1009/800      desired 3   ready 3
       477704 requests, 0 failed, 100% 302
```

**A rolling restart drops nothing** — neither requests nor click events. `maxUnavailable: 0`
plus a `preStop: sleep 5`, because SIGTERM and endpoint removal are concurrent rather than
ordered: the pod stops listening the instant it is signalled while the ingress is still
routing to it. `pnpm k8s:drain-test` asserts it with a k6 threshold of `rate==0`:

```
45001 requests across a rollout, 0 dropped, rollout completed in 9s
requests served (302): 45001    click events written: 45001
```

Migrations run as a Job and never on app boot, so starting a replica cannot race a schema
change. The Job uses the API image deliberately: the three pipeline images are two-stage
builds carrying only their production closure, so the Prisma CLI is correctly absent from
them. That slimming — pulled forward in 7c because a 1 GB image cost 97 s per `kind load` —
took redirect from **1.05 GB to 313 MB**, and exposed a real bug on the way: `zod` was a
devDependency that `config.ts` imports at runtime.

[docs/kubernetes.md](docs/kubernetes.md) has the layout, the numbers, and a section on the
four things that applied cleanly, reported no error, and did not work.

### The scaling curve, and why it stops

§16 asked for a 1→N scaling curve. The deliverable was reframed early as **the curve plus a
bottleneck analysis**, on the grounds that a clean 4× line on a 12-thread laptop would be the
less believable artifact. That reframing turned out to be the whole result.

|                                 Pods | Achieved rps | rps/pod | Efficiency | Redirect CPU | Loop lag p99 | Cache hit |
| -----------------------------------: | -----------: | ------: | ---------: | -----------: | -----------: | --------: |
|                                    1 |        1,644 |   1,644 |       1.00 |       1.11 c |      0.394 s |      100% |
|                                    2 |        2,205 |   1,102 |       0.67 |       2.05 c |      0.331 s |      100% |
|                                    3 |        2,402 |     801 |       0.49 |       2.98 c |      0.466 s |      100% |
|                                    4 |        2,798 |     700 |       0.43 |       3.77 c |      0.236 s |      100% |
|                                    6 |        3,084 |     514 |       0.31 |       4.57 c |      0.158 s |      100% |
| **control** (`/health/live`, 6 pods) |    **3,236** |       — |          — |       2.50 c |      0.030 s |         — |

Six times the pods buys 1.88× the throughput. But the control row — the identical generator
offering the identical rate at a trivial endpoint — achieves 3,236, and the six-pod point
reaches **95% of that**. The harness runs out before the service does, and the script says so
itself rather than letting the table be read the other way.

What the curve does establish: **one redirect pod is CPU-bound at ~1 core and ~1,650 rps**,
and Postgres is nowhere near it — the cache hit ratio is 100% at every point and the database
serves zero queries throughout. Event loop lag _falls_ as pods are added, which is a service
with spare capacity, not one saturating. What it cannot establish is where the curve would
actually flatten; that needs the load generator on a different machine.

### What a misconfigured observability stack costs

Found while smoke-testing the scenario suite, and larger than anything the caching work
bought. Same commit, same stack, 500 rps:

| Configuration                                                                 |     p50 |           p99 |
| ----------------------------------------------------------------------------- | ------: | ------------: |
| Log every redirect, trace exporter pointed at a collector that is not running | 3.44 ms | **219.77 ms** |
| Sampled logging (1/1000), exporter still unreachable                          | 2.05 ms | **130.52 ms** |
| Sampled logging, tracing off — the committed default                          | 1.27 ms |  **38.76 ms** |

Unsampled logging costs **1.7×** on the tail; a trace exporter that cannot resolve its
collector costs **3.4×**. The second is the dangerous one: nothing reports it. The service
starts, logs `tracing enabled`, serves correct responses, and every span batch quietly fails
and retries on the same event loop.

### And what the benchmark's own neighbours cost

Even with all of that fixed, the last row above sat 12× above the Phase 2 measurement of the
same path. It was not the service. `docker compose up` starts twelve containers on a
ten-vCPU laptop, and two of them — the ingest consumer and the aggregator — are downstream of
the benchmark: every redirect emits a click event, so a redirect load test manufactures work
for the processes it is competing with. Same commit, same 500 rps, same protocol:

| Stack                                        |                        p99 |
| -------------------------------------------- | -------------------------: |
| Full stack (twelve containers)               | **66.82 ms** (21.74–68.34) |
| `api`, `web`, `ingest`, `aggregator` stopped |    **4.32 ms** (4.05–4.43) |

Postgres burns 43% of a core during the first and 3.6% during the second, writing the
benchmark's own click events; the redirect itself needs **1.8× the CPU for identical work**.
`pnpm bench:coresident` reproduces both halves and samples the per-container CPU. The
scenario suite now isolates each scenario to the services it actually talks to, which is what
[D14](PLAN.md) asked for all along.

One cause _was_ in the service. `server.ts` promises that no Kafka problem can appear in a
redirect's latency, which is true of the broker and was not true of the CPU: the flush timer
ran on the request thread, and kafkajs's record-batch encoding held the event loop for
**4.41 ms at p99 and up to 20 ms** per flush — ~2.2% of wall clock at 800 rps, which is
exactly where a p99 lands. Our own serialisation was 0.14 ms of that. The producer now
encodes and sends on a worker thread ([ADR 0014](docs/adr/0014-click-producer-on-a-worker-thread.md)),
taking the worst-case block to **1.34 ms**, with zero loss on shutdown re-verified. The
end-to-end confirmation of that win is honestly still missing — four attempts, all defeated
by this laptop — and [docs/BENCHMARKS.md](docs/BENCHMARKS.md) says so at length.

## The edge redirect, and the number it does not report

`apps/edge` is a Cloudflare Worker that answers redirects from Workers KV. It runs on real
`workerd` via `wrangler dev`, and its tests run inside `workerd` too — but it is **not
deployed**, and that shapes what can honestly be claimed for it.

It answers exactly one case: an active, unexpired, unlimited, password-free link. Everything
else is proxied to the origin with a header saying why — `origin:password`,
`origin:click_limit`, `origin:kv_miss`. The three cases sent home are the three needing state
or secrets the edge should not have: argon2 verification, an atomic counter, and the HTML
interstitials. A KV miss proxies rather than 404s, because KV is a cache and Postgres is the
source of truth.

The interesting consequence is one this genre usually glosses over:

> The edge does **not** reduce origin traffic. It removes the origin round trip from the
> visitor's path and replaces it with one the visitor does not wait for.

A Worker isolate can be evicted between any two requests with no shutdown hook, so it cannot
be trusted to hold a click buffer — which is irreconcilable with the zero-loss guarantee the
rest of the pipeline makes. So every edge-served redirect posts its click to the origin
through `waitUntil`, into the same ring buffer, topic and shutdown drain as an origin-served
one. Argued in [ADR 0015](docs/adr/0015-edge-redirect-on-workers-kv.md).

**No origin-vs-edge latency number is published, and the benchmark refuses to print one.**
That comparison measures distance — a Sydney visitor is ~250 ms from a Frankfurt origin
before any code runs — and here both halves are the same laptop, where the distance is zero.
A figure taken that way would be workerd-against-Fastify wearing a geography comparison's
name. `pnpm bench:edge` reports what is local and true instead: **status parity** against the
origin across a stratified sample, and the **decision mix**. Details in
[docs/edge-redirect.md](docs/edge-redirect.md).

That parity harness earned its place immediately. Fifty-five tests passed inside `workerd`
while the bundle `wrangler` actually builds threw on every single request — `ulid` sniffed
its environment, picked `nodeCrypto.randomBytes`, and workerd does not have it. The test pool
and the bundler resolve that dependency to different builds, so the suite was exercising a
code path the real Worker never runs. Running the artifact is not the same as running the
tests.

## Custom domains, with certificates that issue themselves

A customer points `links.theirbrand.com` here and their short links resolve over HTTPS with a
publicly trusted certificate that renews itself. Two control checks, in a load-bearing order:

1. **A DNS TXT record** under `_shortly-challenge.<hostname>`, verified with a real lookup.
2. **An ACME HTTP-01 challenge**, answered by the redirect service — because the hostname
   resolves there, not to the API.

The order matters. The CA's challenge proves that whoever serves content at that name
consented, and once the name points here, that is _us_. The TXT record is the only step
establishing the customer's right to the name before anyone is asked to certify it. Drop it
and someone registers `links.somebody-elses-bank.com` and is handed a certificate for it.

Certificate private keys are sealed with AES-256-GCM before they touch Postgres, and the
redirect service picks the certificate per connection by SNI. The renewal sweep runs 30 days
out against a 90-day lifetime, which is what makes it **allowed to fail** — four weeks of
retries means a CA outage is a non-event rather than an outage.

It is verified against a real CA. `docker compose --profile domains up -d` starts
[Pebble](deploy/pebble/README.md), Let's Encrypt's own test server, and
`tools/domain-e2e.ps1` drives registration → DNS → ACME → HTTPS. It asserts both inverses,
which is the part that makes a green run mean anything: verification must **fail** before the
TXT record exists, and the certificate must be **rejected** by a client that does not trust
the CA.

```
PASS  refused: no TXT records at _shortly-challenge.links.example.test
PASS  certificate issued, expires 2026-11-19T09:49:23.000Z
PASS  302 over HTTPS, certificate issued by Pebble Intermediate CA 5725b1
PASS  rejected by a client that does not trust Pebble, as it must be
```

Details, and an honest list of what a real deployment needs that this rig does not prove, in
[docs/custom-domains.md](docs/custom-domains.md).

## Quickstart

Requires **Node 22**, **pnpm 9**, and **Docker**. Node 22 is not advisory: `wrangler` refuses
to start below it.

```bash
pnpm install
cp .env.example .env          # PowerShell: Copy-Item .env.example .env
docker compose up -d          # Postgres 17 + Redis 7.4 (redis-stack, for RedisBloom)
pnpm db:migrate               # applies migrations, generates the Prisma client
pnpm --filter @shortly/api dev
```

Then:

```bash
curl localhost:3000/health/live     # process is alive
curl localhost:3000/health/ready    # Postgres + Redis are reachable
```

The two probes mean deliberately different things. `live` never touches a dependency —
a liveness probe that checks Postgres will restart every healthy pod in the fleet the
moment the database has a bad minute. `ready` does check dependencies, and returns `503`
with a per-dependency breakdown when one is down.

## Layout

```
apps/
  api/         NestJS control plane on the Fastify adapter — links CRUD
  redirect/    Standalone Fastify. The hot path. No Prisma, no Nest, raw SQL
  edge/        Cloudflare Worker on Workers KV. Local workerd only, never deployed
packages/
  core/           Short code codec, alias/URL validation, blocklist. Pure, no I/O
  db/             Prisma schema, migrations, SQL that Prisma cannot express
  observability/  Metric definitions, tuned buckets, OTel bootstrap, Kafka propagation
bench/            k6 scripts and the measurement protocol
deploy/
  prometheus/     Recording and alert rules
  alertmanager/   Routing and inhibition
  grafana/        Provisioning + the two committed dashboards
  k8s/            kind config, kustomize bases, HPAs, load-test Jobs
docs/
  adr/            Architecture decision records
```

Apps and packages arrive in the phase that needs them, not before. `PLAN.md` tracks
what exists and what is next.

The redirect service is deliberately a separate process from the API: different traffic
profile, different scaling signal, and a bug in link CRUD or an analytics query cannot
make redirects slower if it is not in the same heap. Argued in
[ADR 0003](docs/adr/0003-separate-redirect-service.md).

## Try it

```bash
pnpm seed                                  # 100k links, and the k6 code list

curl -X POST localhost:3000/api/v1/links \
  -H 'content-type: application/json' \
  -d '{"longUrl":"https://example.com/hello"}'
# -> {"shortCode":"iCsq2SS","shortUrl":"http://localhost:8080/iCsq2SS", ...}

curl -i localhost:8080/iCsq2SS
# HTTP/1.1 302 Found
# location: https://example.com/hello
# cache-control: private, no-store
```

302, never 301. A 301 is cached by the browser indefinitely, so the second click never
reaches us — the click is never counted and the destination can never be changed or taken
down. It is the most common mistake in this genre and it is
[its own ADR](docs/adr/0004-302-not-301.md), with a test whose only job is to keep it
from regressing.

Destinations are validated on creation: `javascript:`, `data:` and `file:` schemes,
private and link-local addresses (including the cloud metadata endpoint), embedded
credentials, and links back to the shortener itself are all refused.

## Commands

| Command                                                     | Does                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------- |
| `pnpm dev:up` / `pnpm dev:down`                             | Start / stop the local stack                                  |
| `pnpm dev:reset`                                            | Tear down **including volumes**, then restart                 |
| `pnpm db:migrate`                                           | Create and apply a migration                                  |
| `pnpm db:studio`                                            | Prisma Studio                                                 |
| `pnpm seed`                                                 | Seed 100k links, write `bench/data/codes.txt`                 |
| `pnpm seed:bulk -- --rows 50000000`                         | COPY-seed click events, resumable, then rebuild the rollups   |
| `pnpm bench:codec`                                          | Short code encode/decode microbenchmark                       |
| `pnpm bench:analytics`                                      | Analytics endpoint latency, and rollups vs raw                |
| `pnpm bench:late-events`                                    | Out-of-order aggregation correctness                          |
| `pnpm bench:hard-kill`                                      | `SIGKILL` mid-batch, assert no loss and no duplication        |
| `pnpm docs:screenshots`                                     | Regenerate the dashboard and trace images above               |
| `pnpm edge:publish`                                         | Project link payloads from Postgres into the local Workers KV |
| `pnpm edge:dev`                                             | Run the edge Worker on workerd at `:8787`                     |
| `pnpm bench:edge`                                           | Edge-vs-origin status parity and decision mix                 |
| `pnpm domains:e2e`                                          | Custom domain: registration -> DNS -> ACME -> HTTPS           |
| `pnpm bloom:check` / `pnpm bloom:backfill`                  | Find and repair live codes missing from the Bloom filter      |
| `pnpm lint` / `pnpm typecheck` / `pnpm build` / `pnpm test` | What CI runs                                                  |
| `pnpm format`                                               | Write Prettier formatting                                     |

Load tests run k6 as a container on the compose network — never against a published host
port, because Docker Desktop proxies those through userspace and the extra hop corrupts
every latency measurement. See [`bench/README.md`](bench/README.md).

```powershell
powershell -File bench/run-baseline.ps1 -Rate 1000 -Duration 60s -Label baseline-1000
```

## Notes on the local stack

- **Postgres 17** runs with `pg_stat_statements` preloaded from day one, so the
  database-optimization work in Phase 7 has real top-N query evidence accumulated over
  the whole build rather than EXPLAINs hand-picked after the fact.
- **Redis** is `redis-stack-server` rather than plain Redis, because the Phase 2
  existence pre-check needs RedisBloom's `BF.EXISTS`.
- **Postgres is published on host port `5434`**, not 5432. Developer machines very often
  already run a native Postgres on the default port, and the failure mode is nasty: the
  connection succeeds against the _wrong_ server and Prisma reports `P1000` authentication
  failed, which reads like a credentials bug. Override with `POSTGRES_PORT` if you like.
- `docker-compose.yml` sits at the repo root so `docker compose up` works with no
  arguments. `deploy/` is reserved for genuine deploy artifacts (k8s, CDN, Grafana).
