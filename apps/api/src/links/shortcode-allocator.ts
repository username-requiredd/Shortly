import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { KEYSPACE, mintShortCode } from '@shortly/core';
import { RedisService } from '../redis/redis.service';

/**
 * Ids are reserved from Redis a thousand at a time, so link creation costs one Redis
 * round trip per thousand links rather than one per link. The trade is that a process
 * dying mid-block abandons whatever it had left — which is fine, because the keyspace
 * is 3.5 trillion and ids carry no meaning beyond being distinct.
 */
export const ID_BLOCK_SIZE = 1_000;

export const ID_COUNTER_KEY = 'seq:link-id';

@Injectable()
export class ShortCodeAllocator {
  private readonly logger = new Logger(ShortCodeAllocator.name);

  /** Next id to hand out, and the last id this instance owns. */
  private next = 0n;
  private last = -1n;

  /** In-flight reservation, so N concurrent creates trigger one INCRBY, not N. */
  private reservation: Promise<void> | null = null;

  constructor(private readonly redis: RedisService) {}

  /** Mints a code that is guaranteed not to be reserved or profane. */
  async mint(): Promise<string> {
    return mintShortCode(() => this.nextId());
  }

  async nextId(): Promise<bigint> {
    while (this.next > this.last) {
      this.reservation ??= this.reserveBlock().finally(() => {
        this.reservation = null;
      });

      await this.reservation;
    }

    const id = this.next;
    this.next += 1n;
    return id;
  }

  private async reserveBlock(): Promise<void> {
    let end: number;

    try {
      end = await this.redis.client.incrby(ID_COUNTER_KEY, ID_BLOCK_SIZE);
    } catch (error) {
      // Deliberately not fail-open. Everywhere else in this system an unavailable Redis
      // degrades to a slower path, but there is no safe fallback for id allocation:
      // guessing would risk handing the same code to two links. Creation is not the hot
      // path, so refusing is the right failure.
      this.logger.error(
        `id block reservation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new ServiceUnavailableException({ error: 'id_allocator_unavailable' });
    }

    // INCRBY returns the value after incrementing, so this block is the half-open
    // range (end - ID_BLOCK_SIZE, end], i.e. ids [end - ID_BLOCK_SIZE, end - 1].
    const start = BigInt(end) - BigInt(ID_BLOCK_SIZE);

    if (start < 0n) {
      throw new Error(`id counter ${ID_COUNTER_KEY} returned a negative block start (${start})`);
    }

    if (BigInt(end) > KEYSPACE) {
      // 3.5 trillion links in, this becomes someone's problem. Better a loud error than
      // silently wrapping and reissuing codes that already point somewhere.
      throw new Error(`id counter exhausted the ${KEYSPACE}-code keyspace`);
    }

    this.next = start;
    this.last = BigInt(end) - 1n;
  }
}
