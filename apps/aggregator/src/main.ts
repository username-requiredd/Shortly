// First import, and it has to stay first — see packages/observability/src/bootstrap.ts.
import { tracing } from '@shortly/observability/bootstrap';
import { createServer } from 'node:http';
import { TOPICS, enrichedClickEventSchema } from '@shortly/events';
import {
  ConsumerLagPoller,
  SpanKind,
  context,
  contextFromHeaders,
  createAggregatorMetrics,
  createConsumerLagGauge,
  createRegistry,
  serveMetrics,
  trace,
} from '@shortly/observability';
import Redis from 'ioredis';
import { Kafka, logLevel } from 'kafkajs';
import { Pool } from 'pg';
import { parseEnv } from './config';
import { describeRetention, pruneOnce } from './retention';
import { RollupWriter } from './rollup-writer';
import { UniqueVisitors } from './uniques';
import { TumblingWindow } from './window';

/** Read by the analytics API to report data_freshness_seconds. */
const LAST_FLUSH_KEY = 'agg:last-flush';

async function bootstrap(): Promise<void> {
  const env = parseEnv(process.env);
  const log = (message: string): void => {
    process.stdout.write(`${message}\n`);
  };
  const warn = (message: string): void => {
    process.stderr.write(`${message}\n`);
  };

  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: env.AGGREGATOR_DB_POOL_SIZE,
    connectionTimeoutMillis: 5_000,
  });

  const redis =
    env.REDIS_URL === undefined
      ? null
      : new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: true });

  if (redis !== null) {
    redis.on('error', (error: Error) => warn(`redis error: ${error.message}`));
    try {
      await redis.connect();
    } catch (error) {
      warn(`redis unavailable, unique visitor counts disabled: ${describe(error)}`);
    }
  }

  const writer = new RollupWriter(pool);
  const uniques = new UniqueVisitors(redis, pool, warn);
  const window = new TumblingWindow();

  const registry = createRegistry({ service: 'aggregator' });
  const metrics = createAggregatorMetrics(registry);
  const lagGauge = createConsumerLagGauge(registry);
  const tracer = trace.getTracer('shortly-aggregator');

  const stats = {
    events: 0,
    flushes: 0,
    hourlyRows: 0,
    dailyRows: 0,
    linkDailyRows: 0,
    workspaceRows: 0,
    lastFlushMs: 0,
    lastFlushAt: null as string | null,
    snapshots: 0,
    errors: 0,
    retentionRuns: 0,
    partitionsDropped: 0,
    lastRetentionAt: null as string | null,
    windowRefreshes: 0,
    windowsRefreshed: 0,
    lastWindowRefreshMs: 0,
    lastWindowRefreshAt: null as string | null,
  };

  let refreshingWindows = false;

  // Every HLL key touched since the last snapshot, so snapshotting does not have to scan
  // Redis for keys it might care about.
  const pendingHllKeys = new Set<string>();
  let flushing = false;

  const flush = async (): Promise<void> => {
    if (flushing || window.size === 0) return;
    flushing = true;

    const startedAt = Date.now();
    const contents = window.drain();

    // A span for the flush, not a child of anything: a flush covers events from hundreds
    // of unrelated requests, so parenting it to one of them would be a lie about causality.
    // The per-event `click.aggregate` spans below are where the trace joins up.
    const span = tracer.startSpan('rollup.flush');

    try {
      // `context.with`, not just `startSpan`. Creating a span and never activating it
      // produces a span with no children: the pg instrumentation parents its statements to
      // whatever is active, and with nothing active every upsert in the flush becomes its
      // own root trace. That is what the first containerised run of this phase produced —
      // a Jaeger full of orphan `pg.query:INSERT` spans and a `rollup.flush` that said
      // nothing the flush-duration histogram did not already say.
      const result = await context.with(trace.setSpan(context.active(), span), () =>
        writer.flush(contents),
      );
      stats.events += result.events;
      stats.hourlyRows += result.hourlyRows;
      stats.dailyRows += result.dailyRows;
      stats.linkDailyRows += result.linkDailyRows;
      stats.workspaceRows += result.workspaceRows;
      stats.flushes += 1;
      stats.lastFlushMs = Date.now() - startedAt;
      stats.lastFlushAt = new Date().toISOString();

      metrics.flushDuration.observe(stats.lastFlushMs / 1_000);
      metrics.events.inc(result.events);
      metrics.rows.inc({ grain: 'hourly' }, result.hourlyRows);
      metrics.rows.inc({ grain: 'daily' }, result.dailyRows);
      metrics.rows.inc({ grain: 'link_daily' }, result.linkDailyRows);
      metrics.rows.inc({ grain: 'workspace_daily' }, result.workspaceRows);
      if (span.isRecording()) {
        span.setAttributes({
          'shortly.cells': contents.cells.length,
          'shortly.events': result.events,
        });
      }

      await uniques.record(contents.uniques);
      for (const key of contents.uniques.keys()) pendingHllKeys.add(key);

      // Freshness is published rather than inferred: the analytics API reports
      // data_freshness_seconds from this, so a stalled aggregator is visible in the API
      // response instead of silently serving stale numbers as if they were current.
      await redis?.set(LAST_FLUSH_KEY, stats.lastFlushAt).catch(() => undefined);
    } catch (error) {
      stats.errors += 1;
      metrics.errors.inc();
      span.recordException(error as Error);
      // The window is already drained, so this batch is lost rather than retried. Losing
      // an aggregate is recoverable — click_events is the source of truth and the rollups
      // can be rebuilt from it — whereas blocking the consumer on a database problem
      // would back the whole pipeline up.
      warn(`rollup flush failed, ${contents.events} event(s) not aggregated: ${describe(error)}`);
    } finally {
      span.end();
      flushing = false;
    }
  };

  const kafka = new Kafka({
    clientId: 'shortly-aggregator',
    brokers: env.KAFKA_BROKERS.split(',').map((broker) => broker.trim()),
    logLevel: logLevel.ERROR,
    retry: { retries: 10, initialRetryTime: 300 },
  });

  const consumer = kafka.consumer({
    groupId: env.AGGREGATOR_GROUP_ID,
    sessionTimeout: 45_000,
    heartbeatInterval: 5_000,
  });

  await consumer.connect();
  await consumer.subscribe({ topic: TOPICS.enriched, fromBeginning: true });

  await consumer.run({
    eachBatchAutoResolve: true,
    // The payload is kept whole rather than destructured: `heartbeat` is a method that
    // relies on its receiver, and pulling it out of the object is exactly the unbound-method
    // hazard the lint rule exists for.
    eachBatch: async (payload) => {
      for (const message of payload.batch.messages) {
        try {
          const parsed = enrichedClickEventSchema.safeParse(
            JSON.parse(message.value?.toString('utf8') ?? ''),
          );
          if (parsed.success) {
            // The last hop of the click's trace. It closes immediately: folding an event
            // into the window is the whole of the work, and the upsert it eventually
            // contributes to belongs to a flush that covers hundreds of other events.
            const span = tracer.startSpan(
              'click.aggregate',
              { kind: SpanKind.CONSUMER },
              contextFromHeaders(message.headers),
            );
            window.add(parsed.data);
            if (span.isRecording()) {
              span.setAttribute('shortly.link_id', parsed.data.linkId);
            }
            span.end();
          }
          // Malformed enriched events are dropped rather than dead-lettered: the ingest
          // service already validated them and click_events holds the durable copy, so
          // anything unreadable here is a bug to fix, not data to recover.
        } catch {
          stats.errors += 1;
          metrics.errors.inc();
        }
      }

      metrics.windowCells.set(window.size);

      if (window.size >= env.AGGREGATOR_MAX_CELLS) {
        await flush();
      }

      await payload.heartbeat();
    },
  });

  const flushTimer = setInterval(() => {
    void flush();
  }, env.AGGREGATOR_FLUSH_INTERVAL_MS);
  flushTimer.unref();

  const snapshotTimer = setInterval(() => {
    void (async () => {
      const keys = [...pendingHllKeys];
      pendingHllKeys.clear();
      const written = await uniques.snapshot(keys);
      if (written > 0) stats.snapshots += written;
    })();
  }, env.AGGREGATOR_SNAPSHOT_INTERVAL_MS);
  snapshotTimer.unref();

  /**
   * Recompute the materialised /me/stats windows.
   *
   * Runs on its own timer rather than at the end of a flush: a flush happens every two
   * seconds and this is far too expensive for that cadence, and tying them together would
   * make the aggregator's write latency depend on the size of the 90-day window.
   *
   * A failure here is not fatal and is not retried immediately. The API checks that a
   * snapshot covers the window it is being used for and falls back to the live query when it
   * does not, so a refresh that fails degrades /me/stats to slow rather than to wrong.
   */
  const refreshWindows = async (): Promise<void> => {
    if (refreshingWindows) return;
    refreshingWindows = true;

    const startedAt = Date.now();
    try {
      const result = await pool.query<{ refresh_workspace_windows: number }>(
        'SELECT refresh_workspace_windows()',
      );
      stats.windowRefreshes += 1;
      stats.lastWindowRefreshMs = Date.now() - startedAt;
      stats.lastWindowRefreshAt = new Date().toISOString();
      stats.windowsRefreshed = result.rows[0]?.refresh_workspace_windows ?? 0;
      metrics.windowRefresh.observe(stats.lastWindowRefreshMs / 1_000);
    } catch (error) {
      stats.errors += 1;
      metrics.errors.inc();
      warn(`workspace window refresh failed: ${describe(error)}`);
    } finally {
      refreshingWindows = false;
    }
  };

  const runRetention = async (): Promise<void> => {
    if (!env.RETENTION_ENABLED) return;

    try {
      const result = await pruneOnce(pool, {
        rawDays: env.RETENTION_RAW_DAYS,
        hourlyMonths: env.RETENTION_HOURLY_MONTHS,
      });

      if (result.ran) {
        stats.retentionRuns += 1;
        stats.partitionsDropped += result.droppedPartitions.length;
        stats.lastRetentionAt = new Date().toISOString();
      }
      log(describeRetention(result));
    } catch (error) {
      // Retention failing is an operational problem, not a correctness one — the data is
      // still there and the next pass will try again. It must not take the aggregator down
      // with it, because the pipeline is what the service is actually for.
      stats.errors += 1;
      metrics.errors.inc();
      warn(`retention pass failed: ${describe(error)}`);
    }
  };

  // Once at startup so the snapshot exists before the first request, then on the interval.
  // Without the eager pass /me/stats serves the slow path for the first thirty seconds after
  // every deploy, which is exactly when someone is most likely to be looking at it.
  void refreshWindows();
  const windowTimer = setInterval(() => {
    void refreshWindows();
  }, env.AGGREGATOR_WINDOW_REFRESH_INTERVAL_MS);
  windowTimer.unref();

  // Once at startup, then on the interval. Starting up is when a long-stopped deployment
  // has the most to prune, and waiting six hours to discover the job is broken is worse
  // than finding out now.
  void runRetention();
  const retentionTimer = setInterval(() => {
    void runRetention();
  }, env.RETENTION_INTERVAL_MS);
  retentionTimer.unref();

  // Freshness is derived at scrape time rather than published on the flush path: the
  // number that matters is how stale the data is *now*, and a gauge written only on a
  // successful flush stops moving at exactly the moment it becomes interesting.
  const refreshBridged = (): void => {
    metrics.windowCells.set(window.size);
    metrics.freshness.set(
      stats.lastFlushAt === null
        ? process.uptime()
        : (Date.now() - Date.parse(stats.lastFlushAt)) / 1_000,
    );
  };

  const admin = kafka.admin();
  await admin.connect();
  const lag = new ConsumerLagPoller({
    admin,
    groupId: env.AGGREGATOR_GROUP_ID,
    topic: TOPICS.enriched,
    gauge: lagGauge,
    onError: warn,
  });
  lag.start();

  const health = createServer((request, response) => {
    if (request.url === '/metrics') {
      void serveMetrics(registry, request, response, refreshBridged);
      return;
    }

    if (request.url === '/health/live') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ status: 'alive', uptimeSeconds: Math.round(process.uptime()) }),
      );
      return;
    }

    if (request.url === '/internal/aggregator-stats') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ ...stats, buffered: window.size, pendingEvents: window.events }),
      );
      return;
    }

    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  health.listen(env.AGGREGATOR_PORT, '0.0.0.0');

  log(
    `aggregator consuming ${TOPICS.enriched} as ${env.AGGREGATOR_GROUP_ID}, ` +
      `flushing every ${env.AGGREGATOR_FLUSH_INTERVAL_MS}ms`,
  );

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;

    void (async () => {
      log(`\n${signal} received, flushing the open window`);
      try {
        lag.stop();
        await consumer.disconnect();
        // Anything accumulated but not yet written would be lost otherwise.
        await flush();
        await uniques.snapshot([...pendingHllKeys]);
        await admin.disconnect();
        health.close();
        await pool.end();
        redis?.disconnect();
        await tracing?.shutdown();
      } catch (error) {
        warn(`shutdown error: ${describe(error)}`);
      } finally {
        process.exit(0);
      }
    })();
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

void bootstrap().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
