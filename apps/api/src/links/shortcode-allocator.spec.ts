import { ServiceUnavailableException } from '@nestjs/common';
import { encodeShortCode, isDisallowedCode } from '@shortly/core';
import type { RedisService } from '../redis/redis.service';
import { ID_BLOCK_SIZE, ShortCodeAllocator } from './shortcode-allocator';

function allocatorWith(incrby: jest.Mock): { allocator: ShortCodeAllocator; incrby: jest.Mock } {
  const redis = { client: { incrby } } as unknown as RedisService;
  return { allocator: new ShortCodeAllocator(redis), incrby };
}

describe('ShortCodeAllocator', () => {
  it('hands out a contiguous block without touching Redis again', async () => {
    const incrby = jest.fn().mockResolvedValue(ID_BLOCK_SIZE);
    const { allocator } = allocatorWith(incrby);

    const ids: bigint[] = [];
    for (let i = 0; i < ID_BLOCK_SIZE; i += 1) {
      ids.push(await allocator.nextId());
    }

    expect(incrby).toHaveBeenCalledTimes(1);
    expect(incrby).toHaveBeenCalledWith('seq:link-id', ID_BLOCK_SIZE);
    expect(ids[0]).toBe(0n);
    expect(ids[ID_BLOCK_SIZE - 1]).toBe(BigInt(ID_BLOCK_SIZE - 1));
  });

  it('reserves a fresh block only once the current one is exhausted', async () => {
    const incrby = jest
      .fn()
      .mockResolvedValueOnce(ID_BLOCK_SIZE)
      .mockResolvedValueOnce(ID_BLOCK_SIZE * 2);
    const { allocator } = allocatorWith(incrby);

    for (let i = 0; i < ID_BLOCK_SIZE; i += 1) {
      await allocator.nextId();
    }
    expect(incrby).toHaveBeenCalledTimes(1);

    expect(await allocator.nextId()).toBe(BigInt(ID_BLOCK_SIZE));
    expect(incrby).toHaveBeenCalledTimes(2);
  });

  it('collapses concurrent reservations into a single INCRBY', async () => {
    // Without the in-flight guard, fifty simultaneous creates on a cold instance would
    // each reserve their own block and burn 50,000 ids.
    const incrby = jest.fn().mockResolvedValue(ID_BLOCK_SIZE);
    const { allocator } = allocatorWith(incrby);

    const ids = await Promise.all(Array.from({ length: 50 }, () => allocator.nextId()));

    expect(incrby).toHaveBeenCalledTimes(1);
    expect(new Set(ids).size).toBe(50);
  });

  it('never issues the same id twice across a block boundary under concurrency', async () => {
    let counter = 0;
    const incrby = jest.fn().mockImplementation(() => {
      counter += ID_BLOCK_SIZE;
      return Promise.resolve(counter);
    });
    const { allocator } = allocatorWith(incrby);

    const ids = await Promise.all(
      Array.from({ length: ID_BLOCK_SIZE * 3 }, () => allocator.nextId()),
    );

    expect(new Set(ids).size).toBe(ID_BLOCK_SIZE * 3);
  });

  it('refuses to allocate when Redis is unavailable rather than guessing', async () => {
    const incrby = jest.fn().mockRejectedValue(new Error('connection refused'));
    const { allocator } = allocatorWith(incrby);

    await expect(allocator.nextId()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('retries cleanly after a transient Redis failure', async () => {
    const incrby = jest
      .fn()
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValueOnce(ID_BLOCK_SIZE);
    const { allocator } = allocatorWith(incrby);

    await expect(allocator.nextId()).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(await allocator.nextId()).toBe(0n);
  });

  it('mints codes that are never reserved or profane', async () => {
    const incrby = jest.fn().mockResolvedValue(ID_BLOCK_SIZE);
    const { allocator } = allocatorWith(incrby);

    for (let i = 0; i < 500; i += 1) {
      expect(isDisallowedCode(await allocator.mint())).toBe(false);
    }
  });

  it('mints the code the codec says it should', async () => {
    const incrby = jest.fn().mockResolvedValue(ID_BLOCK_SIZE);
    const { allocator } = allocatorWith(incrby);

    expect(await allocator.mint()).toBe(encodeShortCode(0n));
  });
});
