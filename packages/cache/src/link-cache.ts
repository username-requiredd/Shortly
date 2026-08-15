import { LRUCache } from 'lru-cache';
import type { Redis } from 'ioredis';
import { NEGATIVE_MARKER, cacheKeys } from './keys';
import { LinkCacheWriter } from './link-cache-writer';
import { Singleflight } from './singleflight';
import { withJitter } from './ttl';

/**
 * Everything the redirect path needs, pre-resolved. The cache stores this shape rather
 * than the database row so that a cache hit does no post-processing whatsoever — no
 * date parsing, no column mapping, no policy computation.
 */
export interface CachedLink {
  id: string;
  longUrl: string;
  isActive: boolean;

  /**
   * The three expiry mechanisms, carried in the payload so the hot path evaluates them
   * locally with no extra I/O. Cache TTL is never the thing enforcing expiry — a link
   * that expires at noon must stop working at noon whether or not its cache entry
   * happens to be fresh.
   */
  expiresAt: number | null;
  maxClicks: number | null;

  /**
   * Whether an interstitial is required — deliberately not the hash itself.
   *
   * The argon2 hash stays in Postgres. Caching it would spread credential material into
   * a second datastore with a different backup, eviction and access-control story, to
   * save one query on a path that only runs when somebody actually submits a password.
   * That is a bad trade.
   */
  hasPassword: boolean;
}

/** Bumped whenever CachedLink changes shape, so old payloads are ignored rather than misread. */
const ENVELOPE_VERSION = 3 as const;

interface Envelope {
  v: typeof ENVELOPE_VERSION;
  link: CachedLink;
  /** Epoch ms after which the entry is served stale while being refreshed behind the request. */
  refreshAfter: number;
}

type L1Entry = { kind: 'hit'; link: CachedLink } | { kind: 'miss' };

/**
 * Which layer answered a resolve.
 *
 * Reported per call rather than inferred from the stats counters, because the counters
 * cannot be differenced safely: `resolve` awaits, so several requests are in flight at any
 * moment and a before/after delta around one of them attributes another request's work.
 * The redirect histogram is labelled with this, and an unlabelled latency histogram over a
 * layered cache is close to useless — a 40 ms p99 means one thing if it is a database read
 * and something entirely different if it is an L1 hit.
 */
export type ResolveSource =
  'l1' | 'l1_negative' | 'l2' | 'l2_stale' | 'l2_negative' | 'bloom' | 'db' | 'db_miss';

export interface ResolveResult {
  link: CachedLink | null;
  source: ResolveSource;
}

export interface CacheStats {
  resolves: number;
  l1Hits: number;
  l1Negatives: number;
  l2Hits: number;
  l2Negatives: number;
  l2Stale: number;
  bloomRejects: number;
  dbQueries: number;
  dbHits: number;
  dbMisses: number;
  revalidations: number;
  redisErrors: number;
}

export interface LinkCacheOptions {
  /** Null disables both L2 and the Bloom filter; the cache degrades to L1 + loader. */
  redis: Redis | null;
  /** Reads through to the source of truth. The only I/O this package does not own. */
  load: (code: string) => Promise<CachedLink | null>;
  l1Max?: number;
  l1TtlMs?: number;
  l2TtlSeconds?: number;
  negativeTtlSeconds?: number;
  /** Fraction of the L2 TTL after which an entry is refreshed in the background. */
  refreshAfterRatio?: number;
  jitterRatio?: number;
  doubleDeleteDelayMs?: number;
  onError?: (message: string) => void;
}

export class LinkCache {
  private readonly l1: LRUCache<string, L1Entry>;
  private readonly flight = new Singleflight<CachedLink | null>();
  private readonly revalidating = new Set<string>();
  private readonly redis: Redis | null;
  private readonly load: (code: string) => Promise<CachedLink | null>;
  private readonly l2TtlSeconds: number;
  private readonly negativeTtlSeconds: number;
  private readonly refreshAfterRatio: number;
  private readonly jitterRatio: number;
  private readonly onError: (message: string) => void;
  private readonly writer: LinkCacheWriter;
  private readonly l1Enabled: boolean;

