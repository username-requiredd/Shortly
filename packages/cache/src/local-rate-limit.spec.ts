import { LocalRateLimiter } from './local-rate-limit';
import { rateLimitHeaders } from './rate-limit';

const rule = { limit: 10, windowSeconds: 60 };

describe('LocalRateLimiter', () => {
  it('admits exactly the limit and then refuses', () => {
    const limiter = new LocalRateLimiter();

    for (let i = 0; i < rule.limit; i += 1) {
      expect(limiter.check('1.2.3.4', rule).allowed).toBe(true);
    }

    expect(limiter.check('1.2.3.4', rule).allowed).toBe(false);
  });

  it('counts each identifier separately', () => {
    const limiter = new LocalRateLimiter();

    for (let i = 0; i < rule.limit; i += 1) {
      limiter.check('1.2.3.4', rule);
    }

    // One noisy address must not lock out everyone else.
    expect(limiter.check('5.6.7.8', rule).allowed).toBe(true);
  });

  it('counts down remaining quota', () => {
    const limiter = new LocalRateLimiter();

    expect(limiter.check('1.2.3.4', rule).remaining).toBe(9);
    expect(limiter.check('1.2.3.4', rule).remaining).toBe(8);
  });

  it('refills over time', () => {
    const limiter = new LocalRateLimiter();
    const nowSpy = jest.spyOn(Date, 'now');

    nowSpy.mockReturnValue(0);
    for (let i = 0; i < rule.limit; i += 1) {
      limiter.check('1.2.3.4', rule);
    }
    expect(limiter.check('1.2.3.4', rule).allowed).toBe(false);

    // Half a window later, half the capacity is back.
    nowSpy.mockReturnValue(30_000);
    let allowed = 0;
    for (let i = 0; i < rule.limit; i += 1) {
      if (limiter.check('1.2.3.4', rule).allowed) allowed += 1;
    }
    expect(allowed).toBe(5);

    nowSpy.mockRestore();
  });

  it('does not grant more than capacity after a long idle period', () => {
    const limiter = new LocalRateLimiter();
    const nowSpy = jest.spyOn(Date, 'now');

    nowSpy.mockReturnValue(0);
    limiter.check('1.2.3.4', rule);

    // A week idle must not accumulate a week of tokens.
    nowSpy.mockReturnValue(7 * 24 * 3_600 * 1_000);
    let allowed = 0;
    for (let i = 0; i < rule.limit * 3; i += 1) {
      if (limiter.check('1.2.3.4', rule).allowed) allowed += 1;
    }
    expect(allowed).toBe(rule.limit);

    nowSpy.mockRestore();
  });

  it('survives a backwards clock step without granting free capacity', () => {
    const limiter = new LocalRateLimiter();
    const nowSpy = jest.spyOn(Date, 'now');

    nowSpy.mockReturnValue(1_000_000);
    for (let i = 0; i < rule.limit; i += 1) {
      limiter.check('1.2.3.4', rule);
    }

    nowSpy.mockReturnValue(0); // NTP correction, or a container clock jump
    expect(limiter.check('1.2.3.4', rule).allowed).toBe(false);

    nowSpy.mockRestore();
  });

  it('bounds memory by evicting the least recently seen identifiers', () => {
    const limiter = new LocalRateLimiter({ max: 100 });

    for (let i = 0; i < 1_000; i += 1) {
      limiter.check(`10.0.0.${i}`, rule);
    }

    // An unbounded map here would be a memory leak driven by attacker-chosen input.
    expect(limiter.size).toBeLessThanOrEqual(100);
  });
});

describe('rateLimitHeaders', () => {
  it('advertises the quota without Retry-After when allowed', () => {
    const headers = rateLimitHeaders({
      allowed: true,
      limit: 10,
      remaining: 4,
      resetSeconds: 30,
      retryAfterSeconds: 0,
      degraded: false,
    });

    expect(headers).toEqual({
      'RateLimit-Limit': '10',
      'RateLimit-Remaining': '4',
      'RateLimit-Reset': '30',
    });
  });

  it('adds Retry-After on a refusal, never below one second', () => {
    const headers = rateLimitHeaders({
      allowed: false,
      limit: 10,
      remaining: 0,
      resetSeconds: 30,
      retryAfterSeconds: 0,
      degraded: false,
    });

    // Retry-After: 0 tells a client to retry immediately, which is the opposite of what
    // a 429 means.
    expect(headers['Retry-After']).toBe('1');
  });
});
