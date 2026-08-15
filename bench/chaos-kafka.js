import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { SharedArray } from 'k6/data';
import { makeZipf } from './lib/zipf.js';

/**
 * Redirect load while the broker is killed underneath it.
 *
 * The claim under test is narrower than the Redis one and, if anything, more important:
 * Redis being unavailable makes redirects *slower*, and Kafka being unavailable must make
 * no difference to them at all. The click producer is fire-and-forget by construction — a
 * synchronous push into an in-process ring buffer, flushed by a separate timer — so a dead
 * broker should be invisible on the hot path.
 *
 * What is expected to happen instead is that the buffer fills and starts discarding
 * oldest-first, which is the designed trade (Phase 4): a link shortener that stops
 * redirecting because its analytics pipeline is unhealthy has failed at the only thing it
 * must do. `shortly_click_events_dropped_total` is the metric that says so, and
 * `bench/chaos.ps1` reads it after the run.
 *
 * So the thresholds here are *stricter* than the Redis scenario's: not merely zero errors,
 * but no latency degradation either.
 */
const codes = new SharedArray('codes', () =>
  open('/bench/data/codes.txt')
    .split('\n')
    .filter((line) => line.length > 0),
);

const TARGET = __ENV.TARGET || 'http://redirect:8080';
const RATE = Number(__ENV.RATE || 500);
const DURATION = __ENV.DURATION || '60s';
const ALPHA = Number(__ENV.ALPHA || 1.1);

const zipf = makeZipf(codes.length, ALPHA);

const serverErrors = new Counter('server_errors');
const wrongAnswers = new Counter('wrong_answers');

export const options = {
  scenarios: {
    chaos: {
      executor: 'constant-arrival-rate',
      rate: RATE,
      timeUnit: '1s',
      duration: DURATION,
      preAllocatedVUs: 100,
      maxVUs: 1000,
      gracefulStop: '5s',
    },
  },
  thresholds: {
    server_errors: ['count==0'],
    wrong_answers: ['count==0'],
    http_req_failed: ['rate<0.001'],
    // The distinguishing assertion. Under the Redis chaos scenario the tail is allowed to
    // grow, because falling through to Postgres is genuinely slower. Here it is not: if
    // killing the broker moves the redirect p99 at all, the producer is not as
    // fire-and-forget as Phase 4 claims.
    'http_req_duration{name:redirect}': ['p(99)<15'],
  },
  discardResponseBodies: true,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

export default function chaosRedirect() {
  const code = codes[zipf(Math.random())];

  const response = http.get(`${TARGET}/${code}`, {
    redirects: 0,
    tags: { name: 'redirect' },
  });

  if (response.status >= 500) serverErrors.add(1);
  // A 404 for a code that is in the seeded set is a wrong answer, not an error status.
  // This is the shape of failure the Phase 2 Bloom-filter bug produced: 23.77% of a live
  // workload answered "not found" while every error counter stayed at zero.
  if (response.status === 404) wrongAnswers.add(1);

  check(response, { 'status is 302': (r) => r.status === 302 });
}
