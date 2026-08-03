/**
 * Proves the limiter is exact, not approximately exact, under concurrency.
 *
 * Fifty independent Redis connections fire simultaneously at a single key with a known
 * limit. Exactly `limit` requests must be allowed — not "about" that many.
 *
 * This is the test that justifies the Lua. A read-modify-write from the application
 * (GET the count, decide, SET it back) has a window between the read and the write, and
 * that window is precisely when concurrent traffic arrives. Every one of those fifty
 * connections would read the same count and every one would conclude it had room. The
 * script closes the window because Redis runs it atomically.
 *
 * Run: node bench/ratelimit-exactness.mjs
 * Requires: docker compose up -d, pnpm build
 */
import Redis from 'ioredis';
import { RateLimiter, rateLimitKey } from '../packages/cache/dist/index.js';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
const CONNECTIONS = 50;
const LIMIT = 100;
const ATTEMPTS = 500;

async function run(algorithm) {
  const clients = Array.from({ length: CONNECTIONS }, () => new Redis(REDIS_URL));
  const limiters = clients.map((redis) => new RateLimiter({ redis, algorithm }));
  const key = rateLimitKey('exactness', `${algorithm}-${Date.now()}`);
  const rule = { limit: LIMIT, windowSeconds: 3600 };

  try {
    await Promise.all(clients.map((c) => c.ping()));

    // Fire everything at once, spread across all fifty connections.
    const results = await Promise.all(
      Array.from({ length: ATTEMPTS }, (_, i) => limiters[i % CONNECTIONS].check(key, rule)),
    );

    const allowed = results.filter((r) => r.allowed).length;
    const degraded = results.filter((r) => r.degraded).length;

    return { algorithm, allowed, refused: ATTEMPTS - allowed, degraded, exact: allowed === LIMIT };
  } finally {
    for (const client of clients) client.disconnect();
  }
}

const rows = [];
for (const algorithm of ['token-bucket', 'sliding-window']) {
  rows.push(await run(algorithm));
}

process.stdout.write(
  `${CONNECTIONS} concurrent connections, ${ATTEMPTS} simultaneous attempts, limit ${LIMIT}\n\n`,
);
process.stdout.write('| algorithm | allowed | refused | expected | exact |\n');
process.stdout.write('| --- | ---: | ---: | ---: | --- |\n');

let ok = true;
for (const row of rows) {
  if (!row.exact) ok = false;
  process.stdout.write(
    `| ${row.algorithm} | ${row.allowed} | ${row.refused} | ${LIMIT} | ${row.exact ? 'yes' : 'NO'} |\n`,
  );
}

process.stdout.write(
  ok ? '\nPASS: both limiters are exact\n' : '\nFAIL: a limiter over-admitted\n',
);
process.exit(ok ? 0 : 1);
