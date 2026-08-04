import { verify as verifyArgon2 } from '@node-rs/argon2';
import { LinkCache, LocalRateLimiter, createRedis, subscribeToInvalidations } from '@shortly/cache';
import { ClickProducer, createRawClickEvent } from '@shortly/events';
import { Kafka, logLevel } from 'kafkajs';
import type { Producer } from 'kafkajs';
import { parseEnv, parseTrustProxy } from './config';
import { LinkRepository, createPool } from './link-repository';
import { buildServer } from './server';

async function bootstrap(): Promise<void> {
  const env = parseEnv(process.env);
  const pool = createPool(env.DATABASE_URL, env.REDIRECT_DB_POOL_SIZE);
  const links = new LinkRepository(pool);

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

  let kafkaProducer: Producer | null = null;
  let clicks: ClickProducer | null = null;

  if (env.CLICK_EVENTS_ENABLED) {
    const kafka = new Kafka({
      clientId: 'shortly-redirect',
      brokers: env.KAFKA_BROKERS.split(',').map((broker) => broker.trim()),
      logLevel: logLevel.ERROR,
      retry: { retries: 5 },
    });

    kafkaProducer = kafka.producer({ allowAutoTopicCreation: false });
    clicks = new ClickProducer({
      producer: kafkaProducer,
      capacity: env.CLICK_BUFFER_CAPACITY,
      batchSize: env.CLICK_BATCH_SIZE,
      flushIntervalMs: env.CLICK_FLUSH_INTERVAL_MS,
      onError: log,
    });

    // Connecting must not stop the process from serving redirects. If the broker is
    // unreachable the buffer fills, the oldest events are discarded, and links keep
    // working — which is the correct priority for this product.
    try {
      await kafkaProducer.connect();
      clicks.start();
      log(`kafka producer connected to ${env.KAFKA_BROKERS}`);
    } catch (error) {
      log(`kafka unavailable at startup, click events will buffer: ${describe(error)}`);
      clicks.start();
    }
  }

  const server = buildServer({
    resolve: (code) => cache.resolve(code),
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
  });

  await server.listen({ port: env.REDIRECT_PORT, host: '0.0.0.0' });
  process.stdout.write(`redirect listening on :${env.REDIRECT_PORT} (${env.NODE_ENV})\n`);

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
        await server.close();

        if (clicks !== null) {
          const flushed = await clicks.drainAndStop();
          process.stdout.write(`drained ${flushed} buffered click event(s)\n`);
        }

        await kafkaProducer?.disconnect();
        await links.close();
        redis?.disconnect();
        subscriber?.disconnect();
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
