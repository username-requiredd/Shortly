# Runbook

What to do when an alert fires.

**Scope.** This covers the alerts defined in `deploy/prometheus/alerts.yml` and nothing
else. Deploy, rollback and scaling procedures belong to Phase 7c/7d, when there is a
Kubernetes cluster to deploy to; a runbook section describing a rollout that does not exist
yet would be fiction.

Every alert carries a `runbook:` annotation pointing at its section here. If an alert has
no section, that is a bug in the alert.

## Where to look

| Thing                | Local address                             |
| -------------------- | ----------------------------------------- |
| Grafana              | http://localhost:3003                     |
| — hot path dashboard | `/d/shortly-hot-path`                     |
| — pipeline dashboard | `/d/shortly-pipeline`                     |
| Prometheus           | http://localhost:9090                     |
| Alertmanager         | http://localhost:9093                     |
| Jaeger               | http://localhost:16686                    |
| Redpanda console     | http://localhost:8090 (`--profile tools`) |

Start with `docker compose --profile obs up -d`. Metrics are always exported; the profile
only starts the things that collect them.

The three service-owned JSON endpoints are often faster than a dashboard when you already
know what you are looking for:

```
curl localhost:8080/internal/cache-stats      # redirect: cache counters, bloom state, buffer
curl localhost:8081/internal/ingest-stats     # ingest:   batches, inserts, dedupe, dlq
curl localhost:8082/internal/aggregator-stats # aggregator: flushes, rows, retention, freshness
```

---

## ShortlyTargetDown

**Means:** Prometheus has not been able to scrape a service for two minutes.

Deal with this before anything else it is firing alongside. A service that is not reporting
cannot report that it is broken, and Alertmanager is configured to inhibit the other
component alerts while this one is active — so "one alert" here may be hiding several.

1. `docker compose ps` — is the container running, restarting, or gone?
2. `docker compose logs --tail=100 <service>` — a service that fails to bind exits
   immediately and looks identical to one that was never started.
3. `curl localhost:<port>/metrics` — if this works from the host but Prometheus cannot
   scrape, the problem is discovery, not the service. For `ingest` and `aggregator` that
   means DNS: check http://localhost:9090/targets, which lists one target per replica.

Note the trap Phase 7a fell into and 7b documented: a container that is _healthy_ is not
the same as a process that is _serving_. Check the endpoint, not the container state.

---

## ShortlyCacheHitRatioLow

**Means:** under 90% of resolves were served without touching Postgres, for ten minutes,
with real traffic.

The alert uses `shortly:cache_hit_ratio:rate5m`, a windowed figure derived from the
counters — not the `shortly_cache_hit_ratio` gauge, which is cumulative since process start
and would fire on every deploy. See the note in `deploy/prometheus/rules.yml`.

In rough order of likelihood:

1. **Redis is unreachable.** `shortly_cache_redis_errors_total` climbing is conclusive. The
   fail-open policy (ADR 0005) means clients see correct answers and no errors, so this is
   invisible without the metric. The service is running at its uncached ceiling —
   ~2,900 rps on this hardware — for as long as it lasts.
2. **The Bloom pre-check latched off.** `shortly_cache_bloom_active` at 0. Redis here runs
   without persistence, so a restart empties the filter; the pre-check stays off until
   something re-verifies it, which is the safe direction. It re-arms on the next Redis
   `ready` event once the filter and its readiness marker both exist. Until then,
   enumeration traffic reaches Postgres.
3. **A keyspace scan.** Check `shortly_redirect_duration_seconds_count{outcome="not_found"}`
   against `outcome="redirect"`. A scanner produces misses by definition; if negative
   caching and the Bloom filter are both working the ratio should barely move, so a scan
   that _does_ move it means one of them is not.
4. **The working set genuinely changed** — a bulk import, or traffic moving to links that
   have never been touched. Every first touch is necessarily a miss. Phase 2 measured
   93.6% after four minutes of Zipfian warm-up and still climbing; a cold cache takes
   longer to warm than this alert's ten minutes.

---

## ShortlyRedirectLatencyHigh

**Means:** redirect p99 over 50 ms for five minutes. §2's target is 15 ms; the alert
threshold is three times that deliberately, because a page that fires at target teaches
people to ignore pages.

**Break it down by `source` first.** That label exists for this moment:

```promql
histogram_quantile(0.99, sum by (le, source) (rate(shortly_redirect_duration_seconds_bucket{outcome="redirect"}[5m])))
```

