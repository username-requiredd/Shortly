/**
 * §17.1 — the redirect lookup, and whether a covering index is worth it.
 *
 * This is the only query on the hot path that reaches Postgres at all: on a cache hit the
 * redirect never gets here (Phase 2 asserts 0 DB queries). So what is measured is the
 * cache-miss and cold-start path, not the steady state.
 *
 * The interesting question is not "does an index help" — `links_short_code_key` exists and
 * the answer is obviously yes. It is whether the heap fetch after the index probe can be
 * removed with a covering index, and whether removing it is worth anything *end to end*.
 * Those are different questions and the first version of this script only answered the
 * first one, which is how it nearly produced a misleading result. See the note below.
 *
 * Two timings are therefore reported for every variant:
 *
 *   - server execution, the median of repeated EXPLAIN ANALYZE `Execution Time` values.
 *     This is the query, and nothing else.
 *   - client round trip, wall time around `pool.query`. This is what the redirect service
 *     actually waits for: protocol, socket, parse, plan cache, and the query.
 *
 * The baseline is measured twice — once before the covering index exists and once after it
 * has been dropped again — so the drift between two runs of an identical measurement is on
 * the page next to the difference being claimed. If the claimed effect is smaller than the
 * gap between the two baselines, there is no effect.
 *
 * Run: node bench/db/redirect-lookup.mjs
 */
import {
  pool,
  timeIt,
  explain,
  planTime,
  percentile,
  out,
  table,
  codeBlock,
  heading,
  ms,
} from './lib/harness.mjs';

const db = pool();

const RESOLVE_SQL = `
  SELECT id, long_url, is_active, expires_at, max_clicks,
         (password_hash IS NOT NULL) AS has_password
  FROM links
  WHERE short_code = $1 AND deleted_at IS NULL
  LIMIT 1`;

// The same query with password_hash dropped. An index-only scan is impossible while the
// select list mentions a column the index does not carry, so this is the shape the
// optimisation actually requires — and adopting it would mean the redirect service issuing
// a second query whenever a link turns out to be password-protected.
const RESOLVE_NARROW_SQL = `
  SELECT id, long_url, is_active, expires_at, max_clicks
  FROM links
  WHERE short_code = $1 AND deleted_at IS NULL
  LIMIT 1`;

const CREATE_COVERING = `CREATE INDEX CONCURRENTLY IF NOT EXISTS links_resolve_covering_idx
  ON links (short_code)
  INCLUDE (id, long_url, is_active, expires_at, max_clicks)
  WHERE deleted_at IS NULL`;

// Codes chosen at random rather than by rank. The redirect lookup does not care how hot a
// link is, and reusing one row would measure a single page pinned in shared_buffers rather
// than the index.
const { rows: sample } = await db.query(
  `SELECT short_code FROM links WHERE deleted_at IS NULL ORDER BY random() LIMIT 500`,
);
if (sample.length === 0) {
  process.stderr.write('no links — run `pnpm seed` first\n');
  process.exit(1);
}
const codes = sample.map((r) => r.short_code);
let cursor = 0;
const nextCode = () => codes[cursor++ % codes.length];

const { rows: counted } = await db.query(`SELECT count(*)::bigint AS n FROM links`);

out(`# §17.1 Redirect lookup\n\n`);
out(
  `${Number(counted[0].n).toLocaleString()} links, probing ${codes.length} randomly chosen ` +
    `codes round-robin.\n\n`,
);

/** Median server-side execution time, from the plan rather than from the wire. */
async function serverTime(sql, runs = 40) {
  const samples = [];
  for (let i = 0; i < runs; i += 1) {
    samples.push(planTime(await explain(db, sql, [nextCode()])));
  }
  return percentile(samples, 50);
}

async function measure(sql, { runs = 300, warmup = 50 } = {}) {
  const client = await timeIt(() => db.query(sql, [nextCode()]), { runs, warmup });
  return { client, server: await serverTime(sql) };
}

const results = [];

// Start from a known state. Without this the script silently measures a covering index left
// behind by its own previous run and reports it as the baseline — which is exactly what
// happened the first time, and the only reason it was caught is that the plan text in the
// output named the index that was not supposed to exist yet.
await db.query('DROP INDEX CONCURRENTLY IF EXISTS links_resolve_covering_idx');
await db.query('ANALYZE links');

// --- baseline, before the covering index exists -----------------------------
const baselineBefore = await measure(RESOLVE_SQL);
const planBefore = await explain(db, RESOLVE_SQL, [nextCode()]);
results.push(['baseline (unique index)', 'run 1', planBefore, baselineBefore]);

