/**
 * Compares the edge Worker against the origin on the only axes this box can honestly
 * measure: **do they agree, and what does the edge actually answer?**
 *
 *   node bench/edge-vs-origin.mjs                       # 500 codes from Postgres
 *   node bench/edge-vs-origin.mjs --requests 2000
 *   node bench/edge-vs-origin.mjs --edge http://127.0.0.1:8787
 *
 * ## This is not a latency comparison, and will not print one
 *
 * The reason to put a redirect at the edge is to delete the visitor's round trip to the
 * origin region — a Sydney visitor and a Frankfurt origin are ~250 ms apart before any code
 * runs. Here, `wrangler dev` and the origin are the same laptop. The distance the edge
 * exists to remove is zero in this measurement and is not zero in reality, so any latency
 * number taken here would describe workerd-against-Fastify on one machine while wearing the
 * name of a geography comparison. It would be the most misleading number in the repo.
 *
 * See ADR 0015. The origin-vs-edge latency comparison is carried as unmeasured.
 *
 * ## What it does measure, and why those are worth having
 *
 *   1. **Status parity.** For every code, does the edge produce the same status and, for a
 *      302, the same Location as the origin? A divergence is a correctness bug, and it is
 *      the failure mode this whole design is most exposed to: two implementations of one
 *      policy. Bodies are deliberately excluded — the edge's 404 is JSON where the origin
 *      may render HTML, which ADR 0015 records as intentional.
 *
 *   2. **Decision mix.** What fraction did the edge answer itself, and for the rest, why did
 *      it decline? A deployment where the edge answers 3% of traffic is a deployment where
 *      the publisher is broken, and without this tally that looks identical to a healthy one
 *      from every metric the origin exports.
 *
 * ## Before trusting a run
 *
 * Both halves emit click events — the origin from its own hot path, the edge by posting to
 * the origin — so a run inflates click counts on both sides. Run it against a stack you do
 * not mind adding rows to, or start the Worker with EDGE_CLICKS_ENABLED=false.
 *
 * One known and irreducible flake: a **click-limited** link is measured by spending its
 * clicks. The edge and origin probes fire concurrently, so a link sitting on its last
 * remaining click can legitimately answer 302 to one and 410 to the other. That is the
 * measurement disturbing the thing measured rather than a divergence between the two
 * services, and there is no way to check that branch without consuming the resource it
 * guards. A parity failure on a link with `max_clicks` set deserves a second run before it
 * is believed.
 */
import pg from 'pg';

const args = process.argv.slice(2);
const value = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};

const edgeBase = value('edge', 'http://127.0.0.1:8787').replace(/\/$/, '');
const originBase = value('origin', 'http://127.0.0.1:8080').replace(/\/$/, '');
const requests = Number(value('requests', '500'));

const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl === undefined) {
  process.stderr.write('DATABASE_URL is not set. Source the repo-root .env first.\n');
  process.exit(1);
}

// The sample is stratified, deliberately, and the report says so.
//
// A uniform random draw from this table is ~99.99% plain active links, so it would exercise
// exactly one branch of decide() and call the result parity. The branches worth checking are
// the ones the edge declines — and in a seeded database there are single-digit numbers of
// each. So: a random draw for the mix, plus every non-plain link there is for the coverage.
const RANDOM_SQL = `
  SELECT short_code
  FROM links
  WHERE deleted_at IS NULL
    AND is_active
    AND password_hash IS NULL
    AND max_clicks IS NULL
    AND expires_at IS NULL
  ORDER BY random()
  LIMIT $1
`;

// Soft-deleted rows are included on purpose: they are the case the publisher has to actively
// DELETE from KV, and the one where "publish the live rows" silently keeps redirecting a link
// the origin now 404s.
const SPECIAL_SQL = `
  SELECT short_code
  FROM links
  WHERE deleted_at IS NOT NULL
     OR NOT is_active
     OR password_hash IS NOT NULL
     OR max_clicks IS NOT NULL
     OR expires_at IS NOT NULL
  LIMIT 200
`;

