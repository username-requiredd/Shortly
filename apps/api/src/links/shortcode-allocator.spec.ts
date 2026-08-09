import { ServiceUnavailableException } from '@nestjs/common';
import { encodeShortCode, isDisallowedCode } from '@shortly/core';
import type { PrismaService } from '../prisma/prisma.service';
import { ID_BLOCK_SIZE, ShortCodeAllocator } from './shortcode-allocator';

/**
 * The allocator calls `nextval`, which returns the *first* id of the block it owns. The
 * mock is written in those terms so a change in that convention fails here rather than
 * showing up as duplicate short codes in production.
 */
function allocatorWith(nextval: jest.Mock): {
  allocator: ShortCodeAllocator;
  nextval: jest.Mock;
} {
  const prisma = { $queryRaw: nextval } as unknown as PrismaService;
  return { allocator: new ShortCodeAllocator(prisma), nextval };
}

/** `$queryRaw` is a tagged template, so a stub resolves to the row shape Prisma returns. */
const blockStartingAt = (start: number): jest.Mock =>
  jest.fn().mockResolvedValue([{ start: BigInt(start) }]);

describe('ShortCodeAllocator', () => {
  it('hands out a contiguous block without going back to the database', async () => {
    const nextval = blockStartingAt(0);
    const { allocator } = allocatorWith(nextval);

    const ids: bigint[] = [];
    for (let i = 0; i < ID_BLOCK_SIZE; i += 1) {
      ids.push(await allocator.nextId());
    }

    expect(nextval).toHaveBeenCalledTimes(1);
    expect(ids[0]).toBe(0n);
    expect(ids[ID_BLOCK_SIZE - 1]).toBe(BigInt(ID_BLOCK_SIZE - 1));
  });

  it('reserves a fresh block only once the current one is exhausted', async () => {
    const nextval = jest
      .fn()
      .mockResolvedValueOnce([{ start: 0n }])
      .mockResolvedValueOnce([{ start: BigInt(ID_BLOCK_SIZE) }]);
    const { allocator } = allocatorWith(nextval);

    for (let i = 0; i < ID_BLOCK_SIZE; i += 1) {
      await allocator.nextId();
    }
    expect(nextval).toHaveBeenCalledTimes(1);

    expect(await allocator.nextId()).toBe(BigInt(ID_BLOCK_SIZE));
    expect(nextval).toHaveBeenCalledTimes(2);
  });

  it('collapses concurrent reservations into a single nextval', async () => {
    // Without the in-flight guard, fifty simultaneous creates on a cold instance would
    // each reserve their own block and burn 50,000 ids.
    const nextval = blockStartingAt(0);
    const { allocator } = allocatorWith(nextval);

    const ids = await Promise.all(Array.from({ length: 50 }, () => allocator.nextId()));

    expect(nextval).toHaveBeenCalledTimes(1);
    expect(new Set(ids).size).toBe(50);
  });

  it('never issues the same id twice across a block boundary under concurrency', async () => {
    let start = -ID_BLOCK_SIZE;
    const nextval = jest.fn().mockImplementation(() => {
      start += ID_BLOCK_SIZE;
      return Promise.resolve([{ start: BigInt(start) }]);
    });
    const { allocator } = allocatorWith(nextval);

    const ids = await Promise.all(
      Array.from({ length: ID_BLOCK_SIZE * 3 }, () => allocator.nextId()),
    );

    expect(new Set(ids).size).toBe(ID_BLOCK_SIZE * 3);
  });

  it('refuses to allocate when the database is unavailable rather than guessing', async () => {
    const nextval = jest.fn().mockRejectedValue(new Error('connection refused'));
    const { allocator } = allocatorWith(nextval);

    await expect(allocator.nextId()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('refuses rather than guessing when the sequence returns nothing', async () => {
    const nextval = jest.fn().mockResolvedValue([]);
    const { allocator } = allocatorWith(nextval);

    await expect(allocator.nextId()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('retries cleanly after a transient database failure', async () => {
    const nextval = jest
      .fn()
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValueOnce([{ start: 0n }]);
    const { allocator } = allocatorWith(nextval);

    await expect(allocator.nextId()).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(await allocator.nextId()).toBe(0n);
  });

  it('starts where the sequence says, not at zero', async () => {
    // The regression that motivated moving off Redis: a counter that restarted from a
    // value already spent handed out an entire block of codes that existed, and every
    // create failed on the unique index.
    const { allocator } = allocatorWith(blockStartingAt(1_000_000));

    expect(await allocator.nextId()).toBe(1_000_000n);
  });

  it('mints codes that are never reserved or profane', async () => {
    const { allocator } = allocatorWith(blockStartingAt(0));

    for (let i = 0; i < 500; i += 1) {
      expect(isDisallowedCode(await allocator.mint())).toBe(false);
    }
  });

  it('mints the code the codec says it should', async () => {
    const { allocator } = allocatorWith(blockStartingAt(0));

    expect(await allocator.mint()).toBe(encodeShortCode(0n));
  });
});
