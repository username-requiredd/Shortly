import { context, propagation, trace } from '@opentelemetry/api';
import type { Context, Span } from '@opentelemetry/api';

/**
 * Trace context carried on a Kafka message.
 *
 * Kafka headers are `Buffer | string | (Buffer | string)[] | undefined` in kafkajs, which
 * is wider than anything we ever write. This is the narrow shape we produce, kept separate
 * from what we are willing to read.
 */
export type TraceHeaders = Record<string, string>;

/**
 * Header prefix for the *origin* context — the request that caused the message, as opposed
 * to the process that happened to send it.
 *
 * Two contexts are legitimately in play on every click message and they are not the same
 * one. `traceparent` belongs to whoever called `producer.send`, and
 * `@opentelemetry/instrumentation-kafkajs` writes it there unconditionally: it injects into
 * the message's own headers object at send time, overwriting anything already under that
 * key. There is no configuration to stop it, and stopping it would also throw away the
 * broker-level spans, which are worth having.
 *
 * That was not a guess. The first end-to-end run of this phase produced traces where
 * `click.ingest` was a child of `send clicks.raw` — the flush timer — with the redirect
 * nowhere in the trace, which is precisely the failure ADR 0012 was written to avoid and
 * which the automatic instrumentation reintroduced from the other direction.
 *
 * So the origin context travels under its own key and the standard one is left to the
 * instrumentation. Both are W3C `traceparent` values; only the header name differs.
 */
const ORIGIN_PREFIX = 'shortly-origin-';

const TEXT_MAP_SETTER = {
  set(carrier: TraceHeaders, key: string, value: string): void {
    carrier[key] = value;
  },
};

const TEXT_MAP_GETTER = {
  keys(carrier: Record<string, unknown>): string[] {
    return Object.keys(carrier);
  },
  get(carrier: Record<string, unknown>, key: string): string | undefined {
    const value = carrier[key];
    if (typeof value === 'string') return value;
    if (Buffer.isBuffer(value)) return value.toString('utf8');
    return undefined;
  },
};

/**
 * Snapshot the active trace context as W3C headers.
 *
 * Why this is called at emit time rather than at send time, which is the whole point of
 * the function: the redirect service does not produce to Kafka during a request. It pushes
 * the click into an in-process ring buffer and returns, and a timer flushes a batch of up
 * to five hundred events some milliseconds later. The kafkajs instrumentation will happily
 * create a producer span for that flush — parented to the *flusher*, which has no trace
 * context at all, because the request that caused the click ended long before.
 *
 * So the context is captured synchronously inside the request, travels with the buffered
 * event, and is written onto that event's own message headers when the batch goes out.
 * That is what makes redirect -> ingest -> aggregate one trace rather than three
 * disconnected ones that happen to be about the same click.
 */
export function currentTraceHeaders(): TraceHeaders | undefined {
  const active = context.active();
  if (trace.getSpanContext(active) === undefined) return undefined;

  const carrier: TraceHeaders = {};
  propagation.inject(active, carrier, TEXT_MAP_SETTER);

  const keys = Object.keys(carrier);
  if (keys.length === 0) return undefined;

  const prefixed: TraceHeaders = {};
  for (const key of keys) prefixed[`${ORIGIN_PREFIX}${key}`] = carrier[key] as string;
  return prefixed;
}

/**
 * The other end: rebuild the producing request's context from a consumed message.
 *
 * Prefers the origin headers. Falls back to the standard ones when a message carries no
 * origin context at all — a message produced by something that does not know about this
 * convention still joins whatever trace it does carry, which is better than starting a
 * root span and pretending it had no cause.
 */
export function contextFromHeaders(headers: Record<string, unknown> | undefined): Context {
  if (headers === undefined) return context.active();

  const origin: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.startsWith(ORIGIN_PREFIX)) origin[key.slice(ORIGIN_PREFIX.length)] = value;
  }

  return propagation.extract(
    context.active(),
    Object.keys(origin).length > 0 ? origin : headers,
    TEXT_MAP_GETTER,
  );
}

/** `undefined` when nothing is recording, so log lines only carry a real id or no field. */
export function activeTraceId(): string | undefined {
  const spanContext = trace.getSpanContext(context.active());
  return spanContext === undefined || spanContext.traceId === '00000000000000000000000000000000'
    ? undefined
    : spanContext.traceId;
}

/** Runs `fn` with `span` active, ending it either way. Sync only — the callers here are sync. */
export function withSpan<T>(span: Span, fn: () => T): T {
  try {
    return context.with(trace.setSpan(context.active(), span), fn);
  } finally {
    span.end();
  }
}
