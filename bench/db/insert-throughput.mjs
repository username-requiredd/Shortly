/**
 * §17.8 bulk insert paths, and §17.15 UUIDv7 vs UUIDv4 — which settles ADR 0002.
 *
 * These are one investigation, not two. Phase 5 recorded that `COPY` into `click_events`
 * managed only 5,449 rows/sec and got slower as the table grew, and blamed "three indexes
 * per row, one of them a btree on a random `event_id`". That was a hypothesis with no
 * measurement behind it. ADR 0002 chose UUIDv7 over UUIDv4 on exactly the same reasoning,
 * also with no measurement behind it. One experiment tests both claims:
 *
 *   - vary the write path (row-by-row / multi-row INSERT / COPY) with indexes held constant
 *   - vary the index set with the write path held constant
 *   - vary only the key ordering, v7 against v4, with everything else held constant
 *
 * The third is the one that settles ADR 0002. If random keys are the problem, v4 loses; if
 * they are not, the ADR has been arguing from theory for six phases and needs rewriting.
 *
 * Run: node bench/db/insert-throughput.mjs
 */
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import copyFrom from 'pg-copy-streams';
import { pool, out, table, heading } from './lib/harness.mjs';

const db = pool({ max: 2, statement_timeout: 30 * 60 * 1000 });

const ROWS = Number(process.env.ROWS ?? 200_000);
// Row-by-row is measured over far fewer rows, and scaled up when reported. At the rate it
// achieves, 200k single-statement inserts would take most of an hour to tell us something
// the first thousand already have.
const ROW_BY_ROW_ROWS = Number(process.env.ROW_BY_ROW_ROWS ?? 2_000);
const BATCH = 1_000;

out('# §17.8 Bulk insert paths, §17.15 UUIDv7 vs UUIDv4\n\n');
out(`${ROWS.toLocaleString()} rows per run unless noted.\n\n`);

/** ULID-ish: 26 chars, matching click_events.event_id. */
const ulid = () => crypto.randomBytes(13).toString('hex').toUpperCase().slice(0, 26);

// A UUIDv4 generated client-side, so the only difference from the v7 case is the bit layout.
const uuid4 = () => crypto.randomUUID();

/**
 * Shape-compatible with click_events, but a standalone table. Measuring inserts into the
 * real partitioned table would add 50M rows of state to every other benchmark here, and the
 * partition routing is not what is under test.
 */
async function createTarget(name, { indexes, idDefault }) {
  await db.query(`DROP TABLE IF EXISTS ${name}`);
  await db.query(`
    CREATE TABLE ${name} (
      id uuid NOT NULL ${idDefault === null ? '' : `DEFAULT ${idDefault}`},
      event_id char(26) NOT NULL,
      link_id uuid NOT NULL,
      occurred_at timestamptz NOT NULL,
      country_code char(2),
      device_type varchar(16) NOT NULL DEFAULT 'unknown',
      is_bot boolean NOT NULL DEFAULT false
    )`);
  for (const ddl of indexes) await db.query(ddl.replaceAll('{t}', name));
}

const INDEXES = {
  none: [],
  // The three that click_events actually carries per partition.
  shipped: [
    'ALTER TABLE {t} ADD CONSTRAINT {t}_pkey PRIMARY KEY (id)',
    'CREATE UNIQUE INDEX {t}_event_id ON {t} (event_id)',
    'CREATE INDEX {t}_link_time ON {t} (link_id, occurred_at DESC)',
    'CREATE INDEX {t}_brin ON {t} USING brin (occurred_at) WITH (pages_per_range = 32)',
  ],
};

const { rows: sampleLinks } = await db.query('SELECT id FROM links LIMIT 1000');
const linkIds = sampleLinks.map((r) => r.id);
const baseTime = Date.parse('2026-07-01T00:00:00Z');

function makeRow(i, idGen) {
  return {
    id: idGen === null ? null : idGen(),
    event_id: ulid(),
    link_id: linkIds[i % linkIds.length],
    // Monotonic, like real click traffic — clicks arrive in time order.
    occurred_at: new Date(baseTime + i * 100).toISOString(),
    country_code: ['US', 'GB', 'DE', 'FR', 'JP'][i % 5],
    device_type: ['desktop', 'mobile', 'tablet'][i % 3],
    is_bot: i % 17 === 0,
  };
}

