// First import, and it has to stay first — see packages/observability/src/bootstrap.ts.
import { tracing } from '@shortly/observability/bootstrap';
import { createServer } from 'node:http';
import {
  ConsumerLagPoller,
  createConsumerLagGauge,
  createIngestMetrics,
  createRegistry,
  serveMetrics,
} from '@shortly/observability';
import { TOPICS } from '@shortly/events';
import Redis from 'ioredis';
import { Kafka, logLevel } from 'kafkajs';
import { Pool } from 'pg';
import { ClickWriter } from './click-writer';
import { parseEnv } from './config';
import { IngestConsumer } from './consumer';
import { Deduplicator } from './deduplicator';
import { GeoResolver } from './enrich/geo';
import { IpHasher } from './enrich/ip-hash';
import { Enricher } from './enricher';
import { ensureTopics } from './topics';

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
    max: env.INGEST_DB_POOL_SIZE,
    connectionTimeoutMillis: 5_000,
  });

  const writer = new ClickWriter(pool, env.INGEST_BATCH_SIZE);
  const created = await writer.ensurePartitions(2);
  log(`click_events partitions ready: ${created.join(', ')}`);

  const geo = await GeoResolver.load(env.GEOIP_DB_PATH, warn);
  log(`geo enrichment ${geo.enabled ? 'enabled' : 'disabled'}`);

  const enricher = new Enricher(geo, new IpHasher(env.IP_HASH_SECRET));

  const redis =
    env.REDIS_URL === undefined
      ? null
      : new Redis(env.REDIS_URL, { maxRetriesPerRequest: 2, lazyConnect: true });

  if (redis !== null) {
    redis.on('error', (error: Error) => warn(`redis error: ${error.message}`));
    try {
      await redis.connect();
    } catch (error) {
      warn(`redis unavailable, dedupe falls through to the database: ${describe(error)}`);
    }
  }

  const deduplicator = new Deduplicator(redis, 3_600, warn);

  const kafka = new Kafka({
    clientId: 'shortly-ingest',
    brokers: env.KAFKA_BROKERS.split(',').map((broker) => broker.trim()),
    logLevel: logLevel.ERROR,
    retry: { retries: 10, initialRetryTime: 300 },
  });

  const admin = kafka.admin();
  await admin.connect();
  await ensureTopics(admin, log);

  const producer = kafka.producer({ allowAutoTopicCreation: false });
  await producer.connect();

  const consumer = kafka.consumer({
    groupId: env.INGEST_GROUP_ID,
    // Long enough that a slow database batch does not look like a dead consumer and
    // trigger a rebalance, which would reprocess the batch on another instance.
    sessionTimeout: 45_000,
    heartbeatInterval: 5_000,
    maxBytesPerPartition: 1_048_576,
  });
  await consumer.connect();

  const registry = createRegistry({ service: 'ingest' });
  const metrics = createIngestMetrics(registry);
  const lagGauge = createConsumerLagGauge(registry);

  const ingest = new IngestConsumer({
    consumer,
    producer,
    writer,
    enricher,
    deduplicator,
    metrics,
    onError: warn,
  });
  await ingest.start();

  // Outstanding since Phase 4, where it was listed and deferred for want of anywhere to
  // put the number. It is also what 7c's ingest HPA scales on.
  const lag = new ConsumerLagPoller({
    admin,
    groupId: env.INGEST_GROUP_ID,
    topic: TOPICS.raw,
    gauge: lagGauge,
    intervalMs: env.INGEST_LAG_POLL_INTERVAL_MS,
    onError: warn,
  });
  lag.start();

  log(`ingest consuming as group ${env.INGEST_GROUP_ID}`);

  // A tiny health and stats endpoint. Not Fastify: this service has no request path
  // worth a framework, and the fewer things in it the better.
  const health = createServer((request, response) => {
    if (request.url === '/metrics') {
      void serveMetrics(registry, request, response);
      return;
    }

    if (request.url === '/health/live') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ status: 'alive', uptimeSeconds: Math.round(process.uptime()) }),
      );
      return;
    }

    if (request.url === '/internal/ingest-stats') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ...ingest.stats, geoEnabled: geo.enabled }));
      return;
    }

    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'not_found' }));
  });
  health.listen(env.INGEST_PORT, '0.0.0.0');

  // Partitions are created ahead of time rather than on demand. A missing partition makes
  // every INSERT fail outright, and midnight on the first of the month is the worst
  // possible moment to discover the gap.
  const partitionTimer = setInterval(
    () => {
      void writer.ensurePartitions(2).catch((error: unknown) => {
        warn(`partition maintenance failed: ${describe(error)}`);
      });
    },
    6 * 60 * 60 * 1_000,
  );
  partitionTimer.unref();

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;

    void (async () => {
      log(`\n${signal} received, stopping consumer`);
      try {
        // Before the admin client it polls through.
        lag.stop();
        // Disconnecting the consumer waits for the in-flight batch handler to return, so
        // whatever is mid-write finishes and commits before the process exits.
        await consumer.disconnect();
        await producer.disconnect();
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
