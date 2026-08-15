/**
 * Does the histogram bucket tuning actually buy anything?
 *
 * Phase 7b's brief says "tuned histogram buckets (defaults are useless at this latency)".
 * That is a claim, and the working agreement says no performance claim without a number.
 * This produces the number.
 *
 * Method: drive the real redirect service, record every request's latency client-side,
 * and treat that sample as ground truth. Then bin the same sample twice — once into
 * prom-client's default boundaries, once into REDIRECT_BUCKETS — and run Prometheus's own
 * `histogram_quantile` interpolation over each. The error against the true quantile is
 * entirely a property of the boundaries, because both sets see identical observations.
 *
 *   node bench/histogram-buckets.mjs
 *
 * Per D12, run it inside the compose network rather than through Docker Desktop's host
 * port proxy:
 *
 *   docker run --rm --network shortly_default \
 *     -v "$PWD/bench:/bench" -v "$PWD/packages:/packages" \
 *     -e TARGET=http://redirect:8080 -e API_URL=http://api:3000 \
 *     node:22-alpine node /bench/histogram-buckets.mjs
 *
 * The host-proxy path is not fatal here and the script says which one it used. The proxy
 * shifts the whole distribution *up*, which moves the sample towards the defaults' first
 * boundary and can only make the defaults look better than they are — so a conclusion
 * drawn through the proxy is conservative, not flattering.
 */
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const TARGET = process.env.TARGET ?? 'http://localhost:8080';
const API_URL = process.env.API_URL ?? 'http://localhost:3000';

const args = process.argv.slice(2);
const readArg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? Number(args[i + 1]) : fallback;
};

const SAMPLES = readArg('samples', 20_000);
const WARMUP = readArg('warmup', 2_000);

/**
 * Requests per second, issued open-loop — D13, and not a formality here.
 *
 * The first version of this script used sixteen closed-loop connections instead, and
 * reported a true p99 of 43.3 ms against a service whose measured p99 is a few
 * milliseconds. Nothing was wrong with the service: a closed loop with no pacing simply
 * offers as much load as the system will take, so the sample it collects is the queue it
 * created. The buckets then looked useless because the whole distribution had moved into
 * the coarse tail both sets share. Measuring an arrival rate the service can serve is what
 * makes the sample a description of the service rather than of the load generator.
 */
const RATE = readArg('rate', 500);

/**
 * Copied rather than imported so this script runs against a checkout with nothing built.
 * The buckets.spec.ts assertions keep the two in step; if they ever diverge, that suite
 * fails before this benchmark can report a number about boundaries nothing uses.
 */
const PROM_CLIENT_DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const REDIRECT_BUCKETS = [
  0.0005, 0.00075, 0.001, 0.0015, 0.002, 0.003, 0.004, 0.005, 0.0075, 0.01, 0.015, 0.025, 0.05, 0.1,
  0.25, 1,
];

// Unbounded sockets, deliberately. A capped agent queues requests in the client the
// moment the service slows, which is a closed loop wearing an open loop's clothes — the
// latency of a queued request would be measured from the moment it was *sent*, not the
// moment it was due, and the tail would quietly disappear.
const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });

