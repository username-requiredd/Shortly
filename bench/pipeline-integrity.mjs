/**
 * Two of the three Phase 4 definition-of-done conditions, as assertions rather than
 * claims:
 *
 *   1. Replaying an identical batch changes nothing. The pipeline is at-least-once, so
 *      duplicates are not an edge case — they are the normal operating condition after
 *      any consumer restart or rebalance. If a replay double-counted, every analytics
 *      number in the product would be wrong after the first deploy.
 *
 *   2. A malformed message goes to the DLQ instead of wedging its partition. A message
 *      that cannot be parsed will never parse; retrying it forever blocks every event
 *      behind it on that partition.
 *
 * Run: node bench/pipeline-integrity.mjs
 */
import { randomUUID } from 'node:crypto';
import { Kafka, logLevel } from 'kafkajs';
import pg from 'pg';
import { ulid } from 'ulid';

const BROKERS = (process.env.KAFKA_BROKERS ?? 'localhost:19092').split(',');
const DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgresql://shortly:shortly_local_dev@localhost:5434/shortly?schema=public';

const COUNT = 2_000;

const db = new pg.Pool({ connectionString: DATABASE_URL, max: 2 });
const kafka = new Kafka({ clientId: 'integrity', brokers: BROKERS, logLevel: logLevel.ERROR });
const producer = kafka.producer({ allowAutoTopicCreation: false });
await producer.connect();

const rowCount = async () =>
  Number((await db.query('SELECT count(*)::bigint AS n FROM click_events')).rows[0].n);

/** Waits until the row count stops moving. */
async function settle(timeoutMs = 90_000) {
  let last = -1;
  let stable = 0;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const current = await rowCount();
    stable = current === last ? stable + 1 : 0;
    last = current;
    if (stable >= 3) break;
  }
  return last;
}

// A fixed set of events, generated once and produced twice.
const linkId = randomUUID();
const events = Array.from({ length: COUNT }, () => ({
  eventId: ulid(),
  schemaVersion: 1,
  linkId,
  shortCode: 'integ01',
  occurredAt: new Date().toISOString(),
  ip: '81.2.69.142',
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36',
  referrer: 'https://news.example.com/story',
  acceptLanguage: 'en-GB,en;q=0.9',
}));

const send = async (payloads) => {
  for (let i = 0; i < payloads.length; i += 500) {
    await producer.send({
      topic: 'clicks.raw',
      acks: 1,
      messages: payloads.slice(i, i + 500).map((value) => ({ key: linkId, value })),
    });
  }
};

const results = [];

process.stdout.write(`first delivery of ${COUNT.toLocaleString()} events...\n`);
const before = await rowCount();
await send(events.map((event) => JSON.stringify(event)));
const afterFirst = await settle();
const writtenFirst = afterFirst - before;
results.push({
  check: 'first delivery writes every event',
  expected: COUNT,
  actual: writtenFirst,
  pass: writtenFirst === COUNT,
});

process.stdout.write('replaying the identical batch...\n');
await send(events.map((event) => JSON.stringify(event)));
const afterReplay = await settle();
const writtenOnReplay = afterReplay - afterFirst;
results.push({
  check: 'replay of an identical batch writes nothing',
  expected: 0,
  actual: writtenOnReplay,
  pass: writtenOnReplay === 0,
});

process.stdout.write('sending malformed messages...\n');
const dlqBefore = await dlqDepth();
await producer.send({
  topic: 'clicks.raw',
  acks: 1,
  messages: [
    { value: 'this is not json at all' },
    { value: JSON.stringify({ nope: true }) },
    { value: JSON.stringify({ ...events[0], schemaVersion: 999 }) },
  ],
});
const afterPoison = await settle(30_000);
const dlqAfter = await dlqDepth();

results.push({
  check: 'malformed messages do not become rows',
  expected: 0,
  actual: afterPoison - afterReplay,
  pass: afterPoison - afterReplay === 0,
});
results.push({
  check: 'malformed messages reach the DLQ',
  expected: 3,
  actual: dlqAfter - dlqBefore,
  pass: dlqAfter - dlqBefore === 3,
});

async function dlqDepth() {
  const admin = kafka.admin();
  await admin.connect();
  try {
    const offsets = await admin.fetchTopicOffsets('clicks.dlq');
    return offsets.reduce((total, partition) => total + Number(partition.high), 0);
  } catch {
    return 0;
  } finally {
    await admin.disconnect();
  }
}

process.stdout.write('\n| check | expected | actual | result |\n| --- | ---: | ---: | --- |\n');
for (const row of results) {
  process.stdout.write(
    `| ${row.check} | ${row.expected} | ${row.actual} | ${row.pass ? 'PASS' : 'FAIL'} |\n`,
  );
}

const ok = results.every((row) => row.pass);
process.stdout.write(ok ? '\nALL PASS\n' : '\nFAILURES ABOVE\n');

await producer.disconnect();
await db.end();
process.exit(ok ? 0 : 1);
