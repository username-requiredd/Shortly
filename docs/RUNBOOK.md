# Runbook

What to do when an alert fires.

Two halves: [alert responses](#alerts) and [operations](#operations) — deploy, rollback,
scaling and the two failure drills.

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

# Alerts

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

## Valid links returning 404 (no alert fires for this)

**Means:** a link that exists and is live in Postgres answers 404 at the redirect service,
permanently, for every visitor. There is no alert for it and there cannot easily be one — to
the service this is a successful, fast, correctly-cached response.

**Cause, almost always: the code is missing from the Bloom filter while the filter is marked
ready.** The negative from a Bloom filter is authoritative — a Bloom filter has no false
negatives — so `LinkCache.definitelyAbsent` treats `BF.EXISTS -> 0` as proof, 404s the
request and writes a negative cache entry. A code the filter never saw is therefore a
permanent wrong answer, not a slower right one.

Two ways a live code goes missing, both seen for real:

1. **A re-seed after Redis lost the filter.** Redis runs without persistence here, so a
   restart or flush empties it. `pnpm seed` then repopulates the filter with **only the codes
   that seed run created** and writes the readiness marker — so every link created through
   the API in between is now absent from a filter that readers trust. Phase 8a found
   **8,539 of 108,541 live links (7.9%)** in exactly this state.
2. **A `BF.ADD` failed on link creation.** It is swallowed on purpose so a cache problem
   cannot fail a write, which means the log line is the only warning you get.

**Diagnose:**

```powershell
curl.exe -s localhost:8080/internal/cache-stats     # bloomActive true, bloomRejects climbing?
docker compose exec -T redis redis-cli BF.EXISTS bf:codes <code>   # 0 for a live link = this
pnpm bloom:check                                    # counts every live code missing
```

`bloomRejects` climbing while real traffic is being served is the tell. `dbMisses` staying at
zero alongside it means the filter is answering before Postgres is ever asked.

**Fix, in order of preference:**

```powershell
pnpm bloom:backfill        # adds the missing codes, clears their negative cache entries
```

If the filter is badly wrong and you want correctness back in one command rather than one
scan, disable the pre-check instead:

```powershell
docker compose exec -T redis redis-cli DEL bf:codes:ready
docker compose restart redirect
```

Every lookup then falls through to Postgres — slower, and unambiguously correct. **The
restart is required**: readers latch the flag on connect via `enableBloomIfReady`, not per
request, so deleting the marker alone changes nothing until they reconnect.

**Prevention:** `pnpm bench:edge` is currently the only thing in the repo that catches this,
because it compares the origin's answers against link payloads projected straight from
Postgres. That is how it was found.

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

---

# Operations

Everything below assumes the kind cluster from Phase 7c (`pnpm k8s:up`). D6 means there is
no cloud environment, so "production" here is one laptop cluster — the procedures are real,
the blast radius is not.

## Deploy

```powershell
docker compose build <service>                       # 1. build
kind load docker-image shortly-<service>:latest `    # 2. into the workers only
     --name shortly --nodes shortly-worker,shortly-worker2
kubectl rollout restart deployment/<service> -n shortly
kubectl rollout status deployment/<service> -n shortly --timeout=300s
```

`imagePullPolicy: IfNotPresent` with a `:latest` tag means a `kind load` alone changes
nothing — the kubelet already has an image by that name and will not look again. The
`rollout restart` is what makes pods pick it up. **Tagging by commit SHA would make this
honest**, and is the first thing to change if this were ever more than a laptop.

A deploy that changes the schema runs the migration Job **first**, and separately:

```powershell
kubectl delete job -n shortly shortly-migrate --ignore-not-found
kubectl apply -f deploy/k8s/base/migrate-job.yaml
kubectl wait --for=condition=complete job/shortly-migrate -n shortly --timeout=300s
```

Never on app boot, and never concurrently with the rollout. The ordering rule is the usual
one and it is not optional here: **migrations must be backwards compatible with the running
version**, because `maxUnavailable: 0` means old and new pods serve simultaneously for the
whole rollout. Adding a nullable column is safe; dropping one is two deploys.

Rollouts are non-disruptive and this is asserted rather than assumed —
`pnpm k8s:drain-test` runs 300 rps through a `rollout restart` with a k6 threshold of
`rate==0` on failed requests. Last measured: 45,001 requests, 0 dropped, rollout in 9 s.

## Rollback

```powershell
kubectl rollout undo deployment/<service> -n shortly
kubectl rollout status deployment/<service> -n shortly --timeout=300s
```

`revisionHistoryLimit: 3`, so the previous three are available.
`kubectl rollout history deployment/<service> -n shortly` lists them.

**Rolling back the application does not roll back the database.** There is no down
migration in this repo and that is deliberate — a down migration that has never been run is
a script that does not work. If a deploy included a schema change, rolling back the code
leaves the new schema in place, which is fine for an additive migration and is a data-loss
incident for a destructive one. That is the actual reason for the compatibility rule above.

If the rollback is because a migration itself failed: the Job has already stopped, nothing
partial is committed (`prisma migrate deploy` is transactional per migration), and the
previous version is still running. Fix forward.

## Scaling

Both scaling services are autoscaled and the replica count is **not** in their manifests —
`kubectl apply` would otherwise reset whatever the HPA had decided on every deploy.

```powershell
kubectl get hpa -n shortly                      # what it currently thinks
kubectl describe hpa redirect -n shortly        # and why, including its recent decisions
```

To scale manually, suspend the autoscaler first, or it will undo you within one interval:

```powershell
kubectl delete hpa -n shortly redirect
kubectl scale deployment -n shortly redirect --replicas=4
# ... and afterwards
kubectl apply -f deploy/k8s/monitoring/hpa.yaml
```

**Know what the ceilings mean before raising them.**

- `redirect` maxReplicas 6. The measured curve flattens well before this; adding replicas
  past the knee buys latency, not throughput. See [BENCHMARKS.md](BENCHMARKS.md).
- `ingest` maxReplicas 2, and this one is a trap. There are twelve partitions, so twelve
  looks like the natural ceiling — but Phase 4 measured 4,555/s at one replica, 6,265/s at
  two and **5,689/s at four**. Raising it lets the autoscaler respond to lag by making
  throughput worse.
- Each redirect pod holds a pool of 10. Six replicas is 60 connections against a Postgres
  whose measured peak is ~25 (§17.7). Past the current ceiling, PgBouncer comes back before
  the replica count goes up.

If the HPA reports `<unknown>`: the metric pipeline is broken, not the autoscaler. Check
`kubectl get apiservice` for the two metrics APIServices and the adapter's logs. A
Deployment with a broken HPA holds its replica count, which is the safe failure.

## Drills

Two failure modes are exercised rather than assumed. Both run against the compose stack:

```powershell
pnpm bench:chaos                  # Redis, then Kafka
pnpm bench:chaos -Only kafka
```

- **Redis down** — redirects fall through to Postgres. Slower is allowed, wrong is not.
  Zero 5xx and zero wrong answers, or the run fails.
- **Kafka down** — redirects must not change at all, because the click producer is a
  synchronous push into an in-process ring buffer. The p99 threshold stays at 15 ms. What
  moves instead is `shortly_click_events_dropped_total`, and the drill reports the delta.

There is no database-failure drill. `PLAN.md` §19 marks replica chaos optional, and the
honest reason is that Postgres being down is not survivable for cache misses and link
creation fails closed on purpose — there is no graceful behaviour to assert.

## The one-minute triage

When something is wrong and it is not obvious what:

```powershell
kubectl get pods -n shortly                            # anything not Running
kubectl get hpa -n shortly                             # <unknown> means metrics, not load
kubectl logs -n shortly deploy/<service> --tail=100
```

and from the compose observability stack, in this order:

1. `up{job=~"redirect|api|ingest|aggregator"}` — is anything not reporting?
2. `shortly:redirect_latency:p99` broken down by `source` — cache problem or process problem?
3. `nodejs_eventloop_lag_p99_seconds` — is the process itself blocked?
4. `shortly_consumer_lag_messages` by partition — even lag or one hot partition?

That order is not arbitrary: each step tells you whether the next one is worth looking at.
