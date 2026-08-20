/**
 * Adds every live short code in Postgres to the redirect service's Bloom filter.
 *
 *   node tools/bloom-backfill.mjs            # report what is missing, change nothing
 *   node tools/bloom-backfill.mjs --commit   # add the missing codes
 *
 * ## What this repairs
 *
 * The Bloom filter is consulted only for its negative, and that negative is authoritative:
 * a Bloom filter has no false negatives, so `LinkCache.definitelyAbsent` treats
 * `BF.EXISTS -> 0` as proof the code does not exist, 404s the request and writes a negative
 * cache entry. A code missing from a filter that is *marked ready* is therefore a permanent
 * 404 for a link that exists, not a slower correct answer.
 *
 * Two ways a live code goes missing, both seen in this project:
 *
 *   1. `pnpm seed` rebuilds the filter from the codes that seed run created and then writes
 *      the readiness marker. Redis here runs without persistence, so after a restart or
 *      flush the filter is empty; the next seed repopulates it with seeded codes only, and
 *      every link created through the API in between is now absent from a filter readers
 *      trust. Phase 8a found 26 of a 321-code sample in exactly this state.
 *   2. A `BF.ADD` on link creation failed. It is deliberately swallowed so that a cache
 *      problem cannot fail a write, which means the log line is the only warning.
 *
 * ## The other lever
 *
 * If a filter is badly wrong and you want correctness back in one command rather than one
 * scan, delete the readiness marker instead:
 *
 *   redis-cli DEL bf:codes:ready   # then restart the redirect service
 *
 * That disables the pre-check fleet-wide, so every lookup falls through to Postgres —
 * slower, and unambiguously correct. The restart is required because readers latch the flag
 * on connect (`LinkCache.enableBloomIfReady`) rather than checking it per request.
 */
import Redis from 'ioredis';
import pg from 'pg';

const args = process.argv.slice(2);
const commit = args.includes('--commit');

const databaseUrl = process.env.DATABASE_URL;
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';

if (databaseUrl === undefined) {
  process.stderr.write('DATABASE_URL is not set. Source the repo-root .env first.\n');
  process.exit(1);
}

const BLOOM_KEY = 'bf:codes';
const READY_KEY = 'bf:codes:ready';
const CHUNK = 1_000;

const db = new pg.Client({ connectionString: databaseUrl });
await db.connect();
const { rows } = await db.query(
  `SELECT short_code FROM links WHERE deleted_at IS NULL ORDER BY short_code`,
);
await db.end();

const redis = new Redis(redisUrl);

const ready = await redis.exists(READY_KEY);
const filter = await redis.exists(BLOOM_KEY);

process.stdout.write(
  `${rows.length} live code(s) in Postgres; filter ${filter ? 'exists' : 'MISSING'}, ` +
    `readiness marker ${ready ? 'set' : 'absent'}\n`,
);

if (filter === 0) {
  // Creating it here would produce an empty filter that answers "definitely absent" for
  // every code in the database. The seed owns BF.RESERVE and its sizing; this tool only
  // ever adds to a filter that already exists.
  process.stderr.write(
    `${BLOOM_KEY} does not exist. Run \`pnpm seed\` to create and size it rather than ` +
      'letting this tool guess.\n',
  );
  await redis.quit();
  process.exit(1);
}

const missing = [];
for (let i = 0; i < rows.length; i += CHUNK) {
  const chunk = rows.slice(i, i + CHUNK).map((row) => row.short_code);
  const present = await redis.call('BF.MEXISTS', BLOOM_KEY, ...chunk);
  chunk.forEach((code, index) => {
    if (Number(present[index]) === 0) missing.push(code);
  });
}

process.stdout.write(`${missing.length} live code(s) missing from the filter\n`);

if (missing.length > 0) {
  for (const code of missing.slice(0, 10)) process.stdout.write(`  ${code}\n`);
  if (missing.length > 10) process.stdout.write(`  ... and ${missing.length - 10} more\n`);
}

if (missing.length === 0) {
  process.stdout.write('nothing to do\n');
} else if (!commit) {
  // Dry run by default, for the same reason dlq-replay.mjs is: the first thing anyone does
  // with an unfamiliar recovery tool is run it to see what it does.
  process.stdout.write('\nDry run. Re-run with --commit to add them.\n');
} else {
  for (let i = 0; i < missing.length; i += CHUNK) {
    await redis.call('BF.MADD', BLOOM_KEY, ...missing.slice(i, i + CHUNK));
  }
  process.stdout.write(`added ${missing.length} code(s)\n`);

  // Negative cache entries written while the filter was wrong outlive the repair, so the
  // 404s would continue until they expire on their own. Clearing them is the other half of
  // the fix and is easy to forget.
  let cleared = 0;
  for (const code of missing) {
    cleared += await redis.del(`link:${code}`);
  }
  process.stdout.write(`cleared ${cleared} stale cache entr(ies) for those codes\n`);
}

await redis.quit();
