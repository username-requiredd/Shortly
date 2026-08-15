# Observability

Phase 7b. What every service exports, why the metrics are shaped the way they are, and how
a single trace gets from a redirect to a rollup.

Start the collectors:

```
docker compose --profile obs up -d
```

Metrics need nothing else — every service exposes `/metrics` unconditionally, and the
profile only starts the things that read them. Tracing is off until
`OTEL_EXPORTER_OTLP_ENDPOINT` is set; with it unset no exporter is created and no
instrumentation is registered, so an unconfigured stack pays nothing for it.

|              |                                                                                 |
| ------------ | ------------------------------------------------------------------------------- |
| Grafana      | http://localhost:3003 — anonymous viewer, `admin` / `shortly_local_dev` to edit |
| Prometheus   | http://localhost:9090                                                           |
| Alertmanager | http://localhost:9093                                                           |
| Jaeger       | http://localhost:16686                                                          |

---

## 1. What is exported

D2: everything this project defines is `shortly_*`. Node's own process and runtime metrics
are collected **unprefixed** — `process_cpu_seconds_total`, `nodejs_eventloop_lag_p99_seconds`
— because those are conventional names that every off-the-shelf dashboard already knows,
and renaming them would make the repo internally consistent and externally illegible.

### Redirect (`:8080/metrics`)

| Metric                                   | Type      | Labels              |
| ---------------------------------------- | --------- | ------------------- |
| `shortly_redirect_duration_seconds`      | histogram | `outcome`, `source` |
| `shortly_cache_events_total`             | counter   | `layer`, `result`   |
| `shortly_cache_hit_ratio`                | gauge     | —                   |
| `shortly_cache_redis_errors_total`       | counter   | —                   |
| `shortly_cache_bloom_active`             | gauge     | —                   |
| `shortly_click_buffer_events`            | gauge     | —                   |
| `shortly_click_events_produced_total`    | counter   | —                   |
| `shortly_click_events_dropped_total`     | counter   | —                   |
| `shortly_click_flush_failures_total`     | counter   | —                   |
| `shortly_rate_limited_total`             | counter   | `scope`             |
| `shortly_redirect_logs_suppressed_total` | counter   | —                   |

### Ingest (`:8081/metrics`)

| Metric                                  | Type      | Labels                        |
| --------------------------------------- | --------- | ----------------------------- |
| `shortly_ingest_batch_duration_seconds` | histogram | —                             |
| `shortly_ingest_batch_messages`         | histogram | —                             |
| `shortly_ingest_events_total`           | counter   | `result`                      |
| `shortly_ingest_dlq_total`              | counter   | `reason`                      |
| `shortly_ingest_write_errors_total`     | counter   | —                             |
| `shortly_event_age_seconds`             | histogram | —                             |
| `shortly_consumer_lag_messages`         | gauge     | `group`, `topic`, `partition` |

### Aggregator (`:8082/metrics`)

| Metric                                               | Type      | Labels                        |
| ---------------------------------------------------- | --------- | ----------------------------- |
| `shortly_aggregator_flush_duration_seconds`          | histogram | —                             |
| `shortly_aggregator_window_refresh_duration_seconds` | histogram | —                             |
| `shortly_aggregator_rows_total`                      | counter   | `grain`                       |
| `shortly_aggregator_events_total`                    | counter   | —                             |
| `shortly_aggregator_window_cells`                    | gauge     | —                             |
| `shortly_aggregator_errors_total`                    | counter   | —                             |
| `shortly_data_freshness_seconds`                     | gauge     | —                             |
| `shortly_consumer_lag_messages`                      | gauge     | `group`, `topic`, `partition` |

### API (`:3000/metrics`)

`shortly_http_request_duration_seconds{method,route,status}`, labelled with the route
**template** — `/api/v1/links/:id`, never the id.

---

## 2. Four decisions worth explaining

### 2.1 `short_code` is on the trace, never on a metric

A hundred thousand links times sixteen bucket boundaries is 1.6M series for one histogram,
and that is before the `outcome` and `source` labels multiply it. Per-link numbers are what
the rollups and the analytics API are for. Metrics answer "is the service healthy"; they do
not answer "how is this link doing", and trying to make them do both is the standard way to
take a Prometheus server down with a link shortener.

The same field is set as a span attribute, where high cardinality is free and where it is
exactly what makes a trace worth opening.

### 2.2 The latency histogram carries the cache layer that answered

`LinkCache.resolveWithSource` was added for this. An unlabelled latency histogram over a
layered cache is close to useless: 40 ms is unremarkable for a database read and an
emergency for an L1 hit, and a single p99 line cannot tell you which you are looking at.

The source is returned per call rather than differenced from the counters, because
`resolve` awaits — several requests are in flight at any moment, so a before/after delta
around one of them attributes another request's work.

The dashboard's "p99 by the layer that answered" panel is the payoff, and the runbook's
first instruction for a latency alert is to look at it.

### 2.3 Counters that live outside prom-client are bridged, not exposed as gauges

