/**
 * How long does one click-event flush hold the event loop?
 *
 * Phase 7d's follow-up established that the click pipeline costs ~3x on the redirect p99
 * at 800 rps while barely moving the median (docs/BENCHMARKS.md). That shape says the cost
 * is a periodic burst rather than a per-request charge, and the only periodic thing on that
 * event loop is ClickProducer's flush. This measures the burst directly.
 *
 * The quantity of interest is NOT how long a flush takes. It is how long the loop is
 * unavailable to anything else while the flush happens, because that is what a concurrent
 * redirect actually waits for. Wall time and blocking time are very different numbers here:
 * most of `producer.send` is waiting on a socket, which costs a request nothing.
 *
 * So a 1 ms probe timer runs throughout and records how late each tick fires. A tick that
 * is 14 ms late means the loop was busy for 14 ms with something that was not it.
 *
 *   node bench/click-flush.mjs                 # against localhost:19092
 *   KAFKA_BROKERS=... node bench/click-flush.mjs
 */
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { Kafka, CompressionTypes, logLevel } from 'kafkajs';

const BROKERS = (process.env.KAFKA_BROKERS ?? 'localhost:19092').split(',');
const TOPIC = process.env.TOPIC ?? 'clicks.raw';
const BATCH_SIZES = [16, 40, 160, 500, 1600];
const FLUSHES_PER_SIZE = Number(process.env.FLUSHES ?? 20);

/**
 * Records how late each 1 ms tick fires. Anything meaningfully above the interval is the
 * loop being held by someone else -- which is exactly what a redirect arriving mid-flush
 * experiences, and is not visible in the flush's own wall time.
 */
function startLoopProbe(intervalMs = 1) {
  const lateness = [];
  let last = process.hrtime.bigint();

  const timer = setInterval(() => {
    const now = process.hrtime.bigint();
    lateness.push(Number(now - last) / 1e6 - intervalMs);
    last = now;
  }, intervalMs);
  timer.unref();

  return {
    stop() {
      clearInterval(timer);
      return lateness;
    },
  };
}

function quantile(sorted, q) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index];
}

function makeEvent() {
  return {
    eventId: '01J' + Math.random().toString(36).slice(2, 12).toUpperCase().padEnd(23, 'X'),
    schemaVersion: 1,
    linkId: randomUUID(),
    shortCode: 'iCsq2SS',
    occurredAt: new Date().toISOString(),
    ip: '203.0.113.42',
    // Representative of what a real browser sends. A short synthetic user agent would
    // understate serialisation cost by most of the payload.
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      'Chrome/124.0.0.0 Safari/537.36',
    referrer: 'https://news.ycombinator.com/item?id=40000000',
    acceptLanguage: 'en-GB,en;q=0.9',
  };
}

/** What ClickProducer.flush does to a drained batch, isolated from the send. */
function toMessages(batch) {
  return batch.map((buffered) => ({
    key: buffered.event.linkId,
    value: JSON.stringify(buffered.event),
    ...(buffered.headers === undefined ? {} : { headers: buffered.headers }),
  }));
}

/**
 * Sends the same batches from a worker thread, so the main thread pays only for the
 * structured clone of the batch and none of kafkajs's encoding.
 *
 * This is the hypothesis test for moving the producer off the request thread: if main-thread
 * blocking collapses here, the design is worth building; if the clone costs as much as the
 * encoding did, it is not.
 */