const client = new pg.Client({ connectionString: databaseUrl });
await client.connect();
const { rows } = await client.query(RANDOM_SQL, [requests]);
const { rows: special } = await client.query(SPECIAL_SQL);
await client.end();

if (rows.length === 0) {
  process.stderr.write('No links in the database. Run `pnpm seed` first.\n');
  process.exit(1);
}

// Codes that cannot exist, to exercise the miss and shape-rejection paths that a sample of
// real rows never reaches.
const synthetic = [
  ...Array.from({ length: Math.ceil(rows.length / 20) }, (_, i) => `zzmiss${i}`),
  'wp-admin.php',
  '.env',
];

const codes = [
  ...rows.map((row) => row.short_code),
  ...special.map((row) => row.short_code),
  ...synthetic,
];

const decisions = new Map();
const mismatches = [];
let compared = 0;

for (const code of codes) {
  const path = `/${encodeURIComponent(code)}`;

  const [edge, origin] = await Promise.all([
    probe(`${edgeBase}${path}`),
    probe(`${originBase}${path}`),
  ]);

  if (edge === null || origin === null) continue;
  compared += 1;

  const decision = edge.headers.get('x-shortly-edge') ?? '(header absent)';
  decisions.set(decision, (decisions.get(decision) ?? 0) + 1);

  const sameStatus = edge.status === origin.status;
  const sameLocation =
    edge.status !== 302 || edge.headers.get('location') === origin.headers.get('location');

  if (!sameStatus || !sameLocation) {
    mismatches.push({
      code,
      edgeStatus: edge.status,
      originStatus: origin.status,
      edgeLocation: edge.headers.get('location'),
      originLocation: origin.headers.get('location'),
      decision,
    });
  }
}

if (compared === 0) {
  process.stderr.write(
    `Nothing was compared. Is the Worker up at ${edgeBase} (pnpm edge:dev) and the origin at ${originBase}?\n`,
  );
  process.exit(1);
}

const answeredAtEdge = decisions.get('edge') ?? 0;

process.stdout.write(`\nedge ${edgeBase}  origin ${originBase}\n`);
process.stdout.write(
  `${compared} code(s) compared: ${rows.length} random plain, ${special.length} deliberately ` +
    `non-plain, ${synthetic.length} that cannot exist\n`,
);
process.stdout.write(
  'The sample is stratified, so the shares below describe this sample and NOT real traffic.\n\n',
);

process.stdout.write('| decision | count | share |\n| --- | ---: | ---: |\n');
for (const [decision, count] of [...decisions].sort((a, b) => b[1] - a[1])) {
  process.stdout.write(`| ${decision} | ${count} | ${((count / compared) * 100).toFixed(1)}% |\n`);
}

process.stdout.write(
  `\nanswered at the edge: ${answeredAtEdge}/${compared} ` +
    `(${((answeredAtEdge / compared) * 100).toFixed(1)}%)\n`,
);

if (mismatches.length === 0) {
  process.stdout.write(`status parity: ${compared}/${compared} agree\n`);
} else {
  process.stdout.write(`\nSTATUS PARITY FAILED on ${mismatches.length} of ${compared}:\n`);
  for (const m of mismatches.slice(0, 20)) {
    process.stdout.write(
      `  ${m.code}: edge ${m.edgeStatus} (${m.decision}) vs origin ${m.originStatus}` +
        (m.edgeLocation === m.originLocation
          ? '\n'
          : `  location ${m.edgeLocation} vs ${m.originLocation}\n`),
    );
  }
}

process.stdout.write('\nNo latency figure is reported here, on purpose. See ADR 0015.\n');

// Non-zero on a parity failure so this can gate something later. The decision mix is
// informational; a divergence is a bug.
process.exit(mismatches.length === 0 ? 0 : 1);

async function probe(url) {
  try {
    // Never follow the redirect: the destination is somebody else's server, and following
    // it would measure their availability and put real traffic on it.
    return await fetch(url, { redirect: 'manual', headers: { accept: 'application/json' } });
  } catch (error) {
    process.stderr.write(`  ${url} failed: ${error.message}\n`);
    return null;
  }
}
