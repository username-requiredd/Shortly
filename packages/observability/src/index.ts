export {
  API_BUCKETS,
  BATCH_BUCKETS,
  EVENT_AGE_BUCKETS,
  PROM_CLIENT_DEFAULT_BUCKETS,
  REDIRECT_BUCKETS,
  buckets,
} from './buckets';
export { CounterBridge } from './counter-bridge';
export { ConsumerLagPoller } from './consumer-lag';
export type { ConsumerLagPollerOptions, LagAdmin } from './consumer-lag';
export {
  createAggregatorMetrics,
  createConsumerLagGauge,
  createHotPathMetrics,
  createHttpMetrics,
  createIngestMetrics,
} from './metrics';
export type {
  AggregatorMetrics,
  HotPathMetrics,
  HttpMetrics,
  IngestMetrics,
  RedirectOutcome,
  RedirectSource,
} from './metrics';
export { serveMetrics } from './metrics-server';
export { activeTraceId, contextFromHeaders, currentTraceHeaders, withSpan } from './propagation';
export type { TraceHeaders } from './propagation';
export { METRIC_PREFIX, createRegistry } from './registry';
export type { RegistryOptions } from './registry';
export { SampledLogger } from './sampled-logger';
export type { SampledLoggerOptions } from './sampled-logger';
export { startTracing } from './tracing';
export type { TracingHandle, TracingOptions } from './tracing';

// Re-exported so services can create spans without adding @opentelemetry/api to their own
// manifest — the version has to match the one the SDK registered globally, and pinning it
// in one place is how that stays true.
export { SpanKind, SpanStatusCode, context, trace } from '@opentelemetry/api';
export type { Span, Tracer } from '@opentelemetry/api';
export type { Registry } from 'prom-client';