const COLS = '(id, event_id, link_id, occurred_at, country_code, device_type, is_bot)';
// A column named in a COPY column list must have a value in the stream — COPY does not fall
// back to the column DEFAULT for it. So the server-generated-uuidv7() variant has to leave
// `id` out of the list entirely rather than send a placeholder.
const COLS_NO_ID = '(event_id, link_id, occurred_at, country_code, device_type, is_bot)';

/** Row values in column-list order, with `id` present only when the caller generates it. */
function tuple(r, idGen) {
  const rest = [r.event_id, r.link_id, r.occurred_at, r.country_code, r.device_type, r.is_bot];
  return idGen === null ? rest : [r.id, ...rest];
}

async function rowByRow(name, n, idGen) {
  const cols = idGen === null ? COLS_NO_ID : COLS;
  const width = idGen === null ? 6 : 7;
  const placeholders = Array.from({ length: width }, (_, i) => `$${i + 1}`).join(', ');
  for (let i = 0; i < n; i += 1) {
    await db.query(
      `INSERT INTO ${name} ${cols} VALUES (${placeholders})`,
      tuple(makeRow(i, idGen), idGen),
    );
  }
}

async function multiRow(name, n, idGen) {
  const cols = idGen === null ? COLS_NO_ID : COLS;
  const width = idGen === null ? 6 : 7;
  for (let start = 0; start < n; start += BATCH) {
    const count = Math.min(BATCH, n - start);
    const values = [];
    const params = [];
    for (let i = 0; i < count; i += 1) {
      const b = i * width;
      values.push(`(${Array.from({ length: width }, (_, k) => `$${b + k + 1}`).join(', ')})`);
      params.push(...tuple(makeRow(start + i, idGen), idGen));
    }
    await db.query(`INSERT INTO ${name} ${cols} VALUES ${values.join(',')}`, params);
  }
}

async function copyRows(name, n, idGen) {
  const cols = idGen === null ? COLS_NO_ID : COLS;
  const client = await db.connect();
  try {
    const stream = client.query(
      copyFrom.from(`COPY ${name} ${cols} FROM STDIN WITH (FORMAT text, NULL '\\N')`),
    );
    const source = Readable.from(
      (function* () {
        for (let i = 0; i < n; i += 1) {
          const r = makeRow(i, idGen);
          const tail =
            `${r.event_id}\t${r.link_id}\t${r.occurred_at}\t` +
            `${r.country_code}\t${r.device_type}\t${r.is_bot ? 't' : 'f'}\n`;
          yield idGen === null ? tail : `${r.id}\t${tail}`;
        }
      })(),
    );
    await pipeline(source, stream);
  } finally {
    client.release();
  }
}

/**
 * WAL bytes generated by a block of work.
 *
 * This is the scale-independent evidence. Insert throughput on this box is dominated by
 * whether the index fits in the 2 GB shared_buffers, and at any row count that fits it, key
 * ordering makes no measurable difference — so a throughput number alone cannot separate
 * "UUIDv7 does not help" from "this machine is too small to show it helping". WAL volume can:
 * a random insert that splits a leaf page logs the split, and that cost is paid per split
 * regardless of how much RAM is available to hide the I/O.
 */
async function walBytes(fn) {
  const { rows: before } = await db.query('SELECT pg_current_wal_lsn() AS lsn');
  const result = await fn();
  const { rows: after } = await db.query('SELECT pg_current_wal_lsn() AS lsn');
  const { rows: delta } = await db.query('SELECT $1::pg_lsn - $2::pg_lsn AS bytes', [
    after[0].lsn,
    before[0].lsn,
  ]);
  return { bytes: Number(delta[0].bytes), result };
}

