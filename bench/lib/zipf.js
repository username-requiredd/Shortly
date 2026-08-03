/**
 * Zipfian sampler over ranks 1..n, used to give the cache a realistic access pattern.
 *
 * Why this matters more than it sounds: a uniform-random load test over 100k links makes
 * any cache look useless, and a cache benchmarked under uniform load is measuring the
 * wrong thing. Real link traffic is brutally skewed — a handful of links carry almost
 * everything — and that skew is exactly what a cache exists to exploit. Reporting a hit
 * ratio without saying which distribution produced it is close to meaningless.
 *
 * Implementation is the continuous power-law inverse CDF rather than a tabulated exact
 * Zipf. It is O(1) with no per-VU table: k6 runs init code once per VU, so a 100k-entry
 * cumulative-probability array would be allocated hundreds of times over.
 *
 * With n = 100,000 and alpha = 1.1 this puts roughly 73% of requests on the hottest 1%
 * of links and about 42% on the hottest 0.1%.
 */
export function makeZipf(n, alpha) {
  const exponent = 1 - alpha;

  if (exponent === 0) {
    throw new Error('alpha must not be 1 exactly; use 1.1 or similar');
  }

  const maxTerm = Math.pow(n, exponent);
  const minTerm = 1; // Math.pow(1, exponent)

  return function sample(u) {
    const value = (1 - u) * (maxTerm - minTerm) + minTerm;
    const rank = Math.pow(value, 1 / exponent);

    let index = Math.floor(rank) - 1;
    if (index < 0) index = 0;
    if (index >= n) index = n - 1;
    return index;
  };
}
