/**
 * §17.7 connection pool sweep, and §17.10 the PgBouncer prepared-statement trap.
 *
 * The sweep answers a question that gets guessed at constantly: what pool size should the
 * application use? The usual instinct is "more connections, more throughput", and it is
 * wrong past a point that has nothing to do with the application and everything to do with
 * how many queries the database can actually run at once. Past that point the extra
 * connections do not queue politely — they contend, and p99 rises while throughput does not.
 *
 * §17.10 then measures what PgBouncer costs to fix it. Transaction pooling cannot keep
 * server-side prepared statements across transactions, so a client that prepares by default
 * — Prisma does — has to be told to stop. The failure mode when it is not told is the point:
 * not a clean error at startup, but intermittent "prepared statement already exists" under
 * concurrency, because it depends on which backend the pooler hands out.
 *
 * Run: node bench/db/pool-sweep.mjs
 */
import pg from 'pg';
import { DATABASE_URL, percentile, out, table, heading, ms } from './lib/harness.mjs';

const DIRECT_URL = DATABASE_URL;
const POOLER_URL =
  process.env.PGBOUNCER_URL ?? 'postgresql://shortly:shortly_local_dev@localhost:6432/shortly';

const DURATION_MS = Number(process.env.DURATION_MS ?? 10_000);
const WARMUP_MS = Number(process.env.WARMUP_MS ?? 3_000);
const SIZES = (process.env.POOL_SIZES ?? '5,10,25,50,100').split(',').map(Number);

out('# §17.7 Connection pool sweep, §17.10 the PgBouncer prepared-statement trap\n\n');

// The redirect resolve query: the one the hot path runs on a cache miss, so the one whose
// concurrency behaviour actually matters.
const RESOLVE_SQL = `
  SELECT id, long_url, is_active, expires_at, max_clicks,
         (password_hash IS NOT NULL) AS has_password
  FROM links WHERE short_code = $1 AND deleted_at IS NULL LIMIT 1`;

const bootstrap = new pg.Pool({ connectionString: DIRECT_URL, max: 2 });
const { rows: sample } = await bootstrap.query(
  `SELECT short_code FROM links WHERE deleted_at IS NULL ORDER BY random() LIMIT 2000`,
);
const codes = sample.map((r) => r.short_code);
await bootstrap.end();

/**
 * Drive `concurrency` workers against a pool for a fixed wall-clock duration.
 *
 * Closed-loop on purpose, and that is a limitation worth naming: each worker waits for its
 * own query before issuing the next, so this cannot exhibit the coordinated-omission problem
 * PLAN.md D13 rejects `constant-vus` for — but it also cannot show what happens when arrivals
 * do not slow down as the server does. It measures saturation behaviour, not user-visible
 * latency under a fixed arrival rate. The k6 scenarios in §19 are where the second question
 * gets asked.
 */
async function drive(url, { poolMax, concurrency, durationMs, warmupMs }) {
  const pool = new pg.Pool({
    connectionString: url,
    max: poolMax,
    connectionTimeoutMillis: 10_000,
  });

  let cursor = 0;
  const nextCode = () => codes[cursor++ % codes.length];
  const samples = [];
  let errors = 0;
  let stop = false;
  let recording = false;

  const worker = async () => {
    while (!stop) {
      const started = process.hrtime.bigint();
      try {
        await pool.query(RESOLVE_SQL, [nextCode()]);
        if (recording) samples.push(Number(process.hrtime.bigint() - started) / 1_000_000);
      } catch (error) {
        errors += 1;
        if (errors <= 3) process.stderr.write(`  ${error.message}\n`);
      }
    }
  };

  const workers = Array.from({ length: concurrency }, () => worker());

  await new Promise((r) => setTimeout(r, warmupMs));
  recording = true;
  const startedAt = process.hrtime.bigint();
  await new Promise((r) => setTimeout(r, durationMs));
  const elapsed = Number(process.hrtime.bigint() - startedAt) / 1e9;
  stop = true;
  await Promise.all(workers);
  await pool.end();

  return {
    rps: samples.length / elapsed,
    p50: percentile(samples, 50),
    p99: percentile(samples, 99),
    errors,
    completed: samples.length,
  };
}

// ---------------------------------------------------------------------------
heading('§17.7 Direct to Postgres');

out(
  `Concurrency is held equal to the pool size, so each step asks the database to run one\n` +
    `more query at once than the last. ${DURATION_MS / 1000}s per step after a ` +
    `${WARMUP_MS / 1000}s warmup.\n\n`,
);