async function runWorkerMode(sizes) {
  const worker = new Worker(new URL('./click-flush-worker.mjs', import.meta.url), {
    workerData: { brokers: BROKERS, topic: TOPIC },
  });

  const pending = new Map();
  let readyResolve;
  const ready = new Promise((resolve) => {
    readyResolve = resolve;
  });

  worker.on('message', (message) => {
    if (message.type === 'ready') readyResolve();
    if (message.type === 'sent') pending.get(message.id)?.();
    if (message.type === 'stopped') worker.terminate();
  });
  worker.on('error', (error) => {
    process.stderr.write(`worker failed: ${error.stack}\n`);
    process.exit(1);
  });

  await ready;
  process.stdout.write(`worker connected to ${BROKERS.join(',')}, topic ${TOPIC}\n\n`);

  const rows = [];
  let id = 0;

  for (const size of sizes) {
    const batch = Array.from({ length: size }, () => ({ event: makeEvent(), headers: undefined }));

    let mapTotalMs = 0;
    let wallTotalMs = 0;
    const probe = startLoopProbe(1);

    for (let i = 0; i < FLUSHES_PER_SIZE; i += 1) {
      const startedAt = process.hrtime.bigint();
      const messages = toMessages(batch);
      const mappedAt = process.hrtime.bigint();

      id += 1;
      const batchId = id;
      await new Promise((resolve) => {
        pending.set(batchId, resolve);
        // postMessage structured-clones the array. That clone is the main thread's entire
        // share of the work, and measuring it is the point of this mode.
        worker.postMessage({ type: 'batch', id: batchId, messages });
      });
      pending.delete(batchId);

      const doneAt = process.hrtime.bigint();
      mapTotalMs += Number(mappedAt - startedAt) / 1e6;
      wallTotalMs += Number(doneAt - startedAt) / 1e6;

      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const lateness = probe.stop().sort((a, b) => a - b);
    rows.push({
      size,
      mapMs: mapTotalMs / FLUSHES_PER_SIZE,
      wallMs: wallTotalMs / FLUSHES_PER_SIZE,
      blockP99: quantile(lateness, 0.99),
      blockMax: lateness.length === 0 ? 0 : lateness[lateness.length - 1],
      ticks: lateness.length,
    });
    process.stdout.write(`  ${size} events: done\n`);
  }

  worker.postMessage({ type: 'stop' });
  return rows;
}

async function main() {
  const workerMode = process.argv.includes('--worker');

  if (workerMode) {
    const rows = await runWorkerMode(BATCH_SIZES);
    report(rows, 'producer on a worker thread');
    return;
  }

  const kafka = new Kafka({
    clientId: 'shortly-flush-bench',
    brokers: BROKERS,
    logLevel: logLevel.ERROR,
  });
  const producer = kafka.producer({ allowAutoTopicCreation: false });
  await producer.connect();

  process.stdout.write(`connected to ${BROKERS.join(',')}, topic ${TOPIC}\n`);
  process.stdout.write(`${FLUSHES_PER_SIZE} flushes per batch size\n\n`);

  const rows = [];

  for (const size of BATCH_SIZES) {
    const batch = Array.from({ length: size }, () => ({
      event: makeEvent(),
      headers: undefined,
    }));

    // One unmeasured flush per size: the first send to a topic resolves metadata and
    // would be charged to whatever batch size happened to run first.
    await producer.send({
      topic: TOPIC,
      acks: 1,
      compression: CompressionTypes.None,
      messages: toMessages(batch),
    });

    let mapTotalMs = 0;
    let wallTotalMs = 0;
    const probe = startLoopProbe(1);

    for (let i = 0; i < FLUSHES_PER_SIZE; i += 1) {
      const startedAt = process.hrtime.bigint();
      const messages = toMessages(batch);
      const mappedAt = process.hrtime.bigint();

      await producer.send({ topic: TOPIC, acks: 1, compression: CompressionTypes.None, messages });

      const doneAt = process.hrtime.bigint();
      mapTotalMs += Number(mappedAt - startedAt) / 1e6;
      wallTotalMs += Number(doneAt - startedAt) / 1e6;

      // Idle between flushes, so the probe can distinguish "the loop was blocked by the
      // flush" from "the loop never had a free moment in the first place".
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const lateness = probe.stop().sort((a, b) => a - b);

    rows.push({
      size,
      mapMs: mapTotalMs / FLUSHES_PER_SIZE,
      wallMs: wallTotalMs / FLUSHES_PER_SIZE,
      blockP99: quantile(lateness, 0.99),
      blockMax: lateness.length === 0 ? 0 : lateness[lateness.length - 1],
      ticks: lateness.length,
    });

    process.stdout.write(`  ${size} events: done\n`);
  }

  await producer.disconnect();
  report(rows, 'producer on the main thread, as shipped');
}

function report(rows, label) {
  // The probe must have had a chance to observe. Twenty flushes at ~50 ms apart is a
  // second per size; if the tick count is tiny the timer was itself starved and the
  // blocking figures below would understate the effect they exist to measure. This fired
  // for real on the Windows host, where setInterval(1) is nothing like 1 ms -- which is
  // also why this benchmark runs in the container, per D12.
  const starved = rows.filter((row) => row.ticks < 200);
  if (starved.length > 0) {
    process.stderr.write(
      `\nrefusing to report: the probe collected fewer than 200 ticks for batch sizes ` +
        `${starved.map((row) => row.size).join(', ')}, so it did not observe the run\n`,
    );
    process.exit(1);
  }

  process.stdout.write(`\nper flush, averaged -- ${label}\n\n`);
  process.stdout.write(
    '| batch | map + JSON.stringify | total wall | loop blocked p99 | loop blocked max |\n',
  );
  process.stdout.write('| ---: | ---: | ---: | ---: | ---: |\n');
  for (const row of rows) {
    process.stdout.write(
      `| ${row.size} | ${row.mapMs.toFixed(2)} ms | ${row.wallMs.toFixed(2)} ms | ` +
        `${row.blockP99.toFixed(2)} ms | ${row.blockMax.toFixed(2)} ms |\n`,
    );
  }

  process.stdout.write(
    '\nAt 800 rps the shipped configuration (200 ms interval) flushes ~160 events.\n',
  );
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
