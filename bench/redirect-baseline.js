import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';

/**
 * Phase 1 baseline: every redirect is a database round trip. No L1, no L2, no Bloom
 * filter, no singleflight. This is the "before" number that Phase 2's caching work is
 * measured against, so nothing here may change once it is recorded.
 *
 * Uniform random over the whole seeded key space, deliberately. A Zipfian distribution
 * would let Postgres' own buffer cache do the work and flatter the baseline; uniform
 * access over 100k rows is the honest worst case for an uncached system.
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
    baseline: {
      // constant-arrival-rate, NOT constant-vus.
      //
      // A closed-loop executor waits for each response before issuing the next request,
      // so when the server slows down the offered load slows with it and the reported
      // p99 is systematically optimistic. That is coordinated omission, and it is the
      // difference between a latency number that means something and one that does not.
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
    http_req_duration: ['p(99)<60'],
    checks: ['rate>0.99'],
  },
  // Bodies are empty on a 302 anyway, and parsing them would add measurement noise.
  discardResponseBodies: true,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export default function redirect() {
  const code = codes[Math.floor(Math.random() * codes.length)];

  const response = http.get(`${TARGET}/${code}`, {
    // redirects: 0 is essential. Without it k6 follows the Location header out to
    // example.com and measures the public internet instead of this service.
    redirects: 0,

    // tags.name is not cosmetic — it is a correctness fix for the measurement.
    //
    // k6 tags every request with its URL by default. Because the URL contains the short
    // code, that produced one time series per code: k6 warned about crossing 100,000
    // unique series and climbed past 400,000 mid-run. The load generator's own metrics
    // engine became the bottleneck, dropping iterations and inflating every latency
    // number it reported. Grouping all of them under one name keeps k6 measuring the
    // server instead of itself.
    tags: { name: 'redirect' },
  });

  check(response, { 'status is 302': (r) => r.status === 302 });
}