- **High on `source="db"`, low elsewhere** — the cache is missing more than usual, and the
  database read is what it costs. This is a cache problem; go to
  [ShortlyCacheHitRatioLow](#shortlycachehitratiolow).
- **High on `source="l1"`** — an L1 hit does no I/O at all, so this cannot be a downstream
  problem. It is the process. Check `nodejs_eventloop_lag_p99_seconds` before anything
  else: a blocked event loop shows up in every latency number simultaneously, which is how
  you tell it apart from a slow dependency. Common causes here are logging (see
  `REDIRECT_LOG_SAMPLE_EVERY`) and GC pressure.
- **High everywhere including `l1`, with lag also rising** — look at the host. On this
  hardware, thermal throttling after sustained load is a real and measurable cause.
- **`source="l2"` only** — Redis is slow rather than down. `shortly_cache_redis_errors_total`
  will be flat, because a slow command is not a failed one.

Then open a trace. Sampled log lines carry `trace_id=`, and the trace shows the pg and
ioredis spans with their timings.

---

## ShortlyClickEventsDropped

**Means:** the in-process ring buffer filled and discarded oldest-first. Analytics data is
being lost right now.

Redirects are unaffected — that is the designed trade (Phase 4, `RingBuffer`) and it is the
correct one — but the events are not recoverable.

1. `shortly_click_flush_failures_total` — if it is climbing, the broker is rejecting or
   unreachable. `docker compose logs redpanda`.
2. `shortly_click_buffer_events` — pinned at `CLICK_BUFFER_CAPACITY` confirms it, and the
   shape of the curve says whether the flusher is failing or merely slow.
3. If the broker is healthy and the buffer is still filling, the redirect rate has
   outrun the flush rate. `CLICK_BATCH_SIZE` (500) and `CLICK_FLUSH_INTERVAL_MS` (200) cap
   throughput at 2,500 events/s per replica; raising the batch size is the first knob.

---

## ShortlyConsumerLagHigh

**Means:** a consumer group is more than 10,000 messages behind for ten minutes.

**Look at the per-partition graph before scaling anything.** The two shapes need opposite
responses:

- **Even across all twelve partitions** — the consumer is simply too slow. Scale it
  (`docker compose up -d --scale ingest=2`) up to the partition count; beyond twelve
  replicas the extra ones get no assignment. Phase 4 measured the useful ceiling at two
  consumers on this hardware — 6,265/s, and _worse_ at four — so more replicas past that
  point make it slower, not faster.
- **Concentrated on one or two partitions** — a hot key (events are keyed by `link_id`, so
  one very popular link is one partition) or a stuck assignment. Scaling will not help;
  check whether one consumer is wedged in a batch.

Then check whether the consumer is failing rather than slow:
`shortly_ingest_write_errors_total` climbing means batches are being retried forever, which
looks exactly like slowness from the lag graph.

Lag is polled from the broker every 15 s (`INGEST_LAG_POLL_INTERVAL_MS`). A failed poll
leaves the previous value in place rather than zeroing it, so a flat line during a broker
outage is stale, not healthy — cross-check `up{job="ingest"}`.

---

## ShortlyIngestWriteErrors

**Means:** batch writes to Postgres are throwing, so offsets are not being committed.

This is **not data loss yet.** The pipeline is at-least-once and the insert is idempotent,
so the batch is redelivered and will be written when the database recovers. It becomes data
loss when Kafka's retention window passes with the consumer still stuck.

1. `docker compose logs --tail=50 ingest` — the exception is logged with the batch size.
2. Check Postgres: connections (`SELECT count(*) FROM pg_stat_activity`), disk, and whether
   the partition for the current month exists. A missing partition makes every insert fail
   outright, and the pre-creation job runs on boot and every six hours — so the failure
   window is a service that has been up for months across a month boundary with the job
   broken.
3. Lag will be climbing at the same time. Fix this one; the lag alert is a symptom.

---

## ShortlyDlqNonEmpty

**Means:** messages the ingest consumer could not parse were dead-lettered.

- **`reason="schema"`** — usually a producer rolled out ahead of its consumers. Normal
  during a deploy, and it resolves itself once the consumers catch up. If it persists, the
  event schema changed without a version bump (`CLICK_EVENT_SCHEMA_VERSION`).
- **`reason="malformed_json"`** — a bug, or something other than the redirect service
  writing to `clicks.raw`.

Inspect and replay:

```
pnpm dlq:replay                  # dry run, prints what it would do
pnpm dlq:replay --since 1h --commit
```

Note that a dead-lettered message loses its trace context (ADR 0012), so a replayed event
starts a new trace and cannot be joined back to the redirect that produced it.

---

## ShortlyAnalyticsStale

**Means:** the last successful rollup flush was more than a minute ago. §2 asks for events
visible within 5 s p95.

Every analytics response already carries `data_freshness_seconds`, so the API is telling
the truth about this — it is just that nobody reads a field in a JSON response.

1. `curl localhost:8082/internal/aggregator-stats` — `lastFlushAt`, `errors`, and
   `buffered`.
2. A flush that keeps failing increments `shortly_aggregator_errors_total` and logs the
   cause. The window is drained before the write, so a failed flush **loses** that batch of
   aggregates rather than retrying — deliberately, because `click_events` is the source of
   truth and the rollups can be rebuilt from it, and blocking the consumer on a database
   problem would back up the whole pipeline.
3. If the aggregator is alive but flushing nothing, check its consumer lag on
   `clicks.enriched`. No events in means nothing to flush, and the real problem is upstream.
