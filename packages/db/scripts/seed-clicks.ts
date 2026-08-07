/**
 * Generates click_events at scale, then derives the rollups from them.
 *
 * COPY, not INSERT. This is the one place in the system where the difference is decisive:
 * a multi-row INSERT round-trips a parsed statement per batch and pays per-row overhead,
 * where COPY streams rows into the heap through a single protocol message. Brief §17 asks
 * for the two measured against each other, and this script reports its own rate so that
 * comparison has a number on the COPY side.
 *
 * Idempotent by row count rather than by bookmark: it counts what is already there and
 * generates the remainder, so an interrupted run resumes by being run again.
 *
 *   pnpm seed:bulk -- --rows 50000000
 *   pnpm seed:bulk -- --rows 5000000 --days 30
 *   pnpm seed:bulk -- --rollups-only
 */
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { Client } from 'pg';
// pg-copy-streams ships no types and has no @types package. The surface used here is one
// function returning a writable stream, so it is declared locally rather than pulling in
// an `any` and letting it spread.
import copyFrom from 'pg-copy-streams';

const COLUMNS = [
  'event_id',
  'link_id',
  'occurred_at',
  'received_at',
  'ip_hash',
  'country_code',
  'region',
  'city',
  'latitude',
  'longitude',
  'referrer_host',
  'referrer_full',
  'device_type',
  'os',
  'browser',
  'browser_version',
  'is_bot',
  'bot_reason',
  'user_agent_hash',
];

const COUNTRIES = [
  ['US', 'California', 'San Francisco', 37.77, -122.42],
  ['GB', 'England', 'London', 51.51, -0.13],
  ['DE', 'Berlin', 'Berlin', 52.52, 13.4],
  ['IN', 'Maharashtra', 'Mumbai', 19.08, 72.88],
  ['BR', 'Sao Paulo', 'Sao Paulo', -23.55, -46.63],
  ['JP', 'Tokyo', 'Tokyo', 35.68, 139.69],
  ['AU', 'New South Wales', 'Sydney', -33.87, 151.21],
  ['CA', 'Ontario', 'Toronto', 43.65, -79.38],
] as const;

const REFERRERS = [
  'news.ycombinator.com',
  'www.reddit.com',
  't.co',
  'www.google.com',
  'www.linkedin.com',
  'github.com',
  '',
];

const DEVICES = ['desktop', 'mobile', 'tablet', 'unknown'] as const;
const BROWSERS = [
  ['Chrome', '131.0.0.0', 'Windows'],
  ['Safari', '17.6', 'macOS'],
  ['Firefox', '133.0', 'Linux'],
  ['Mobile Safari', '18.1', 'iOS'],
  ['Chrome', '131.0.0.0', 'Android'],
] as const;

function parseArgs(argv: string[]): {
  rows: number;
  days: number;
  batch: number;
  rollupsOnly: boolean;
} {
  const value = (name: string, fallback: number): number => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] !== undefined ? Number(argv[i + 1]) : fallback;
  };

  return {
    rows: value('rows', 50_000_000),
    days: value('days', 90),
    batch: value('batch', 500_000),
    rollupsOnly: argv.includes('--rollups-only'),
  };
}

/**
 * Zipfian rank sampler, matching bench/lib/zipf.js so the seeded distribution and the load
 * test agree. A uniform spread across links would make every rollup row the same size and
 * every index scan equally cheap, which is not what real link traffic looks like.
 */
function makeZipf(n: number, alpha: number): (u: number) => number {
  const exponent = 1 - alpha;
  const maxTerm = Math.pow(n, exponent);

  return (u: number): number => {
    const value = (1 - u) * (maxTerm - 1) + 1;
    const rank = Math.pow(value, 1 / exponent);
    return Math.min(n - 1, Math.max(0, Math.floor(rank) - 1));
  };
}

/** Crockford base32, the ULID alphabet. Good enough for synthetic ids. */
const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
function fakeUlid(counter: number): string {
  let out = '';
  let n = counter;
  for (let i = 0; i < 26; i += 1) {
    out = ULID_ALPHABET.charAt(n % 32) + out;
    n = Math.floor(n / 32) + i * 7;
  }
  return out.slice(0, 26);
}

