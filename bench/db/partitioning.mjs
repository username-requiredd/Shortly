/**
 * §17.2 partition pruning and §17.3 BRIN vs btree on occurred_at.
 *
 * Both are properties of the same column, so they are measured in one script against the
 * same 50M-row table in the same cache state.
 *
 * §17.2 is a failure-mode demonstration, not a tuning exercise. The predicate that prunes
 * and the predicate that does not are semantically identical; the difference is whether the
 * planner can *prove* a partition is irrelevant. Wrapping the partition key in a function,
 * or comparing it to a value of the wrong type, silently turns a one-partition scan into a
 * six-partition scan, and nothing in the query text looks wrong.
 *
 * §17.3 exists because click_events already ships a BRIN index on occurred_at with
 * pages_per_range=32, and that choice was never justified with a number.
 *
 * Run: node bench/db/partitioning.mjs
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

// A generous statement timeout: the un-pruned variants scan tens of millions of rows on a
// box that Phase 5 established is I/O-bound at this scale.
const db = pool({ max: 2, statement_timeout: 30 * 60 * 1000 });

out('# §17.2 Partition pruning, §17.3 BRIN vs btree\n\n');

const { rows: parts } = await db.query(`
  SELECT c.relname AS partition,
         pg_size_pretty(pg_total_relation_size(c.oid)) AS size,
         (SELECT reltuples::bigint FROM pg_class WHERE oid = c.oid) AS approx_rows
  FROM pg_partition_tree('click_events') t
  JOIN pg_class c ON c.oid = t.relid
  WHERE t.isleaf
  ORDER BY c.relname`);

table(
  ['partition', 'size', 'approx rows'],
  ['l', 'r', 'r'],
  parts.map((p) => [p.partition, p.size, Number(p.approx_rows).toLocaleString()]),
);

// A window entirely inside one partition, so a pruning planner has five partitions to
// discard. July is the largest partition, which makes the un-pruned case as unflattering as
// it honestly can be.
const FROM = '2026-07-10 00:00:00+00';
const TO = '2026-07-11 00:00:00+00';

heading('§17.2 Pruning: three ways to ask the same question');

/**
 * Count the partitions the executor actually touched. `never executed` subplans still appear
 * in the plan text under run-time pruning, so counting "Scan on click_events_" lines
 * overstates the work; the honest count excludes them.
 */
function partitionsScanned(plan) {
  const lines = plan.split('\n');
  let scanned = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (!/on click_events_\d{4}_\d{2}/.test(lines[i])) continue;
    if (/never executed/.test(lines[i])) continue;
    scanned += 1;
  }
  return scanned;
}

const variants = [
  {
    label: 'partition key in the predicate',
    note: 'prunes to one partition',
    sql: `SELECT count(*) FROM click_events
          WHERE occurred_at >= '${FROM}'::timestamptz AND occurred_at < '${TO}'::timestamptz`,
  },
  {
    label: 'partition key wrapped in date_trunc',
    note: 'the failure mode',
    sql: `SELECT count(*) FROM click_events
          WHERE date_trunc('day', occurred_at) = '${FROM}'::timestamptz`,
  },
  {
    label: 'no partition key at all',
    note: 'filtering on link_id only',
    sql: `SELECT count(*) FROM click_events
          WHERE link_id = (SELECT link_id FROM click_rollups_daily
                           GROUP BY link_id ORDER BY sum(count) DESC LIMIT 1)`,
  },
];

// Three runs each, median reported. A single run of these swings by 7× depending on how much
// of the partition is already in shared_buffers — the first draft of this script reported
// 6,334 ms and 878 ms for the *same* pruned query on two consecutive runs.
const pruneRows = [];
for (const v of variants) {
  const samples = [];
  let plan = '';
  for (let i = 0; i < 3; i += 1) {
    plan = await explain(db, v.sql);
    samples.push(planTime(plan));
  }
  pruneRows.push([
    v.label,
    v.note,
    partitionsScanned(plan),
    percentile(samples, 50),
    plan,
    samples,
  ]);
}

table(
  ['query', '', 'partitions scanned', 'execution median (ms)', 'spread (ms)'],
  ['l', 'l', 'r', 'r', 'r'],
  pruneRows.map(([label, note, n, t, , samples]) => [
    label,
    note,
    `${n} of ${parts.length}`,
    ms(t),
    `${ms(Math.min(...samples))}–${ms(Math.max(...samples))}`,
  ]),
);

for (const [label, , , , plan] of pruneRows) {
  out(`**${label}:**\n\n`);
  codeBlock(plan);
}

// ---------------------------------------------------------------------------
heading('§17.3 BRIN vs btree on occurred_at');

out(
  'The BRIN index already exists on every partition. The btree is built here for the\n' +
    'comparison and dropped again — a permanent btree on `occurred_at` is one of the indexes\n' +
    '§17.12 argues against.\n\n',
);

const PARTITION = parts.reduce((a, b) => (Number(a.approx_rows) > Number(b.approx_rows) ? a : b));
out(`Measured on \`${PARTITION.partition}\` (${PARTITION.size}, the largest partition).\n\n`);

