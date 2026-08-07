/**
 * The Phase 5 definition-of-done condition that cannot be argued from the code: that
 * late and out-of-order events produce correct totals.
 *
 * The claim is that arrival order does not matter, because every write is
 * `ON CONFLICT DO UPDATE SET count = count + EXCLUDED.count` keyed on the bucket the event
 * says it belongs to — so a straggler adds to a historical row instead of needing a
 * watermark, a lateness threshold, or a window to reopen. That is easy to assert and easy
 * to get wrong; the failure mode (a late click quietly counted against today) is invisible
 * until someone compares two reports.
 *
 * Four checks, all against a live aggregator:
 *
 *   1. An event backdated by days lands in its own day, not today's.
 *   2. The same multiset of events, produced chronologically and produced shuffled,
 *      yields byte-identical bucket distributions.
 *   3. An event whose bucket was already written and flushed increments that row rather
 *      than creating a second one.
 *   4. The hourly and daily grains agree with each other.
 *
 * Events are produced straight to clicks.enriched — the aggregator's input — because what
 * is under test is the aggregation, not the enrichment that happens upstream of it.
 *
 * Run: node bench/late-events.mjs
 */
import { randomUUID } from 'node:crypto';
import { Kafka, logLevel } from 'kafkajs';
import pg from 'pg';
import { ulid } from 'ulid';

const BROKERS = (process.env.KAFKA_BROKERS ?? 'localhost:19092').split(',');
const DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgresql://shortly:shortly_local_dev@localhost:5434/shortly?schema=public';

const db = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
const kafka = new Kafka({ clientId: 'late-events', brokers: BROKERS, logLevel: logLevel.ERROR });
const producer = kafka.producer({ allowAutoTopicCreation: false });
await producer.connect();

const DAY_MS = 24 * 60 * 60 * 1_000;
const results = [];

const enriched = (linkId, occurredAt, overrides = {}) => ({
  eventId: ulid(),
  schemaVersion: 1,
  linkId,
  shortCode: 'lateevt',
  occurredAt: occurredAt.toISOString(),
  // Received now, happened days ago: this gap is the whole point of the exercise.
  receivedAt: new Date().toISOString(),
  ipHash: 'a'.repeat(64),
  countryCode: 'GB',
  region: 'England',
  city: 'London',
  latitude: 51.5,
  longitude: -0.1,
  referrerHost: 'news.example.com',
  referrerFull: 'https://news.example.com/story',
  deviceType: 'desktop',
  os: 'Windows',
  browser: 'Chrome',
  browserVersion: '131.0.0.0',
  isBot: false,
  botReason: null,
  userAgentHash: 'b'.repeat(64),
  ...overrides,
});

async function send(events) {
  for (let i = 0; i < events.length; i += 500) {
    await producer.send({
      topic: 'clicks.enriched',
      acks: 1,
      messages: events.slice(i, i + 500).map((event) => ({
        key: event.linkId,
        value: JSON.stringify(event),
      })),
    });
  }
}

const totalFor = async (linkId) =>
  Number(
    (
      await db.query(
        'SELECT coalesce(sum(count), 0)::bigint AS n FROM click_rollups_daily WHERE link_id = $1',
        [linkId],
      )
    ).rows[0].n,
  );

/** Waits for the aggregator to have written everything it is going to write. */
async function settle(linkId, expected, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let last = -1;
  let stable = 0;

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const current = await totalFor(linkId);
    stable = current === last ? stable + 1 : 0;
    last = current;
    if (current >= expected && stable >= 2) break;
  }
  return last;
}

const dailyBuckets = async (linkId) => {
  const { rows } = await db.query(
    `SELECT bucket_day::text AS day, sum(count)::bigint AS clicks
     FROM click_rollups_daily WHERE link_id = $1
     GROUP BY 1 ORDER BY 1`,
    [linkId],
  );
  return rows.map((row) => ({ day: row.day, clicks: Number(row.clicks) }));
};

const record = (check, expected, actual) =>
  results.push({
    check,
    expected: JSON.stringify(expected),
    actual: JSON.stringify(actual),
    pass: JSON.stringify(expected) === JSON.stringify(actual),
  });

// ---------------------------------------------------------------------------
// 1. A backdated event lands in its own bucket.
// ---------------------------------------------------------------------------

const backdatedLink = randomUUID();
const now = Date.now();
const dayKey = (offsetDays) => new Date(now - offsetDays * DAY_MS).toISOString().slice(0, 10);

process.stdout.write('1/4 backdated events...\n');

// 5 for today, 3 for five days ago, 7 for thirty days ago — produced newest first, so the
// historical ones arrive after the current ones in every sense.
const backdated = [
  ...Array.from({ length: 5 }, () => enriched(backdatedLink, new Date(now))),
  ...Array.from({ length: 3 }, () => enriched(backdatedLink, new Date(now - 5 * DAY_MS))),
  ...Array.from({ length: 7 }, () => enriched(backdatedLink, new Date(now - 30 * DAY_MS))),
];

