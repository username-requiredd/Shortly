/**
 * Reads the dead-letter topic and optionally replays its payloads back onto the topic
 * they came from.
 *
 * A DLQ nobody can drain is just a slower way of losing data. This is the tool that makes
 * it recoverable: inspect what failed and why, fix the cause, then replay.
 *
 * Replay is safe because the pipeline is idempotent — every event carries a ULID and the
 * per-partition unique index on event_id turns a re-delivery into a no-op. Replaying the
 * same batch twice does not double-count.
 *
 *   pnpm dlq:replay                          # inspect only, changes nothing
 *   pnpm dlq:replay -- --since 2026-08-01    # only entries after a timestamp
 *   pnpm dlq:replay -- --commit              # actually republish
 *
 * Dry run by default, deliberately: the first thing anyone does with an unfamiliar
 * recovery tool is run it to see what it does.
 */
import { Kafka, logLevel } from 'kafkajs';

const BROKERS = (process.env.KAFKA_BROKERS ?? 'localhost:19092').split(',');
const DLQ_TOPIC = 'clicks.dlq';

const args = process.argv.slice(2);
const has = (flag) => args.includes(`--${flag}`);
const value = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const commit = has('commit');
const sinceRaw = value('since');
const since = sinceRaw === undefined ? null : new Date(sinceRaw);
const limit = Number(value('limit') ?? 1_000);

if (since !== null && Number.isNaN(since.getTime())) {
  process.stderr.write(`--since must be a date, received ${sinceRaw}\n`);
  process.exit(1);
}

const kafka = new Kafka({ clientId: 'dlq-replay', brokers: BROKERS, logLevel: logLevel.ERROR });
const admin = kafka.admin();
await admin.connect();

const topics = await admin.listTopics();
if (!topics.includes(DLQ_TOPIC)) {
  process.stdout.write(`${DLQ_TOPIC} does not exist; nothing to replay\n`);
  await admin.disconnect();
  process.exit(0);
}

// A fresh group id each run, so inspecting the DLQ never disturbs anyone else's offsets
// and repeated runs always see the whole topic.
const consumer = kafka.consumer({ groupId: `dlq-replay-${Date.now()}` });
const producer = kafka.producer({ allowAutoTopicCreation: false });

await consumer.connect();
await producer.connect();
await consumer.subscribe({ topic: DLQ_TOPIC, fromBeginning: true });

const collected = [];
const reasons = new Map();
let idle = 0;

await consumer.run({
  eachMessage: ({ message }) => {
    const body = message.value?.toString('utf8') ?? '';
    idle = 0;

    try {
      const entry = JSON.parse(body);
      const failedAt = entry.failedAt === undefined ? null : new Date(entry.failedAt);

      if (since !== null && failedAt !== null && failedAt < since) return Promise.resolve();
      if (collected.length >= limit) return Promise.resolve();

      reasons.set(entry.reason ?? 'unknown', (reasons.get(entry.reason ?? 'unknown') ?? 0) + 1);
      collected.push(entry);
    } catch {
      reasons.set('unreadable_dlq_entry', (reasons.get('unreadable_dlq_entry') ?? 0) + 1);
    }

    return Promise.resolve();
  },
});

// The DLQ is bounded and usually small; stop once nothing new has arrived for a few
// seconds rather than trying to reason about end offsets.
await new Promise((resolve) => {
  const timer = setInterval(() => {
    idle += 1;
    if (idle >= 4) {
      clearInterval(timer);
      resolve();
    }
  }, 1_000);
});

process.stdout.write(`\n${collected.length} entr(ies) in ${DLQ_TOPIC}`);
process.stdout.write(since === null ? '\n\n' : ` since ${since.toISOString()}\n\n`);

if (reasons.size > 0) {
  process.stdout.write('| reason | count |\n| --- | ---: |\n');
  for (const [reason, count] of [...reasons].sort((a, b) => b[1] - a[1])) {
    process.stdout.write(`| ${reason} | ${count} |\n`);
  }
  process.stdout.write('\n');
}

if (!commit) {
  process.stdout.write('dry run: nothing republished. Re-run with --commit to replay.\n');
} else {
  const replayable = collected.filter((entry) => typeof entry.payload === 'string');

  for (let i = 0; i < replayable.length; i += 500) {
    const chunk = replayable.slice(i, i + 500);
    await producer.send({
      topic: chunk[0].originalTopic ?? 'clicks.raw',
      acks: 1,
      messages: chunk.map((entry) => ({ value: entry.payload })),
    });
  }

  process.stdout.write(`replayed ${replayable.length} payload(s) onto their original topic\n`);
  process.stdout.write(
    'Safe to repeat: event ids are unique and inserts are ON CONFLICT DO NOTHING.\n',
  );
}

await consumer.disconnect();
await producer.disconnect();
await admin.disconnect();
