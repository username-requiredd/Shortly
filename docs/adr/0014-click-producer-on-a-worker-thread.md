# 0014. The click producer encodes and sends on a worker thread

- **Status:** accepted
- **Date:** 2026-08-19
- **Phase:** 7d follow-up

## Context

`apps/redirect/src/server.ts` says of the click emit call:

> Fire and forget, synchronously, immediately before the response. No await, so a slow or
> unreachable broker cannot appear in this request's latency.

Phase 4 built exactly that, and [ADR 0007](0007-kafka-over-rabbitmq.md) rests on it: `emit()`
pushes into a ring buffer and returns, a timer flushes batches later, and the chaos sweep
confirms that killing the broker mid-run does not move the redirect p99.

The claim is true about the broker and false about the CPU. The flush timer runs **on the
same event loop as the request handler**, so whatever `producer.send` does before it reaches
a socket is time no redirect can be answered in. That went unnoticed because it is invisible
in every metric the service exports: the request that waits is not slow, it simply has not
started yet, and `shortly_redirect_duration_seconds` only begins once the handler runs.

Measured (`pnpm bench:click-flush`, in-container per D12), per flush:

| Batch | `map` + `JSON.stringify` | Loop blocked p99 | Loop blocked max |
| ----: | -----------------------: | ---------------: | ---------------: |
|    16 |                  0.03 ms |          2.28 ms |          8.52 ms |
|   160 |                  0.14 ms |          4.41 ms |         20.03 ms |
|  1600 |                  1.06 ms |         18.92 ms |         63.26 ms |

Two things follow. Our own serialisation is not the cost — 0.14 ms of a 4.41 ms block at the
batch size the service actually flushes. And there is a **fixed cost of ~2.3 ms per `send`**,
so the obvious tuning knobs cancel out: smaller batches block less per flush but flush more
often, larger batches flush less often but block longer. At 800 rps the shipped 200 ms
interval flushes ~160 events five times a second, which is ~2.2% of wall clock during which
no redirect can be served. That is precisely where a p99 lands, and it matches the ~3× the
click pipeline was measured costing the redirect tail in `docs/BENCHMARKS.md`.

## Options considered

### A — Retune `CLICK_FLUSH_INTERVAL_MS` and `CLICK_BATCH_SIZE`

Free, and it was the first thing tried. The fixed per-send cost makes it a wash: 20 ms /
50 events trades a 4.41 ms block five times a second for a 2.28 ms block fifty times a
second, which is *more* total blocking. A sweep intended to find the sweet spot was thrown
away when its control run drifted 10×; the knob remains untested and is unlikely to be worth
testing.

### B — Accept it and amend the claim

Defensible: the effect is ~13 ms of p99 at 800 rps on a 15 W laptop, and the service meets
its §2 budget at 500 rps without any change. Rejected because the claim in `server.ts` is
load-bearing — it is why the pipeline was allowed on the hot path at all — and "true except
for the CPU" is the kind of half-true that produces a confident wrong diagnosis later.

### C — A different Kafka client

`node-rdkafka` and `@confluentinc/kafka-javascript` do their encoding in C++ off the JS
thread. Rejected: both need a node-gyp native module, and this project has already paid for
that once — brief §7's lz4 compression is unimplemented for exactly this reason (it does not
build cleanly on Alpine). Swapping the client would also invalidate every Phase 4 and 5
throughput measurement.

### D — Bundle many events into one Kafka message

Collapses per-message overhead into a single record. Rejected because it breaks the event
contract: `key = link_id` is what puts a link's events on one partition, and per-event
`event_id` is what makes the pipeline idempotent and the DLQ granular.

### E — Encode and send on a worker thread (chosen)

The ring buffer, the flush interval and the drop-oldest policy stay on the main thread —
those are backpressure decisions and they belong where the events are produced. Only the
encode-and-send moves.

Same measurement, same batch sizes, with the producer on a worker:

| Batch | Loop blocked p99 | Loop blocked max |
| ----: | ---------------: | ---------------: |
|    16 |          0.71 ms |          6.11 ms |
|   160 |      **0.82 ms** |      **1.34 ms** |
|  1600 |          1.81 ms |          3.65 ms |

At the operating point the worst-case block falls from 20.03 ms to 1.34 ms. What remains is
the structured clone of the batch, which is unavoidable and small.

## Decision

`ClickProducer` sends through a `ClickBatchSink`. `WorkerSink` — the default, selected by
`CLICK_PRODUCER_MODE=worker` — spawns `click-producer-worker.js`, which owns the kafkajs
producer. `DirectSink` keeps the old in-process behaviour under `CLICK_PRODUCER_MODE=inline`.

The mode is configurable rather than hard-swapped for two reasons: it is the "before" half
of the measurement, runnable against the same image, and it is the fallback if a worker
misbehaves in a way a redirect should not have to care about.

Details that carry the guarantees Phase 4 established:

- **A send resolves only when the worker acknowledges that batch.** `drainAndStop` therefore
  still means what it meant: buffer drained, every batch acknowledged, and only then the
  thread told to disconnect and terminate. Terminating a thread mid-send is how "zero loss
  on clean shutdown" would quietly stop being true.
- **A dead worker rejects everything in flight** rather than leaving promises unsettled. An
  unsettled promise would leave `flushing` true forever and no later flush would ever run —
  a permanent silent stall, which is worse than the dropped batch it replaces.
- **The worker is respawned on the next flush**, with a cooldown floor, so a worker that
  crashes on every batch cannot become a spawn loop competing for the CPU it was moved off
  the request path to protect.
- **A broker that is unreachable at startup is not fatal**, exactly as before: sends fail,
  the buffer fills, the oldest events are discarded, and links keep working.

## Consequences

- One more thread per redirect process, and one more thing that can die independently. The
  failure is contained — worst case is dropped click events, never a failed redirect — but
  it is a new failure mode and it is why `WorkerSink` reports through `onError`.
- **Every event is structured-cloned** on its way to the worker. Measured at 0.82 ms p99 for
  a 160-event batch, against the 4.41 ms it replaces, but it is not free and it scales with
  batch size.
- The in-process path stays in the codebase and stays tested. Two implementations of one
  interface is exactly what this project's "no speculative abstraction" rule exists to
  prevent — the justification here is that both are real, one ships and the other is the
  control in a published measurement.
- **The end-to-end before/after was not cleanly measured, and this is the honest gap.** The
  microbenchmark above is a controlled measurement of the mechanism, and a warm isolated run
  in worker mode measures a p99 of 5.21 ms at 800 rps where inline measured 18–28 ms earlier
  the same day. But three attempts at an interleaved end-to-end A/B failed to produce a
  readable comparison: this box degrades run over run at 800 rps with an unconsumed topic,
  and draining between runs substitutes 50,000 Postgres inserts for the broker backlog. See
  `docs/BENCHMARKS.md`.
- `nodejs_eventloop_lag_*` would be the natural metric for this and is useless here — it
  reads ~11 ms on a completely idle service, because prom-client samples on a 10 ms timer.
  The blocking probe in `bench/click-flush.mjs` exists because of that.
