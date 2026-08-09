/**
 * Seeds N links whose short codes come from the real codec, so that every phase
 * benchmarks against the same dataset and the numbers stay comparable.
 *
 * Also writes the code list to bench/data/codes.txt for k6, and advances the Redis id
 * counter past the seeded range — otherwise the API would start minting from id 0 and
 * collide with everything seeded here on its first thousand creates.
 *
 * Insert strategy note: createMany batches into multi-row INSERTs, which is plenty for
 * a hundred thousand rows. The COPY path that brief §5 requires is for the 50M click
 * rows in Phase 5, where the difference stops being academic; it is measured there.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PrismaClient } from '@prisma/client';
import { bloomReadyKey, cacheKeys } from '@shortly/cache';
import { encodeShortCode, isDisallowedCode } from '@shortly/core';
import Redis from 'ioredis';

const BATCH_SIZE = 5_000;

function parseArgs(argv: string[]): { count: number; out: string } {
  let count = 100_000;
  let out = path.resolve(__dirname, '../../../bench/data/codes.txt');

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--count' && argv[i + 1] !== undefined) {
      count = Number(argv[i + 1]);
      i += 1;
    }
    if (argv[i] === '--out' && argv[i + 1] !== undefined) {
      out = path.resolve(String(argv[i + 1]));
      i += 1;
    }
  }

  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`--count must be a positive integer, received ${count}`);
  }

  return { count, out };
}

async function main(): Promise<void> {
  const { count, out } = parseArgs(process.argv.slice(2));
  const prisma = new PrismaClient();
  const redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');

  const startedAt = Date.now();
  const codes: string[] = [];

  try {
    for (let start = 0; start < count; start += BATCH_SIZE) {
      const end = Math.min(start + BATCH_SIZE, count);
      const rows: { shortCode: string; longUrl: string; title: string }[] = [];

      for (let id = start; id < end; id += 1) {
        const shortCode = encodeShortCode(BigInt(id));

        // Mirror what the allocator does, so the seeded set is exactly the set of codes
        // the running system could have produced.
        if (isDisallowedCode(shortCode)) {
          continue;
        }

        rows.push({
          shortCode,
          longUrl: `https://example.com/seed/${id}`,
          title: `Seed link ${id}`,
        });
        codes.push(shortCode);
      }

      await prisma.link.createMany({ data: rows, skipDuplicates: true });
      process.stdout.write(`  seeded ${end}/${count}\r`);
    }

    await mkdir(path.dirname(out), { recursive: true });
    await writeFile(out, `${codes.join('\n')}\n`, 'utf8');

    // Push the sequence past everything just seeded, so the API never mints a code this
    // script already used.
    //
    // setval, not a bare comparison: the sequence is the durable record of what has been
    // issued, and `is_called = true` means the next nextval() returns a value strictly
    // greater than what is passed here. GREATEST keeps it monotonic — a re-run with a
    // smaller --count must never move it backwards, because that is precisely the bug that
    // moving off the Redis counter fixed.
    const rows = await prisma.$queryRaw<{ value: bigint }[]>`
      SELECT setval('link_id_seq', GREATEST(last_value, ${count}::bigint), true) AS value
      FROM link_id_seq
    `;
    const value = rows[0]?.value;

    await populateBloomFilter(redis, codes);

    const seconds = ((Date.now() - startedAt) / 1_000).toFixed(1);
    process.stdout.write(
      `\nseeded ${codes.length} links in ${seconds}s\n` +
        `codes written to ${out}\n` +
        `link_id_seq is now ${value}\n`,
    );
  } finally {
    await prisma.$disconnect();
    redis.disconnect();
  }
}

/**
 * Fills the Bloom filter and then, only once every code is in, writes the readiness
 * marker that lets readers trust its negatives.
 *
 * The ordering matters more than it looks. A reader that trusts a half-populated filter
 * answers "definitely absent" for links that exist — turning a cache optimisation into a
 * 404 for real traffic. The marker is written last and separately for exactly that
 * reason; see LinkCache.enableBloomIfReady.
 */
async function populateBloomFilter(redis: Redis, codes: string[]): Promise<void> {
  const CHUNK = 1_000;

  try {
    // 0.1% false positives at a million codes. A false positive costs one database query
    // that we were going to make anyway; there are no false negatives, which is the only
    // property the read path depends on.
    await redis.call('BF.RESERVE', cacheKeys.bloomCodes, '0.001', '1000000');
  } catch (error) {
    // Already reserved is the normal case on a re-run.
    if (!String(error).toLowerCase().includes('exists')) {
      throw error;
    }
  }

  for (let i = 0; i < codes.length; i += CHUNK) {
    await redis.call('BF.MADD', cacheKeys.bloomCodes, ...codes.slice(i, i + CHUNK));
  }

  await redis.set(bloomReadyKey(), '1');
  process.stdout.write(`bloom filter populated with ${codes.length} codes and marked ready\n`);
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
