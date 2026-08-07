/**
 * Analytics read performance, and the number that justifies the rollup tables existing.
 *
 * Two things are measured:
 *
 *   1. The API endpoints, end to end, against the real dataset. The target is p95 < 200 ms
 *      over 50M click rows.
 *   2. The same question asked of the rollups and of the raw events. That comparison is
 *      the entire argument for pre-aggregation, and asserting it without a number would be
 *      exactly the kind of claim this repo does not make.
 *
 * Run: node bench/analytics-queries.mjs
 */
import pg from 'pg';

// 3001, not 3000: compose publishes the api container's 3000 on 3001 to stay clear of
// whatever else is using the default Node port on the host. Pointing at 3000 does not fail
// loudly — it finds some other dev server and dies parsing HTML as JSON.
const API = process.env.API_URL ?? 'http://localhost:3001/api/v1';
const DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgresql://shortly:shortly_local_dev@localhost:5434/shortly?schema=public';

const RUNS = Number(process.env.RUNS ?? 30);
const WARMUP = 5;

const db = new pg.Pool({ connectionString: DATABASE_URL, max: 4 });

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[index];
};

async function timeIt(label, fn, runs = RUNS, warmup = WARMUP) {
  for (let i = 0; i < warmup; i += 1) await fn();

  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    const started = process.hrtime.bigint();
    await fn();
    samples.push(Number(process.hrtime.bigint() - started) / 1_000_000);
  }

  return {
    label,
    p50: percentile(samples, 50),
    p95: percentile(samples, 95),
    max: Math.max(...samples),
  };
}

// The busiest links, because they are the ones with enough rows for a query to be slow.
const { rows: hotLinks } = await db.query(`
  SELECT link_id, sum(count)::bigint AS clicks
  FROM click_rollups_daily
  GROUP BY link_id
  ORDER BY clicks DESC
  LIMIT 5
`);

if (hotLinks.length === 0) {
  process.stderr.write('no rollup data — run `pnpm seed:bulk` first\n');
  process.exit(1);
}

const linkId = hotLinks[0].link_id;
process.stdout.write(
  `busiest link ${linkId} with ${Number(hotLinks[0].clicks).toLocaleString()} clicks\n\n`,
);

const get = (path) => fetch(`${API}${path}`).then((r) => r.json());

const apiResults = [];
apiResults.push(await timeIt('GET /links/:id/stats (30d)', () => get(`/links/${linkId}/stats`)));
apiResults.push(
  await timeIt('GET /links/:id/timeseries (30d, day, UTC)', () =>
    get(`/links/${linkId}/timeseries?granularity=day`),
  ),
);
apiResults.push(
  await timeIt('GET /links/:id/timeseries (30d, day, Asia/Tokyo)', () =>
    get(`/links/${linkId}/timeseries?granularity=day&timezone=Asia/Tokyo`),
  ),
);
apiResults.push(
  await timeIt('GET /links/:id/timeseries (7d, hour)', () =>
    get(`/links/${linkId}/timeseries?granularity=hour&from=${sevenDaysAgo()}`),
  ),
);
apiResults.push(
  await timeIt('GET /links/:id/breakdown?dimension=country', () =>
    get(`/links/${linkId}/breakdown?dimension=country`),
  ),
);
apiResults.push(
  await timeIt('GET /links/:id/breakdown?dimension=referrer', () =>
    get(`/links/${linkId}/breakdown?dimension=referrer`),
  ),
);
apiResults.push(await timeIt('GET /me/stats (30d)', () => get(`/me/stats`)));

function sevenDaysAgo() {
  return new Date(Date.now() - 7 * 24 * 3_600 * 1_000).toISOString();
}

process.stdout.write(`API endpoints, ${RUNS} runs after ${WARMUP} warmup\n\n`);
process.stdout.write('| endpoint | p50 (ms) | p95 (ms) | max (ms) | under 200ms |\n');
process.stdout.write('| --- | ---: | ---: | ---: | --- |\n');
let allPass = true;
for (const row of apiResults) {
  const pass = row.p95 < 200;
  if (!pass) allPass = false;
  process.stdout.write(
    `| ${row.label} | ${row.p50.toFixed(1)} | ${row.p95.toFixed(1)} | ${row.max.toFixed(1)} | ${pass ? 'yes' : 'NO'} |\n`,
  );
}

