import http from 'k6/http';
import { check } from 'k6';

/**
 * The adversarial workload: an enumeration scan over codes that do not exist.
 *
 * This is the case the Bloom filter and the negative cache exist for. Without them every
 * request from a scanner is a database query, which means an attacker can convert cheap
 * HTTP requests into expensive index lookups at whatever rate they like — the cache
 * would be protecting only the links that exist, which is precisely backwards under
 * attack.
 *
 * Codes are drawn from the same alphabet and length as real generated codes, so the
 * in-process shape check cannot reject them. They have to be refused by the cache layers
 * or not at all.
 */
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

const TARGET = __ENV.TARGET || 'http://redirect:8080';
const RATE = Number(__ENV.RATE || 1000);
const DURATION = __ENV.DURATION || '60s';

export const options = {
  scenarios: {
    scan: {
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
    // A scan must be cheap to refuse. If this fails, the Bloom filter is not engaged.
    http_req_duration: ['p(99)<15'],
    checks: ['rate>0.99'],
  },
  discardResponseBodies: true,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

function randomCode() {
  let code = '';
  for (let i = 0; i < 7; i += 1) {
    code += ALPHABET.charAt(Math.floor(Math.random() * ALPHABET.length));
  }
  return code;
}

export default function scan() {
  const response = http.get(`${TARGET}/${randomCode()}`, {
    redirects: 0,
    tags: { name: 'scan' },
  });

  // 404 is the correct and expected answer here — the check is that we answer it fast.
  check(response, { 'status is 404': (r) => r.status === 404 });
}
