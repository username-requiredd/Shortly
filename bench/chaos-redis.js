import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';
import { Rate } from 'k6/metrics';
import { makeZipf } from './lib/zipf.js';

/**
 * The workload half of the Redis chaos test. bench/chaos-redis.ps1 drives it and kills
 * Redis partway through.
 *
 * The assertion that matters is server_errors == 0. Latency is expected to get worse
 * when Redis disappears — every request falls through to Postgres — but the service must
 * keep answering. A cache whose failure takes down the thing it was meant to accelerate
 * is worse than no cache, which is why the fail-open policy is a documented decision
 * rather than an implementation detail. See docs/adr/0005-fail-open-cache-policy.md.
 */
const codes = new SharedArray('codes', () =>
  open('/bench/data/codes.txt')
    .split('\n')
    .filter((line) => line.length > 0),
);

const TARGET = __ENV.TARGET || 'http://redirect:8080';
const RATE = Number(__ENV.RATE || 500);
const DURATION = __ENV.DURATION || '60s';

const zipf = makeZipf(codes.length, 1.1);

const serverErrors = new Rate('server_errors');
const wrongAnswers = new Rate('wrong_answers');

export const options = {
  scenarios: {
    chaos: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 300,
      maxVUs: 2000,
      gracefulStop: '5s',
    },
  },
  thresholds: {
    // The whole point of the exercise.
    server_errors: ['rate==0'],
    // Losing Redis must not change *what* we answer, only how fast.
    wrong_answers: ['rate==0'],
  },
  discardResponseBodies: true,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export default function chaos() {
  const response = http.get(`${TARGET}/${codes[zipf(Math.random())]}`, {
    redirects: 0,
    tags: { name: 'redirect' },
  });

  serverErrors.add(response.status >= 500);
  wrongAnswers.add(response.status !== 302);

  check(response, { 'still redirecting': (r) => r.status === 302 });
}
