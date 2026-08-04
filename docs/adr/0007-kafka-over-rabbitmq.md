# 0007. Kafka (via Redpanda) rather than RabbitMQ

- **Status:** accepted
- **Date:** 2026-08-03
- **Phase:** 4

## Context

Click events leave the redirect service and must reach a durable store and, later, an
aggregator. The redirect path cannot block on any of it, the volume is high relative to
everything else in the system, and the analytics built on top of it have to be
reconstructible when something goes wrong.

## Options considered

### A — RabbitMQ

A mature broker with excellent routing, per-message acknowledgement, and a delivery model
that fits work queues well. Three things make it the wrong fit here.

**Replay.** RabbitMQ deletes a message once it is acknowledged. There is no rewinding to
last Tuesday. If a bug in the enrichment logic mislabels a week of events, the raw events
that would let you recompute them are gone. A shovel to a second queue or an explicit
archive can approximate it, but that is rebuilding a log on top of something that is
deliberately not one.

**Per-key ordering.** The aggregator maintains per-link tumbling windows. With events for
one link guaranteed to arrive on one partition in order, that state is partition-local and
needs no coordination between consumers. RabbitMQ has no equivalent short of one queue per
link, which for millions of links is not a design.

**Lag as a scaling signal.** Consumer lag in a partitioned log is a precise, per-partition
measure of how far behind processing is, and it is what the ingest HPA scales on in
Phase 7. Queue depth is a cruder proxy for the same thing.

RabbitMQ wins decisively where work needs complex routing, per-message retry with
individual nacks, or priority. None of that is this workload.

### B — Postgres as the queue

`SELECT … FOR UPDATE SKIP LOCKED` is a genuinely good pattern and would remove an entire
system from the stack.

Rejected because the database is already the thing under most pressure at 50M+ rows, and
because it makes the write path the read path: the ingest consumer would be competing for
the same connections and buffers as the analytics queries. Adding a broker to keep those
apart is the point.

### C — Kafka (chosen)

An append-only partitioned log with retention and replay, per-key ordering, and consumer
groups.

## Decision

Kafka semantics, run as **Redpanda** locally.

**The brief's stated reason for Redpanda is out of date and is not the reason used here.**
"Kafka needs ZooKeeper, Redpanda does not" stopped being true with KRaft — Kafka 4.x is a
single process too. The actual deciding factor on this hardware is memory: Redpanda is C++
with no JVM heap, and the Docker VM is 7.6 GB shared between Postgres, Redis, the broker
and four Node services. A JVM broker with a sensible heap would take a quarter of it.

Everything written against it is standard Kafka protocol, so moving to Apache Kafka is a
change of image and nothing else.

Topology:

| Topic             | Partitions | Retention | Key       |
| ----------------- | ---------: | --------- | --------- |
| `clicks.raw`      |         12 | 24 h      | `link_id` |
| `clicks.enriched` |         12 | 7 d       | `link_id` |
| `clicks.dlq`      |          1 | 30 d      | —         |

Twelve partitions caps the consumer group at twelve. That is far more headroom than needed
and cheap to over-provision now: raising it later re-hashes keys across partitions and
breaks per-link ordering for events straddling the change.

`clicks.raw` retention is 24 hours because it is the only place a visitor's IP address
touches disk. Long enough to replay a bad deploy, short enough that the log is not an
archive of who visited what. See [docs/privacy.md](../privacy.md).

Auto topic creation is disabled on every client. With it on, a typo produces a new
single-partition topic that nothing consumes, and the failure surfaces days later as
missing analytics.

## Consequences

- **At-least-once, made idempotent downstream.** Offsets are committed only after the
  durable write, so a crash redelivers rather than loses. Every event carries a ULID and
  `click_events` has a per-partition unique index on it, so redelivery is a no-op —
  verified by `bench/pipeline-integrity.mjs`, which replays an identical 2,000-event batch
  and writes zero additional rows.
- **`acks: 1`, not `all`.** The leader acknowledging is enough for click analytics.
  Waiting for every replica would trade real throughput for a durability guarantee that a
  dropped click does not warrant. This is a deliberate availability-over-accuracy choice,
  consistent with the ring buffer dropping events rather than blocking a redirect.
- **Compression is off, and the brief asked for lz4.** kafkajs ships only None and GZIP
  natively; Snappy, LZ4 and ZSTD each need a codec plugin, and the lz4 one pulls a
  node-gyp native module that does not build cleanly on Alpine. On a single-node local
  broker there is no network worth compressing for. It is a constructor option, so a
  deployment with brokers across a network can turn it on.
- **One more system to run, and one more thing that can be down.** Mitigated by the
  redirect service treating the broker as entirely optional: if it is unreachable, events
  buffer, the oldest are dropped when the buffer fills, and links keep working.
- **Ordering is per-partition, not global.** Anything needing a total order across links
  would have to sort by `occurred_at` after the fact. Nothing does.
