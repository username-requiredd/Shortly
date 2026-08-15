# 0012. Trace context is captured at emit, not at produce

- **Status:** accepted
- **Date:** 2026-08-15
- **Phase:** 7b

## Context

Brief §18 asks for OpenTelemetry tracing with context propagated through Kafka headers, so
that a single trace covers redirect → produce → ingest → aggregate. The obvious way to get
that is to install `@opentelemetry/instrumentation-kafkajs`, which wraps `producer.send`
and `consumer.run` and injects `traceparent` into every message automatically.

For this system that produces a trace that is technically well-formed and factually wrong.

The redirect path does not produce to Kafka during a request. Phase 4's whole design is
that it cannot: `emit()` pushes the click into an in-process ring buffer and returns
synchronously, because nothing about the analytics pipeline is allowed to appear in a
redirect's latency. A timer flushes up to five hundred events some milliseconds later.

So at the moment `producer.send` runs, the request that caused those clicks has been over
for anywhere between microseconds and 200 ms, and there is no active span. The kafkajs
instrumentation would inject the flush timer's context — which is to say, no context at
all — and the resulting traces would show a producer span with no parent, five hundred
messages deep, connected to nothing. Every click would appear to have been caused by a
timer.

The same shape appears anywhere a batch sits between a request and its I/O, which is most
places worth tracing.

## Options considered

### A — Automatic instrumentation only

Cheapest, and it does produce spans. Rejected because the spans answer the wrong question:
they describe how the pipeline moves bytes, not what caused the click. Tracing that cannot
connect a slow analytics write to the request that produced it is a more expensive version
of the metrics we already have.

### B — Trace the batch, and link each message to its origin

Create one span for the flush and attach OpenTelemetry **span links** to the contexts of
the events in it. This is the textbook answer for batching, and it is honest about the
fan-in.

Rejected for the producer side because it requires the origin context to exist at flush
time, which is exactly what is missing. Something still has to carry it there.

### C — Capture the context at emit and carry it with the buffered event (chosen)

`ClickProducer.emit` runs inside the request, so the active span is the redirect's. It
snapshots the W3C headers there, stores them alongside the event in the ring buffer, and
writes them onto that event's own Kafka message when the batch is eventually sent.

The capture is injected as a callback (`captureHeaders`) rather than imported, so
`@shortly/events` keeps no OpenTelemetry dependency and the redirect service passes
`currentTraceHeaders` in.

## Decision

Context is captured at emit (C), per event, and carried on that event's message headers —
under `shortly-origin-traceparent`, not `traceparent`.

**That header name is not stylistic, and it was not the first attempt.** The kafkajs
instrumentation injects into the message's own headers object at send time and overwrites
whatever is under `traceparent`. The first end-to-end run of this phase produced traces
where `click.ingest` was a child of `send clicks.raw` — the flush timer — with the redirect
nowhere in the trace: exactly the failure this ADR was written to prevent, reintroduced by
the automatic instrumentation from the other direction. There is no configuration to
suppress that injection, and suppressing it would also discard the broker-level spans,
which are worth keeping.

There are genuinely two contexts on every message: who sent it, and what caused it. They
now travel under two keys, both holding a W3C `traceparent` value. Consumers prefer the
origin key and fall back to the standard one, so a message from a producer that knows
nothing of this convention still joins whatever trace it does carry.

Downstream:

- **Ingest** starts one `click.ingest` span per message, parented to the context extracted
  from that message's headers rather than to the batch. The batch is an artefact of how
  Kafka delivers; the causal parent is the request.
- **Ingest forwards the original headers** onto `clicks.enriched` rather than its own
  context. The aggregator's parent is therefore the redirect too, not the ingest span.
  Otherwise the shape of a trace would depend on how many hops the pipeline happens to
  have rather than on what caused what.
- **The aggregator** starts a `click.aggregate` span the same way, and ends it immediately:
  folding an event into the in-memory window _is_ the whole of the work. The upsert that
  eventually carries it is a separate `rollup.flush` span with no parent, because a flush
  covers events from hundreds of unrelated requests and parenting it to one of them would
  be a lie about causality.

Sampling is `ParentBased(TraceIdRatioBased(0.05))` on the redirect. Parent-based is the
part that matters: a decision made once at the edge is honoured by every hop, so a sampled
redirect is followed all the way through and an unsampled one costs a non-recording span
object at each stage. A per-service ratio would produce traces that stop at whichever
service rolled the dice differently.

## Consequences

- A trace genuinely spans four services and two Kafka hops, and the gap between the
  redirect span ending and `click.ingest` starting is visible — that gap is the buffer
  latency, and it is a number Phase 4 could only infer.
- The ring buffer holds a small headers object per event as well as the event. At the
  50,000-event capacity that is real memory, and it is why the capture returns `undefined`
  rather than an empty object when nothing is tracing: with tracing off the buffer is
  exactly what it was before.
- Messages carry a `traceparent` header, ~60 bytes on a payload of a few hundred. At the
  measured ingest rates this is not material, but it is not free either.
- The DLQ loses the connection. A poison message is republished as a new payload with no
  headers, so a dead-lettered click cannot be traced back to its redirect. Replaying it
  through `pnpm dlq:replay` starts a fresh trace. Fixable by copying headers through the
  DLQ path; not done, because the payload is by definition one we could not parse.
- `@opentelemetry/instrumentation-fastify` is **not** used: it is deprecated in favour of
  `@fastify/otel`, and the redirect handler sets `http.route` and the cache-source
  attribute on the active HTTP span itself, which is the only thing it was wanted for.
