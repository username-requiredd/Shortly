import { Counter, Gauge, Histogram } from 'prom-client';
import type { Registry } from 'prom-client';
import {
  API_BUCKETS,
  BATCH_BUCKETS,
  EVENT_AGE_BUCKETS,
  REDIRECT_BUCKETS,
  buckets,
} from './buckets';
import { METRIC_PREFIX } from './registry';

/** Which layer answered a resolve. Closed set — this is a metric label, not a log field. */
export type RedirectSource = 'l1' | 'l2' | 'l2_stale' | 'bloom' | 'db' | 'none';

/** What the request turned into. Closed set, for the same reason. */
export type RedirectOutcome =
  'redirect' | 'not_found' | 'gone' | 'password_required' | 'rate_limited' | 'error';

export interface HotPathMetrics {
  duration: Histogram<'outcome' | 'source'>;
  cacheEvents: Counter<'layer' | 'result'>;
  cacheHitRatio: Gauge<string>;
  redisErrors: Counter<string>;
  bloomActive: Gauge<string>;
  clickBuffer: Gauge<string>;
  clicksProduced: Counter<string>;
  clicksDropped: Counter<string>;
  clickFlushFailures: Counter<string>;
  rateLimited: Counter<'scope'>;
  logSuppressed: Counter<string>;
}

/**
 * The redirect service's metrics.
 *
 * Label cardinality is the thing to watch here, and it is why `short_code` appears nowhere:
 * a hundred thousand links times sixteen bucket boundaries is ten million series for one
 * histogram. Per-link numbers are what the rollups and the analytics API are for. Metrics
 * answer "is the service healthy", not "how is this link doing".
 */
export function createHotPathMetrics(registry: Registry): HotPathMetrics {
  const registers = [registry];

  return {
    duration: new Histogram({
      name: `${METRIC_PREFIX}redirect_duration_seconds`,
      help: 'Redirect handler latency, server-side, from first byte of the handler to the response.',
      labelNames: ['outcome', 'source'],
      buckets: buckets(REDIRECT_BUCKETS),
      registers,
    }),
    cacheEvents: new Counter({
      name: `${METRIC_PREFIX}cache_events_total`,
      help: 'Cache resolutions by layer and result. Bridged from LinkCache.stats.',
      labelNames: ['layer', 'result'],
      registers,
    }),
    cacheHitRatio: new Gauge({
      name: `${METRIC_PREFIX}cache_hit_ratio`,
      help: 'Share of resolves served without touching Postgres, since process start.',
      registers,
    }),
    redisErrors: new Counter({
      name: `${METRIC_PREFIX}cache_redis_errors_total`,
      help: 'Redis operations that failed and were absorbed by the fail-open policy.',
      registers,
    }),
    bloomActive: new Gauge({
      name: `${METRIC_PREFIX}cache_bloom_active`,
      help: '1 when the BF.EXISTS pre-check is armed, 0 when it has been latched off.',
      registers,
    }),
    clickBuffer: new Gauge({
      name: `${METRIC_PREFIX}click_buffer_events`,
      help: 'Click events sitting in the in-process ring buffer.',
      registers,
    }),
    clicksProduced: new Counter({
      name: `${METRIC_PREFIX}click_events_produced_total`,
      help: 'Click events acknowledged by the broker.',
      registers,
    }),
    clicksDropped: new Counter({
      name: `${METRIC_PREFIX}click_events_dropped_total`,
      help: 'Click events discarded because the ring buffer was full. Never zero silently.',
      registers,
    }),
    clickFlushFailures: new Counter({
      name: `${METRIC_PREFIX}click_flush_failures_total`,
      help: 'Producer flushes that threw. The batch involved is gone.',
      registers,
    }),
    rateLimited: new Counter({
      name: `${METRIC_PREFIX}rate_limited_total`,
      help: 'Requests rejected by a limiter, by scope.',
      labelNames: ['scope'],
      registers,
    }),
    logSuppressed: new Counter({
      name: `${METRIC_PREFIX}redirect_logs_suppressed_total`,
      help: 'Redirect log lines not written because of sampling. See SampledLogger.',
      registers,
    }),
  };
}

export interface IngestMetrics {
  batchDuration: Histogram<string>;
  batchSize: Histogram<string>;
  events: Counter<'result'>;
  dlq: Counter<'reason'>;
  eventAge: Histogram<string>;
  writeErrors: Counter<string>;
}

