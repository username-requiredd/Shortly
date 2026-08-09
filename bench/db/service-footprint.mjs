/**
 * §17.16 — redirect-in-Nest versus standalone, the footprint half.
 *
 * ADR 0003 argued for splitting the redirect path into its own Fastify service and has been
 * arguing from theory since Phase 1. Its claims are three: lower resident memory, faster
 * startup, and a better p99 under load.
 *
 * This script settles the first two by booting each service and measuring it. It does not
 * settle the third — see the note printed at the end, and §17.16 in
 * docs/database-optimization.md. Measuring p99 for a redirect served *by Nest* requires a
 * Nest redirect implementation, and there isn't one; writing a throwaway one and reporting
 * its latency as though it were the counterfactual would be inventing the number this
 * document exists to avoid inventing.
 *
 * What is measured is still the substantive part of the argument. Resident memory and
 * startup are what decide how many redirect pods fit on a node and how fast they come back,
 * which is the whole reason the split was proposed before Phase 7's HPA work.
 *
 * Run: node bench/db/service-footprint.mjs
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { out, table, heading, ms, percentile } from './lib/harness.mjs';

const DATABASE_URL =
  process.env.DATABASE_URL ??
  'postgresql://shortly:shortly_local_dev@localhost:5434/shortly?schema=public';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';

out('# §17.16 Redirect service footprint: Nest versus standalone Fastify\n\n');

/**
 * Boot a service, wait for its health endpoint, and measure how long that took and how much
 * memory it is holding once it has settled.
 *
 * "Settled" matters. RSS read the instant a process answers its first request is still
 * climbing — module loading and JIT warmup are not finished — so the reading is taken after
 * a short idle period and after a handful of requests, not at first response.
 */
async function boot({ label, cwd, entry, env, healthUrl, port }) {
  const startedAt = process.hrtime.bigint();

  const child = spawn(process.execPath, [entry], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  child.stdout.on('data', () => {});

  let readyMs = null;
  for (let i = 0; i < 600; i += 1) {
    if (child.exitCode !== null) {
      throw new Error(`${label} exited with ${child.exitCode}\n${stderr}`);
    }
    try {
      const response = await fetch(healthUrl);
      if (response.ok) {
        readyMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
        break;
      }
    } catch {
      // Not listening yet.
    }
    await sleep(50);
  }

  if (readyMs === null) {
    child.kill('SIGKILL');
    throw new Error(`${label} never became healthy\n${stderr}`);
  }

  // Confirm the health response came from the process we started.
  //
  // It did not, the first time this ran. Both services default to ports that the compose
  // stack already publishes, so the spawned child failed to bind, exited immediately, and
  // the health check happily succeeded against the *container* — reporting a 10 ms startup
  // and 0 MB of resident memory for a process that was not running. The ports below are
  // chosen to be unused, and this check is what makes that assumption verifiable rather
  // than hopeful.
  if (child.exitCode !== null) {
    throw new Error(
      `${label} answered health checks but the spawned process had already exited ` +
        `(code ${child.exitCode}) — something else is listening on port ${port}\n${stderr}`,
    );
  }

  // Let it settle, then exercise it a little so lazily-initialised paths are actually paid
  // for before memory is read.
  await sleep(3_000);
  for (let i = 0; i < 20; i += 1) await fetch(healthUrl).catch(() => undefined);
  await sleep(2_000);

  const rssKb = await residentKb(child.pid);

  child.kill('SIGTERM');
  await sleep(1_500);
  if (child.exitCode === null) child.kill('SIGKILL');

  return { label, readyMs, rssKb, port };
}

/**
 * Resident set size for a pid, including its children.
 *
 * Node's own `process.memoryUsage()` would be easier but has to be called from inside the
 * process being measured, and adding a memory-reporting endpoint to both services to run
 * this benchmark would change what is being measured. Asking the OS keeps the services
 * untouched.
 */
async function residentKb(pid) {
  return await new Promise((resolve) => {
    const ps = spawn(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum`,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    let buffer = '';
    ps.stdout.on('data', (c) => {
      buffer += String(c);
    });
    ps.on('close', () => resolve(Math.round(Number(buffer.trim() || 0) / 1024)));
  });
}

const RUNS = Number(process.env.RUNS ?? 3);

const targets = [
  {
    label: 'apps/redirect (standalone Fastify)',
    cwd: 'apps/redirect',
    entry: 'dist/main.js',
    port: 18080,
    healthUrl: 'http://localhost:18080/health/live',
    env: {
      DATABASE_URL,
      REDIS_URL,
      REDIRECT_PORT: '18080',
      NODE_ENV: 'development',
      // Required by the redirect service's env schema for the password interstitial cookie.
      // A throwaway value: this process serves health checks and is then killed.
      PASSWORD_COOKIE_SECRET:
        process.env.PASSWORD_COOKIE_SECRET ??
        'benchmark-only-secret-not-used-for-anything-0123456789',
      // Must point at a reachable broker. The redirect service connects its Kafka producer
      // before it calls listen(), so an unreachable broker turns retry backoff into apparent
      // startup time: left at the container default of `redpanda:9092`, which does not
      // resolve from the host, this measured 8.5 s of "startup" that was entirely DNS
      // failure and retries.
      KAFKA_BROKERS: process.env.KAFKA_BROKERS ?? 'localhost:19092',
    },
  },
  {
    label: 'apps/api (NestJS)',
    cwd: 'apps/api',
    entry: 'dist/main.js',
    port: 13005,
    healthUrl: 'http://localhost:13005/health/live',
    env: {
      DATABASE_URL,
      REDIS_URL,
      API_PORT: '13005',
      NODE_ENV: 'development',
    },
  },
];

const results = [];
for (const target of targets) {
  const runs = [];
  for (let i = 0; i < RUNS; i += 1) runs.push(await boot(target));
  results.push({
    label: target.label,
    readyMs: percentile(
      runs.map((r) => r.readyMs),
      50,
    ),
    rssKb: percentile(
      runs.map((r) => r.rssKb),
      50,
    ),
    runs,
  });
}

heading('Startup and resident memory');

out(`Median of ${RUNS} boots each, on the host runtime (see the header of the document).\n\n`);

table(
  ['service', 'time to healthy (ms)', 'RSS (MB)', 'boots'],
  ['l', 'r', 'r', 'r'],
  results.map((r) => [
    r.label,
    ms(r.readyMs),
    (r.rssKb / 1024).toFixed(1),
    r.runs.map((x) => ms(x.readyMs)).join(', '),
  ]),
);

const [fastify, nest] = results;
out(
  `The Nest API boots **${(nest.readyMs / fastify.readyMs).toFixed(1)}×** slower and holds ` +
    `**${(nest.rssKb / fastify.rssKb).toFixed(1)}×** the resident memory.\n\n`,
);

heading('What this does and does not settle');

out(
  "It settles two of ADR 0003's three claims, and it is worth being precise about what the\n" +
    'comparison is. This is not "the same redirect, two frameworks". It is the standalone\n' +
    'redirect service against the whole API — every controller, the QR renderer, the analytics\n' +
    "module, Prisma's client. That is the honest counterfactual for the decision actually\n" +
    'taken (one service or two), and it is the wrong comparison for the narrower question of\n' +
    'how much Nest itself costs on a request. A Nest app containing only a redirect route\n' +
    'would land somewhere between the two numbers above, and nothing here says where.\n\n' +
    'The third claim — a better p99 under load — is **not settled**. It needs a redirect\n' +
    'implemented in Nest to load-test against, which does not exist in this repo.\n\n',
);
