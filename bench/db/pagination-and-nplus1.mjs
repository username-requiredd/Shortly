/**
 * §17.5 keyset vs OFFSET pagination, and §17.6 N+1 elimination via LATERAL.
 *
 * Both are "the query is fine, the access pattern is wrong" problems, which is why they are
 * measured together. Neither is fixed by an index.
 *
 * Run: node bench/db/pagination-and-nplus1.mjs
 */
import {
  pool,
  timeIt,
  explain,
  planTime,
  out,
  table,
  codeBlock,
  heading,
  ms,
} from './lib/harness.mjs';

const db = pool({ max: 4, statement_timeout: 10 * 60 * 1000 });

out('# §17.5 Keyset vs OFFSET, §17.6 N+1 vs LATERAL\n\n');

// ---------------------------------------------------------------------------
heading('§17.5 The OFFSET cliff');

const PAGE = 20;
const { rows: linkCount } = await db.query('SELECT count(*)::bigint AS n FROM links');
const total = Number(linkCount[0].n);
out(`${total.toLocaleString()} links, ${PAGE} per page.\n\n`);

// OFFSET has to produce and discard every row before the window. Postgres cannot skip them:
// it does not know which rows sort before the cursor without sorting them.
const offsetSql = (n) =>
  `SELECT id, short_code, long_url, created_at FROM links
   WHERE deleted_at IS NULL ORDER BY id DESC LIMIT ${PAGE} OFFSET ${n}`;

// Keyset seeks straight to the cursor through the same index that provides the ordering, so
// the work is bounded by the page size rather than by the page number.
const keysetSql = `SELECT id, short_code, long_url, created_at FROM links
   WHERE deleted_at IS NULL AND id < $1 ORDER BY id DESC LIMIT ${PAGE}`;

/** Walk forward with keyset to find the real cursor for page N, as a client would. */
async function cursorForPage(pageNumber) {
  const { rows } = await db.query(
    `SELECT id FROM links WHERE deleted_at IS NULL
     ORDER BY id DESC OFFSET $1 LIMIT 1`,
    [(pageNumber - 1) * PAGE - 1],
  );
  return rows[0]?.id ?? null;
}

const pages = [1, 100, 1000, Math.floor(total / PAGE) - 1];
const rows = [];

for (const page of pages) {
  const offsetN = (page - 1) * PAGE;
  const offsetTiming = await timeIt(() => db.query(offsetSql(offsetN)), { runs: 20, warmup: 3 });

  const cursor = page === 1 ? null : await cursorForPage(page);
  const keysetTiming =
    cursor === null
      ? await timeIt(
          () =>
            db.query(
              `SELECT id, short_code, long_url, created_at FROM links
               WHERE deleted_at IS NULL ORDER BY id DESC LIMIT ${PAGE}`,
            ),
          { runs: 20, warmup: 3 },
        )
      : await timeIt(() => db.query(keysetSql, [cursor]), { runs: 20, warmup: 3 });

  rows.push([page, offsetN, offsetTiming.p50, keysetTiming.p50]);
}

table(
  ['page', 'OFFSET', 'OFFSET p50 (ms)', 'keyset p50 (ms)', 'keyset is'],
  ['r', 'r', 'r', 'r', 'r'],
  rows.map(([page, n, o, k]) => [
    page.toLocaleString(),
    n.toLocaleString(),
    ms(o),
    ms(k),
    `${(o / k).toFixed(1)}× faster`,
  ]),
);

const lastPage = pages[pages.length - 1];
out(`**Page ${lastPage.toLocaleString()} plans.**\n\nOFFSET:\n\n`);
codeBlock(await explain(db, offsetSql((lastPage - 1) * PAGE)));

const lastCursor = await cursorForPage(lastPage);
out('Keyset:\n\n');
codeBlock(await explain(db, keysetSql, [lastCursor]));

out(
  'The shape to notice is not the ratio, it is that the OFFSET column grows with the page\n' +
    'number and the keyset column does not. A ratio measured on the last page is a property\n' +
    'of this table size; the flatness is a property of the technique.\n\n',
);

