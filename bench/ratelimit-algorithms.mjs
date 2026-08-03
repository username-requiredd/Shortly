/**
 * Token bucket vs sliding-window counter: throughput, and burst behaviour.
 *
 * Feeds the comparison in docs/adr/0006-token-bucket-over-sliding-window.md. Two things
 * are measured, and the second matters more than the first:
 *
 *   1. Cost per decision, since this runs on the create path.
 *   2. What each does at a window boundary. A fixed-window counter famously admits 2x the
 *      limit across a boundary; the sliding-window counter is supposed to smooth that,
 *      and the token bucket should not have the problem at all.
 *
 * Run: node bench/ratelimit-algorithms.mjs
 */
import Redis from 'ioredis';
import { RateLimiter, rateLimitKey } from '../packages/cache/dist/index.js';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const ITERATIONS = 20_000;

const redis = new Redis(REDIS_URL);

async function throughput(algorithm) {
  const limiter = new RateLimiter({ redis, algorithm });
  // A limit far above the attempt count, so every call does the full read-decide-write
  // rather than short-circuiting on a refusal.
  const rule = { limit: ITERATIONS * 10, windowSeconds: 3_600 };
  const key = rateLimitKey('bench-throughput', `${algorithm}-${Date.now()}`);

  await limiter.check(key, rule); // warm the EVALSHA cache

  const startedAt = process.hrtime.bigint();
  for (let i = 0; i < ITERATIONS; i += 1) {
    await limiter.check(key, rule);
  }
  const perOp = Number(process.hrtime.bigint() - startedAt) / ITERATIONS / 1_000;

  return { algorithm, microsPerDecision: perOp, decisionsPerSecond: 1_000_000 / perOp };
}

/**
 * Burst across a window boundary. Spends the whole limit, waits for the window to turn
 * over, then spends it again, and reports how much got through in that short span.
 */
async function boundaryBurst(algorithm) {
  const limiter = new RateLimiter({ redis, algorithm });
  const windowSeconds = 2;
  const limit = 20;
  const rule = { limit, windowSeconds };
  const key = rateLimitKey('bench-boundary', `${algorithm}-${Date.now()}`);

  let admitted = 0;
  for (let i = 0; i < limit * 2; i += 1) {
    if ((await limiter.check(key, rule)).allowed) admitted += 1;
  }

  // Land just past the boundary.
  await new Promise((resolve) => setTimeout(resolve, windowSeconds * 1_000 + 100));

  let afterBoundary = 0;
  for (let i = 0; i < limit * 2; i += 1) {
    if ((await limiter.check(key, rule)).allowed) afterBoundary += 1;
  }

  return { algorithm, limit, firstWindow: admitted, justAfterBoundary: afterBoundary };
}

const throughputRows = [];
for (const algorithm of ['token-bucket', 'sliding-window']) {
  throughputRows.push(await throughput(algorithm));
}

const burstRows = [];
for (const algorithm of ['token-bucket', 'sliding-window']) {
  burstRows.push(await boundaryBurst(algorithm));
}

process.stdout.write(`${ITERATIONS.toLocaleString()} sequential decisions per algorithm\n\n`);
process.stdout.write('| algorithm | µs per decision | decisions/sec |\n| --- | ---: | ---: |\n');
for (const row of throughputRows) {
  process.stdout.write(
    `| ${row.algorithm} | ${row.microsPerDecision.toFixed(1)} | ${Math.round(row.decisionsPerSecond).toLocaleString()} |\n`,
  );
}

process.stdout.write('\nBurst across a window boundary (limit 20 per 2 s)\n\n');
process.stdout.write('| algorithm | admitted in window 1 | admitted just after boundary |\n');
process.stdout.write('| --- | ---: | ---: |\n');
for (const row of burstRows) {
  process.stdout.write(`| ${row.algorithm} | ${row.firstWindow} | ${row.justAfterBoundary} |\n`);
}

redis.disconnect();