function request(url, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        agent,
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function createLink() {
  if (process.env.SHORT_CODE !== undefined) return process.env.SHORT_CODE;

  const payload = JSON.stringify({
    longUrl: `https://example.com/histogram-buckets/${Date.now()}`,
  });
  const response = await request(`${API_URL}/api/v1/links`, {
    method: 'POST',
    body: payload,
    headers: { 'content-type': 'application/json', 'content-length': String(payload.length) },
  });

  if (response.status !== 201) {
    throw new Error(
      `could not create a link via ${API_URL} (HTTP ${response.status}). ` +
        `Set SHORT_CODE to use an existing one. Body: ${response.body.slice(0, 200)}`,
    );
  }

  return JSON.parse(response.body).shortCode;
}

/**
 * Issues `count` requests at a constant arrival rate, returning seconds per request.
 *
 * Latency is measured from the moment the request was *due*, not the moment it was sent.
 * That difference is coordinated omission: if the driver falls behind, a request that
 * should have gone out at t and actually went out at t+50 ms took 50 ms longer than the
 * naive measurement claims, and the requests most affected are exactly the ones in the
 * tail this benchmark is about.
 */
async function drive(code, count, rate) {
  const latencies = new Float64Array(count);
  const statuses = new Map();
  const inFlight = [];
  const startedAt = process.hrtime.bigint();

  for (let index = 0; index < count; index += 1) {
    const dueAt = startedAt + BigInt(Math.round((index / rate) * 1e9));
    const waitMs = Number(dueAt - process.hrtime.bigint()) / 1e6;
    if (waitMs > 0.5) await sleep(waitMs);

    inFlight.push(
      request(`${TARGET}/${code}`).then((response) => {
        latencies[index] = Number(process.hrtime.bigint() - dueAt) / 1e9;
        statuses.set(response.status, (statuses.get(response.status) ?? 0) + 1);
      }),
    );
  }

  await Promise.all(inFlight);
  const elapsed = Number(process.hrtime.bigint() - startedAt) / 1e9;
  return { latencies, statuses, achievedRate: count / elapsed };
}

/** Exact quantile of the raw sample. This is the ground truth every estimate is judged against. */
function trueQuantile(sorted, q) {
  if (sorted.length === 0) return NaN;
  const rank = q * (sorted.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (rank - lower);
}

/** Cumulative bucket counts, in the shape a Prometheus histogram exposes. */
function bin(sample, boundaries) {
  const counts = new Array(boundaries.length + 1).fill(0);
  for (const value of sample) {
    let index = boundaries.findIndex((bound) => value <= bound);
    if (index === -1) index = boundaries.length; // +Inf
    counts[index] += 1;
  }
  let running = 0;
  return counts.map((count) => (running += count));
}

/**
 * Prometheus's histogram_quantile, reimplemented exactly: find the bucket containing the
 * rank, then interpolate linearly across it assuming observations are spread uniformly
 * inside. That assumption is the whole source of the error this benchmark measures — it is
 * not an approximation Prometheus could improve on, because the raw values are gone.
 */
function histogramQuantile(q, boundaries, cumulative) {
  const total = cumulative[cumulative.length - 1];
  if (total === 0) return NaN;

  const rank = q * total;
  const highestFinite = boundaries[boundaries.length - 1];

  // Above the last finite bucket there is nothing to interpolate against: Prometheus
  // returns the highest finite boundary and the true value is unknowable from the buckets.
  if (rank > cumulative[boundaries.length - 1]) return highestFinite;

  let index = 0;
  while (index < boundaries.length && cumulative[index] < rank) index += 1;

  const upperBound = boundaries[index];
  const lowerBound = index === 0 ? 0 : boundaries[index - 1];
  const countBelow = index === 0 ? 0 : cumulative[index - 1];
  const countInBucket = cumulative[index] - countBelow;

  if (countInBucket === 0) return upperBound;
  return lowerBound + (upperBound - lowerBound) * ((rank - countBelow) / countInBucket);
}

/** Which bucket a value lands in, and how wide that bucket is. */
function describeBucket(value, boundaries) {
  const index = boundaries.findIndex((bound) => value <= bound);
  if (index === -1) return { label: `(${fmt(boundaries.at(-1))}, +Inf]`, width: Infinity };
  const lower = index === 0 ? 0 : boundaries[index - 1];
  return { label: `(${fmt(lower)}, ${fmt(boundaries[index])}]`, width: boundaries[index] - lower };
}

const fmt = (seconds) =>
  seconds === Infinity ? '∞' : `${(seconds * 1_000).toFixed(seconds < 0.01 ? 2 : 1)} ms`;

async function main() {
  const viaProxy = !TARGET.includes('redirect:');
  console.log('histogram bucket resolution');
  console.log('='.repeat(78));
  console.log(
    `target        ${TARGET}${viaProxy ? '  (host port proxy — see the header note)' : '  (compose network, per D12)'}`,
  );
  console.log(`samples       ${SAMPLES} at ${RATE}/s open-loop (D13), ${WARMUP} discarded`);
  console.log(`node          ${process.version}`);
  console.log('');

  const code = await createLink();
  console.log(`short code    ${code}`);

  // Warm up so the sample is the steady state — L1 hits — rather than a first-touch miss
  // followed by 19,999 hits, which would put a database read in the tail and describe a
  // distribution the service never actually serves.
  await drive(code, WARMUP, RATE);
  await sleep(250);

  const { latencies, statuses, achievedRate } = await drive(code, SAMPLES, RATE);

  // ---- self-checks -------------------------------------------------------------------
  // Six §17 measurements were wrong on their first run in Phase 7a, every one of them
  // because the script did not check that it had measured the thing it was named after.
  // These are the checks this one would have needed.
  const statusSummary = [...statuses.entries()].map(([s, n]) => `${s}×${n}`).join(' ');
  console.log(`responses     ${statusSummary}`);
  console.log(`achieved rate ${achievedRate.toFixed(0)}/s against a target of ${RATE}/s`);

  // A driver that cannot keep to its schedule is not measuring an arrival rate, it is
  // measuring itself. 5% is generous for a Node scheduler; anything worse and the sample
  // describes the generator's timer resolution rather than the service.
  if (achievedRate < RATE * 0.95) {
    throw new Error(
      `the driver managed only ${achievedRate.toFixed(0)}/s of a requested ${RATE}/s. ` +
        'Either the service cannot serve this rate — in which case the sample is a queue, ' +
        'not a latency distribution — or this machine cannot generate it. Lower --rate.',
    );
  }

  const redirects = statuses.get(302) ?? 0;
  if (redirects !== SAMPLES) {
    throw new Error(
      `expected ${SAMPLES} redirects, got ${statusSummary}. ` +
        'A 404 is the negative-cache path and a 429 is the rate limiter; either would ' +
        'produce a distribution of the wrong shape and a conclusion about the wrong code. ' +
        'Raise REDIRECT_RATE_LIMIT or check the short code.',
    );
  }

  const sorted = Float64Array.from(latencies).sort();
  const truth = {
    p50: trueQuantile(sorted, 0.5),
    p90: trueQuantile(sorted, 0.9),
    p95: trueQuantile(sorted, 0.95),
    p99: trueQuantile(sorted, 0.99),
  };

  if (!(truth.p99 > 0) || !Number.isFinite(truth.p99)) {
    throw new Error(`true p99 is ${truth.p99}; the sample is not usable`);
  }

  // The headline claim is "every observation lands in the first default bucket". Assert
  // it rather than assume it — if the machine were slow enough that it stopped being
  // true, the table below would still print and would mean something quite different.
  const defaultBucketOfP99 = describeBucket(truth.p99, PROM_CLIENT_DEFAULT_BUCKETS);
  const tunedBucketOfP99 = describeBucket(truth.p99, REDIRECT_BUCKETS);

  if (tunedBucketOfP99.width === Infinity) {
    throw new Error(
      `the true p99 (${fmt(truth.p99)}) is above the tuned set's last finite boundary. ` +
        "The tuned buckets do not cover this machine's distribution and the comparison " +
        'below would be measuring two different kinds of failure.',
    );
  }

  console.log('');
  console.log(`true p99      ${fmt(truth.p99)}`);
  console.log(
    `  default set falls in ${defaultBucketOfP99.label}  width ${fmt(defaultBucketOfP99.width)}`,
  );
  console.log(
    `  tuned set   falls in ${tunedBucketOfP99.label}  width ${fmt(tunedBucketOfP99.width)}`,
  );

  // ---- the comparison ----------------------------------------------------------------
  const sets = [
    ['prom-client defaults', PROM_CLIENT_DEFAULT_BUCKETS],
    ['REDIRECT_BUCKETS', REDIRECT_BUCKETS],
  ];

  console.log('');
  console.log(
    'quantile |      true | ' + sets.map(([name]) => `${name.padStart(20)} |  error`).join(' '),
  );
  console.log('-'.repeat(78));

  const rows = [];
  for (const [label, q] of [
    ['p50', 0.5],
    ['p90', 0.9],
    ['p95', 0.95],
    ['p99', 0.99],
  ]) {
    const actual = trueQuantile(sorted, q);
    const cells = sets.map(([, boundaries]) => {
      const estimate = histogramQuantile(q, boundaries, bin(sorted, boundaries));
      return { estimate, error: Math.abs(estimate - actual) / actual };
    });

    rows.push({ label, actual, cells });
    console.log(
      `${label.padStart(8)} | ${fmt(actual).padStart(9)} | ` +
        cells
          .map(
            (c) => `${fmt(c.estimate).padStart(20)} | ${(c.error * 100).toFixed(1).padStart(5)}%`,
          )
          .join(' '),
    );
  }

  const p99 = rows.find((row) => row.label === 'p99');
  const [defaults, tuned] = p99.cells;
  const improvement = defaults.error / tuned.error;

  console.log('');
  console.log(
    `p99 estimate error: ${(defaults.error * 100).toFixed(1)}% with the defaults, ` +
      `${(tuned.error * 100).toFixed(1)}% tuned — ${improvement.toFixed(1)}× better.`,
  );
  console.log(
    `Series cost: ${PROM_CLIENT_DEFAULT_BUCKETS.length + 1} buckets per label set vs ` +
      `${REDIRECT_BUCKETS.length + 1}.`,
  );

  agent.destroy();
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
