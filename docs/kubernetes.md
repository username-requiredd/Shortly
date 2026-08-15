# Kubernetes

Phase 7c. A real `kind` cluster with the manifests actually applied (D5), not a directory of
YAML nobody has run.

```powershell
pnpm k8s:up            # create the cluster, load images, apply everything
kubectl get pods -n shortly
```

|           |                                              |
| --------- | -------------------------------------------- |
| Dashboard | http://app.shortly.localtest.me:8088         |
| API       | http://api.shortly.localtest.me:8088         |
| Redirects | http://go.shortly.localtest.me:8088/`<code>` |

`*.localtest.me` resolves to 127.0.0.1 from public DNS, so none of this needs a hosts-file
edit. Port 8088 is the kind node's published port.

---

## 1. What runs where

Everything is in-cluster: Postgres, Redis, Redpanda and MinIO alongside the five services.
The compose stack is stopped while the cluster runs — on a 10.7 GB Docker VM the two do not
coexist, and a cluster that depends on containers outside it is not demonstrating much.

**The cluster's Postgres is not the compose stack's.** That one holds the 50M-row click
table from Phase 5 and every number in `docs/database-optimization.md` belongs to it. This
one starts empty, is filled by the migration Job, and is seeded with ~100k links. Nothing
here should be compared with a Phase 5 or 7a figure.

Three nodes: one control plane, two workers. Not one, because a single-node cluster
schedules every replica onto the same kubelet, which makes a PodDisruptionBudget
meaningless and `podAntiAffinity` a no-op that looks like it works. Two workers is the
smallest topology where "spread the redirect pods out" is a claim that can be false.

```
deploy/k8s/
  kind-cluster.yaml       three nodes, ingress port mapping
  base/                   namespace, config, secrets, deps, workloads, ingress
  ingress-nginx/          upstream manifest, pinned, with a placement patch
  monitoring/             Prometheus, prometheus-adapter, the two HPAs
  loadtest/               k6 Jobs for the scale and drain tests
```

Plain kustomize, no helm. There is one deployment target (D6: no cloud), so the templating
a chart exists to provide would have exactly one values file — and this repo has no package
manager for infrastructure. `kubectl` has kustomize built in, so nothing is added to the
prerequisites.

---

## 2. Migrations are a Job

`prisma migrate deploy`, as `batch/v1 Job`, never on application boot.

The rule being enforced is not "migrations should be tidy". It is that starting a second
replica must not be able to race a schema change, and that a migration failure should be a
failed Job someone can read rather than a `CrashLoopBackOff` that looks like an application
bug.

The Job uses the **api** image, and that is a deliberate asymmetry. The three pipeline
images are two-stage builds carrying only their production dependency closure, so the Prisma
CLI — a build-time tool — is correctly absent from them. Shipping a migration tool into the
runtime image of a service that must never migrate would undo the separation the Job exists
to create.

An init container waits for `pg_isready` first. Without it, the first few attempts on a cold
cluster fail on connection refused, and a red Job status for what is a completely normal
cold start trains people to ignore red Job statuses.

---

## 3. Draining, and the five seconds that matter

`terminationGracePeriodSeconds` is set per workload from what each one has to finish:

| Workload   | Grace       | Why                                                                         |
| ---------- | ----------- | --------------------------------------------------------------------------- |
| redirect   | 45 s        | Stop accepting, drain the ring buffer into Kafka, wait for acks, disconnect |
| ingest     | 90 s        | `consumer.disconnect()` waits for the in-flight batch to finish and commit  |
| aggregator | 90 s        | The open tumbling window is in memory and is flushed on SIGTERM             |
| api, web   | 45 s / 30 s | In-flight requests only                                                     |

The subtle one is the `preStop: sleep 5` on redirect and api.

SIGTERM and endpoint removal are **concurrent, not ordered**. Kubernetes signals the pod at
the same moment it starts telling kube-proxy and ingress-nginx to stop routing to it. The
redirect service closes its listener the instant it is signalled — correctly, that is what
"stop accepting" means — and for the next few hundred milliseconds the ingress is still
sending it requests from an Endpoints list that has not caught up.

`sleep 5` inverts the order: keep serving while the removal propagates, and only then let
SIGTERM through. Combined with `maxUnavailable: 0`, that is what makes a rolling update
invisible to traffic. `pnpm k8s:drain-test` asserts it rather than assuming it — steady load
through a `kubectl rollout restart`, with a k6 threshold of `rate==0` on failed requests.

```
300 rps steady, `kubectl rollout restart deployment/redirect` at t+40s

  checks .............. 100.00%  45001 out of 45001   (all 302)
  http_req_failed ....    0.00%      0 out of 45001
  rollout completed in 9s

  requests served (302): 45001
  click events written:  45001
```

Both halves. Zero requests dropped, and every served redirect produced a durable click
event through a rollout that replaced every pod — which is Phase 4's "zero loss on clean
shutdown" holding under Kubernetes rather than under a manual SIGTERM.

The click-event half of that check was wrong on its first run, and wrong in an instructive
way: it reported **0 clicks visible** after a run that lost nothing. k6 sends no
`Accept-Language`, the Phase 4 classifier flags that as `no_accept_language`, and every
analytics endpoint defaults to `include_bots=false` — so the events were written, filtered,
and reported as absent. The Playwright suite hit exactly this in Phase 6. The test now sends
browser headers and counts durable rows instead of rollup output.

---