export function createIngestMetrics(registry: Registry): IngestMetrics {
  const registers = [registry];

  return {
    batchDuration: new Histogram({
      name: `${METRIC_PREFIX}ingest_batch_duration_seconds`,
      help: 'Wall time to validate, dedupe, enrich and durably write one Kafka batch.',
      buckets: buckets(BATCH_BUCKETS),
      registers,
    }),
    batchSize: new Histogram({
      name: `${METRIC_PREFIX}ingest_batch_messages`,
      help: 'Messages per Kafka batch. Small batches at high lag mean the fetch is the limit.',
      buckets: [1, 10, 50, 100, 250, 500, 1_000, 2_500, 5_000],
      registers,
    }),
    events: new Counter({
      name: `${METRIC_PREFIX}ingest_events_total`,
      help: 'Click events by what happened to them.',
      labelNames: ['result'],
      registers,
    }),
    dlq: new Counter({
      name: `${METRIC_PREFIX}ingest_dlq_total`,
      help: 'Messages dead-lettered, by reason.',
      labelNames: ['reason'],
      registers,
    }),
    eventAge: new Histogram({
      name: `${METRIC_PREFIX}event_age_seconds`,
      help: 'occurred_at to durable write. This is the §2 "event visible in analytics" number.',
      buckets: buckets(EVENT_AGE_BUCKETS),
      registers,
    }),
    writeErrors: new Counter({
      name: `${METRIC_PREFIX}ingest_write_errors_total`,
      help: 'Batches whose database write threw, so offsets were not committed.',
      registers,
    }),
  };
}

export interface AggregatorMetrics {
  flushDuration: Histogram<string>;
  rows: Counter<'grain'>;
  events: Counter<string>;
  windowCells: Gauge<string>;
  errors: Counter<string>;
  freshness: Gauge<string>;
  windowRefresh: Histogram<string>;
}

export function createAggregatorMetrics(registry: Registry): AggregatorMetrics {
  const registers = [registry];

  return {
    flushDuration: new Histogram({
      name: `${METRIC_PREFIX}aggregator_flush_duration_seconds`,
      help: 'Wall time to upsert one drained tumbling window into the rollup tables.',
      buckets: buckets(BATCH_BUCKETS),
      registers,
    }),
    rows: new Counter({
      name: `${METRIC_PREFIX}aggregator_rows_total`,
      help: 'Rollup rows written, by grain.',
      labelNames: ['grain'],
      registers,
    }),
    events: new Counter({
      name: `${METRIC_PREFIX}aggregator_events_total`,
      help: 'Enriched click events folded into a window.',
      registers,
    }),
    windowCells: new Gauge({
      name: `${METRIC_PREFIX}aggregator_window_cells`,
      help: 'Distinct dimension tuples held in the open window. Flushes early at the cap.',
      registers,
    }),
    errors: new Counter({
      name: `${METRIC_PREFIX}aggregator_errors_total`,
      help: 'Flush, snapshot and retention failures.',
      registers,
    }),
    freshness: new Gauge({
      name: `${METRIC_PREFIX}data_freshness_seconds`,
      help: 'Age of the last successful rollup flush. The API reports the same number per request.',
      registers,
    }),
    windowRefresh: new Histogram({
      name: `${METRIC_PREFIX}aggregator_window_refresh_duration_seconds`,
      help: 'refresh_workspace_windows(), which is what keeps /me/stats at 4 ms.',
      buckets: buckets(BATCH_BUCKETS),
      registers,
    }),
  };
}

export interface HttpMetrics {
  duration: Histogram<'method' | 'route' | 'status'>;
}

export function createHttpMetrics(registry: Registry): HttpMetrics {
  return {
    duration: new Histogram({
      name: `${METRIC_PREFIX}http_request_duration_seconds`,
      help: 'API request latency by route template. Never by URL — see the cardinality note.',
      labelNames: ['method', 'route', 'status'],
      buckets: buckets(API_BUCKETS),
      registers: [registry],
    }),
  };
}

/**
 * Consumer lag, shared by both consumers.
 *
 * Per-partition rather than a single total: an even lag across twelve partitions is a
 * consumer that is simply too slow, and lag concentrated on one partition is a hot key or
 * a stuck assignment. Those need different fixes, and a summed gauge cannot tell them apart.
 */
export function createConsumerLagGauge(registry: Registry): Gauge<'group' | 'topic' | 'partition'> {
  return new Gauge({
    name: `${METRIC_PREFIX}consumer_lag_messages`,
    help: 'High watermark minus committed offset, per consumer group, topic and partition.',
    labelNames: ['group', 'topic', 'partition'],
    registers: [registry],
  });
}
