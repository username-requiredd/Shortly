import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';
import { makeZipf } from './lib/zipf.js';

/**
 * The realistic traffic mix: 95% redirects, 4% analytics reads, 1% link creation.
 *
 * Every other scenario here isolates one path, per D14, because that is how you get a
 * number you can attribute. This one exists for the opposite reason: to find the
 * interference the isolated runs cannot show. Three specific interactions are only visible
 * when the paths run together —
 *
 *   - analytics queries and the redirect path share one Postgres, and an analytics query
 *     that scans rollups competes for the same buffer cache the redirect misses need;
 *   - link creation writes to the same `links` table the redirect path reads, and takes an
 *     id from a sequence under a lock;
 *   - all three share the API's and the redirect service's event loops and the same pool.
 *
 * Reported per path, never as one aggregate. A blended p99 across three paths with
 * different budgets — 15 ms, 200 ms, 250 ms — is a number that cannot be compared with
 * anything, including itself on another day when the mix drifts.
 */
const codes = new SharedArray('codes', () =>
  open('/bench/data/codes.txt')
    .split('\n')
    .filter((line) => line.length > 0),
);

const TARGET = __ENV.TARGET || 'http://redirect:8080';
const API_TARGET = __ENV.API_TARGET || 'http://api:3000';
const RATE = Number(__ENV.RATE || 1000);
const DURATION = __ENV.DURATION || '60s';
const ALPHA = Number(__ENV.ALPHA || 1.1);

const zipf = makeZipf(codes.length, ALPHA);

export const options = {
  scenarios: {
    mixed: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 300,
      maxVUs: 2000,
      gracefulStop: '10s',
    },
  },
  thresholds: {
    // Per path. Each keeps the budget it has in §2 rather than inheriting a blended one.
    'http_req_duration{name:redirect}': ['p(99)<15'],
    'http_req_duration{name:analytics}': ['p(95)<200'],
    'http_req_duration{name:create}': ['p(99)<250'],
    'http_req_failed{name:redirect}': ['rate<0.01'],
    'http_req_failed{name:analytics}': ['rate<0.01'],
    'http_req_failed{name:create}': ['rate<0.01'],
    // Asserts the mix is the mix. A run where creation was rate-limited into oblivion, or
    // where the analytics slice never fired, would otherwise report three healthy paths
    // and describe a workload nobody ran.
    'checks{kind:redirect}': ['rate>0.99'],
    'checks{kind:analytics}': ['rate>0.99'],
    'checks{kind:create}': ['rate>0.99'],
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

// `setup`, not a SharedArray initialiser. k6 forbids HTTP in the init context outright --
// the first run of this script died with "Making http requests in the init context is not
// supported" -- and setup() is the phase that exists for exactly this: run once, before any
// VU, and hand the result to every iteration.
//
// The analytics slice needs a link id, and looking one up per iteration would add a request
// that is not part of the declared 95/4/1 mix.
export function setup() {
  const response = http.get(`${API_TARGET}/api/v1/links?limit=50`);
  if (response.status !== 200) {
    throw new Error(`could not list links to sample (HTTP ${response.status})`);
  }

  const body = response.json();
  const items = body.items || body.data || [];
  const linkIds = items.map((item) => item.id).filter(Boolean);

  if (linkIds.length === 0) {
    throw new Error('no links returned -- run `pnpm seed` before the mixed scenario');
  }

  // The create key, for the 1% slice. Anonymous creation is capped at 10/hour, so without
  // this the write slice would be almost entirely 429s and the `checks{kind:create}`
  // threshold would fail for a reason that has nothing to do with the mix.
  const minted = http.post(
    `${API_TARGET}/api/v1/api-keys`,
    JSON.stringify({ name: `bench-mixed-${Date.now()}`, tier: 'PRO' }),
    { headers: { 'content-type': 'application/json' } },
  );
  if (minted.status !== 201) {
    throw new Error(`could not mint a PRO key for the create slice (HTTP ${minted.status})`);
  }

  return { linkIds, key: minted.json('key') };
}

export default function mixedTraffic(data) {
  const sampleLinkIds = data.linkIds;
  const roll = Math.random();

  if (roll < 0.95) {
    const code = codes[zipf(Math.random())];
    const response = http.get(`${TARGET}/${code}`, {
      redirects: 0,
      tags: { name: 'redirect' },
    });
    check(response, { 'redirect is 302': (r) => r.status === 302 }, { kind: 'redirect' });
    return;
  }

  if (roll < 0.99) {
    if (sampleLinkIds.length === 0) return;
    const id = sampleLinkIds[Math.floor(Math.random() * sampleLinkIds.length)];
    const response = http.get(`${API_TARGET}/api/v1/links/${id}/stats`, {
      tags: { name: 'analytics' },
    });
    check(response, { 'analytics is 200': (r) => r.status === 200 }, { kind: 'analytics' });
    return;
  }

  const payload = JSON.stringify({
    longUrl: `https://example.com/bench/mixed/${__VU}/${__ITER}/${Date.now()}`,
  });
  const response = http.post(`${API_TARGET}/api/v1/links`, payload, {
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${data.key}`,
    },
    tags: { name: 'create' },
  });
  check(response, { 'create is 201': (r) => r.status === 201 }, { kind: 'create' });
}