// ---------------------------------------------------------------------------
heading('§17.6 N+1 versus LATERAL');

// The dashboard's link list wants a few recent clicks per link. Done naively that is one
// query per row of the page, each individually fast and index-supported — which is what
// makes N+1 hard to spot in a slow-query log. No single query is slow.
const N = 50;
const { rows: busy } = await db.query(
  `SELECT link_id FROM click_rollups_link_daily
   GROUP BY link_id ORDER BY sum(count) DESC LIMIT $1`,
  [N],
);
const linkIds = busy.map((r) => r.link_id);
out(`${N} links, three most recent clicks each.\n\n`);

// A window that prunes to one partition — the comparison is about round trips, and letting
// both variants scan six partitions would bury the effect under I/O.
const SINCE = "'2026-07-01 00:00:00+00'::timestamptz";
const UNTIL = "'2026-08-01 00:00:00+00'::timestamptz";

const naive = async () => {
  const out = [];
  for (const id of linkIds) {
    const { rows } = await db.query(
      `SELECT occurred_at, country_code FROM click_events
       WHERE link_id = $1 AND occurred_at >= ${SINCE} AND occurred_at < ${UNTIL}
       ORDER BY occurred_at DESC LIMIT 3`,
      [id],
    );
    out.push(...rows);
  }
  return out;
};

const LATERAL_SQL = `
  SELECT l.link_id, c.occurred_at, c.country_code
  FROM unnest($1::uuid[]) AS l(link_id)
  CROSS JOIN LATERAL (
    SELECT occurred_at, country_code FROM click_events
    WHERE link_id = l.link_id AND occurred_at >= ${SINCE} AND occurred_at < ${UNTIL}
    ORDER BY occurred_at DESC LIMIT 3
  ) c`;

const lateral = () => db.query(LATERAL_SQL, [linkIds]);

// Correctness before speed: a faster query that returns different rows is not an
// optimisation. Both sides are compared as sorted multisets, since the naive loop emits
// per-link groups in list order and the lateral join makes no ordering promise across links.
const naiveRows = await naive();
const lateralRows = (await lateral()).rows;
const norm = (rs) =>
  rs
    .map((r) => `${new Date(r.occurred_at).toISOString()}|${r.country_code ?? ''}`)
    .sort()
    .join('\n');
const agree = norm(naiveRows) === norm(lateralRows);

const naiveTiming = await timeIt(naive, { runs: 5, warmup: 1 });
const lateralTiming = await timeIt(lateral, { runs: 5, warmup: 1 });

table(
  ['approach', 'round trips', 'rows', 'p50 (ms)', 'p95 (ms)'],
  ['l', 'r', 'r', 'r', 'r'],
  [
    [`naive loop`, N, naiveRows.length, ms(naiveTiming.p50), ms(naiveTiming.p95)],
    [`CROSS JOIN LATERAL`, 1, lateralRows.length, ms(lateralTiming.p50), ms(lateralTiming.p95)],
  ],
);

out(
  `Same rows: **${agree ? 'yes' : 'NO — the two forms disagree'}**. ` +
    `LATERAL is **${(naiveTiming.p50 / lateralTiming.p50).toFixed(1)}×** faster at p50.\n\n`,
);
if (!agree) {
  process.stderr.write('naive and lateral returned different rows\n');
  process.exit(1);
}

out('LATERAL plan:\n\n');
const lateralPlan = await explain(db, LATERAL_SQL, [linkIds]);
codeBlock(lateralPlan);

const perQuery = naiveTiming.p50 / N;
out(
  `Per-query cost in the naive loop is ${ms(perQuery)} ms — every one of them an index scan\n` +
    `that would look perfectly healthy in \`pg_stat_statements\`. That is the point of §17.6:\n` +
    `N+1 does not show up as a slow query, it shows up as ${N} fast ones.\n\n`,
);

await db.end();