The cache, the click producer and both consumers keep their own plain-object totals, all
written before there was a metrics library in the repo. The cheap thing is to publish those
as gauges. `CounterBridge` differences them into real counter increments instead, because
`rate()` over a gauge silently loses every counter reset — and a reset is a process
restart, which is precisely the event you are looking at the graph to find.

The bridge runs at scrape time via an explicit `beforeCollect` hook rather than
prom-client's per-metric `collect()`, which fires in registration order and would let one
metric publish a value the refresh has not reached yet.

### 2.4 Redirect logging is sampled, and the thunk is the point

Logging every redirect at 5k rps is its own outage, and not because of disk. The cost is
that building the line is synchronous work on the hot path, and `process.stdout.write` to a
pipe blocks the event loop when the reader is slow — a container whose stdout is being
scraped by a busy log agent becomes a redirect service with a p99 nobody can explain.

So `SampledLogger.sampled()` takes a **thunk**. A suppressed line costs one integer
comparison and never builds a string. What is suppressed is counted and exported as
`shortly_redirect_logs_suppressed_total`, so the log says what it is not saying rather than
quietly misrepresenting the request rate. Errors go through `always()` and are never
sampled: a sampled error log tells you an incident happened one time in a hundred.

Emitted lines carry `trace_id=`, which is the join key back to Jaeger.

---

## 3. Histogram buckets, measured

prom-client's default boundaries start at 5 ms and step to 10 s. This project's redirect
p50 is around 1 ms and its p99 a few milliseconds, so **every observation lands in the
first default bucket** and `histogram_quantile` returns a linear guess across `(0, 5 ms]`.
More traffic does not improve that: the error is bounded by the width of the bucket the
quantile falls into and by nothing else.

`bench/histogram-buckets.mjs` measures it rather than asserting it — it drives the real
redirect service, keeps every latency as ground truth, then bins the same sample into both
sets and runs Prometheus's own interpolation over each.

At the committed 5% trace sampling, 20,000 requests at 500/s inside the compose network:

| Quantile |    True | prom-client defaults |  Error | `REDIRECT_BUCKETS` |    Error |
| -------- | ------: | -------------------: | -----: | -----------------: | -------: |
| p50      | 0.82 ms |              2.61 ms | 218.6% |            0.82 ms | **0.2%** |
| p90      | 2.14 ms |              4.70 ms | 119.9% |            2.29 ms | **7.1%** |
| p95      | 4.02 ms |              4.96 ms |  23.4% |            4.02 ms | **0.2%** |
| p99      | 21.7 ms |              23.1 ms |   6.4% |            21.9 ms | **0.9%** |

