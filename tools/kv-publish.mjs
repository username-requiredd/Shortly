/**
 * Publishes link payloads from Postgres into Workers KV, which is what makes the edge
 * redirect able to answer anything at all.
 *
 *   node tools/kv-publish.mjs --local              # Miniflare's local KV, for `wrangler dev`
 *   node tools/kv-publish.mjs --local --dry-run    # print what would be written
 *   node tools/kv-publish.mjs --remote             # a real Cloudflare namespace
 *   node tools/kv-publish.mjs --local --code abc   # one link, for debugging
 *
 * Postgres is the source of truth and KV is a cache in front of it, so this is a one-way
 * projection and it is always safe to re-run. A KV miss is a slower redirect, never a wrong
 * one: the Worker falls through to origin.
 *
 * Two things here are correctness, not housekeeping, and both are easy to get wrong:
 *
 *   1. Soft-deleted links are DELETED from KV, not skipped. Skipping them leaves the
 *      previously-published payload in place, and the edge would happily keep redirecting a
 *      link the origin now 404s — for as long as the TTL allows. "Publish the live rows"
 *      is the intuitive implementation and it is the broken one.
 *
 *   2. Deactivated and expired links are PUBLISHED, not omitted, for the same reason. The
 *      edge needs the current payload in order to know to send the request home; omitting
 *      it leaves the stale active payload answering.
 *
 * Every entry is written with an expiration TTL so that a publisher which silently stops
 * running degrades into "everything proxies to origin" rather than "the edge serves last
 * week's link table indefinitely". Run this more often than the TTL.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

const EDGE_ENVELOPE_VERSION = 1;

const args = process.argv.slice(2);
const has = (flag) => args.includes(`--${flag}`);
const value = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const local = has('local');
const remote = has('remote');
const dryRun = has('dry-run');
const only = value('code');
const limit = Number(value('limit') ?? 100_000);
const ttlSeconds = Number(value('ttl') ?? 3_600);

if (local === remote) {
  process.stderr.write('Pass exactly one of --local or --remote.\n');
  process.exit(1);
}

// KV refuses anything under 60. Catching it here rather than letting wrangler fail after
// the whole table has been read and serialised.
if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60) {
  process.stderr.write(`--ttl must be an integer of at least 60 seconds, received ${ttlSeconds}\n`);
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL;
if (databaseUrl === undefined) {
  process.stderr.write('DATABASE_URL is not set. Source the repo-root .env first.\n');
  process.exit(1);
}

/**
 * The same column list `LinkRepository.resolve` selects, plus the two the publisher needs:
 * `short_code` to key on and `deleted_at` to decide put-versus-delete.
 *
 * Kept deliberately in sync with that query by hand. There is one alternative — having the
 * redirect service expose an export endpoint — and it trades a duplicated SELECT list for a
 * new privileged route on the hot-path service. The SELECT list is the cheaper thing to
 * keep honest, and `edge-parity.spec.ts` fails if the shapes drift.
 */
const SELECT_SQL = `
  SELECT short_code,
         id,
         long_url,
         is_active,
         expires_at,
         max_clicks,
         (password_hash IS NOT NULL) AS has_password,
         deleted_at
  FROM links
  ${only === undefined ? '' : 'WHERE short_code = $2'}
  ORDER BY short_code
  LIMIT $1
`;

const client = new pg.Client({ connectionString: databaseUrl });
await client.connect();

const params = only === undefined ? [limit] : [limit, only];
const { rows } = await client.query(SELECT_SQL, params);
await client.end();

const puts = [];
const deletes = [];

for (const row of rows) {
  if (row.deleted_at !== null) {
    deletes.push(`link:${row.short_code}`);
    continue;
  }

  puts.push({
    key: `link:${row.short_code}`,
    value: JSON.stringify({
      v: EDGE_ENVELOPE_VERSION,
      publishedAt: Date.now(),
      link: {
        id: row.id,
        longUrl: row.long_url,
        isActive: row.is_active,
        // Epoch milliseconds, matching what the redirect service caches, so the edge
        // compares two numbers rather than parsing a date per request.
        expiresAt: row.expires_at === null ? null : row.expires_at.getTime(),
        maxClicks: row.max_clicks,
        hasPassword: row.has_password,
      },
    }),
    expiration_ttl: ttlSeconds,
  });
}

const servable = puts.filter((entry) => {
  const { link } = JSON.parse(entry.value);
  return link.isActive && !link.hasPassword && link.maxClicks === null;
}).length;

process.stdout.write(
  `${rows.length} row(s) read: ${puts.length} to publish (${servable} answerable at the edge), ` +
    `${deletes.length} to delete\n`,
);

if (dryRun) {
  for (const entry of puts.slice(0, 10)) {
    process.stdout.write(`  put    ${entry.key} ${entry.value}\n`);
  }
  for (const key of deletes.slice(0, 10)) {
    process.stdout.write(`  delete ${key}\n`);
  }
  if (puts.length + deletes.length > 20) {
    process.stdout.write('  ...\n');
  }
  process.exit(0);
}

const scope = local ? '--local' : '--remote';
const workdir = mkdtempSync(join(tmpdir(), 'shortly-kv-'));

try {
  if (puts.length > 0) {
    const file = join(workdir, 'puts.json');
    writeFileSync(file, JSON.stringify(puts), 'utf8');
    run(['kv', 'bulk', 'put', file, '--binding', 'LINKS', scope]);
  }

  if (deletes.length > 0) {
    const file = join(workdir, 'deletes.json');
    writeFileSync(file, JSON.stringify(deletes), 'utf8');
    run(['kv', 'bulk', 'delete', file, '--binding', 'LINKS', scope, '--force']);
  }
} finally {
  rmSync(workdir, { recursive: true, force: true });
}

process.stdout.write('done\n');

function run(wranglerArgs) {
  // cwd is apps/edge because wrangler resolves the binding name against wrangler.toml, and
  // `--binding LINKS` means nothing without that file.
  const result = spawnSync('pnpm', ['exec', 'wrangler', ...wranglerArgs], {
    cwd: new URL('../apps/edge/', import.meta.url),
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });

  if (result.status !== 0) {
    process.stderr.write(`wrangler ${wranglerArgs.join(' ')} exited ${result.status}\n`);
    process.exit(result.status ?? 1);
  }
}
