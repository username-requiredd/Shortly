import {
  API_BUCKETS,
  BATCH_BUCKETS,
  EVENT_AGE_BUCKETS,
  PROM_CLIENT_DEFAULT_BUCKETS,
  REDIRECT_BUCKETS,
} from './buckets';

/**
 * These are not "the array is non-empty" tests. Each one asserts a property that, if it
 * stopped holding, would make a dashboard or an alert quietly wrong rather than broken.
 */
describe('histogram buckets', () => {
  const sets = {
    redirect: REDIRECT_BUCKETS,
    api: API_BUCKETS,
    batch: BATCH_BUCKETS,
    eventAge: EVENT_AGE_BUCKETS,
  };

  for (const [name, boundaries] of Object.entries(sets)) {
    it(`${name} boundaries are strictly ascending`, () => {
      // prom-client does not validate this, and out-of-order boundaries produce a
      // histogram whose cumulative buckets are nonsense with no error anywhere.
      for (let index = 1; index < boundaries.length; index += 1) {
        expect(boundaries[index]).toBeGreaterThan(boundaries[index - 1] as number);
      }
    });
  }

  it('the redirect buckets resolve the range the §2 targets live in', () => {
    // p50 < 3 ms and p99 < 15 ms. An alert comparing against a threshold with no bucket
    // edge at it is interpolating across the gap, so both targets get an exact boundary.
    expect(REDIRECT_BUCKETS).toContain(0.003);
    expect(REDIRECT_BUCKETS).toContain(0.015);
  });

  it('the api buckets have an edge exactly at the 200 ms analytics target', () => {
    expect(API_BUCKETS).toContain(0.2);
  });

  it('the event-age buckets have an edge exactly at the 5 s freshness target', () => {
    expect(EVENT_AGE_BUCKETS).toContain(5);
  });

  it('prom-client defaults cannot resolve a redirect at all', () => {
    // The reason the tuned set exists, stated as an assertion rather than a comment: the
    // measured distribution (p50 ~1 ms, p99 ~5 ms) falls entirely inside the *first*
    // default bucket, so every quantile estimate is one linear guess across (0, 5 ms].
    const smallestDefault = PROM_CLIENT_DEFAULT_BUCKETS[0] as number;
    expect(smallestDefault).toBe(0.005);

    const measuredP99Seconds = 0.005;
    const defaultsBelowP99 = PROM_CLIENT_DEFAULT_BUCKETS.filter((b) => b < measuredP99Seconds);
    const tunedBelowP99 = REDIRECT_BUCKETS.filter((b) => b < measuredP99Seconds);

    expect(defaultsBelowP99).toHaveLength(0);
    expect(tunedBelowP99.length).toBeGreaterThanOrEqual(7);
  });
});
