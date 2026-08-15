import { FakeRedis } from './fake-redis';
import { NEGATIVE_MARKER, cacheKeys } from './keys';
import { LinkCache, bloomReadyKey, type CachedLink, type LinkCacheOptions } from './link-cache';

const link: CachedLink = {
  id: '019fc3db-0152-7fce-9314-0685781e082c',
  longUrl: 'https://example.com/destination',
  isActive: true,
  expiresAt: null,
  maxClicks: null,
  hasPassword: false,
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type CacheOverrides = Partial<Omit<LinkCacheOptions, 'redis' | 'load'>>;

function build(overrides: CacheOverrides = {}): {
  redis: FakeRedis;
  load: jest.Mock<Promise<CachedLink | null>, [string]>;
  cache: LinkCache;
} {
  const redis = new FakeRedis();
  const load = jest.fn<Promise<CachedLink | null>, [string]>().mockResolvedValue(link);
  const cache = new LinkCache({ redis: redis.asRedis(), load, ...overrides });
  return { redis, load, cache };
}

/** Marks the Bloom filter populated, which is the only thing that enables the pre-check. */
async function makeBloomReady(redis: FakeRedis, cache: LinkCache, codes: string[]): Promise<void> {
  for (const code of codes) {
    await cache.remember(code);
  }
  redis.seed(bloomReadyKey(), '1');
  await cache.enableBloomIfReady();
}

describe('LinkCache', () => {
  describe('the cache-hit contract', () => {
    it('does zero database queries on an L1 hit', async () => {
      const { cache, load } = build();

      await cache.resolve('JTcwrPw'); // populates
      load.mockClear();

      for (let i = 0; i < 100; i += 1) {
        expect(await cache.resolve('JTcwrPw')).toEqual(link);
      }

      // The headline guarantee of the whole phase.
      expect(load).not.toHaveBeenCalled();
      expect(cache.stats.l1Hits).toBe(100);
    });

    it('does zero Redis round trips on an L1 hit', async () => {
      const { cache, redis } = build();

      await cache.resolve('JTcwrPw');
      redis.calls.length = 0;

      await cache.resolve('JTcwrPw');

      expect(redis.calls).toEqual([]);
    });

    it('serves from L2 and repopulates L1 when L1 has expired', async () => {
      const { cache, load } = build({ l1TtlMs: 20 });

      await cache.resolve('JTcwrPw');
      load.mockClear();
      await sleep(50);

      expect(await cache.resolve('JTcwrPw')).toEqual(link);
      expect(load).not.toHaveBeenCalled();
      expect(cache.stats.l2Hits).toBe(1);
    });
  });

  describe('negative caching', () => {
    it('remembers that a code does not exist', async () => {
      const { cache, load, redis } = build();
      load.mockResolvedValue(null);

      expect(await cache.resolve('nope123')).toBeNull();
      expect(redis.peek(cacheKeys.link('nope123'))).toBe(NEGATIVE_MARKER);

      load.mockClear();
      for (let i = 0; i < 50; i += 1) {
        expect(await cache.resolve('nope123')).toBeNull();
      }

      // Without this, a scanner walking the keyspace is a database query per request.
      expect(load).not.toHaveBeenCalled();
    });

    it('serves a negative from L2 after L1 expires', async () => {
      const { cache, load } = build({ l1TtlMs: 20 });
      load.mockResolvedValue(null);

      await cache.resolve('nope123');
      load.mockClear();
      await sleep(50);

      expect(await cache.resolve('nope123')).toBeNull();
      expect(load).not.toHaveBeenCalled();
      expect(cache.stats.l2Negatives).toBe(1);
    });
  });

  describe('Bloom pre-check', () => {
    it('is disabled until something proves the filter is populated', () => {
      const { cache } = build();

      // The dangerous default would be "on": BF.EXISTS against an empty filter answers
      // "definitely absent" for every code in the database.
      expect(cache.bloomActive).toBe(false);
    });

    it('stays disabled when the filter exists but the readiness marker does not', async () => {
      const { cache, redis } = build();

      await cache.remember('JTcwrPw');
      await cache.enableBloomIfReady();

      expect(cache.bloomActive).toBe(false);
      expect(redis.peek(bloomReadyKey())).toBeUndefined();
    });

    it('rejects an absent code without querying the database', async () => {
      const { cache, load, redis } = build();
      await makeBloomReady(redis, cache, ['JTcwrPw']);
      load.mockClear();

      expect(await cache.resolve('zzzzzzz')).toBeNull();

      expect(load).not.toHaveBeenCalled();
      expect(cache.stats.bloomRejects).toBe(1);
    });

    it('lets a known code through to the loader', async () => {
      const { cache, load, redis } = build();
      await makeBloomReady(redis, cache, ['JTcwrPw']);

      expect(await cache.resolve('JTcwrPw')).toEqual(link);
      expect(load).toHaveBeenCalledWith('JTcwrPw');
    });

    it('latches the pre-check off after a Redis failure, and stays off until re-verified', async () => {
      // Regression test for a bug the chaos run caught. Redis here has no persistence,
      // so a restart brings it back empty: the filter and its readiness marker are gone.
      // With bloomEnabled still latched true from startup, BF.EXISTS answered 0 for
      // every code and the service 404-ed 23.77% of a live workload.
      const { cache, load, redis } = build();
      await makeBloomReady(redis, cache, ['JTcwrPw']);
      expect(cache.bloomActive).toBe(true);

      redis.failing = true;
      await cache.resolve('JTcwrPw');
      expect(cache.bloomActive).toBe(false);

      // Redis is back, but empty: no filter, no readiness marker.
      redis.failing = false;
      redis.reset();
      await cache.enableBloomIfReady();
      expect(cache.bloomActive).toBe(false);

      // And a real link still resolves rather than being wrongly reported absent.
      // forget() first, so the answer has to come from the loader and not from the L1
      // entry the earlier resolve left behind.
      cache.forget('JTcwrPw');
      load.mockClear();
      expect(await cache.resolve('JTcwrPw')).toEqual(link);
      expect(load).toHaveBeenCalledTimes(1);
    });

    it('falls through to the database when the Bloom check errors', async () => {
      const { cache, load, redis } = build();
      await makeBloomReady(redis, cache, ['JTcwrPw']);

      redis.failing = true;
      load.mockClear();

      // A broken filter must never manufacture a 404 for a real link.
      expect(await cache.resolve('JTcwrPw')).toEqual(link);
      expect(load).toHaveBeenCalledTimes(1);
    });
  });

  describe('stampede protection', () => {
    it('turns N concurrent misses for one code into a single query', async () => {
      const { cache, load } = build();
      let resolveLoad!: (value: CachedLink | null) => void;
      load.mockReturnValue(
        new Promise<CachedLink | null>((resolve) => {
          resolveLoad = resolve;
        }),
      );

      const inflight = Array.from({ length: 500 }, () => cache.resolve('JTcwrPw'));
      resolveLoad(link);
      const results = await Promise.all(inflight);

      expect(results.every((r) => r?.longUrl === link.longUrl)).toBe(true);
      expect(load).toHaveBeenCalledTimes(1);
      expect(cache.stats.dbQueries).toBe(1);
    });
  });

  describe('stale-while-revalidate', () => {
    it('serves a stale entry immediately and refreshes behind the request', async () => {
      const { cache, load, redis } = build();

      const stale = { ...link, longUrl: 'https://example.com/old' };
      redis.seed(
        cacheKeys.link('JTcwrPw'),
        JSON.stringify({ v: 3, link: stale, refreshAfter: Date.now() - 1_000 }),
      );

      const fresh = { ...link, longUrl: 'https://example.com/new' };
      load.mockResolvedValue(fresh);

      // The caller is answered from the stale value rather than waiting on the database.
      expect(await cache.resolve('JTcwrPw')).toEqual(stale);
      expect(cache.stats.l2Stale).toBe(1);

      await sleep(20);

      expect(load).toHaveBeenCalledTimes(1);
      expect(cache.stats.revalidations).toBe(1);
      expect(redis.peek(cacheKeys.link('JTcwrPw'))).toContain('example.com/new');
    });

    it('does not launch a second refresh while one is in flight', async () => {
      const { cache, load, redis } = build({ l1TtlMs: 1 });

      const envelope = JSON.stringify({ v: 3, link, refreshAfter: Date.now() - 1_000 });
      redis.seed(cacheKeys.link('JTcwrPw'), envelope);
      load.mockReturnValue(new Promise<CachedLink | null>(() => undefined)); // never settles

      await cache.resolve('JTcwrPw');
      await sleep(5);
      redis.seed(cacheKeys.link('JTcwrPw'), envelope);
      await cache.resolve('JTcwrPw');

      expect(cache.stats.revalidations).toBe(1);
    });
  });

  describe('fail-open behaviour', () => {
    it('keeps serving from the loader when Redis is unreachable', async () => {
      const { cache, load, redis } = build();
      redis.failing = true;

      expect(await cache.resolve('JTcwrPw')).toEqual(link);
      expect(load).toHaveBeenCalledTimes(1);
      expect(cache.stats.redisErrors).toBeGreaterThan(0);
    });

    it('works with no Redis configured at all', async () => {
      const load = jest.fn<Promise<CachedLink | null>, [string]>().mockResolvedValue(link);
      const cache = new LinkCache({ redis: null, load });

      expect(await cache.resolve('JTcwrPw')).toEqual(link);
      expect(await cache.resolve('JTcwrPw')).toEqual(link); // still L1-cached
      expect(load).toHaveBeenCalledTimes(1);
    });

    it('reports Redis failures rather than swallowing them', async () => {
      const errors: string[] = [];
      const redis = new FakeRedis();
      const cache = new LinkCache({
        redis: redis.asRedis(),
        load: () => Promise.resolve(link),
        onError: (message) => errors.push(message),
      });

      redis.failing = true;
      await cache.resolve('JTcwrPw');

      expect(errors.some((e) => e.includes('connection refused'))).toBe(true);
    });
  });

  describe('invalidation', () => {
    it('drops L1, deletes L2 and tells the fleet', async () => {
      const { cache, redis } = build();

      await cache.resolve('JTcwrPw');
      expect(redis.peek(cacheKeys.link('JTcwrPw'))).toBeDefined();

      await cache.invalidate('JTcwrPw');

      expect(redis.peek(cacheKeys.link('JTcwrPw'))).toBeUndefined();
      expect(redis.published).toEqual([
        { channel: cacheKeys.invalidationChannel, message: 'JTcwrPw' },
      ]);
    });

    it('re-reads from the loader after invalidation', async () => {
      const { cache, load } = build();

      await cache.resolve('JTcwrPw');
      await cache.invalidate('JTcwrPw');
      load.mockClear();

      await cache.resolve('JTcwrPw');
      expect(load).toHaveBeenCalledTimes(1);
    });

    it('forget() drops only this process L1', async () => {
      const { cache, load } = build();

      await cache.resolve('JTcwrPw');
      cache.forget('JTcwrPw');
      load.mockClear();

      await cache.resolve('JTcwrPw');
      // L2 still had it, so no database query â€” which is the correct fleet-wide behaviour
      // for a pub/sub invalidation that follows an L2 delete.
      expect(load).not.toHaveBeenCalled();
    });
  });

  describe('payload versioning', () => {
    it('ignores an envelope written by an older payload shape', async () => {
      const { cache, load, redis } = build();

      redis.seed(
        cacheKeys.link('JTcwrPw'),
        JSON.stringify({ v: 2, link: { id: 'x', longUrl: 'https://old/', isActive: true } }),
      );

      expect(await cache.resolve('JTcwrPw')).toEqual(link);
      expect(load).toHaveBeenCalledTimes(1);
    });

    it('ignores unparseable payloads instead of throwing', async () => {
      const { cache, load, redis } = build();
      redis.seed(cacheKeys.link('JTcwrPw'), 'not json at all');

      expect(await cache.resolve('JTcwrPw')).toEqual(link);
      expect(load).toHaveBeenCalledTimes(1);
    });
  });

  describe('hit ratio', () => {
    it('counts everything served without the database', async () => {
      const { cache } = build();

      await cache.resolve('JTcwrPw'); // miss -> db
      for (let i = 0; i < 99; i += 1) {
        await cache.resolve('JTcwrPw'); // L1 hits
      }

      expect(cache.stats.resolves).toBe(100);
      expect(cache.stats.dbQueries).toBe(1);
      expect(cache.hitRatio).toBeCloseTo(0.99, 5);
    });
  });

  describe('reported resolve source', () => {
    // This is the label on shortly_redirect_duration_seconds. A latency histogram over a
    // layered cache that cannot say which layer answered is close to useless: 40 ms is
    // unremarkable for a database read and an emergency for an L1 hit.

    it('names each layer as it answers', async () => {
      const { cache, load } = build({ l1TtlMs: 20 });

      expect(await cache.resolveWithSource('JTcwrPw')).toEqual({ link, source: 'db' });
      expect(await cache.resolveWithSource('JTcwrPw')).toEqual({ link, source: 'l1' });

      await sleep(50);
      expect(await cache.resolveWithSource('JTcwrPw')).toEqual({ link, source: 'l2' });

      load.mockResolvedValue(null);
      expect(await cache.resolveWithSource('nOtHere')).toEqual({ link: null, source: 'db_miss' });
      expect(await cache.resolveWithSource('nOtHere')).toEqual({
        link: null,
        source: 'l1_negative',
      });
    });

    it('distinguishes a stale-while-revalidate hit from a fresh one', async () => {
      // Same latency, different meaning: a run of l2_stale is the signal that the L2 TTL
      // is too short for the traffic, and it is invisible if both report as 'l2'.
      const { cache } = build({ l1TtlMs: 20, l2TtlSeconds: 1, refreshAfterRatio: 0.1 });

      await cache.resolveWithSource('JTcwrPw');
      await sleep(200);

      expect((await cache.resolveWithSource('JTcwrPw')).source).toBe('l2_stale');
    });

    it('names a Bloom rejection', async () => {
      const { cache, redis, load } = build();
      await makeBloomReady(redis, cache, ['JTcwrPw']);

      const result = await cache.resolveWithSource('zzzzzzz');

      expect(result).toEqual({ link: null, source: 'bloom' });
      expect(load).not.toHaveBeenCalled();
    });

    it('names an L2 negative', async () => {
      // L1 off, so the negative marker can only have come from Redis.
      const { cache, redis, load } = build({ l1TtlMs: 0 });
      redis.seed(cacheKeys.link('JTcwrPw'), NEGATIVE_MARKER);

      expect(await cache.resolveWithSource('JTcwrPw')).toEqual({
        link: null,
        source: 'l2_negative',
      });
      expect(load).not.toHaveBeenCalled();
    });
  });
});
