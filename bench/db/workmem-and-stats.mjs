/**
 * §17.11 work_mem and sort spill, and §17.13 pg_stat_statements top-N.
 *
 * Two small measurements that need no setup, grouped so they share one connection.
 *
 * §17.11 is the clearest example in the whole checklist of a plan changing shape rather than
 * getting incrementally faster. Below a threshold Postgres sorts on disk with an external
 * merge sort; above it the same query sorts in memory with quicksort. Nothing about the
 * query, the data or the indexes changes — only how much memory the sort is allowed.
 *
 * §17.13 is the counterweight to every other section here. Everything else in this document
 * is a query someone chose to look at. pg_stat_statements has been recording since Phase 0
 * (see the compose command for the Postgres service) and does not care what anyone found
 * interesting.
 *
 * Run: node bench/db/workmem-and-stats.mjs
 */
import {
  pool,
  explain,
  planTime,
  percentile,
  out,
  table,
  codeBlock,
  heading,
  ms,
} from './lib/harness.mjs';

const db = pool({ max: 2, statement_timeout: 30 * 60 * 1000 });
// Session state again: SET work_mem has to land on the connection that then runs the query.
const client = await db.connect();

out('# §17.11 work_mem and sort spill, §17.13 pg_stat_statements\n\n');

// ---------------------------------------------------------------------------
heading('§17.11 The same sort, on disk and in memory');

// A sort large enough to spill at small work_mem but fit at large.
//
// Note what is *not* here: a LIMIT. The first version of this section ordered the 30-day
// per-link totals and took the top ten, which is the shape /me/stats used before §17.14
// replaced it — and the planner turned it into a top-N heapsort needing 25 kB, which fits at
// every setting and spills at none. A LIMIT over a sort is not a sort of the whole input, and
// only the latter can spill.
//
// The outer count(*) keeps the result set to one row: the point is the sort, and shipping
// 100k rows to the client would put the measurement in the network rather than in Postgres.
const SORT_SQL = `
  SELECT count(*) FROM (
    SELECT link_id, sum(count)::bigint AS clicks
    FROM click_rollups_link_daily
    WHERE bucket_day >= current_date - 30 AND bucket_day <= current_date AND is_bot = false
    GROUP BY link_id
  ) t`;

out('```sql\n' + SORT_SQL.trim() + '\n```\n\n');

// The planner will happily use a hash aggregate and skip the sort entirely, which is the
// right choice and the wrong demonstration. Turning it off forces a GroupAggregate, which
// has to sort its input — ~1.9M rows for the 30-day window — and that is what spills.
await client.query('SET enable_hashagg = off');

const settings = ['1MB', '4MB', '16MB', '64MB', '256MB'];
const rows = [];
let firstPlan = '';
let lastPlan = '';

for (const wm of settings) {
  await client.query(`SET work_mem = '${wm}'`);

  const samples = [];
  let plan = '';
  for (let i = 0; i < 3; i += 1) {
    plan = await explain(client, SORT_SQL);
    samples.push(planTime(plan));
  }

  // "Sort Method: external merge  Disk: 123456kB" or "quicksort  Memory: 1234kB"
  const method = /Sort Method: ([^\n]+)/.exec(plan);
  rows.push([wm, method === null ? 'no sort node' : method[1].trim(), percentile(samples, 50)]);

  if (firstPlan === '') firstPlan = plan;
  lastPlan = plan;
}

table(
  ['work_mem', 'sort method', 'execution median (ms)'],
  ['l', 'l', 'r'],
  rows.map(([wm, method, t]) => [wm, method, ms(t)]),
);

const spilled = rows.find((r) => /external/.test(r[1]));
const inMemory = rows.find((r) => /quicksort|top-N/.test(r[1]));
if (spilled !== undefined && inMemory !== undefined) {
  out(
    `Going from ${spilled[0]} to ${inMemory[0]} of \`work_mem\` moves the sort off disk and ` +
      `makes the query **${(spilled[2] / inMemory[2]).toFixed(1)}×** faster. Same query, same\n` +
      `data, same indexes.\n\n`,
  );
} else {
  out(
    '_No spill/in-memory pair was observed across the range tested — the sort either fit at\n' +
      'every setting or spilled at all of them. Reported as measured rather than tuned until\n' +
      'it produced the expected shape._\n\n',
  );
}

out(`**At ${settings[0]}:**\n\n`);
codeBlock(firstPlan);
out(`**At ${settings[settings.length - 1]}:**\n\n`);
codeBlock(lastPlan);

await client.query('RESET ALL');

// ---------------------------------------------------------------------------
heading('§17.13 pg_stat_statements, top by total time');

const { rows: since } = await db.query(`SELECT stats_reset FROM pg_stat_statements_info`);
if (since.length > 0 && since[0].stats_reset !== null) {
  out(`Statistics collected since ${new Date(since[0].stats_reset).toISOString()}.\n\n`);
}

/** Collapse whitespace so a 12-line query fits a table cell without losing its shape. */
const oneLine = (q) => q.replace(/\s+/g, ' ').trim();
const truncate = (q, n = 110) => (q.length <= n ? q : `${q.slice(0, n)}…`);

const byTotal = await db.query(`
  SELECT query, calls, total_exec_time, mean_exec_time, rows,
         shared_blks_read, shared_blks_hit
  FROM pg_stat_statements
  WHERE query NOT LIKE '%pg_stat_statements%'
    AND query NOT LIKE 'EXPLAIN%'
  ORDER BY total_exec_time DESC
  LIMIT 10`);

table(
  ['query', 'calls', 'total (ms)', 'mean (ms)', 'rows'],
  ['l', 'r', 'r', 'r', 'r'],
  byTotal.rows.map((r) => [
    `\`${truncate(oneLine(r.query))}\``,
    Number(r.calls).toLocaleString(),
    ms(Number(r.total_exec_time)),
    ms(Number(r.mean_exec_time)),
    Number(r.rows).toLocaleString(),
  ]),
);

out('\nTop by *mean* time — the slow-per-call queries, which the total-time ranking hides:\n\n');

const byMean = await db.query(`
  SELECT query, calls, mean_exec_time, total_exec_time
  FROM pg_stat_statements
  WHERE query NOT LIKE '%pg_stat_statements%'
    AND query NOT LIKE 'EXPLAIN%'
    AND calls > 1
  ORDER BY mean_exec_time DESC
  LIMIT 10`);

table(
  ['query', 'calls', 'mean (ms)', 'total (ms)'],
  ['l', 'r', 'r', 'r'],
  byMean.rows.map((r) => [
    `\`${truncate(oneLine(r.query))}\``,
    Number(r.calls).toLocaleString(),
    ms(Number(r.mean_exec_time)),
    ms(Number(r.total_exec_time)),
  ]),
);

// Cache hit ratio per statement is the other thing this view is for: a query with a low hit
// ratio is doing physical I/O, which on this box is the difference between milliseconds and
// minutes.
const { rows: io } = await db.query(`
  SELECT sum(shared_blks_hit)::bigint AS hit, sum(shared_blks_read)::bigint AS read
  FROM pg_stat_statements`);
const hit = Number(io[0].hit);
const read = Number(io[0].read);
out(
  `\nAcross every recorded statement: ${hit.toLocaleString()} buffer hits, ` +
    `${read.toLocaleString()} reads — a ${((hit / (hit + read)) * 100).toFixed(2)}% buffer cache ` +
    `hit ratio.\n\n`,
);

client.release();
await db.end();