await send(backdated);
await settle(backdatedLink, 15);

record(
  'late events land in their own day, not today',
  [
    { day: dayKey(30), clicks: 7 },
    { day: dayKey(5), clicks: 3 },
    { day: dayKey(0), clicks: 5 },
  ],
  await dailyBuckets(backdatedLink),
);

// ---------------------------------------------------------------------------
// 2. Order independence.
// ---------------------------------------------------------------------------

process.stdout.write('2/4 order independence...\n');

const orderedLink = randomUUID();
const shuffledLink = randomUUID();

// A fixed multiset: 40 events spread over 8 days, deterministic counts per day.
const offsets = [];
for (let day = 0; day < 8; day += 1) {
  for (let i = 0; i < day + 2; i += 1) offsets.push(day);
}

const chronological = [...offsets].sort((a, b) => b - a);
const shuffled = [...offsets];
for (let i = shuffled.length - 1; i > 0; i -= 1) {
  const j = Math.floor(Math.random() * (i + 1));
  [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
}

await send(chronological.map((offset) => enriched(orderedLink, new Date(now - offset * DAY_MS))));
await send(shuffled.map((offset) => enriched(shuffledLink, new Date(now - offset * DAY_MS))));

await settle(orderedLink, offsets.length);
await settle(shuffledLink, offsets.length);

record(
  'shuffled arrival produces the same buckets as chronological',
  await dailyBuckets(orderedLink),
  await dailyBuckets(shuffledLink),
);

// ---------------------------------------------------------------------------
// 3. A straggler for an already-flushed bucket increments the existing row.
// ---------------------------------------------------------------------------

process.stdout.write('3/4 straggler into a closed bucket...\n');

const stragglerLink = randomUUID();
const stragglerAt = new Date(now - 3 * DAY_MS);

await send(Array.from({ length: 10 }, () => enriched(stragglerLink, stragglerAt)));
await settle(stragglerLink, 10);

// The bucket is now written and the window that produced it is long gone.
await send(Array.from({ length: 4 }, () => enriched(stragglerLink, stragglerAt)));
await settle(stragglerLink, 14);

const { rows: stragglerRows } = await db.query(
  `SELECT count(*)::int AS rows, coalesce(sum(count), 0)::bigint AS clicks
   FROM click_rollups_daily WHERE link_id = $1`,
  [stragglerLink],
);

record(
  'a straggler increments the existing row rather than adding one',
  { rows: 1, clicks: 14 },
  { rows: stragglerRows[0].rows, clicks: Number(stragglerRows[0].clicks) },
);

// ---------------------------------------------------------------------------
// 4. The two grains agree.
// ---------------------------------------------------------------------------

process.stdout.write('4/4 grain agreement...\n');

const links = [backdatedLink, orderedLink, shuffledLink, stragglerLink];
const { rows: grains } = await db.query(
  `SELECT
     (SELECT coalesce(sum(count), 0)::bigint FROM click_rollups_hourly WHERE link_id = ANY($1::uuid[])) AS hourly,
     (SELECT coalesce(sum(count), 0)::bigint FROM click_rollups_daily  WHERE link_id = ANY($1::uuid[])) AS daily`,
  [links],
);

record(
  'hourly and daily totals agree',
  { hourly: 15 + offsets.length * 2 + 14 },
  { hourly: Number(grains[0].hourly) },
);
record(
  'daily total matches the events produced',
  { daily: 15 + offsets.length * 2 + 14 },
  { daily: Number(grains[0].daily) },
);

// ---------------------------------------------------------------------------

process.stdout.write('\n| check | expected | actual | result |\n| --- | --- | --- | --- |\n');
for (const row of results) {
  process.stdout.write(
    `| ${row.check} | \`${row.expected}\` | \`${row.actual}\` | ${row.pass ? 'PASS' : 'FAIL'} |\n`,
  );
}

const ok = results.every((row) => row.pass);
process.stdout.write(ok ? '\nALL PASS\n' : '\nFAILURES ABOVE\n');

if (process.env.KEEP_DATA !== 'true') {
  // These are synthetic link ids with no row in links; leaving them behind would skew
  // /me/stats and the analytics benchmark's "busiest link" query.
  await db.query('DELETE FROM click_rollups_hourly WHERE link_id = ANY($1::uuid[])', [links]);
  await db.query('DELETE FROM click_rollups_daily WHERE link_id = ANY($1::uuid[])', [links]);
  await db.query('DELETE FROM link_uniques WHERE link_id = ANY($1::uuid[])', [links]);
}

await producer.disconnect();
await db.end();
process.exit(ok ? 0 : 1);
