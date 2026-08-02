import fc from 'fast-check';
import { BASE62_ALPHABET, decodeBase62, encodeBase62 } from './base62';

describe('base62', () => {
  it('uses a 62-character case-sensitive alphabet with no duplicates', () => {
    expect(BASE62_ALPHABET).toHaveLength(62);
    expect(new Set(BASE62_ALPHABET).size).toBe(62);
  });

  it.each([
    [0n, 1, '0'],
    [61n, 1, 'z'],
    [62n, 2, '10'],
    [0n, 7, '0000000'],
    [3521614606207n, 7, 'zzzzzzz'],
  ])('encodes %s in %s characters as %s', (value, length, expected) => {
    expect(encodeBase62(value, length)).toBe(expected);
    expect(decodeBase62(expected)).toBe(value);
  });

  it('round-trips any value that fits', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 62n ** 7n - 1n }), (value) => {
        expect(decodeBase62(encodeBase62(value, 7))).toBe(value);
      }),
      { numRuns: 5_000 },
    );
  });

  it('pads to the requested width', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 62n ** 4n - 1n }), (value) => {
        expect(encodeBase62(value, 7)).toHaveLength(7);
      }),
      { numRuns: 1_000 },
    );
  });

  it('refuses values that do not fit in the requested width', () => {
    expect(() => encodeBase62(62n, 1)).toThrow(RangeError);
    expect(() => encodeBase62(62n ** 7n, 7)).toThrow(RangeError);
  });

  it('refuses negative values', () => {
    expect(() => encodeBase62(-1n, 7)).toThrow(RangeError);
  });

  it('refuses characters outside the alphabet', () => {
    for (const invalid of ['-', '_', '!', 'a b', 'é', '0+0', '']) {
      expect(() => decodeBase62(invalid)).toThrow(RangeError);
    }
  });
});
