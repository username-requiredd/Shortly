import fc from 'fast-check';
import { withJitter } from './ttl';

describe('withJitter', () => {
  it('never returns less than the base TTL', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 86_400 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (base, roll) => {
          expect(withJitter(base, 0.2, () => roll)).toBeGreaterThanOrEqual(base);
        },
      ),
      { numRuns: 2_000 },
    );
  });

  it('never exceeds the base plus the configured ratio', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 86_400 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (base, roll) => {
          expect(withJitter(base, 0.2, () => roll)).toBeLessThanOrEqual(Math.round(base * 1.2));
        },
      ),
      { numRuns: 2_000 },
    );
  });

  it('spreads a batch of identical TTLs across a window', () => {
    // The failure this prevents: a thousand entries cached in the same second all
    // expiring in the same later second and hitting the database as one wave.
    const ttls = new Set(Array.from({ length: 1_000 }, () => withJitter(3_600)));

    expect(ttls.size).toBeGreaterThan(100);
    expect(Math.min(...ttls)).toBeGreaterThanOrEqual(3_600);
    expect(Math.max(...ttls)).toBeLessThanOrEqual(4_320);
  });

  it('is a no-op when the ratio is zero', () => {
    expect(withJitter(3_600, 0)).toBe(3_600);
  });

  it('rejects nonsense inputs rather than silently misbehaving', () => {
    expect(() => withJitter(0)).toThrow(RangeError);
    expect(() => withJitter(-1)).toThrow(RangeError);
    expect(() => withJitter(60, -0.1)).toThrow(RangeError);
  });
});