## 4. Autoscaling on the Phase 7b metrics

Two HPAs, neither on CPU. Full argument in
[ADR 0013](adr/0013-prometheus-adapter-over-keda.md); the short version is that CPU tracks
the cache hit ratio here at least as much as it tracks load, so scaling on it means scaling
after latency has already degraded.

```
shortly_redirect_duration_seconds_count   (7b)
shortly_consumer_lag_messages             (7b)
        |
   Prometheus (in-cluster, 2h retention, no rules)
        |
   prometheus-adapter  ->  custom.metrics.k8s.io / external.metrics.k8s.io
        |
   HorizontalPodAutoscaler
```

|        | redirect                      | ingest                            |
| ------ | ----------------------------- | --------------------------------- |
| Metric | `shortly_redirect_rps` (Pods) | `shortly_consumer_lag` (External) |
| Target | 800 rps per pod               | 5,000 messages per consumer       |
| Range  | 2 – 6                         | 1 – 2                             |

`maxReplicas: 2` on ingest encodes a measurement rather than the partition count. There are
twelve partitions, but Phase 4 measured this consumer at 4,555/s with one replica, 6,265/s
with two and **5,689/s with four** — the curve turns over, so a higher ceiling would let the
autoscaler respond to lag by making throughput worse.

`pnpm k8s:scale-test` ramps an in-cluster k6 Job to 2,200 rps against the redirect Service
and samples the autoscaler every ten seconds. In-cluster on purpose: through the host port
mapping and then ingress-nginx, both hops would be measured instead of the service, and the
HPA scales on what the _service_ reports.

```
elapsed   hpa target     desired   ready
0s        0/800          2         2
53s       154191m/800    2         2
108s      659599m/800    2         2
130s      802211m/800    2         2
141s      940585m/800    3         2     <- SuccessfulRescale
152s      1009/800       3         3
264s      1087418m/800   3         3
371s      0/800          3         3
```

```
  checks .............. 100.00%  477704 out of 477704
  http_req_failed ....    0.00%       0 out of 477704
  http_reqs ..........  477704   1592.39/s
```

`New size: 3; reason: pods metric shortly_redirect_rps above target`, and back to 2 after
the 300 s scale-down window. The ingest HPA went 1 → 2 on its own during the same run, on
consumer lag generated by the redirect traffic — the two autoscalers exercising each other
is a fair summary of what the pipeline does.

The values are milli-units: `940585m` is 940.6 rps per pod. **Do not read the peak as
per-pod throughput at three pods** — the metric is a one-minute rate, so the 1,087 figure
spans a window in which two pods were serving. Total sustained throughput was ~1,592 rps
averaged across the whole ramp, with 14,295 iterations dropped by the generator; p90 latency
reached 221 ms under that load. Characterising _why_ is the 1→N curve and bottleneck
analysis, which is Phase 7d's deliverable, not this one's.

---

## 5. Four things that were quietly broken

Each of these applied cleanly, reported no error, and did not work.

**The ingress controller had no published port.** `kubectl get ingress` showed an address,
the controller logged a successful configuration reload, and every request was refused.
ingress-nginx v1.13.1's kind manifest no longer carries the `ingress-ready` nodeSelector
that older versions had, so the controller scheduled onto a worker and bound `hostPort: 80`
there — on the one node without an `extraPortMapping`. Fixed by a committed placement patch
in `deploy/k8s/ingress-nginx/`.

**`runAsNonRoot` with a named user.** The node images declare `USER node`, and the kubelet
cannot verify that a _name_ is non-root because it cannot resolve names inside the image.
The pods failed with `CreateContainerConfigError`, which reads like a missing ConfigMap key.
The security context needs the numeric `runAsUser: 1000`.

**kustomize's `namespace:` relocated an RBAC binding.** The adapter needs a RoleBinding in
`kube-system` to read `extension-apiserver-authentication`. A blanket `namespace: shortly`
in the kustomization rewrote it into `shortly`, where it bound nothing, and the adapter
crash-looped on a `configmaps ... is forbidden` error whose cause was in a different file
from the one it named. `monitoring/` sets no blanket namespace for that reason.

**The rate limiter throttled the load generator — again.** The scale test's first run was
refused 53% of the time, `outcome="redirect"` never rose above half the offered rate, and
the HPA correctly declined to scale for traffic the service was rejecting. This is the third
time in this project that a per-IP limiter has measured itself; Phase 3's cold-start
benchmark and Phase 7b's histogram benchmark were the others.

---

## 6. What is not here

- **No PgBouncer.** §17.7 measured it as a win only from 50 client connections up, and each
  pod runs a pool of 10. At the redirect HPA's ceiling of six replicas that is 60 — past the
  measured peak of ~25 — so the pooler comes back when the ceiling goes up, not before.
- **No read replica.** Carried from 7a and still not built; it needs a streaming replica
  plus an explicit two-pool routing helper in the application, which is application work
  rather than manifest work.
- **No Grafana, Alertmanager or Jaeger in-cluster.** Phase 7b built and verified that stack
  against compose. A second copy would prove nothing and cost memory the pods need. The
  cluster's Prometheus keeps two hours and carries no rules; its only consumer is the
  adapter.
- **No TLS.** The ingress is HTTP on a laptop. `insecureSkipTLSVerify: true` on the metrics
  APIServices is a deliberate omission, not a secured path.
- **No network policies.** Every pod can reach every other pod. Worth doing and not done.