7.2× better at the p99, effectively exact at the median, for five extra buckets per label
set. Full table including the tracing-overhead rows and the two self-checks that caught bad
runs: [BENCHMARKS.md](BENCHMARKS.md#phase-7b--what-observability-costs-and-what-the-buckets-buy).

Boundaries are placed at the thresholds that get compared against, not spread evenly:
0.003 and 0.015 for §2's p50 and p99 redirect targets, 0.2 for the analytics p95 target,
5 for the event-freshness target. An alert comparing a quantile against a threshold with no
bucket edge at it is interpolating across the gap.

---

## 4. Tracing

Full detail in [ADR 0012](adr/0012-trace-context-captured-at-emit.md). The short version:

The redirect service does not produce to Kafka during a request — Phase 4's design is that
it cannot, because nothing about the pipeline may appear in a redirect's latency. It pushes
to a ring buffer and a timer flushes a batch milliseconds later. Automatic kafkajs
instrumentation would therefore parent every click to the flush timer, which has no trace
context at all.

So the W3C context is captured **inside the request**, at `emit`, carried with the buffered
event, and written onto that event's own message headers when the batch goes out. Ingest
parents its per-message span to those headers and forwards them unchanged to
`clicks.enriched`, so the aggregator's parent is also the redirect rather than the ingest
span — the shape of a trace should depend on what caused what, not on how many hops the
pipeline happens to have.

```
GET /:code                      (redirect, http server span)
├── pg / ioredis spans          (only on a cache miss)
├── … 0–200 ms of buffer latency, visible as the gap …
├── click.ingest                (ingest, parented via the origin header)
└── click.aggregate             (aggregator, parented to the *redirect*, not to ingest)

clicks.batch                    (separate root: one multi-row INSERT serves the whole batch)
├── pg-pool.connect
└── pg.query:INSERT

rollup.flush                    (separate root: one flush covers hundreds of requests)
├── pg-pool.connect
├── pg.query:BEGIN
├── pg.query:INSERT × 4         (hourly, daily, link-daily, workspace-daily)
└── pg.query:COMMIT
```

The two batch spans are roots on purpose. A single INSERT serves several hundred events, so
attributing it to any one of them would be a lie about where the time went — and the
per-event spans stay narrow enough to mean something as a result.

Both are also **activated**, not merely created. `startSpan` without `context.with` produces
a span with no children: the pg instrumentation parents its statements to whatever is
active, so with nothing active every upsert becomes its own root trace. The first
containerised run of this phase did exactly that and produced a Jaeger full of orphan
`pg.query:INSERT` spans next to a `rollup.flush` that said nothing the flush-duration
histogram did not already say.

A real trace from the verification run, in full:

```
shortly-redirect    GET /:code        root                1,386 µs
shortly-ingest      click.ingest      parent = GET /:code    48,072 µs
shortly-aggregator  click.aggregate   parent = GET /:code        14 µs
```

Note the aggregator's parent. It is the redirect, not `click.ingest`, and that is the
design: a trace should show what caused what, not how many hops the pipeline happens to
have.

Sampling is `ParentBased(TraceIdRatioBased(0.05))` on the redirect, 0.5 on the API. Parent-
based is the part that matters: the decision is made once at the edge and honoured by every
hop, so a sampled redirect is followed the whole way and an unsampled one costs a
non-recording span object per stage. Per-service ratios would produce traces that stop at
whichever service rolled the dice differently.

The ratio is not free and is not a rounding detail: at 100% sampling the redirect p99 is
48% worse than at 5%. Measured — see
[BENCHMARKS.md](BENCHMARKS.md#the-cost-of-tracing-on-the-hot-path).

`@opentelemetry/instrumentation-fastify` is not used — it is deprecated in favour of
`@fastify/otel`, and the only thing it was wanted for (a route-templated span name) the
redirect handler sets on the active HTTP span itself.

---

## 5. Alerting

Rules in `deploy/prometheus/alerts.yml`, responses in [RUNBOOK.md](RUNBOOK.md). The five
from brief §18, plus three.

| Alert                        | Fires when                                 | For |
| ---------------------------- | ------------------------------------------ | --- |
| `ShortlyCacheHitRatioLow`    | windowed hit ratio < 90% with live traffic | 10m |
| `ShortlyRedirectLatencyHigh` | redirect p99 > 50 ms                       | 5m  |
| `ShortlyClickEventsDropped`  | any ring-buffer drop in 5m                 | —   |
| `ShortlyConsumerLagHigh`     | group lag > 10,000                         | 10m |
| `ShortlyDlqNonEmpty`         | any dead letter in 15m                     | —   |
| `ShortlyIngestWriteErrors`   | batch writes throwing                      | 5m  |
| `ShortlyAnalyticsStale`      | rollups more than 60 s old                 | 5m  |
| `ShortlyTargetDown`          | a service is not being scraped             | 2m  |

Two of these needed a recording rule to be correct at all, and the reasons are worth
stating because the naive versions look fine:

- **The hit-ratio alert does not use `shortly_cache_hit_ratio`.** That gauge is cumulative
  since process start: it begins at 0 on every deploy, so a naive alert fires on every
  restart, and once a process has been up for a day a _total_ cache outage would take hours
  to drag the lifetime average below 90%. `shortly:cache_hit_ratio:rate5m` derives it from
  the counters over a window instead. The lifetime gauge is kept because it is what
  `/internal/cache-stats` reports and what the Phase 2 four-row table measured — it is
  simply the wrong input for alerting.
- **The latency alert filters to `outcome="redirect"`.** Unfiltered, the quantile mixes in
  404s from scanner traffic, which are answered from the negative cache or the Bloom filter
  and are much faster than a real redirect — so a keyspace scan would _improve_ the reported
  p99 while the service got worse.

The hit-ratio alert also carries a traffic guard (`shortly:resolves:rate5m > 10`). On an
idle stack the ratio is 0/0, which in PromQL is NaN, and `NaN < 0.9` is false — so without
the guard the alert is not merely quiet, it is undefined.

`ShortlyTargetDown` is what makes the rest trustworthy: without it, "no alerts firing" and
"nothing is reporting" look identical. Alertmanager inhibits the other alerts for a
component while it is firing.

**There is no notification destination.** Alertmanager runs, groups, inhibits and silences,
and its receiver is a named blackhole. Wiring Slack or PagerDuty is one receiver block and
it is the only deployment-specific part; putting a fake webhook in the repo would be worse
than saying so, because an alerting config that claims to page someone and does not is
exactly the failure this phase exists to make visible.

---

## 6. Scrape configuration

`ingest` and `aggregator` deliberately have no `container_name` and no published host port,
so that `docker compose up --scale ingest=4` works — scaling across the consumer group is
the point of having twelve partitions. A static scrape target would hit whichever replica
Docker's DNS answered with and silently miss the rest, so both use `dns_sd_configs`:
Compose's embedded DNS returns an A record per replica and each gets its own `instance`
label.

`redirect` and `api` are single named containers and are scraped statically.

Scrape interval is 15 s everywhere, and Grafana's Prometheus datasource sets `timeInterval:
15s` to match — a `$__rate_interval` shorter than the scrape period produces gaps in every
`rate()` graph that look like the service dropping out.