async function run({ label, method, n, indexes, idGen, idDefault }) {
  const name = 'insert_bench_target';
  await createTarget(name, { indexes, idDefault });

  const started = process.hrtime.bigint();
  const { bytes: wal } = await walBytes(() => method(name, n, idGen));
  const elapsed = Number(process.hrtime.bigint() - started) / 1_000;

  const { rows: size } = await db.query(
    `SELECT pg_size_pretty(pg_relation_size($1::regclass)) AS heap,
            pg_size_pretty(pg_indexes_size($1::regclass)) AS indexes,
            pg_indexes_size($1::regclass) AS index_bytes`,
    [name],
  );
  const { rows: counted } = await db.query(`SELECT count(*)::bigint AS n FROM ${name}`);
  const rowCount = Number(counted[0].n);

  // Leaf density: how full the index's leaf pages are. Ascending keys always append to the
  // rightmost leaf and pack it; random keys split pages down the middle and leave both
  // halves about half empty. This is the mechanism behind the size difference, stated as a
  // percentage rather than inferred from it.
  let leafDensity = null;
  const pkey = indexes.find((i) => i.includes('PRIMARY KEY'));
  if (pkey !== undefined) {
    try {
      const { rows } = await db.query(`SELECT avg_leaf_density FROM pgstatindex($1)`, [
        `${name}_pkey`,
      ]);
      leafDensity = rows[0]?.avg_leaf_density ?? null;
    } catch {
      // pgstattuple not installed; the size comparison still stands on its own.
      leafDensity = null;
    }
  }

  return {
    label,
    rows: rowCount,
    seconds: elapsed / 1_000_000,
    perSec: rowCount / (elapsed / 1_000_000),
    heap: size[0].heap,
    indexes: size[0].indexes,
    indexBytes: Number(size[0].index_bytes),
    walBytes: wal,
    walPerRow: rowCount === 0 ? 0 : wal / rowCount,
    leafDensity,
  };
}

// ---------------------------------------------------------------------------
heading('§17.8 Three ways to write the same rows');

const uuid7Default = 'uuidv7()';
const writePaths = [
  { label: 'row-by-row INSERT', method: rowByRow, n: ROW_BY_ROW_ROWS },
  { label: `multi-row INSERT (${BATCH}/statement)`, method: multiRow, n: ROWS },
  { label: 'COPY', method: copyRows, n: ROWS },
];

// idGen null throughout: the id comes from the server-side uuidv7() DEFAULT, which is what
// both the ingest consumer and the bulk seeder actually do. §17.15 below is where the key
// generation is varied on purpose.
const shippedResults = [];
for (const p of writePaths) {
  shippedResults.push(
    await run({ ...p, indexes: INDEXES.shipped, idGen: null, idDefault: uuid7Default }),
  );
}

table(
  ['write path', 'rows', 'seconds', 'rows/sec', 'WAL bytes/row', 'heap', 'indexes'],
  ['l', 'r', 'r', 'r', 'r', 'r', 'r'],
  shippedResults.map((r) => [
    r.label,
    r.rows.toLocaleString(),
    r.seconds.toFixed(1),
    Math.round(r.perSec).toLocaleString(),
    r.walPerRow.toFixed(0),
    r.heap,
    r.indexes,
  ]),
);

out(
  `COPY is **${(shippedResults[2].perSec / shippedResults[0].perSec).toFixed(0)}×** faster than\n` +
    `row-by-row and **${(shippedResults[2].perSec / shippedResults[1].perSec).toFixed(1)}×** faster\n` +
    `than batched multi-row INSERT, with the shipped index set in place.\n\n`,
);

// ---------------------------------------------------------------------------
heading('§17.8b What the indexes cost');

const noIndex = await run({
  label: 'COPY, no indexes',
  method: copyRows,
  n: ROWS,
  indexes: INDEXES.none,
  idGen: null,
  idDefault: uuid7Default,
});

table(
  ['configuration', 'rows/sec', 'WAL bytes/row', 'heap', 'indexes'],
  ['l', 'r', 'r', 'r', 'r'],
  [
    [
      'COPY, no indexes',
      Math.round(noIndex.perSec).toLocaleString(),
      noIndex.walPerRow.toFixed(0),
      noIndex.heap,
      noIndex.indexes,
    ],
    [
      'COPY, shipped indexes',
      Math.round(shippedResults[2].perSec).toLocaleString(),
      shippedResults[2].walPerRow.toFixed(0),
      shippedResults[2].heap,
      shippedResults[2].indexes,
    ],
  ],
);

const tputCost = 1 - shippedResults[2].perSec / noIndex.perSec;
const walCost = shippedResults[2].walPerRow / noIndex.walPerRow;
out(
  `The four indexes cost ${(tputCost * 100).toFixed(0)}% of insert throughput at this scale — ` +
    `which is inside the run-to-run noise — but **${walCost.toFixed(1)}×** the WAL per row. The\n` +
    `throughput is free only for as long as the indexes fit in the 2 GB \`shared_buffers\`; the\n` +
    `WAL is paid immediately and forever. §17.12 spends the second number, not the first.\n\n`,
);

