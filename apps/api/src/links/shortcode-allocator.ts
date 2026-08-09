import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { KEYSPACE, mintShortCode } from '@shortly/core';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Ids are reserved a thousand at a time, so link creation costs one round trip per thousand
 * links rather than one per link. A process dying mid-block abandons whatever it had left,
 * which is fine: the keyspace is 3.5 trillion and ids carry no meaning beyond being
 * distinct.
 *
 * ## Why this moved off Redis
 *
 * ADR 0001 kept this counter in Redis. The block-reservation idea was right; keeping the
 * counter in a store configured with no persistence was not. A Redis restart lost the
 * counter, the next reservation started from a value that had already been spent, and every
 * create failed with a unique-constraint violation on `short_code` — an entire block of
 * collisions, which is why the Phase 1 retry-3x-on-23505 path could not absorb it.
 *
 * The sequence lives in Postgres now, which is the same store that enforces the uniqueness
 * this counter exists to avoid violating. A monotonic id that must never repeat is durable
 * state, and durable state does not belong in a cache.
 */
export const ID_BLOCK_SIZE = 1_000;

/** Kept exported so the seed script and any future backfill agree on the name. */
export const ID_SEQUENCE = 'link_id_seq';

@Injectable()
export class ShortCodeAllocator {
  private readonly logger = new Logger(ShortCodeAllocator.name);

  /** Next id to hand out, and the last id this instance owns. */
  private next = 0n;
  private last = -1n;

  /** In-flight reservation, so N concurrent creates trigger one nextval, not N. */
  private reservation: Promise<void> | null = null;

  constructor(private readonly prisma: PrismaService) {}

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
    let start: bigint;

    try {
      // The sequence increments by ID_BLOCK_SIZE, so one nextval() returns the first id of
      // a block this instance owns exclusively.
      const [row] = await this.prisma.$queryRaw<{ start: bigint }[]>`
        SELECT nextval('link_id_seq') AS start
      `;

      if (row === undefined) throw new Error('nextval returned no row');
      start = BigInt(row.start);
    } catch (error) {
      // Deliberately not fail-open. Everywhere else in this system an unavailable
      // dependency degrades to a slower path, but there is no safe fallback for id
      // allocation: guessing would risk handing the same code to two links. Creation is not
      // the hot path, so refusing is the right failure.
      this.logger.error(
        `id block reservation failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new ServiceUnavailableException({ error: 'id_allocator_unavailable' });
    }

    if (start < 0n) {
      throw new Error(`${ID_SEQUENCE} returned a negative block start (${start})`);
    }

    const end = start + BigInt(ID_BLOCK_SIZE) - 1n;

    if (end > KEYSPACE) {
      // 3.5 trillion links in, this becomes someone's problem. Better a loud error than
      // silently wrapping and reissuing codes that already point somewhere.
      throw new Error(`id counter exhausted the ${KEYSPACE}-code keyspace`);
    }

    this.next = start;
    this.last = end;
  }
}