// --- covering index ---------------------------------------------------------
const buildStarted = process.hrtime.bigint();
await db.query(CREATE_COVERING);
const buildMs = Number(process.hrtime.bigint() - buildStarted) / 1_000_000;
await db.query('ANALYZE links');

const covered = await measure(RESOLVE_SQL);
const planCovered = await explain(db, RESOLVE_SQL, [nextCode()]);
results.push(['covering index, original query', '', planCovered, covered]);

const narrowed = await measure(RESOLVE_NARROW_SQL);
const planNarrowed = await explain(db, RESOLVE_NARROW_SQL, [nextCode()]);
results.push(['covering index, narrowed query', '', planNarrowed, narrowed]);

const { rows: coveringSize } = await db.query(
  `SELECT pg_size_pretty(pg_relation_size('links_resolve_covering_idx')) AS size`,
);

// --- baseline again, with the covering index gone ---------------------------
await db.query('DROP INDEX CONCURRENTLY IF EXISTS links_resolve_covering_idx');
await db.query('ANALYZE links');
const baselineAfter = await measure(RESOLVE_SQL);
results.push(['baseline (unique index)', 'run 2', planBefore, baselineAfter]);

// ---------------------------------------------------------------------------
heading('Plans');

out('**Baseline** — index probe, then a heap fetch for the row:\n\n');
codeBlock(planBefore);

out(
  '**Covering index, query unchanged** — the planner picks the new index and still visits\n' +
    'the heap, because `password_hash` is not in it:\n\n',
);
codeBlock(planCovered);

out('**Covering index, narrowed query** — index-only scan:\n\n');
codeBlock(planNarrowed);

heading('Result');

out(`Index built in ${ms(buildMs)} ms; it occupies ${coveringSize[0].size}.\n\n`);

table(
  ['variant', '', 'plan node', 'server p50 (ms)', 'client p50 (ms)', 'client p95 (ms)'],
  ['l', 'l', 'l', 'r', 'r', 'r'],
  results.map(([label, note, plan, r]) => [
    label,
    note,
    /Index Only Scan/.test(plan) ? 'Index Only Scan' : 'Index Scan',
    ms(r.server),
    ms(r.client.p50),
    ms(r.client.p95),
  ]),
);

const heapFetches = /Heap Fetches: (\d+)/.exec(planNarrowed);
out(
  `Heap fetches on the index-only scan: **${heapFetches === null ? 'n/a' : heapFetches[1]}**.\n\n`,
);

// Report the sign, not just the magnitude. An earlier version printed |effect| and declared
// it "larger than the noise floor", which was true and read as a win — while the covering
// index was in fact making the lookup slower.
const baselineMean = (baselineBefore.client.p50 + baselineAfter.client.p50) / 2;
const drift = Math.abs(baselineAfter.client.p50 - baselineBefore.client.p50);
const delta = narrowed.client.p50 - baselineMean;
const serverDelta = narrowed.server - (baselineBefore.server + baselineAfter.server) / 2;
const significant = Math.abs(delta) > drift * 2;

out(
  `Baseline-to-baseline drift on the client p50 is ${ms(drift)} ms — that is the noise floor.\n` +
    `Against the mean of the two baselines the covering index moves the client p50 by ` +
    `**${delta >= 0 ? '+' : '−'}${ms(Math.abs(delta))} ms** and server execution by ` +
    `**${serverDelta >= 0 ? '+' : '−'}${ms(Math.abs(serverDelta))} ms**. ` +
    (significant
      ? `That is outside the noise floor, and it is ${delta >= 0 ? 'a regression, not a win' : 'an improvement'}.\n\n`
      : 'That is inside the noise floor: no effect either way.\n\n'),
);

heading('Index sizes on links');

const { rows: sizes } = await db.query(`
  SELECT indexrelname AS index, pg_size_pretty(pg_relation_size(indexrelid)) AS size
  FROM pg_stat_user_indexes WHERE relname = 'links'
  ORDER BY pg_relation_size(indexrelid) DESC`);

table(
  ['index', 'size'],
  ['l', 'r'],
  sizes.map((r) => [`\`${r.index}\``, r.size]),
);

const { rows: heap } = await db.query(
  `SELECT pg_size_pretty(pg_relation_size('links')) AS heap,
          pg_size_pretty(pg_indexes_size('links')) AS indexes`,
);
out(`Heap ${heap[0].heap}, indexes ${heap[0].indexes} (covering index dropped again).\n\n`);

await db.end();