// `is_bot` is in no index on this table, so every access path has to visit the heap. That
// matters: the first version of this section counted rows with `count(*), min, max`, which
// any btree can answer index-only — and the planner duly answered it from the *primary key*
// rather than from either index under test, so the row labelled "BRIN" was not using BRIN.
// A predicate that forces heap access is the only fair comparison, because forcing heap
// access is what BRIN always does.
const RANGE_SQL = `SELECT count(*) FROM ${PARTITION.partition}
  WHERE occurred_at >= '${FROM}'::timestamptz AND occurred_at < '${TO}'::timestamptz
    AND is_bot = false`;

// One pinned connection for this whole section. `SET enable_seqscan = off` is session state,
// and `pool.query` hands out whichever connection is free — so the SET and the query it is
// supposed to constrain can land on different backends, and the setting silently does
// nothing. Every forced-path measurement below therefore runs on `client`, not on the pool.
const client = await db.connect();

async function timedPlan(sql, runs = 3) {
  const samples = [];
  let last = '';
  for (let i = 0; i < runs; i += 1) {
    last = await explain(client, sql);
    samples.push(planTime(last));
  }
  return { median: percentile(samples, 50), plan: last, samples };
}

const sizeOf = async (rel) => {
  const { rows } = await db.query(
    `SELECT pg_size_pretty(pg_relation_size($1::regclass)) AS pretty,
            pg_relation_size($1::regclass) AS bytes`,
    [rel],
  );
  return rows[0];
};

/**
 * Force one access path and check the plan actually used it.
 *
 * The enable_* settings are cost penalties, not prohibitions, so a "forced" plan can quietly
 * fall back to the path being excluded. Claiming a number for BRIN that was produced by a
 * sequential scan is worse than having no number, so the expected node is asserted.
 */
async function forcedPath({ label, settings, expect }) {
  await client.query('RESET ALL');
  for (const s of settings) await client.query(`SET ${s}`);
  const result = await timedPlan(RANGE_SQL);
  await client.query('RESET ALL');

  if (!expect.test(result.plan)) {
    process.stderr.write(`\n${label}: expected ${expect} in the plan but got:\n${result.plan}\n`);
    process.exit(1);
  }
  return { label, ...result };
}

const brinSize = await sizeOf(`${PARTITION.partition}_occurred_brin`);

// Sequential scan: the floor. No index at all.
const seq = await forcedPath({
  label: 'sequential scan',
  settings: ['enable_indexscan = off', 'enable_indexonlyscan = off', 'enable_bitmapscan = off'],
  expect: /Seq Scan on/,
});

// BRIN is only reachable through a bitmap heap scan, so index scans must be off and bitmap
// scans on. The pkey is excluded too — otherwise the planner uses it instead.
const brin = await forcedPath({
  label: 'BRIN (pages_per_range=32)',
  settings: ['enable_indexscan = off', 'enable_indexonlyscan = off', 'enable_seqscan = off'],
  expect: /Bitmap Index Scan on click_events_\d{4}_\d{2}_occurred_brin/,
});

// btree, built for the comparison and dropped afterwards.
const btreeName = `${PARTITION.partition}_occurred_btree_tmp`;
const btStart = process.hrtime.bigint();
await db.query(
  `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${btreeName} ON ${PARTITION.partition} (occurred_at)`,
);
const btBuildMs = Number(process.hrtime.bigint() - btStart) / 1_000_000;
await db.query(`ANALYZE ${PARTITION.partition}`);
const btreeSize = await sizeOf(btreeName);

const btree = await forcedPath({
  label: 'btree',
  settings: ['enable_seqscan = off'],
  expect: new RegExp(`(Index|Bitmap Index) Scan (using|on) ${btreeName}`),
});

// What the planner picks when nothing is forced — the number that actually applies in
// production, which is not necessarily any of the three above. Taken with the temporary
// btree already dropped, since the point is to describe the shipped schema.
await db.query(`DROP INDEX CONCURRENTLY IF EXISTS ${btreeName}`);
await db.query(`ANALYZE ${PARTITION.partition}`);
await client.query('RESET ALL');
const chosen = await timedPlan(RANGE_SQL);
const chosenNode =
  /(Seq Scan|Bitmap Index Scan on \w+|Index Only Scan using \w+|Index Scan using \w+)/.exec(
    chosen.plan,
  );

table(
  ['access path', 'index size', 'build time', 'range scan median (ms)', 'spread (ms)'],
  ['l', 'r', 'r', 'r', 'r'],
  [
    ['sequential scan', '—', '—', ms(seq.median), spread(seq.samples)],
    [
      'BRIN (pages_per_range=32)',
      brinSize.pretty,
      'shipped',
      ms(brin.median),
      spread(brin.samples),
    ],
    ['btree', btreeSize.pretty, `${ms(btBuildMs)} ms`, ms(btree.median), spread(btree.samples)],
    [
      `planner's choice (${chosenNode === null ? '?' : chosenNode[1]})`,
      '—',
      '—',
      ms(chosen.median),
      spread(chosen.samples),
    ],
  ],
);

function spread(samples) {
  return `${ms(Math.min(...samples))}–${ms(Math.max(...samples))}`;
}

out(
  `The btree is **${(Number(btreeSize.bytes) / Number(brinSize.bytes)).toFixed(0)}×** the size ` +
    `of the BRIN.\n\n`,
);

out('**BRIN plan:**\n\n');
codeBlock(brin.plan);
out('**btree plan:**\n\n');
codeBlock(btree.plan);
out("**planner's choice, temporary btree dropped:**\n\n");
codeBlock(chosen.plan);

client.release();
await db.end();