const direct = [];
for (const size of SIZES) {
  direct.push([
    size,
    await drive(DIRECT_URL, {
      poolMax: size,
      concurrency: size,
      durationMs: DURATION_MS,
      warmupMs: WARMUP_MS,
    }),
  ]);
}

table(
  ['pool size', 'throughput (q/s)', 'p50 (ms)', 'p99 (ms)', 'errors'],
  ['r', 'r', 'r', 'r', 'r'],
  direct.map(([size, r]) => [
    size,
    Math.round(r.rps).toLocaleString(),
    ms(r.p50),
    ms(r.p99),
    r.errors,
  ]),
);

const best = direct.reduce((a, b) => (b[1].rps > a[1].rps ? b : a));
const largest = direct[direct.length - 1];
out(
  `Peak throughput is at pool size **${best[0]}**. Going from there to ${largest[0]} changes\n` +
    `throughput by ${(((largest[1].rps - best[1].rps) / best[1].rps) * 100).toFixed(1)}% while ` +
    `p99 moves from ${ms(best[1].p99)} ms to ${ms(largest[1].p99)} ms — ` +
    `**${(largest[1].p99 / best[1].p99).toFixed(1)}×**.\n\n`,
);

// ---------------------------------------------------------------------------
heading('§17.7b The same sweep through PgBouncer');

out(
  'Same client concurrency, but PgBouncer holds `DEFAULT_POOL_SIZE=25` backends regardless.\n' +
    'The application keeps its large pool and the database stops seeing it.\n\n',
);

const pooled = [];
for (const size of SIZES) {
  pooled.push([
    size,
    await drive(POOLER_URL, {
      poolMax: size,
      concurrency: size,
      durationMs: DURATION_MS,
      warmupMs: WARMUP_MS,
    }),
  ]);
}

table(
  ['client pool size', 'throughput (q/s)', 'p50 (ms)', 'p99 (ms)', 'errors'],
  ['r', 'r', 'r', 'r', 'r'],
  pooled.map(([size, r]) => [
    size,
    Math.round(r.rps).toLocaleString(),
    ms(r.p50),
    ms(r.p99),
    r.errors,
  ]),
);

table(
  ['pool size', 'direct p99 (ms)', 'pooled p99 (ms)', 'direct q/s', 'pooled q/s'],
  ['r', 'r', 'r', 'r', 'r'],
  SIZES.map((size, i) => [
    size,
    ms(direct[i][1].p99),
    ms(pooled[i][1].p99),
    Math.round(direct[i][1].rps).toLocaleString(),
    Math.round(pooled[i][1].rps).toLocaleString(),
  ]),
);

// ---------------------------------------------------------------------------
heading('§17.10 The prepared-statement trap');

out(
  'node-postgres only prepares when a query is given a `name`, so the sweep above used the\n' +
    'unnamed protocol throughout and never hit this. Naming the statement is what Prisma does\n' +
    'by default, and it is what breaks.\n\n',
);

/** Issue N concurrent named-statement queries and report what happens. */
async function namedStatements(url, concurrency = 20) {
  const pool = new pg.Pool({ connectionString: url, max: concurrency });
  const errors = [];
  let ok = 0;

  await Promise.all(
    Array.from({ length: concurrency * 5 }, async (_, i) => {
      try {
        await pool.query({
          name: 'resolve_link',
          text: RESOLVE_SQL,
          values: [codes[i % codes.length]],
        });
        ok += 1;
      } catch (error) {
        errors.push(error.message);
      }
    }),
  );

  await pool.end();
  return { ok, errors };
}

const directNamed = await namedStatements(DIRECT_URL);
const pooledNamed = await namedStatements(POOLER_URL);

table(
  ['target', 'succeeded', 'failed', 'first error'],
  ['l', 'r', 'r', 'l'],
  [
    ['direct to Postgres', directNamed.ok, directNamed.errors.length, directNamed.errors[0] ?? '—'],
    [
      'through PgBouncer (transaction mode)',
      pooledNamed.ok,
      pooledNamed.errors.length,
      pooledNamed.errors[0] ?? '—',
    ],
  ],
);

out(
  pooledNamed.errors.length > 0
    ? '\nThat is the trap, reproduced. The fix is `?pgbouncer=true` on the Prisma URL, which\n' +
        'disables prepared statements; the cost is that every query is parsed and planned on\n' +
        'every execution.\n\n'
    : '\nNo failure was reproduced here — this build of PgBouncer tolerated the named\n' +
        'statements. Reported as measured; the hazard is still real for `MAX_PREPARED_STATEMENTS=0`\n' +
        'deployments and the Prisma setting stays on.\n\n',
);
