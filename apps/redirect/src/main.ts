// First import, and it has to stay first. The OpenTelemetry instrumentations patch `pg`,
// `ioredis` and `kafkajs` as they are required, so anything that pulls those modules in
// before this line is loaded unpatched and produces no spans for the rest of the process's
// life. See packages/observability/src/bootstrap.ts.
import { tracing } from '@shortly/observability/bootstrap';
import { verify as verifyArgon2 } from '@node-rs/argon2';
import { LinkCache, LocalRateLimiter, createRedis, subscribeToInvalidations } from '@shortly/cache';
import {
  ClickProducer,
  DirectSink,
  WorkerSink,
  createRawClickEvent,
  type ClickBatchSink,
} from '@shortly/events';
import { Kafka, logLevel } from 'kafkajs';
import type { Producer } from 'kafkajs';
import {
  CounterBridge,
  SampledLogger,
  createHotPathMetrics,
  createRegistry,
  currentTraceHeaders,
} from '@shortly/observability';
import { parseEncryptionKey } from '@shortly/core';
import { parseEnv, parseTrustProxy } from './config';
import { CertStore } from './cert-store';
import { LinkRepository, createPool } from './link-repository';
import { buildServer } from './server';
import type { RedirectDeps } from './server';

async function bootstrap(): Promise<void> {
  const env = parseEnv(process.env);
  const pool = createPool(env.DATABASE_URL, env.REDIRECT_DB_POOL_SIZE);
  const links = new LinkRepository(pool);

  const registry = createRegistry({ service: 'redirect' });
  const metrics = createHotPathMetrics(registry);
  const logger = new SampledLogger({
    sampleEvery: env.REDIRECT_LOG_SAMPLE_EVERY,
    onSuppressed: () => metrics.logSuppressed.inc(),
  });

  const log = (message: string): void => {
    process.stderr.write(`${message}\n`);
  };

  // Redis is optional by construction. With no URL configured the cache still works as
  // an L1-only cache reading through to Postgres, which is exactly the degraded mode the
  // fail-open policy promises when Redis is unreachable.
  const redis =
    env.REDIS_URL === undefined ? null : createRedis({ url: env.REDIS_URL, onError: log });

  const cache = new LinkCache({
    redis,
    load: (code) => links.resolve(code),
    l1Max: env.CACHE_L1_MAX,
    l1TtlMs: env.CACHE_L1_TTL_MS,
    l2TtlSeconds: env.CACHE_L2_TTL_SECONDS,
    negativeTtlSeconds: env.CACHE_NEGATIVE_TTL_SECONDS,
    refreshAfterRatio: env.CACHE_REFRESH_AFTER_RATIO,
    onError: log,
  });

  const subscriber =
    redis === null
      ? null
      : createRedis({ url: env.REDIS_URL as string, onError: log, role: 'subscriber' });

  if (redis !== null) {
    // Re-verify the Bloom filter on every reconnect, not just at startup. Redis runs
    // without persistence here, so a restart brings it back empty; a bloomEnabled flag
    // latched at boot would let BF.EXISTS answer "definitely absent" against a filter
    // that no longer exists, 404-ing every valid link.
    redis.on('ready', () => {
      void cache.enableBloomIfReady().then((active) => {
        log(`redis ready, bloom pre-check ${active ? 'enabled' : 'disabled'}`);
      });
    });

    try {
      await redis.connect();
    } catch (error) {
      log(`redis unavailable at startup, serving from Postgres: ${describe(error)}`);
    }

    if (subscriber !== null) {
      try {
        await subscriber.connect();
        await subscribeToInvalidations(subscriber, (code) => cache.forget(code));
      } catch (error) {
        log(`invalidation subscriber unavailable: ${describe(error)}`);
      }
    }
  }

  let clicks: ClickProducer | null = null;
  /** Only set in `inline` mode; the worker owns its own producer and disconnects it. */
  let inlineProducer: Producer | null = null;

  if (env.CLICK_EVENTS_ENABLED) {
    // By default the Kafka producer lives on a worker thread, and this is the one place in
    // the service where that choice is visible.
    //
    // It is not an optimisation looking for a problem. `server.ts` promises that nothing
    // about the analytics pipeline appears in a redirect's latency, and that promise was
    // measured and found to be half true: no *broker* problem can reach a request, because
    // emit only touches a ring buffer, but kafkajs's own record-batch encoding was running
    // on this event loop and holding it for 4.41 ms at p99 and up to 20 ms per flush. Five
    // flushes a second at 800 rps is ~2.2% of wall clock during which no redirect can be
    // answered, which is precisely where a p99 lands — the click pipeline was worth ~3x on
    // the redirect tail. On a worker the same batch costs this thread 0.82 ms at p99.
    // See docs/BENCHMARKS.md and bench/click-flush.mjs.
    const brokers = env.KAFKA_BROKERS.split(',').map((broker) => broker.trim());

    let sink: ClickBatchSink;

    if (env.CLICK_PRODUCER_MODE === 'inline') {
      // The pre-Phase-7d path, kept so the before/after can be measured against one image.
      const kafka = new Kafka({
        clientId: 'shortly-redirect',
        brokers,
        logLevel: logLevel.ERROR,
        retry: { retries: 5 },
      });
      inlineProducer = kafka.producer({ allowAutoTopicCreation: false });
      sink = new DirectSink(inlineProducer);

      try {
        await inlineProducer.connect();
        log(`kafka producer connected to ${env.KAFKA_BROKERS} (inline mode)`);
      } catch (error) {
        log(`kafka unavailable at startup, click events will buffer: ${describe(error)}`);
      }
    } else {
      const worker = new WorkerSink({
        brokers,
        clientId: 'shortly-redirect',
        retries: 5,
        onError: log,
      });
      sink = worker;

      // Starting the worker must not stop the process from serving redirects. If the broker
      // is unreachable the buffer fills, the oldest events are discarded, and links keep
      // working — which is the correct priority for this product.
      try {
        await worker.start();
        log(`click producer worker started for ${env.KAFKA_BROKERS}`);
      } catch (error) {
        log(`click producer worker failed to start, events will buffer: ${describe(error)}`);
      }
    }

    clicks = new ClickProducer({
      sink,
      capacity: env.CLICK_BUFFER_CAPACITY,
      batchSize: env.CLICK_BATCH_SIZE,
      flushIntervalMs: env.CLICK_FLUSH_INTERVAL_MS,
      // Captured inside the request, not at flush time. This is the whole mechanism that
      // makes redirect -> ingest -> aggregate a single trace; see propagation.ts.
      captureHeaders: currentTraceHeaders,
      onError: log,
    });

    clicks.start();
  }

  // One bridge per bridged counter, each remembering the total it last published. See
  // CounterBridge for why these are counters rather than the gauges they look like.
  const cacheEvents = new CounterBridge(metrics.cacheEvents);
  const redisErrors = new CounterBridge(metrics.redisErrors);
  const clicksProduced = new CounterBridge(metrics.clicksProduced);
  const clicksDropped = new CounterBridge(metrics.clicksDropped);
  const clickFlushFailures = new CounterBridge(metrics.clickFlushFailures);

  const refreshBridged = (): void => {
    const cacheStats = cache.stats;

    cacheEvents.observe({ layer: 'l1', result: 'hit' }, cacheStats.l1Hits);
    cacheEvents.observe({ layer: 'l1', result: 'negative' }, cacheStats.l1Negatives);
    cacheEvents.observe({ layer: 'l2', result: 'hit' }, cacheStats.l2Hits);
    cacheEvents.observe({ layer: 'l2', result: 'negative' }, cacheStats.l2Negatives);
    cacheEvents.observe({ layer: 'l2', result: 'stale' }, cacheStats.l2Stale);
    cacheEvents.observe({ layer: 'bloom', result: 'reject' }, cacheStats.bloomRejects);
    cacheEvents.observe({ layer: 'db', result: 'hit' }, cacheStats.dbHits);
    cacheEvents.observe({ layer: 'db', result: 'miss' }, cacheStats.dbMisses);
    cacheEvents.observe({ layer: 'db', result: 'query' }, cacheStats.dbQueries);
    cacheEvents.observe({ layer: 'db', result: 'revalidation' }, cacheStats.revalidations);
    redisErrors.observe({}, cacheStats.redisErrors);

    metrics.cacheHitRatio.set(cache.hitRatio);
    metrics.bloomActive.set(cache.bloomActive ? 1 : 0);

    if (clicks !== null) {
      const clickStats = clicks.stats;
      metrics.clickBuffer.set(clickStats.buffered);
      clicksProduced.observe({}, clickStats.producedTotal);
      clicksDropped.observe({}, clickStats.droppedTotal);
      clickFlushFailures.observe({}, clickStats.flushFailures);
    }
  };

  // Custom domains (Phase 8b). Everything here is inert unless CUSTOM_DOMAINS_ENABLED.
  let certStore: CertStore | null = null;

  if (env.CUSTOM_DOMAINS_ENABLED) {
    if (env.CERT_ENCRYPTION_KEY === undefined) {
      // Refused rather than defaulted. Starting a TLS listener that cannot open any
      // certificate would present a broken HTTPS endpoint, which is worse than no endpoint.
      throw new Error('CUSTOM_DOMAINS_ENABLED=true requires CERT_ENCRYPTION_KEY');
    }

    certStore = new CertStore({
      pool,
      encryptionKey: parseEncryptionKey(env.CERT_ENCRYPTION_KEY),
      refreshIntervalMs: env.CERT_REFRESH_INTERVAL_MS,
      onError: log,
    });

    try {
      const loaded = await certStore.refresh();
      log(`loaded ${loaded} custom-domain certificate(s)`);
    } catch (error) {
      log(`initial certificate load failed: ${describe(error)}`);
    }

    certStore.start();
  }

  // Annotated rather than inferred. These deps used to be an inline argument to
  // buildServer, which typed the callbacks contextually; hoisting them into a binding so
  // both listeners can share one object loses that, and every arrow below silently becomes
  // (any) => ... without this.
  const deps: RedirectDeps = {
    metrics,
    registry,
    refreshBridged,
    logger,
    resolve: (code) => cache.resolveWithSource(code),
    consumeClick: (linkId, maxClicks) => cache.consumeClick(linkId, maxClicks),
    verifyPassword: async (code, password) => {
      const hash = await links.passwordHash(code);
      if (hash === null) {
        return false;
      }
      try {
        return await verifyArgon2(hash, password);
      } catch (error) {
        // A malformed stored hash must read as "wrong password", never as "correct".
        log(`password verification failed for ${code}: ${describe(error)}`);
        return false;
      }
    },
    emitClick: (context) => {
      clicks?.emit(createRawClickEvent(context));
    },
    // Mounted only when a token is configured AND the pipeline is on. With
    // CLICK_EVENTS_ENABLED=false there is no producer to hand events to, and an endpoint
    // that accepted them and dropped them on the floor would be worse than one that 404s.
    ...(env.CLICK_INGEST_TOKEN === undefined || clicks === null
      ? {}
      : {
          acceptClicks: {
            token: env.CLICK_INGEST_TOKEN,
            // Straight into the same ring buffer the in-process path writes to, so an
            // edge-served click and a locally-served one are indistinguishable by the time
            // they reach Kafka — same topic, same batching, same shutdown drain.
            emit: (event) => clicks?.emit(event),
          },
        }),
    ping: () => links.ping(),
    stats: () => ({
      cache: cache.stats,
      hitRatio: cache.hitRatio,
      bloomActive: cache.bloomActive,
      ...(clicks === null ? {} : { events: clicks.stats }),
    }),
    rateLimiter: new LocalRateLimiter(),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    redirectPolicy: {
      limit: env.REDIRECT_RATE_LIMIT,
      windowSeconds: env.REDIRECT_RATE_LIMIT_WINDOW_SECONDS,
    },
    passwordSecret: env.PASSWORD_COOKIE_SECRET,
    passwordTtlSeconds: env.PASSWORD_COOKIE_TTL_SECONDS,
    // Registered whenever Redis is reachable, not only when custom domains are on: the CA
    // fetches this over plain HTTP on the domain being certified, and the certificate does
    // not exist yet at that point, so it has to work before TLS does.
    ...(redis === null
      ? {}
      : {
          acmeChallenge: async (token: string) => {
            try {
              return await redis.get(`acme:http-01:${token}`);
            } catch (error) {
              log(`acme challenge lookup failed: ${describe(error)}`);
              return null;
            }
          },
        }),
    ...(certStore === null ? {} : { certStats: () => certStore?.summary() }),
  };

  const server = buildServer(deps);

  await server.listen({ port: env.REDIRECT_PORT, host: '0.0.0.0' });
  process.stdout.write(`redirect listening on :${env.REDIRECT_PORT} (${env.NODE_ENV})\n`);

  /**
   * A second instance, same routes, terminating TLS and choosing the certificate by SNI.
   *
   * It only starts when at least one certificate is loaded. Node needs a default secure
   * context for a connection that offers no SNI or an unknown name, and there is nothing
   * sensible to use for that until a real certificate exists — a self-signed placeholder
   * would mean the listener answers with a certificate no client will accept, which reads
   * as "TLS is broken" rather than "no domains are configured yet". Adding the first custom
   * domain therefore needs a restart; every subsequent one, and every renewal, is picked up
   * by CertStore's refresh with no restart at all.
   */
  let tlsServer: ReturnType<typeof buildServer> | null = null;

  const defaultPair = certStore?.defaultPair();

  if (certStore !== null && defaultPair !== undefined) {
    const store = certStore;
    const fallback = store.hostnames[0] as string;

    tlsServer = buildServer(deps, {
      https: {
        // Node needs a default pair for a connection that offers no SNI; SNICallback then
        // overrides it for every connection that does.
        cert: defaultPair.cert,
        key: defaultPair.key,
        SNICallback: (servername, callback) => {
          const context = store.contextFor(servername);
          if (context === undefined) {
            // Refused rather than answered with the wrong certificate. A browser shown a
            // mismatched name produces a security warning, which is a worse failure than a
            // clean handshake rejection.
            callback(new Error(`no certificate for ${servername}`));
            return;
          }
          callback(null, context);
        },
      },
    });

    await tlsServer.listen({ port: env.REDIRECT_TLS_PORT, host: '0.0.0.0' });
    process.stdout.write(
      `redirect TLS listening on :${env.REDIRECT_TLS_PORT} for ${store.size} domain(s), ` +
        `default context ${fallback}\n`,
    );
  } else if (certStore !== null) {
    process.stdout.write(
      'custom domains enabled but no certificates are issued yet; TLS listener not started\n',
    );
  }

  let shuttingDown = false;

  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;

    void (async () => {
      process.stdout.write(`\n${signal} received, draining\n`);
      try {
        // Order matters, and this order is what makes "zero loss on clean shutdown"
        // true rather than aspirational:
        //   1. stop accepting requests, so no new events are created,
        //   2. drain the buffer into Kafka and wait for the acks,
        //   3. only then tear down the connections.
        //
        // Both listeners close before the drain, not just the plain one: a redirect served
        // over TLS emits a click exactly like any other, so leaving :8443 accepting would
        // let new events arrive into a buffer that is already being drained.
        await server.close();
        await tlsServer?.close();
        certStore?.stop();

        if (clicks !== null) {
          // Drains the buffer, waits for the worker to acknowledge every batch, and only
          // then disconnects and terminates the thread. That ordering is what keeps "zero
          // loss on clean shutdown" true now that the send happens off-thread.
          const flushed = await clicks.drainAndStop();
          process.stdout.write(`drained ${flushed} buffered click event(s)\n`);
        }

        await inlineProducer?.disconnect();
        await links.close();
        redis?.disconnect();
        subscriber?.disconnect();
        // Last: the batch span processor holds up to two seconds of spans, and shutting it
        // down first would discard the spans describing the shutdown itself.
        await tracing?.shutdown();
      } catch (error) {
        process.stderr.write(`shutdown error: ${describe(error)}\n`);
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

void bootstrap();
