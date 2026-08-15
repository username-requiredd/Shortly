import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';

/**
 * Cold cache under load: traffic arriving at a service whose L1 is empty.
 *
 * Distinct from `redirect-baseline.js`, which is also uniform-random but exists to measure
 * an *uncached* service — the Phase 1 "before" number, with the cache switched off. This
 * one runs against the fully cached service and is about the transient: what the first
 * seconds after a deploy or a scale-up cost, when every request is a miss and the
 * singleflight, the negative cache and the Bloom filter are all doing their first work.
 *
 * That transient is the thing a rolling update produces on every pod, so it is the honest
 * upper bound on what a deploy does to the tail.
 *
 * The pods must actually be cold for this to mean anything. `bench/run-coldstart.ps1`
 * restarts the redirect service immediately before invoking it; running this against a warm
 * service measures redirect-hot.js with a worse access pattern.
 *
 * Uniform random rather than Zipfian, deliberately: a Zipfian workload warms its own head
 * within a few hundred requests, so the cold window would be over before the measurement
 * started.
 */
const codes = new SharedArray('codes', () =>
  open('/bench/data/codes.txt')
    .split('\n')
    .filter((line) => line.length > 0),
);

const TARGET = __ENV.TARGET || 'http://redirect:8080';
const RATE = Number(__ENV.RATE || 1000);
const DURATION = __ENV.DURATION || '60s';

export const options = {
  scenarios: {
    cold: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 200,
      maxVUs: 2000,
      gracefulStop: '5s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    // Much looser than the hot path's p(99)<15, and that is the point rather than a
    // concession: §2's cache-miss budget is 60 ms, and every request here is a miss.
    http_req_duration: ['p(99)<60'],
    checks: ['rate>0.99'],
  },
  discardResponseBodies: true,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export default function coldRedirect() {
  const code = codes[Math.floor(Math.random() * codes.length)];

  const response = http.get(`${TARGET}/${code}`, {
    redirects: 0,
    tags: { name: 'redirect' },
  });

  check(response, { 'status is 302': (r) => r.status === 302 });
}