  /**
   * Off until something proves the filter is populated. This is the single most
   * dangerous switch in the cache: BF.EXISTS against a missing or empty filter returns
   * 0, which reads as "definitely absent" and would 404 every valid link in the system.
   * See enableBloomIfReady().
   */
  private bloomEnabled = false;

  readonly stats: CacheStats = {
    resolves: 0,
    l1Hits: 0,
    l1Negatives: 0,
    l2Hits: 0,
    l2Negatives: 0,
    l2Stale: 0,
    bloomRejects: 0,
    dbQueries: 0,
    dbHits: 0,
    dbMisses: 0,
    revalidations: 0,
    redisErrors: 0,
  };

  constructor(options: LinkCacheOptions) {
    this.redis = options.redis;
    this.load = options.load;
    this.l2TtlSeconds = options.l2TtlSeconds ?? 3_600;
    this.negativeTtlSeconds = options.negativeTtlSeconds ?? 60;
    this.refreshAfterRatio = options.refreshAfterRatio ?? 0.8;
    this.jitterRatio = options.jitterRatio ?? 0.2;
    this.onError = options.onError ?? (() => undefined);
    this.writer = new LinkCacheWriter({
      redis: options.redis,
      ...(options.doubleDeleteDelayMs === undefined
        ? {}
        : { doubleDeleteDelayMs: options.doubleDeleteDelayMs }),
      onError: this.onError,
    });

    // A zero TTL disables L1 outright. This exists so the before/after benchmark can
    // isolate what each layer is worth; in normal operation L1 is always on.
    const l1Ttl = options.l1TtlMs ?? 5_000;
    this.l1Enabled = l1Ttl > 0;

    this.l1 = new LRUCache<string, L1Entry>({
      max: options.l1Max ?? 10_000,
      ttl: this.l1Enabled ? l1Ttl : 1,
      // Short TTL is the whole invalidation story for L1 in the worst case: even if a
      // pub/sub invalidation is missed, a stale entry cannot outlive five seconds.
      ttlAutopurge: false,
    });
  }

  get bloomActive(): boolean {
    return this.bloomEnabled;
  }

  /** Requests served without touching the database, over all requests. */
  get hitRatio(): number {
    if (this.stats.resolves === 0) return 0;
    const servedFromCache =
      this.stats.l1Hits +
      this.stats.l1Negatives +
      this.stats.l2Hits +
      this.stats.l2Stale +
      this.stats.l2Negatives +
      this.stats.bloomRejects;
    return servedFromCache / this.stats.resolves;
  }

  async resolve(code: string): Promise<CachedLink | null> {
    return (await this.resolveWithSource(code)).link;
  }

  async resolveWithSource(code: string): Promise<ResolveResult> {
    this.stats.resolves += 1;

    const l1 = this.l1Enabled ? this.l1.get(code) : undefined;
    if (l1 !== undefined) {
      if (l1.kind === 'miss') {
        this.stats.l1Negatives += 1;
        return { link: null, source: 'l1_negative' };
      }
      this.stats.l1Hits += 1;
      return { link: l1.link, source: 'l1' };
    }

    const fromL2 = await this.readL2(code);
    if (fromL2 !== 'absent') {
      return fromL2;
    }

    if (await this.definitelyAbsent(code)) {
      this.stats.bloomRejects += 1;
      await this.rememberMiss(code);
      return { link: null, source: 'bloom' };
    }

    // Singleflight wraps only the load, so N concurrent misses for one code produce one
    // query. The counter lives inside the closure for the same reason: it counts queries
    // issued, not callers served.
    const link = await this.flight.do(code, async () => {
      this.stats.dbQueries += 1;
      return this.load(code);
    });

    if (link === null) {
      this.stats.dbMisses += 1;
      await this.rememberMiss(code);
      return { link: null, source: 'db_miss' };
    }

    this.stats.dbHits += 1;
    await this.store(code, link);
    return { link, source: 'db' };
  }

