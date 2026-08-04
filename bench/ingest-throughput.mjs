/**
 * Sustained ingest throughput: how many click events per second the consumer can enrich
 * and durably write.
 *
 * Produces synthetic events straight into clicks.raw rather than driving them through the
 * redirect service. That is deliberate: the redirect path tops out around 2,900 rps on
 * this hardware, so driving the pipeline through it would measure the redirect service
 * and report a number about the ingest consumer. Brief §2 asks for these targets measured
 * as isolated scenarios, and this is one.
 *
 * Measured against a pre-loaded backlog, which matters more than it sounds. If the
 * consumers are running while the events are produced they drain as fast as the producer
 * fills, the timer only catches the tail, and the reported rate is nonsense — the first
 * attempt at this reported 88,000/s that way. The two phases are therefore separate:
 * produce with the consumers stopped, then start them and time the drain.
 *
 *   node bench/ingest-throughput.mjs --produce --events 300000
 *   node bench/ingest-throughput.mjs --drain --events 300000
 *
 * bench/run-ingest.ps1 orchestrates both around stopping and starting the service.
 */
import { randomUUID } from 'node:crypto';
import { Kafka, logLevel } from 'kafkajs';
import pg from 'pg';
import { ulid } from 'ulid';

const BROKERS = (process.env.KAFKA_BROKERS ?? 'localhost:19092').split(',');
// Progress is read from Postgres rather than from the service's own counters. Two
// reasons: it measures the durable outcome rather than the consumer's opinion of it, and
// it keeps working when the consumer is scaled to several replicas, where per-instance
// counters would each show only their own share.
const DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgresql://shortly:shortly_local_dev@localhost:5434/shortly?schema=public';

const args = process.argv.slice(2);
const readArg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? Number(args[i + 1]) : fallback;
};

const TOTAL = readArg('events', 200_000);
const BATCH = 1_000;
const LINKS = 5_000;

const PRODUCE = args.includes('--produce') || !args.includes('--drain');
const DRAIN = args.includes('--drain') || !args.includes('--produce');

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/17.6 Safari/605.1.15',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
  'Googlebot/2.1 (+http://www.google.com/bot.html)',
];
// Addresses the checked-in MaxMind *test* database actually resolves, so geo enrichment
// is genuinely exercised rather than short-circuiting on a miss.
const IPS = ['81.2.69.142', '89.160.20.112', '216.160.83.56', '2.125.160.216', '203.0.113.9'];

const linkIds = Array.from({ length: LINKS }, () => randomUUID());

const db = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });

async function rowCount() {
  const result = await db.query('SELECT count(*)::bigint AS n FROM click_events');
  return Number(result.rows[0].n);
}

const kafka = new Kafka({ clientId: 'ingest-bench', brokers: BROKERS, logLevel: logLevel.ERROR });

const before = await rowCount();

if (PRODUCE) {
  const producer = kafka.producer({ allowAutoTopicCreation: false });
  await producer.connect();

  process.stdout.write(`producing ${TOTAL.toLocaleString()} events to clicks.raw...\n`);
  const produceStarted = Date.now();

  for (let sent = 0; sent < TOTAL; sent += BATCH) {
    const messages = [];
    for (let i = 0; i < Math.min(BATCH, TOTAL - sent); i += 1) {
      const linkId = linkIds[Math.floor(Math.random() * LINKS)];
      messages.push({
        key: linkId,
        value: JSON.stringify({
          eventId: ulid(),
          schemaVersion: 1,
          linkId,
          shortCode: 'bench01',
          occurredAt: new Date().toISOString(),
          ip: IPS[Math.floor(Math.random() * IPS.length)],
          userAgent: USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)],
          referrer: 'https://news.example.com/story',
          acceptLanguage: 'en-GB,en;q=0.9',
        }),
      });
    }
    await producer.send({ topic: 'clicks.raw', acks: 1, messages });
  }

  const produceSeconds = (Date.now() - produceStarted) / 1_000;
  process.stdout.write(
    `produced in ${produceSeconds.toFixed(1)}s (${Math.round(TOTAL / produceSeconds).toLocaleString()}/s)\n`,
  );
  await producer.disconnect();
}

if (!DRAIN) {
  await db.end();
  process.exit(0);
}

let last = before;
let stalled = 0;
const drainStarted = Date.now();
let firstProgressAt = null;

for (;;) {
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const current = await rowCount();
  const done = current - before;

  if (current > last) {
    if (firstProgressAt === null) firstProgressAt = Date.now();
    stalled = 0;
  } else {
    stalled += 1;
  }
  last = current;

  process.stdout.write(`  inserted ${done.toLocaleString()} / ${TOTAL.toLocaleString()}\r`);

  if (done >= TOTAL || stalled >= 10) break;
  if (Date.now() - drainStarted > 600_000) break;
}

const inserted = (await rowCount()) - before;
const elapsed = (Date.now() - (firstProgressAt ?? drainStarted)) / 1_000;

process.stdout.write('\n\n| metric | value |\n| --- | ---: |\n');
process.stdout.write(`| events produced | ${TOTAL.toLocaleString()} |\n`);
process.stdout.write(`| rows durably written | ${inserted.toLocaleString()} |\n`);
process.stdout.write(`| lost | ${(TOTAL - inserted).toLocaleString()} |\n`);
process.stdout.write(`| drain seconds | ${elapsed.toFixed(1)} |\n`);
process.stdout.write(
  `| **events/sec ingested** | **${Math.round(inserted / elapsed).toLocaleString()}** |\n`,
);

await db.end();
