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
      // A missed BF.ADD costs a database query later, never a wrong answer: the filter
      // is only ever consulted for its negative, and a code it has not seen simply falls
      // through to Postgres.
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