  /** Returns 'absent' to mean "L2 had nothing to say", distinct from a cached null. */
  private async readL2(code: string): Promise<ResolveResult | 'absent'> {
    if (this.redis === null) return 'absent';

    let raw: string | null;
    try {
      raw = await this.redis.get(cacheKeys.link(code));
    } catch (error) {
      this.noteRedisError('get', error);
      return 'absent';
    }

    if (raw === null) return 'absent';

    if (raw === NEGATIVE_MARKER) {
      this.stats.l2Negatives += 1;
      if (this.l1Enabled) this.l1.set(code, { kind: 'miss' });
      return { link: null, source: 'l2_negative' };
    }

    const envelope = parseEnvelope(raw);
    if (envelope === null) {
      // Unparseable or written by an older payload shape. Treat as a miss and let the
      // load path overwrite it rather than guessing at what the fields used to mean.
      return 'absent';
    }

    if (this.l1Enabled) this.l1.set(code, { kind: 'hit', link: envelope.link });

    if (Date.now() > envelope.refreshAfter) {
      // Stale-while-revalidate: this request is answered immediately from the stale
      // value, and the refresh happens behind it. The alternative — making this caller
      // wait for the database — is precisely the latency spike SWR exists to remove.
      this.stats.l2Stale += 1;
      this.revalidate(code);
      return { link: envelope.link, source: 'l2_stale' };
    }

    this.stats.l2Hits += 1;
    return { link: envelope.link, source: 'l2' };
  }

  /**
   * Bloom pre-check. A negative answer from a Bloom filter is authoritative — there are
   * no false negatives — so "definitely absent" lets a scanner walking the keyspace be
   * rejected without ever reaching Postgres. A positive answer means "maybe", and costs
   * nothing beyond the query we were going to make anyway.
   */
  private async definitelyAbsent(code: string): Promise<boolean> {
    if (this.redis === null || !this.bloomEnabled) return false;

    try {
      const result = (await this.redis.call('BF.EXISTS', cacheKeys.bloomCodes, code)) as
        number | null;
      return result === 0;
    } catch (error) {
      // Fail open: a broken Bloom filter must never turn into a 404 for a real link.
      //
      // Latch it off as well. Redis here is configured without persistence, so a restart
      // brings it back empty — filter gone, readiness marker gone. A cached `true` from
      // startup would then make BF.EXISTS answer 0 for every code in the database, and
      // the cache would confidently 404 the entire link catalogue. The chaos test caught
      // exactly this: 23.77% wrong answers after Redis came back. Staying off until
      // something re-verifies is the only safe state.
      this.bloomEnabled = false;
      this.noteRedisError('BF.EXISTS', error);
      return false;
    }
  }

  private revalidate(code: string): void {
    if (this.revalidating.has(code)) return;
    this.revalidating.add(code);
    this.stats.revalidations += 1;

    void (async () => {
      try {
        this.stats.dbQueries += 1;
        const link = await this.load(code);
        if (link === null) {
          await this.rememberMiss(code);
        } else {
          await this.store(code, link);
        }
      } catch (error) {
        this.onError(`background revalidation failed for ${code}: ${describe(error)}`);
      } finally {
        this.revalidating.delete(code);
      }
    })();
  }

  private async store(code: string, link: CachedLink): Promise<void> {
    if (this.l1Enabled) this.l1.set(code, { kind: 'hit', link });

    if (this.redis === null) return;

    const envelope: Envelope = {
      v: ENVELOPE_VERSION,
      link,
      refreshAfter: Date.now() + this.l2TtlSeconds * 1_000 * this.refreshAfterRatio,
    };

    try {
      await this.redis.set(
        cacheKeys.link(code),
        JSON.stringify(envelope),
        'EX',
        withJitter(this.l2TtlSeconds, this.jitterRatio),
      );
    } catch (error) {
      this.noteRedisError('set', error);
    }
  }

