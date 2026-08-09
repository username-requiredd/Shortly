/**
 * §17.9 — HOT updates and fillfactor on links.click_count.
 *
 * `click_count` is the only column in the schema that is updated in place on a hot path:
 * the aggregator bumps it once per flush per link. Every other write to `links` is a create
 * or an occasional edit.
 *
 * A HOT (heap-only tuple) update is the cheap case. Postgres never updates a row in place —
 * it writes a new version — and normally every index on the table needs a new entry pointing
 * at it. HOT skips that entirely: if no *indexed* column changed and the new version fits on
 * the same page, the old version simply points at the new one and no index is touched. The
 * two conditions are worth stating separately because they fail for different reasons and
 * this script measures both:
 *
 *   1. No indexed column changed — broken by adding an index that covers click_count.
 *   2. The new version fits on the same page — broken by a full page, which is what
 *      fillfactor exists to prevent.
 *
 * This is the other half of §17.1. The covering index measured there does not include
 * click_count and so does not break HOT; a covering index that *did* include it, which is
 * tempting because the link list displays the count, would. That variant is measured here.
 *
 * Run: node bench/db/hot-updates.mjs
 */
import { pool, out, table, heading, ms } from './lib/harness.mjs';

const db = pool({ max: 2, statement_timeout: 10 * 60 * 1000 });

out('# §17.9 HOT updates and fillfactor on `links.click_count`\n\n');

const ROWS = Number(process.env.ROWS ?? 20_000);

/**
 * How many of those rows are updated per pass.
 *
 * Deliberately a small fraction. The first version of this script updated every row in the
 * table at once and measured 0% HOT in every configuration, including the one HOT was
 * supposed to work in — because updating every row on a page needs a second copy of the
 * whole page's contents, and no fillfactor short of 50 can provide that. It looked like
 * evidence that fillfactor does nothing. It was evidence that the workload was wrong: the
 * aggregator bumps the counters of the links that were clicked in the last two seconds, not
 * of every link in the table.
 */
const UPDATES = Number(process.env.UPDATES ?? 500);

// A scratch table rather than `links` itself: this rewrites the table repeatedly and changes
// its fillfactor, and doing that to the table the redirect service is reading would make
// every other measurement in this directory noise.
async function buildScratch(fillfactor) {
  await db.query('DROP TABLE IF EXISTS links_hot_scratch');
  await db.query(`
    CREATE TABLE links_hot_scratch (
      id uuid PRIMARY KEY,
      short_code text NOT NULL,
      long_url varchar(2048) NOT NULL,
      click_count integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now()
    ) WITH (fillfactor = ${fillfactor})`);
  await db.query(
    `INSERT INTO links_hot_scratch (id, short_code, long_url, click_count)
     SELECT id, short_code, long_url, click_count FROM links LIMIT $1`,
    [ROWS],
  );
  await db.query('CREATE UNIQUE INDEX links_hot_scratch_code ON links_hot_scratch (short_code)');
  await db.query('VACUUM (ANALYZE) links_hot_scratch');
}

/**
 * Read the HOT counters, run the updates, read them again.
 *
 * pg_stat_user_tables is populated by the stats collector asynchronously, so the counters
 * lag the transaction that produced them. Without the wait below this reports n_tup_hot_upd
 * = 0 for a workload that was in fact 100% HOT.
 */
async function measure(label) {
  const before = await counters();
  const sizeBefore = await heapPages();

  const started = process.hrtime.bigint();
  await db.query(
    `UPDATE links_hot_scratch SET click_count = click_count + 1, updated_at = now()
     WHERE id IN (SELECT id FROM links_hot_scratch ORDER BY random() LIMIT $1)`,
    [Math.min(UPDATES, ROWS)],
  );
  const elapsed = Number(process.hrtime.bigint() - started) / 1_000_000;

  await waitForStats(before.updates);
  const after = await counters();
  const sizeAfter = await heapPages();

  const updates = after.updates - before.updates;
  const hot = after.hot - before.hot;

  return {
    label,
    updates,
    hot,
    hotPct: updates === 0 ? 0 : (hot / updates) * 100,
    elapsed,
    pagesBefore: sizeBefore,
    pagesAfter: sizeAfter,
  };
}

async function counters() {
  const { rows } = await db.query(
    `SELECT coalesce(n_tup_upd, 0)::bigint AS updates, coalesce(n_tup_hot_upd, 0)::bigint AS hot
     FROM pg_stat_user_tables WHERE relname = 'links_hot_scratch'`,
  );
  return { updates: Number(rows[0]?.updates ?? 0), hot: Number(rows[0]?.hot ?? 0) };
}

