import http from 'k6/http';
import { check } from 'k6';

/**
 * The write path: link creation through the API.
 *
 * A different service, a different bottleneck and a different set of guarantees from every
 * other scenario here. Creation goes through NestJS to Prisma to Postgres, takes an id from
 * the Postgres sequence (ADR 0011), writes the code into the Bloom filter, and is subject
 * to the per-IP creation limit — so it exercises almost nothing the redirect path does.
 *
 * The rate is two orders of magnitude below the redirect scenarios on purpose. §2 has no
 * creation-throughput target because creation is not what this system is for: the design
 * point is roughly 1% writes to 99% reads, and `mixed.js` is where that ratio is actually
 * measured. What this scenario answers is narrower — does the write path stay correct and
 * responsive while it is being used at all.
 *
 * The anonymous create limit is **10 per hour** per IP (`RATE_LIMIT_POLICIES`), which is a
 * deliberately tight policy and makes an anonymous benchmark of this path impossible: the
 * first run of this script returned 2,985 rate-limited responses out of 2,995, and every
 * latency threshold passed, because a 429 is fast.
 *
 * So it mints a PRO key in `setup()` and authenticates. That is not a workaround for the
 * limit — it is what a client doing bulk creation would actually do, and it exercises the
 * API-key path (sha256 storage, tier attribution) that Phase 6 built for exactly this. PRO
 * is 10,000/day, comfortably above a 60-second run at 20/s.
 *
 * `RATE_LIMIT_POLICIES` is not raised for this. Loosening a production policy to make a
 * benchmark pass would be measuring a system nobody deploys.
 */
const TARGET = __ENV.API_TARGET || 'http://api:3000';
const RATE = Number(__ENV.RATE || 20);
const DURATION = __ENV.DURATION || '60s';

export const options = {
  scenarios: {
    create: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 20,
      maxVUs: 200,
      gracefulStop: '5s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    // Creation is a database write behind an ORM; it is not and should not be a
    // sub-millisecond path. 250 ms at p99 is the budget.
    http_req_duration: ['p(99)<250'],
    // The important one. Without it a run that is 100% rate-limited still "passes" every
    // latency threshold, because a 429 is fast. This is the third time in this project a
    // per-IP limiter has quietly measured itself; see docs/BENCHMARKS.md.
    'checks{kind:created}': ['rate>0.99'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

// `setup` rather than the init context: k6 forbids HTTP at init, and a key minted per VU
// would be a different key per VU with its own rate-limit bucket.
export function setup() {
  const minted = http.post(
    `${TARGET}/api/v1/api-keys`,
    JSON.stringify({ name: `bench-create-${Date.now()}`, tier: 'PRO' }),
    { headers: { 'content-type': 'application/json' } },
  );

  if (minted.status !== 201) {
    throw new Error(
      `could not mint a PRO key (HTTP ${minted.status}). Without one this scenario measures ` +
        `the anonymous create limit rather than the create path.`,
    );
  }

  // Returned exactly once, because the server stores only a sha256 of it.
  return { key: minted.json('key') };
}

export default function createLink(data) {
  // Unique per iteration: a duplicate long URL is legal, but reusing one would let any
  // future caching of the create path flatter the number.
  const payload = JSON.stringify({
    longUrl: `https://example.com/bench/${__VU}/${__ITER}/${Date.now()}`,
  });

  const response = http.post(`${TARGET}/api/v1/links`, payload, {
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${data.key}`,
    },
    tags: { name: 'create' },
  });

  check(response, { 'status is 201': (r) => r.status === 201 }, { kind: 'created' });
}
