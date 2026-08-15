import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { context, propagation, trace } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { activeTraceId, contextFromHeaders, currentTraceHeaders } from './propagation';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_ID = '00f067aa0ba902b7';

function withFakeSpanContext<T>(fn: () => T): T {
  const active = trace.setSpanContext(context.active(), {
    traceId: TRACE_ID,
    spanId: SPAN_ID,
    traceFlags: 1,
    isRemote: false,
  });
  return context.with(active, fn);
}

describe('kafka trace propagation', () => {
  beforeAll(() => {
    // startTracing() does both of these via provider.register(). Tests set them directly so
    // the carrier logic is exercised without standing up an exporter.
    //
    // The context manager is not optional scaffolding: without one, api's default is a
    // NoopContextManager whose `with()` runs the callback but leaves `active()` at the root
    // context. Every `currentTraceHeaders()` would return undefined and every assertion here
    // would pass vacuously while the production code did nothing.
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  });

  it('returns no headers when nothing is tracing', () => {
    expect(currentTraceHeaders()).toBeUndefined();
  });

  it('captures the active context under its own header key', () => {
    // Not plain `traceparent`. The kafkajs instrumentation overwrites that key at send
    // time with the *flush timer's* context, and the first end-to-end run of Phase 7b
    // produced exactly that: click.ingest parented to "send clicks.raw", redirect absent.
    const headers = withFakeSpanContext(() => currentTraceHeaders());

    expect(headers).toBeDefined();
    expect(headers?.['shortly-origin-traceparent']).toBe(`00-${TRACE_ID}-${SPAN_ID}-01`);
    expect(headers?.traceparent).toBeUndefined();
  });

  it('round-trips through headers, which is what joins a redirect to its click event', () => {
    const headers = withFakeSpanContext(() => currentTraceHeaders());

    // Round-tripped through the same pair of functions the pipeline uses, so a change to
    // the header convention on one side cannot pass while the other side is stale.
    const extracted = contextFromHeaders(headers);
    const spanContext = trace.getSpanContext(extracted);

    expect(spanContext?.traceId).toBe(TRACE_ID);
    expect(spanContext?.spanId).toBe(SPAN_ID);
    // The far side of a Kafka hop is remote by definition; getting this wrong makes the
    // sampler treat an inherited decision as a local one.
    expect(spanContext?.isRemote).toBe(true);
  });

  it('reads headers that arrived as Buffers', () => {
    // kafkajs hands consumers Buffers, not strings. A getter that only understands strings
    // silently extracts nothing and every consumed span becomes its own root trace.
    const extracted = contextFromHeaders({
      'shortly-origin-traceparent': Buffer.from(`00-${TRACE_ID}-${SPAN_ID}-01`, 'utf8'),
    });

    expect(trace.getSpanContext(extracted)?.traceId).toBe(TRACE_ID);
  });

  it('prefers the origin context over the producer context on the same message', () => {
    // Both are present on every real message: `traceparent` is written by the kafkajs
    // instrumentation and describes the flush, and the origin header describes the request.
    // Picking the wrong one is the difference between "this click came from that redirect"
    // and "this click came from a timer".
    const producerTraceId = 'ffffffffffffffffffffffffffffffff';
    const extracted = contextFromHeaders({
      traceparent: `00-${producerTraceId}-1111111111111111-01`,
      'shortly-origin-traceparent': `00-${TRACE_ID}-${SPAN_ID}-01`,
    });

    expect(trace.getSpanContext(extracted)?.traceId).toBe(TRACE_ID);
  });

  it('falls back to a standard traceparent when no origin context is present', () => {
    const extracted = contextFromHeaders({ traceparent: `00-${TRACE_ID}-${SPAN_ID}-01` });

    expect(trace.getSpanContext(extracted)?.traceId).toBe(TRACE_ID);
  });

  it('falls back to the active context when a message carries no headers', () => {
    expect(() => contextFromHeaders(undefined)).not.toThrow();
    expect(trace.getSpanContext(contextFromHeaders(undefined))).toBeUndefined();
  });

  it('exposes a trace id only when one is real', () => {
    expect(activeTraceId()).toBeUndefined();
    expect(withFakeSpanContext(() => activeTraceId())).toBe(TRACE_ID);
  });
});
