# 0013. prometheus-adapter for HPA metrics, not KEDA

- **Status:** accepted
- **Date:** 2026-08-15
- **Phase:** 7c

## Context

Phase 7c needs two autoscalers: the redirect Deployment on requests per second, and the
ingest Deployment on Kafka consumer lag. Neither is a metric Kubernetes knows about. The
built-in HPA can only read CPU and memory from metrics-server; anything else has to arrive
through the aggregation layer as `custom.metrics.k8s.io` or `external.metrics.k8s.io`.

Both metrics already exist as Prometheus series, because Phase 7b built them:
`shortly_redirect_duration_seconds_count{outcome="redirect"}` and
`shortly_consumer_lag_messages{group,topic,partition}`. The question is only what serves
them to the HPA controller.

The constraint that shapes the answer: this runs on a laptop whose Docker VM has 10.7 GB,
already hosting a three-node cluster, Postgres, Redpanda, Redis, MinIO and the application.
Anything installed here is memory the pods being autoscaled do not get.

## Options considered

### A — KEDA

The obvious modern answer, and the one most people reach for when the phrase "scale on
Kafka lag" appears. It ships a Kafka scaler that talks to the broker directly, a Prometheus
scaler, and a `ScaledObject` CRD that generates an HPA underneath.

Genuinely better in two respects: its Kafka scaler needs no Prometheus at all, so consumer
lag would have one fewer moving part between the broker and the decision; and it can scale
to zero, which this project has no use for but which is a real capability.

Rejected on cost and on directness. KEDA is an operator, a metrics API server and an
admission webhook — three deployments where the alternative is one, on a VM where that
difference is measurable. And the brief asks for an HPA on a custom metric; a `ScaledObject`
that generates an HPA is one layer of indirection away from the thing being demonstrated,
and the generated object is not what is committed to the repo.

### B — prometheus-adapter (chosen)

One Deployment. It registers as the API service for both `custom.metrics.k8s.io` and
`external.metrics.k8s.io`, and translates each request into a PromQL query defined by a
template in its ConfigMap.

The HPAs are then literal `HorizontalPodAutoscaler` objects with `type: Pods` and
`type: External` metrics — the shape the brief names, committed as the thing that runs.

It also makes Phase 7b's work directly load-bearing rather than merely adjacent: the
adapter has nothing to serve unless the services are exporting, Prometheus is scraping, and
the label sets are right. An autoscaler that stops working when the metric pipeline breaks
is an honest coupling, and it is the same coupling that makes the 7b alerts meaningful.

### C — Scale on CPU, and skip the metrics plumbing

Free, and available with metrics-server alone.

Rejected because it is wrong for this workload in a specific and interesting way. A redirect
that hits L1 does no I/O and returns in under a millisecond; a redirect that misses waits on
Postgres. CPU therefore tracks the _cache hit ratio_ at least as much as it tracks load, and
a pod serving its capacity in requests is nowhere near its CPU limit. Scaling on CPU would
add replicas only once the service was hot enough to be slow — after latency had already
degraded — which produces something that looks like autoscaling and behaves like a person
watching a graph.

## Decision

prometheus-adapter (B), with two rules.

**Redirect: a custom (per-pod) metric.** `shortly_redirect_rps`, from
`sum(rate(shortly_redirect_duration_seconds_count{outcome="redirect"}[1m])) by (pod)`,
targeted at `AverageValue: 800`.

Per pod, and that is the part worth getting right. An HPA compares a per-pod value against
a per-pod target and multiplies the replica count by the ratio. Given a fleet-wide total
instead, adding pods does not reduce the number, so the controller adds more — a loop that
only stops at `maxReplicas`.

The `outcome="redirect"` filter matters for the same class of reason: unfiltered, this
counts 404s from scanner traffic, which are answered from the negative cache or the Bloom
filter and cost a fraction of a real redirect. A keyspace scan would read as load worth
scaling for.

**Ingest: an external metric.** `shortly_consumer_lag`, from
`sum(shortly_consumer_lag_messages) by (group)`, targeted at `AverageValue: 5000`.

External rather than custom, because lag is a property of the topic and the consumer group,
not of any pod. Forcing it into a per-pod metric would mean attributing a backlog to a pod
that did not cause it. `AverageValue` still makes the HPA divide by the replica count, so
the target reads "5,000 messages of backlog per consumer".

`maxReplicas: 2`, which encodes a measurement rather than the partition count. There are
twelve partitions, so twelve is the structural ceiling — but Phase 4 measured this consumer
at 4,555/s with one replica, **6,265/s with two, and 5,689/s with four**. The curve turns
over. A higher ceiling would let the autoscaler respond to lag by making throughput worse.

## Consequences

- The autoscalers depend on the Phase 7b metric pipeline end to end: exporter, scrape
  config, label names. A relabelling change that drops the `pod` label breaks scaling, and
  it breaks it quietly — the HPA reports `<unknown>` and holds its replica count.
- `insecureSkipTLSVerify: true` on both APIService registrations. The adapter mints a
  self-signed serving certificate at startup and no CA is wired to it. Inside one cluster
  on one laptop this is a deliberate omission, not a secured path, and it is the first thing
  to change in a real deployment.
- The adapter re-lists available series every 30 s. A metric that has never been emitted
  does not exist as far as the HPA is concerned, so a freshly deployed service shows
  `<unknown>` until it serves its first request — which looks like a broken autoscaler and
  is not.
- Scaling to zero is not available. Nothing here wants it.
- The cluster runs a second Prometheus, separate from the compose stack's. It keeps two
  hours of data and no alerting rules: its only consumer is the adapter. The observability
  story — dashboards, alerts, traces — stays where Phase 7b built and verified it.