// ---------------------------------------------------------------------------
// The comparison the rollups exist for.
// ---------------------------------------------------------------------------

const from = new Date(Date.now() - 30 * 24 * 3_600 * 1_000).toISOString();

const rollupQuery = () =>
  db.query(
    `SELECT bucket_day, sum(count) AS clicks
     FROM click_rollups_daily
     WHERE link_id = $1 AND bucket_day >= $2::date AND is_bot = false
     GROUP BY bucket_day ORDER BY bucket_day`,
    [linkId, from],
  );

const rawQuery = () =>
  db.query(
    `SELECT date_trunc('day', occurred_at) AS bucket_day, count(*) AS clicks
     FROM click_events
     WHERE link_id = $1 AND occurred_at >= $2 AND is_bot = false
     GROUP BY 1 ORDER BY 1`,
    [linkId, from],
  );

process.stdout.write('\n\nSame question, both ways: daily clicks for one link over 30 days\n\n');

// The raw side is measured over far fewer iterations than the API endpoints. At this scale
// one raw aggregation takes minutes, so the 30-run treatment that is right for a 20 ms
// endpoint would put this section alone over an hour — and a p95 across 30 samples of a
// query whose runtime is dominated by a sequential scan tells you nothing the p50 does not.
const RAW_RUNS = Number(process.env.RAW_RUNS ?? 3);

const comparison = [
  await timeIt('click_rollups_daily', rollupQuery),
  await timeIt('click_events (raw)', rawQuery, RAW_RUNS, 1),
];

process.stdout.write('| source | p50 (ms) | p95 (ms) |\n| --- | ---: | ---: |\n');
for (const row of comparison) {
  process.stdout.write(`| ${row.label} | ${row.p50.toFixed(1)} | ${row.p95.toFixed(1)} |\n`);
}
const speedup = comparison[1].p50 / comparison[0].p50;
process.stdout.write(`\nrollups are **${speedup.toFixed(1)}x** faster at p50\n`);

// click_events is partitioned, and pg_total_relation_size on the parent returns the size of
// the parent alone — which holds no rows, so it reported "0 bytes" for a table with tens of
// millions of rows in it. pg_partition_tree walks the parent and its partitions; for the
// unpartitioned rollup tables it returns the single relation, so one query covers both.
// click_events is partitioned, and pg_total_relation_size on the parent returns the size of
// the parent alone — which holds no rows, so it reported "0 bytes" for a table with tens of
// millions of rows in it. pg_partition_tree sums the partitions, but it returns *no rows*
// for an ordinary table, so it cannot be applied uniformly: branching on relkind is what
// makes one query cover both shapes.
const { rows: sizes } = await db.query(`
  SELECT r.relation,
         pg_size_pretty(
           CASE WHEN c.relkind = 'p'
                THEN (SELECT sum(pg_total_relation_size(relid)) FROM pg_partition_tree(c.oid))
                ELSE pg_total_relation_size(c.oid)
           END
         ) AS size
  FROM (VALUES ('click_events'),
               ('click_rollups_hourly'),
               ('click_rollups_daily'),
               ('click_rollups_link_daily'),
               ('click_rollups_workspace_daily')) AS r(relation)
  JOIN pg_class c ON c.oid = r.relation::regclass
  ORDER BY CASE WHEN c.relkind = 'p'
                THEN (SELECT sum(pg_total_relation_size(relid)) FROM pg_partition_tree(c.oid))
                ELSE pg_total_relation_size(c.oid) END DESC
`);
process.stdout.write('\n| relation | total size |\n| --- | ---: |\n');
for (const row of sizes) {
  process.stdout.write(`| ${row.relation} | ${row.size} |\n`);
}

const { rows: counts } = await db.query(`
  SELECT (SELECT count(*) FROM click_events)::bigint AS events,
         (SELECT count(*) FROM click_rollups_hourly)::bigint AS hourly,
         (SELECT count(*) FROM click_rollups_daily)::bigint AS daily
`);
process.stdout.write(
  `\nrows: click_events ${Number(counts[0].events).toLocaleString()}, ` +
    `hourly ${Number(counts[0].hourly).toLocaleString()}, ` +
    `daily ${Number(counts[0].daily).toLocaleString()}\n`,
);

await db.end();
process.exit(allPass ? 0 : 1);