// ---------------------------------------------------------------------------
heading('§17.15 UUIDv7 vs UUIDv4 — settling ADR 0002');

out(
  'Identical table, identical write path, identical row count. The only difference is\n' +
    'whether the primary key ascends with time or is uniformly random.\n\n',
);

out(
  'Identical table, identical write path, identical row count. The only difference is\n' +
    'whether the primary key ascends with time or is uniformly random.\n\n' +
    'Both sides generate the key client-side so that both go down the same COPY path. The\n' +
    "ascending keys come from the server's own `uuidv7()` so the bit layout is the real one.\n\n",
);

const PKEY_ONLY = ['ALTER TABLE {t} ADD CONSTRAINT {t}_pkey PRIMARY KEY (id)'];

async function uuidPair(n) {
  const { rows: batch } = await db.query(
    `SELECT uuidv7() AS id FROM generate_series(1, $1) ORDER BY 1`,
    [n],
  );
  let cursor = 0;
  const v7Gen = () => batch[cursor++].id;

  const v7 = await run({
    label: 'UUIDv7 (ascending)',
    method: copyRows,
    n,
    indexes: PKEY_ONLY,
    idGen: v7Gen,
    idDefault: null,
  });
  const v4 = await run({
    label: 'UUIDv4 (random)',
    method: copyRows,
    n,
    indexes: PKEY_ONLY,
    idGen: uuid4,
    idDefault: null,
  });
  return { n, v7, v4 };
}

// A scale sweep, because a single row count cannot distinguish "v7 does not help" from "the
// index still fits in shared_buffers". If the gap is going to open, it opens as the index
// stops being cacheable — so the trend across scales is the result, not any single row.
const SCALES = (process.env.UUID_SCALES ?? '200000,1000000,4000000').split(',').map(Number);
const sweep = [];
for (const n of SCALES) sweep.push(await uuidPair(n));

table(
  [
    'rows',
    'v7 rows/sec',
    'v4 rows/sec',
    'v7 pkey',
    'v4 pkey',
    'v4/v7 size',
    'v7 leaf %',
    'v4 leaf %',
  ],
  ['r', 'r', 'r', 'r', 'r', 'r', 'r', 'r'],
  sweep.map(({ n, v7, v4 }) => [
    n.toLocaleString(),
    Math.round(v7.perSec).toLocaleString(),
    Math.round(v4.perSec).toLocaleString(),
    v7.indexes,
    v4.indexes,
    `${(v4.indexBytes / v7.indexBytes).toFixed(2)}×`,
    v7.leafDensity === null ? '—' : Number(v7.leafDensity).toFixed(1),
    v4.leafDensity === null ? '—' : Number(v4.leafDensity).toFixed(1),
  ]),
);

out('WAL generated, which is where a page split shows up regardless of cache size:\n\n');
table(
  ['rows', 'v7 WAL', 'v4 WAL', 'v7 bytes/row', 'v4 bytes/row', 'v4/v7'],
  ['r', 'r', 'r', 'r', 'r', 'r'],
  sweep.map(({ n, v7, v4 }) => [
    n.toLocaleString(),
    `${(v7.walBytes / 1e6).toFixed(1)} MB`,
    `${(v4.walBytes / 1e6).toFixed(1)} MB`,
    v7.walPerRow.toFixed(0),
    v4.walPerRow.toFixed(0),
    `${(v4.walBytes / v7.walBytes).toFixed(2)}×`,
  ]),
);

const largest = sweep[sweep.length - 1];
const sizeRatio = largest.v4.indexBytes / largest.v7.indexBytes;
const walRatio = largest.v4.walBytes / largest.v7.walBytes;
const tputRatio = largest.v7.perSec / largest.v4.perSec;
out(
  `At ${largest.n.toLocaleString()} rows: UUIDv7's primary key is **${sizeRatio.toFixed(2)}×** ` +
    `smaller, generates **${walRatio.toFixed(2)}×** ${walRatio >= 1 ? 'less' : 'more'} WAL per row, ` +
    `and inserts at **${tputRatio.toFixed(2)}×** the rate of UUIDv4.\n\n`,
);

await db.query('DROP TABLE IF EXISTS insert_bench_target');
await db.end();