const HEX = '0123456789abcdef';
function fakeHash(seed: number): string {
  let out = '';
  let n = seed;
  for (let i = 0; i < 64; i += 1) {
    n = (n * 1103515245 + 12345) & 0x7fffffff;
    out += HEX.charAt(n % 16);
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();

  try {
    if (!args.rollupsOnly) {
      await seedClicks(client, args);
    }
    await buildRollups(client);
  } finally {
    await client.end();
  }
}

async function seedClicks(
  client: Client,
  args: { rows: number; days: number; batch: number },
): Promise<void> {
  // Partitions must exist before the first row lands in them, and the backfill reaches
  // months into the past. A missing partition is a hard INSERT failure, not a warning.
  const monthsBack = Math.ceil(args.days / 28) + 1;
  for (let i = 0; i <= monthsBack; i += 1) {
    await client.query(
      `SELECT ensure_click_events_partition((current_date - ($1 || ' month')::interval)::date)`,
      [i],
    );
  }
  await client.query('SELECT ensure_click_events_partitions(1)');

  const links = await client.query<{ id: string }>(
    'SELECT id FROM links WHERE deleted_at IS NULL ORDER BY id LIMIT 200000',
  );
  const linkIds = links.rows.map((row) => row.id);

  if (linkIds.length === 0) {
    throw new Error('no links found — run `pnpm seed` first');
  }

  const existing = Number(
    (await client.query<{ n: string }>('SELECT count(*)::bigint AS n FROM click_events')).rows[0]
      ?.n ?? '0',
  );

  if (existing >= args.rows) {
    process.stdout.write(
      `click_events already has ${existing.toLocaleString()} rows (target ${args.rows.toLocaleString()}), skipping\n`,
    );
    return;
  }

  const remaining = args.rows - existing;
  const zipf = makeZipf(linkIds.length, 1.1);
  const windowMs = args.days * 24 * 60 * 60 * 1_000;
  const endMs = Date.now();

  process.stdout.write(
    `seeding ${remaining.toLocaleString()} click_events across ${linkIds.length.toLocaleString()} links over ${args.days} days\n`,
  );

  const startedAt = Date.now();
  let written = 0;
  let counter = existing;

  while (written < remaining) {
    const size = Math.min(args.batch, remaining - written);
    const batchStarted = Date.now();

    const stream = client.query(
      copyFrom.from(`COPY click_events (${COLUMNS.join(', ')}) FROM STDIN WITH (FORMAT text)`),
    );

    let produced = 0;
    const source = new Readable({
      read(): void {
        // Chunks of many rows: pushing one row at a time makes the stream machinery,
        // rather than the database, the bottleneck.
        let chunk = '';
        const target = Math.min(produced + 2_000, size);

        for (; produced < target; produced += 1) {
          counter += 1;
          chunk += buildRow(counter, linkIds, zipf, endMs, windowMs);
        }

        this.push(chunk.length > 0 ? chunk : null);
        if (produced >= size && chunk.length > 0) {
          this.push(null);
        }
      },
    });

    await pipeline(source, stream);

    written += size;
    const rate = Math.round(size / ((Date.now() - batchStarted) / 1_000));
    const overall = Math.round(written / ((Date.now() - startedAt) / 1_000));
    process.stdout.write(
      `  ${(existing + written).toLocaleString()} rows | batch ${rate.toLocaleString()}/s | overall ${overall.toLocaleString()}/s\r`,
    );
  }

  const seconds = (Date.now() - startedAt) / 1_000;
  process.stdout.write(
    `\nCOPY wrote ${remaining.toLocaleString()} rows in ${seconds.toFixed(1)}s ` +
      `(${Math.round(remaining / seconds).toLocaleString()} rows/sec)\n`,
  );
}

function buildRow(
  counter: number,
  linkIds: string[],
  zipf: (u: number) => number,
  endMs: number,
  windowMs: number,
): string {
  const linkId = linkIds[zipf(Math.random())] ?? linkIds[0];
  const occurredAt = new Date(endMs - Math.random() * windowMs).toISOString();
  const geo = COUNTRIES[counter % COUNTRIES.length] ?? COUNTRIES[0];
  const browser = BROWSERS[counter % BROWSERS.length] ?? BROWSERS[0];
  const referrer = REFERRERS[counter % REFERRERS.length] ?? '';
  // Roughly one in eight, which is a plausible share for a public link.
  const isBot = counter % 8 === 0;

  return (
    [
      fakeUlid(counter),
      linkId,
      occurredAt,
      occurredAt,
      fakeHash(counter),
      geo[0],
      geo[1],
      geo[2],
      String(geo[3]),
      String(geo[4]),
      referrer === '' ? '\\N' : referrer,
      referrer === '' ? '\\N' : `https://${referrer}/story/${counter % 5_000}`,
      isBot ? 'bot' : (DEVICES[counter % DEVICES.length] ?? 'unknown'),
      browser[2],
      browser[0],
      browser[1],
      isBot ? 't' : 'f',
      isBot ? 'crawler_user_agent' : '\\N',
      fakeHash(counter % 500),
    ].join('\t') + '\n'
  );
}

/**
 * Builds the rollups from the raw events with two GROUP BY statements.
 *
 * Done in SQL rather than by replaying events through the aggregator, because for a
 * backfill that is the right tool: one pass over the heap versus millions of round trips.
 * The aggregator owns the streaming path; this owns the historical one, and they agree
 * because both are plain sums over the same dimension tuple.
 */
async function buildRollups(client: Client): Promise<void> {
  process.stdout.write('building rollups from click_events...\n');

  // Session-scoped, not a server default. Grouping tens of millions of rows spills to
  // disk at the 32 MB the server runs with, and a batch job with one connection can
  // afford what 200 concurrent connections cannot.
  await client.query(`SET work_mem = '512MB'`);

  const hourlyStarted = Date.now();
  const hourly = await client.query(
    `INSERT INTO click_rollups_hourly
       (link_id, bucket_hour, country_code, device_type, referrer_host, is_bot, count)
     SELECT link_id,
            date_trunc('hour', occurred_at),
            coalesce(country_code, ''),
            device_type,
            coalesce(referrer_host, ''),
            is_bot,
            count(*)
     FROM click_events
     GROUP BY 1, 2, 3, 4, 5, 6
     ON CONFLICT (link_id, bucket_hour, country_code, device_type, referrer_host, is_bot)
     DO UPDATE SET count = EXCLUDED.count, updated_at = now()`,
  );
  process.stdout.write(
    `  hourly: ${(hourly.rowCount ?? 0).toLocaleString()} rows in ${((Date.now() - hourlyStarted) / 1_000).toFixed(1)}s\n`,
  );

  const dailyStarted = Date.now();
  const daily = await client.query(
    `INSERT INTO click_rollups_daily
       (link_id, bucket_day, country_code, device_type, referrer_host, is_bot, count)
     SELECT link_id,
            (date_trunc('day', occurred_at))::date,
            coalesce(country_code, ''),
            device_type,
            coalesce(referrer_host, ''),
            is_bot,
            count(*)
     FROM click_events
     GROUP BY 1, 2, 3, 4, 5, 6
     ON CONFLICT (link_id, bucket_day, country_code, device_type, referrer_host, is_bot)
     DO UPDATE SET count = EXCLUDED.count, updated_at = now()`,
  );
  process.stdout.write(
    `  daily: ${(daily.rowCount ?? 0).toLocaleString()} rows in ${((Date.now() - dailyStarted) / 1_000).toFixed(1)}s\n`,
  );

  // The coarser grains are folded from click_rollups_daily rather than re-aggregated from
  // click_events. Two reasons: it is a scan of millions of rows instead of tens of
  // millions, and it makes the batch path derive each grain from the one above it exactly
  // the way the streaming path in RollupWriter does.
  const linkDailyStarted = Date.now();
  const linkDaily = await client.query(
    `INSERT INTO click_rollups_link_daily (bucket_day, link_id, is_bot, count)
     SELECT bucket_day, link_id, is_bot, sum(count)
     FROM click_rollups_daily
     GROUP BY 1, 2, 3
     ON CONFLICT (bucket_day, link_id, is_bot)
     DO UPDATE SET count = EXCLUDED.count, updated_at = now()`,
  );
  process.stdout.write(
    `  link-daily: ${(linkDaily.rowCount ?? 0).toLocaleString()} rows in ${((Date.now() - linkDailyStarted) / 1_000).toFixed(1)}s\n`,
  );

  const workspaceStarted = Date.now();
  const workspace = await client.query(
    `INSERT INTO click_rollups_workspace_daily (bucket_day, is_bot, count)
     SELECT bucket_day, is_bot, sum(count)
     FROM click_rollups_link_daily
     GROUP BY 1, 2
     ON CONFLICT (bucket_day, is_bot)
     DO UPDATE SET count = EXCLUDED.count, updated_at = now()`,
  );
  process.stdout.write(
    `  workspace: ${(workspace.rowCount ?? 0).toLocaleString()} rows in ${((Date.now() - workspaceStarted) / 1_000).toFixed(1)}s\n`,
  );

  // The denormalised counter has to agree with the rollups or the dashboard contradicts
  // the charts on the same page.
  await client.query(
    `UPDATE links l
     SET click_count = r.total
     FROM (SELECT link_id, sum(count)::int AS total
           FROM click_rollups_daily WHERE is_bot = false GROUP BY link_id) r
     WHERE l.id = r.link_id`,
  );

  await client.query('ANALYZE click_events');
  await client.query('ANALYZE click_rollups_hourly');
  await client.query('ANALYZE click_rollups_daily');
  await client.query('ANALYZE click_rollups_link_daily');
  await client.query('ANALYZE click_rollups_workspace_daily');
  process.stdout.write('  ANALYZE complete\n');
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