  /**
   * Negative caching. Without it, a scanner enumerating codes converts directly into a
   * database query per request — the cache would protect only the links that exist,
   * which is the opposite of where the protection is needed under attack.
   */
  private async rememberMiss(code: string): Promise<void> {
    if (this.l1Enabled) this.l1.set(code, { kind: 'miss' });

    if (this.redis === null) return;

    try {
      await this.redis.set(
        cacheKeys.link(code),
        NEGATIVE_MARKER,
        'EX',
        withJitter(this.negativeTtlSeconds, this.jitterRatio),
      );
    } catch (error) {
      this.noteRedisError('set-negative', error);
    }
  }

  /** Drops a code from this process's L1. Used by the pub/sub invalidation listener. */
  forget(code: string): void {
    this.l1.delete(code);
  }

  /** Drops this process's L1 entry as well as the shared state. See LinkCacheWriter. */
  async invalidate(code: string): Promise<void> {
    this.forget(code);
    await this.writer.invalidate(code);
  }

  /** Records a newly issued code in the Bloom filter. Called on link creation. */
  async remember(code: string): Promise<void> {
    await this.writer.remember(code);
  }

  /**
   * Counts a click against a link's click limit and reports whether it is permitted.
   *
   * Only called for links that actually set `maxClicks`, which is a small minority — so
   * the overwhelming majority of redirects never pay for this Redis round trip at all.
   *
   * Concurrency note: INCR is atomic, so two simultaneous clicks cannot both read the
   * same count. What is *not* guaranteed is the boundary under a distributed race — a
   * link limited to 100 clicks may serve 101 if requests arrive in the same instant on
   * different instances, because the increment and the redirect are not one transaction.
   * Taking a distributed lock on the hot path to close that gap would cost every request
   * to protect a rarely-hit edge; the overshoot is bounded and accepted. Brief §14 makes
   * the same call.
   */
  async consumeClick(linkId: string, maxClicks: number): Promise<boolean> {
    if (this.redis === null) {
      // Fail open: an unreachable Redis must not make a valid link unusable.
      return true;
    }

    try {
      const count = await this.redis.incr(cacheKeys.clickCounter(linkId));
      return count <= maxClicks;
    } catch (error) {
      this.noteRedisError('incr-click-counter', error);
      return true;
    }
  }

  /**
   * Turns the Bloom pre-check on, but only when a populated filter is known to exist.
   *
   * The readiness marker is separate from the filter itself on purpose. If Redis is
   * flushed, the filter vanishes; recreating it would produce an empty filter that
   * answers "definitely absent" for every code in the database. Requiring an explicit
   * marker — written by the backfill once it has added every existing code — means the
   * failure mode of a flushed Redis is "Bloom disabled, slightly more database load"
   * rather than "every link in the system returns 404".
   */
  async enableBloomIfReady(): Promise<boolean> {
    if (this.redis === null) return false;

    try {
      const ready = await this.redis.exists(bloomReadyKey());
      const filter = await this.redis.exists(cacheKeys.bloomCodes);
      this.bloomEnabled = ready === 1 && filter === 1;
    } catch (error) {
      this.noteRedisError('bloom-readiness', error);
      this.bloomEnabled = false;
    }

    return this.bloomEnabled;
  }

  private noteRedisError(operation: string, error: unknown): void {
    this.stats.redisErrors += 1;
    this.onError(`redis ${operation} failed: ${describe(error)}`);
  }
}

export function bloomReadyKey(): string {
  return `${cacheKeys.bloomCodes}:ready`;
}

function parseEnvelope(raw: string): Envelope | null {
  try {
    const parsed: unknown = JSON.parse(raw);

    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      (parsed as { v?: unknown }).v !== ENVELOPE_VERSION
    ) {
      return null;
    }

    return parsed as Envelope;
  } catch {
    return null;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
