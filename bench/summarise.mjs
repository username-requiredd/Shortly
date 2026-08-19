/**
 * Aggregates k6 --summary-export files into the row that goes into BENCHMARKS.md.
 *
 * Reports the median across runs and the min/max spread. On a thermally throttled
 * laptop the spread is often the more informative half: a tight spread means the number
 * is real, a wide one means the machine was busy and the run should be repeated.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const rawDir = path.join(here, 'results', 'raw');

const label = process.argv[2] ?? 'baseline';
const offeredRate = process.argv[3];

const files = readdirSync(rawDir)
  .filter((name) => name.startsWith(`${label}-`) && name.endsWith('.json'))
  .sort();

if (files.length === 0) {
  process.stderr.write(`no summary files matching ${label}-*.json in ${rawDir}\n`);
  process.exit(1);
}

const runs = files.map((name) => {
  const summary = JSON.parse(readFileSync(path.join(rawDir, name), 'utf8'));
  const duration = summary.metrics.http_req_duration.values ?? summary.metrics.http_req_duration;
  const failed = summary.metrics.http_req_failed?.values ?? summary.metrics.http_req_failed ?? {};
  const reqs = summary.metrics.http_reqs?.values ?? summary.metrics.http_reqs ?? {};
  const dropped =
    summary.metrics.dropped_iterations?.values ?? summary.metrics.dropped_iterations ?? {};

  return {
    name,
    p50: duration.med,
    p95: duration['p(95)'],
    p99: duration['p(99)'],
    max: duration.max,
    rps: reqs.rate,
    errorRate: failed.rate ?? 0,
    dropped: dropped.count ?? 0,
    count: reqs.count ?? 0,
  };
});

/**
 * Refuse to publish a run that did not measure what the caller asked for.
 *
 * Every check here corresponds to a way this project has already published a wrong number.
 * A summariser that averages whatever it is handed is how a run where the limiter answered
 * two thirds of the requests, or where the executor could not keep up and quietly dropped
 * iterations, becomes a latency figure in a document. Under an open-loop executor the
 * offered rate is a promise k6 makes to the SUT, and a run that did not keep it is
 * describing a different experiment than the one being reported.
 */
const problems = [];

for (const run of runs) {
  // p99 of exactly zero means the field was absent, not that the service was infinitely
  // fast: k6 omits p(99) from its default summaryTrendStats, which is what produced the
  // all-zero p99 column in the first Phase 7d curve sweep.
  if (!(run.p99 > 0)) {
    problems.push(`${run.name}: p99 is ${run.p99} -- the scenario must set summaryTrendStats`);
  }

  if (run.errorRate > 0.01) {
    problems.push(`${run.name}: ${(run.errorRate * 100).toFixed(2)}% of requests failed`);
  }

  if (run.dropped > 0 && run.dropped > run.count * 0.005) {
    problems.push(
      `${run.name}: k6 dropped ${run.dropped} iterations against ${run.count} sent -- ` +
        'the generator could not sustain the offered rate, so this is not an open-loop sample',
    );
  }

  if (offeredRate !== undefined) {
    const offered = Number(offeredRate);
    if (Number.isFinite(offered) && offered > 0 && run.rps < offered * 0.95) {
      problems.push(
        `${run.name}: achieved ${run.rps.toFixed(0)} rps against ${offered} offered ` +
          '(under 95%) -- something throttled or refused the load',
      );
    }
  }
}

if (problems.length > 0) {
  process.stderr.write(`refusing to summarise ${label}: the runs did not measure it.\n`);
  for (const problem of problems) process.stderr.write(`  - ${problem}\n`);
  process.exit(1);
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
};

const stat = (key) => {
  const values = runs.map((run) => run[key]);
  return { median: median(values), min: Math.min(...values), max: Math.max(...values) };
};

const fmt = (value, digits = 2) => value.toFixed(digits);
const cell = (key, digits = 2) => {
  const s = stat(key);
  return `${fmt(s.median, digits)} (${fmt(s.min, digits)}–${fmt(s.max, digits)})`;
};

process.stdout.write(`${label}: ${runs.length} runs`);
process.stdout.write(offeredRate ? `, offered ${offeredRate} rps\n\n` : '\n\n');
process.stdout.write('| metric | median (min–max) |\n| --- | --- |\n');
process.stdout.write(`| p50 latency (ms) | ${cell('p50')} |\n`);
process.stdout.write(`| p95 latency (ms) | ${cell('p95')} |\n`);
process.stdout.write(`| p99 latency (ms) | ${cell('p99')} |\n`);
process.stdout.write(`| max latency (ms) | ${cell('max')} |\n`);
process.stdout.write(`| achieved rps | ${cell('rps', 0)} |\n`);
process.stdout.write(`| error rate | ${cell('errorRate', 4)} |\n`);
