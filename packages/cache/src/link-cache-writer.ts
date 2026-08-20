import type { Redis } from 'ioredis';
import { cacheKeys } from './keys';

/**
 * The write side of the link cache: recording new codes and invalidating changed ones.
 *
 * Split out from LinkCache because the control plane needs exactly these operations and
 * none of the read path. Giving the API a full LinkCache would mean handing it a loader
 * it would never call and an L1 it would never read.
 */
export interface LinkCacheWriterOptions {
  redis: Redis | null;
  doubleDeleteDelayMs?: number;
  onError?: (message: string) => void;
}

export class LinkCacheWriter {
  private readonly redis: Redis | null;
  private readonly doubleDeleteDelayMs: number;
  private readonly onError: (message: string) => void;

  constructor({ redis, doubleDeleteDelayMs = 500, onError }: LinkCacheWriterOptions) {
    this.redis = redis;
    this.doubleDeleteDelayMs = doubleDeleteDelayMs;
    this.onError = onError ?? (() => undefined);
  }

  /** Records a newly issued code in the Bloom filter. */
  async remember(code: string): Promise<void> {
    if (this.redis === null) return;

    try {
      await this.redis.call('BF.ADD', cacheKeys.bloomCodes, code);
    } catch (error) {
      // This used to say "a missed BF.ADD costs a database query later, never a wrong
      // answer", on the reasoning that a code the filter has not seen falls through to
      // Postgres. That is exactly backwards, and Phase 8a caught it in production data.
      //
      // BF.EXISTS returns 0 for a code the filter never saw, and `LinkCache.definitelyAbsent`
      // reads 0 as authoritative — there are no false negatives in a Bloom filter, so
      // "absent" is trusted. The read path then 404s the link AND writes a negative cache
      // entry. A missed BF.ADD against a filter that is marked ready is therefore a
      // **permanent wrong answer for a link that exists**, not a slower right one.
      //
      // It is still swallowed rather than thrown: failing link creation because a cache
      // write failed would be worse, and the failure is recoverable — see
      // `tools/bloom-backfill.mjs` and the runbook entry it points at. But it is a genuine
      // availability event and the log line is the only warning of it.
      this.note('BF.ADD', error);
    }
  }

  /**
   * Deletes the L2 entry, tells every instance to drop its L1, then deletes L2 again a
   * moment later.
   *
   * The second delete handles a real race: a reader that missed just before the first
   * delete may still be in flight with the pre-update row and will write it back
   * afterwards. The delayed re-delete removes that write-back. It is not a proof, it is
   * a bound on how long a stale entry can survive — and the five-second L1 TTL bounds it
   * again independently.
   */
  async invalidate(code: string): Promise<void> {
    if (this.redis === null) return;

    const key = cacheKeys.link(code);

    try {
      await this.redis.del(key);
      await this.redis.publish(cacheKeys.invalidationChannel, code);
    } catch (error) {
      this.note('invalidate', error);
      return;
    }

    const timer = setTimeout(() => {
      void this.redis?.del(key).catch((error: unknown) => {
        this.note('delayed-delete', error);
      });
    }, this.doubleDeleteDelayMs);

    // Never hold the process open for a cache cleanup.
    timer.unref();
  }

  /**
   * Declares the Bloom filter fully populated, which is the only thing that lets readers
   * trust its negatives. Written by the backfill/seed once every existing code is in.
   */
  async markBloomReady(): Promise<void> {
    if (this.redis === null) return;

    try {
      await this.redis.set(`${cacheKeys.bloomCodes}:ready`, '1');
    } catch (error) {
      this.note('bloom-ready', error);
    }
  }

  private note(operation: string, error: unknown): void {
    this.onError(
      `redis ${operation} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
