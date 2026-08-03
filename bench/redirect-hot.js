import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';
import { makeZipf } from './lib/zipf.js';

/**
 * The realistic workload: Zipfian(alpha=1.1) over the seeded link set, so a small number
 * of links carry most of the traffic. This is the scenario the layered cache is designed
 * for and the one the hit-ratio target in docs/BENCHMARKS.md is measured under.
 */
const codes = new SharedArray('codes', () =>
  open('/bench/data/codes.txt')
    .split('\n')
    .filter((line) => line.length > 0),
);

const TARGET = __ENV.TARGET || 'http://redirect:8080';
const RATE = Number(__ENV.RATE || 1000);
const DURATION = __ENV.DURATION || '60s';
const ALPHA = Number(__ENV.ALPHA || 1.1);

const zipf = makeZipf(codes.length, ALPHA);

export const options = {
  scenarios: {
    hot: {
      // See bench/README.md: closed-loop executors under-report tail latency.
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
    http_req_duration: ['p(99)<15'],
    checks: ['rate>0.99'],
  },
  discardResponseBodies: true,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export default function hotRedirect() {
  const code = codes[zipf(Math.random())];

  const response = http.get(`${TARGET}/${code}`, {
    redirects: 0,
    // Without this k6 tags every request with its own URL, producing one time series per
    // code. Its metrics engine then becomes the bottleneck and reports the load
    // generator's latency rather than the server's. See bench/README.md.
    tags: { name: 'redirect' },
  });

  check(response, { 'status is 302': (r) => r.status === 302 });
}
