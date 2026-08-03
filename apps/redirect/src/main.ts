import { verify as verifyArgon2 } from '@node-rs/argon2';
import { LinkCache, LocalRateLimiter, createRedis, subscribeToInvalidations } from '@shortly/cache';
import { parseEnv } from './config';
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
    // Re-verify the Bloom filter on every reconnect, not just at startup.
    //
    // Redis runs without persistence here, so a restart brings it back empty. A
    // bloomEnabled flag latched at boot would then let BF.EXISTS answer "definitely
    // absent" against a filter that no longer exists, 404-ing every valid link. This
    // listener plus the latch-off on error in LinkCache is what closes that hole.
    redis.on('ready', () => {
      void cache.enableBloomIfReady().then((active) => {
        log(`redis ready, bloom pre-check ${active ? 'enabled' : 'disabled'}`);
      });
    });

    // Connecting must not be able to stop the process from serving traffic.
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
    ping: () => links.ping(),
    stats: () => ({ cache: cache.stats, hitRatio: cache.hitRatio, bloomActive: cache.bloomActive }),
    rateLimiter: new LocalRateLimiter(),
    redirectPolicy: {
      limit: env.REDIRECT_RATE_LIMIT,
      windowSeconds: env.REDIRECT_RATE_LIMIT_WINDOW_SECONDS,
    },
    passwordSecret: env.PASSWORD_COOKIE_SECRET,
    passwordTtlSeconds: env.PASSWORD_COOKIE_TTL_SECONDS,
  });

  await server.listen({ port: env.REDIRECT_PORT, host: '0.0.0.0' });
  process.stdout.write(`redirect listening on :${env.REDIRECT_PORT} (${env.NODE_ENV})\n`);

  const shutdown = (signal: string): void => {
    void (async () => {
      process.stdout.write(`\n${signal} received, draining\n`);
      try {
        await server.close();
        await links.close();
        redis?.disconnect();
        subscriber?.disconnect();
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
