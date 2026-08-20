/**
 * Reads the redirect service's own view of a benchmark run.
 *
 * Protocol rule 5.6 says server-side latency is reported alongside k6's, because the
 * divergence between them *is* the queueing story: k6 measures from the moment it decided
 * to send a request, the histogram measures from the moment the handler was entered. A run
 * where the two agree has a slow handler. A run where k6 sees 60 ms and the handler sees
 * 1 ms has a service that is not being given the CPU to answer.
 *
 * That comparison needed Prometheus, which lives behind the `obs` profile and is not up
 * during a normal benchmark — so the number rule 5.6 asks for has never actually been
 * reported next to a k6 result. This scrapes the endpoint directly instead.
 *
 *   node bench/server-side-latency.mjs snapshot before.txt
 *   ... run k6 ...
 *   node bench/server-side-latency.mjs snapshot after.txt
 *   node bench/server-side-latency.mjs diff before.txt after.txt
 */
import { readFileSync, writeFileSync } from 'node:fs';

const TARGET = process.env.METRICS_URL ?? 'http://localhost:8080/metrics';
const HISTOGRAM = 'shortly_redirect_duration_seconds';

const [command, ...args] = process.argv.slice(2);

if (command === 'snapshot') {
  const [outFile] = args;
  if (outFile === undefined) fail('usage: snapshot <file>');

  const response = await fetch(TARGET);
  if (!response.ok) fail(`${TARGET} answered ${response.status}`);
  writeFileSync(outFile, await response.text());
  process.stdout.write(`scraped ${TARGET} -> ${outFile}\n`);
} else if (command === 'diff') {
  const [beforeFile, afterFile] = args;
  if (beforeFile === undefined || afterFile === undefined) fail('usage: diff <before> <after>');
  report(parse(readFileSync(beforeFile, 'utf8')), parse(readFileSync(afterFile, 'utf8')));
} else {
  fail('usage: server-side-latency.mjs snapshot <file> | diff <before> <after>');
}

/** Prometheus text format, only as much of it as this needs. */
function parse(text) {
  const buckets = new Map();
  let count = 0;
  let sum = 0;
  const gauges = new Map();

  for (const line of text.split('\n')) {
    if (line.startsWith('#') || line.trim() === '') continue;

    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+(.+)$/.exec(line.trim());
    if (match === null) continue;

    const [, name, labels = '', rawValue] = match;
    const value = Number(rawValue);
    if (!Number.isFinite(value)) continue;

    if (name === `${HISTOGRAM}_bucket`) {
      // Summed across every outcome/source label set: the question is what a client saw,
      // not what an L1 hit saw. Splitting by source would answer a different question and
      // hide the tail inside whichever label produced it.
      const le = /le="([^"]+)"/.exec(labels)?.[1];
      if (le === undefined) continue;
      buckets.set(le, (buckets.get(le) ?? 0) + value);
    } else if (name === `${HISTOGRAM}_count`) {
      count += value;
    } else if (name === `${HISTOGRAM}_sum`) {
      sum += value;
    } else if (name.startsWith('nodejs_eventloop_lag') || name === 'process_cpu_seconds_total') {
      gauges.set(name, value);
    }
  }

  return { buckets, count, sum, gauges };
}

/**
 * Linear interpolation inside the bucket the quantile falls in — the same estimate
 * `histogram_quantile()` makes, and subject to the same limit: it can never report a value
 * above the largest finite bucket. Phase 7b tuned these buckets for exactly this reason and
 * measured the residual error at 0.9% for p99.
 */
function quantile(sortedBuckets, total, q) {
  if (total === 0) return null;
  const target = total * q;

  let previousBound = 0;
  let previousCount = 0;

  for (const [bound, cumulative] of sortedBuckets) {
    if (cumulative >= target) {
      if (bound === Infinity) return { value: previousBound, overflow: true };
      const inBucket = cumulative - previousCount;
      const position = inBucket === 0 ? 0 : (target - previousCount) / inBucket;
      return { value: previousBound + (bound - previousBound) * position, overflow: false };
    }
    previousBound = bound === Infinity ? previousBound : bound;
    previousCount = cumulative;
  }

  return { value: previousBound, overflow: true };
}

function report(before, after) {
  const count = after.count - before.count;

  // Absence of a measurement is not a measurement of zero. A restarted container resets
  // every counter, which would surface as a negative delta and, without this, as a
  // confidently reported sub-millisecond p99 over an empty sample.
  if (count <= 0) {
    fail(
      `the histogram recorded ${count} requests between the two snapshots ` +
        '-- either no load ran, or the service restarted and reset its counters',
    );
  }

  const deltas = [];
  for (const [le, afterValue] of after.buckets) {
    deltas.push([
      le === '+Inf' ? Infinity : Number(le),
      afterValue - (before.buckets.get(le) ?? 0),
    ]);
  }
  deltas.sort((a, b) => a[0] - b[0]);

  const total = deltas.find(([bound]) => bound === Infinity)?.[1] ?? 0;
  if (Math.abs(total - count) > 1) {
    fail(`bucket total ${total} disagrees with _count delta ${count}; the scrape is inconsistent`);
  }

  const ms = (result) =>
    result === null ? 'n/a' : `${(result.value * 1000).toFixed(2)}${result.overflow ? '+' : ''}`;

  const p50 = quantile(deltas, total, 0.5);
  const p95 = quantile(deltas, total, 0.95);
  const p99 = quantile(deltas, total, 0.99);

  process.stdout.write(`server-side, over ${count} requests the handler actually served\n\n`);
  process.stdout.write('| metric | value |\n| --- | --- |\n');
  process.stdout.write(`| p50 (ms) | ${ms(p50)} |\n`);
  process.stdout.write(`| p95 (ms) | ${ms(p95)} |\n`);
  process.stdout.write(`| p99 (ms) | ${ms(p99)} |\n`);
  process.stdout.write(
    `| mean (ms) | ${(((after.sum - before.sum) / count) * 1000).toFixed(2)} |\n`,
  );

  const cpu = after.gauges.get('process_cpu_seconds_total');
  const cpuBefore = before.gauges.get('process_cpu_seconds_total');
  if (cpu !== undefined && cpuBefore !== undefined) {
    process.stdout.write(`| CPU seconds burned | ${(cpu - cpuBefore).toFixed(2)} |\n`);
  }

  process.stdout.write(
    '\nevent loop lag, as of the second scrape (prom-client sliding window)\n\n',
  );
  process.stdout.write('| metric | ms |\n| --- | --- |\n');
  for (const name of ['nodejs_eventloop_lag_mean_seconds', 'nodejs_eventloop_lag_p99_seconds']) {
    const value = after.gauges.get(name);
    if (value !== undefined) {
      process.stdout.write(
        `| ${name.replace('nodejs_eventloop_lag_', '')} | ${(value * 1000).toFixed(2)} |\n`,
      );
    }
  }

  if (p99?.overflow === true) {
    process.stdout.write(
      '\nNOTE: p99 fell in the +Inf bucket, so it is a lower bound. The buckets need a wider top.\n',
    );
  }
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}