async function waitForStats(previousUpdates) {
  for (let i = 0; i < 100; i += 1) {
    if ((await counters()).updates > previousUpdates) return;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function heapPages() {
  const { rows } = await db.query(
    `SELECT pg_relation_size('links_hot_scratch') / current_setting('block_size')::int AS pages`,
  );
  return Number(rows[0].pages);
}

out(
  `${ROWS.toLocaleString()} rows; each pass updates ${UPDATES.toLocaleString()} of them at ` +
    `random, four passes per configuration.\n\n` +
    'The two HOT conditions fail for different reasons, so they are varied one at a time:\n' +
    'fillfactor 100 removes the free space, and indexing `click_count` makes it an indexed\n' +
    'column. The third configuration has neither problem and is what the schema should do.\n\n',
);

const PASSES = 4;

async function configuration(label, { fillfactor, indexCount }) {
  await buildScratch(fillfactor);
  if (indexCount) {
    await db.query('CREATE INDEX links_hot_scratch_count ON links_hot_scratch (click_count)');
    await db.query('VACUUM (ANALYZE) links_hot_scratch');
  }

  const passes = [];
  for (let i = 0; i < PASSES; i += 1) passes.push(await measure(`${label} pass ${i + 1}`));

  const updates = passes.reduce((a, p) => a + p.updates, 0);
  const hot = passes.reduce((a, p) => a + p.hot, 0);

  return {
    label,
    updates,
    hot,
    hotPct: updates === 0 ? 0 : (hot / updates) * 100,
    elapsed: passes.reduce((a, p) => a + p.elapsed, 0) / passes.length,
    pagesBefore: passes[0].pagesBefore,
    pagesAfter: passes[passes.length - 1].pagesAfter,
  };
}

const full = await configuration('fillfactor 100, unindexed', {
  fillfactor: 100,
  indexCount: false,
});
const reserved = await configuration('fillfactor 85, unindexed', {
  fillfactor: 85,
  indexCount: false,
});
const reservedIndexed = await configuration('fillfactor 85, click_count INDEXED', {
  fillfactor: 85,
  indexCount: true,
});

const results = [full, reserved, reservedIndexed];

table(
  [
    'configuration',
    'updates',
    'HOT',
    'HOT %',
    'mean pass (ms)',
    'heap pages start → end',
    'growth',
  ],
  ['l', 'r', 'r', 'r', 'r', 'r', 'r'],
  results.map((r) => [
    r.label,
    r.updates.toLocaleString(),
    r.hot.toLocaleString(),
    `${r.hotPct.toFixed(1)}%`,
    ms(r.elapsed),
    `${r.pagesBefore.toLocaleString()} → ${r.pagesAfter.toLocaleString()}`,
    `${(((r.pagesAfter - r.pagesBefore) / r.pagesBefore) * 100).toFixed(1)}%`,
  ]),
);

heading('Reading');

out(
  `Reserving 15% of each page takes the HOT fraction from **${full.hotPct.toFixed(1)}%** to ` +
    `**${reserved.hotPct.toFixed(1)}%** — same workload, same indexes, the only difference is\n` +
    `somewhere for the new row version to go.\n\n` +
    `Adding an index on \`click_count\` to that same table takes it straight back down to ` +
    `**${reservedIndexed.hotPct.toFixed(1)}%**. The free space is still there and HOT still\n` +
    `cannot be used, because the updated column is now indexed. Every one of those updates\n` +
    `writes a new entry into *every* index on the table — the primary key and the unique\n` +
    `short-code index included, neither of which had anything to do with the counter.\n\n` +
    `That is the finding that decides §17.1: the covering index measured there bought no\n` +
    `measurable read latency, and this is what it would have cost had it included\n` +
    `\`click_count\` to make the link list read index-only.\n\n`,
);

await db.query('DROP TABLE IF EXISTS links_hot_scratch');
out('_Scratch table dropped._\n\n');

// The real table, for reference — this is the number that describes production.
const { rows: real } = await db.query(
  `SELECT n_tup_upd::bigint AS updates, n_tup_hot_upd::bigint AS hot,
          n_dead_tup::bigint AS dead, last_autovacuum, last_autoanalyze
   FROM pg_stat_user_tables WHERE relname = 'links'`,
);
if (real.length > 0) {
  const r = real[0];
  const pct = Number(r.updates) === 0 ? 0 : (Number(r.hot) / Number(r.updates)) * 100;
  heading('The real `links` table, lifetime counters');
  table(
    ['updates', 'HOT updates', 'HOT %', 'dead tuples', 'last autovacuum'],
    ['r', 'r', 'r', 'r', 'l'],
    [
      [
        Number(r.updates).toLocaleString(),
        Number(r.hot).toLocaleString(),
        `${pct.toFixed(1)}%`,
        Number(r.dead).toLocaleString(),
        r.last_autovacuum === null ? 'never' : new Date(r.last_autovacuum).toISOString(),
      ],
    ],
  );
}

await db.end();
