import fc from 'fast-check';
import { isDisallowedCode } from './blocklist';
import {
  CODE_LENGTH,
  GENERATED_CODE_PATTERN,
  KEYSPACE,
  ShortCodeMintError,
  decodeShortCode,
  encodeShortCode,
  mintShortCode,
} from './shortcode';

const anyId = () => fc.bigInt({ min: 0n, max: KEYSPACE - 1n });

describe('short code codec', () => {
  describe('golden vectors', () => {
    // These pin the multiplier, inverse and offset. Changing any constant renumbers
    // every future code and breaks decoding for every code already issued, so that
    // change should fail loudly here rather than quietly in production.
    it.each([
      [0n, 'JTcwrPw'],
      [1n, 'vnLkjl1'],
      [2n, 'Y74Yc66'],
      [999n, 'jGYbR5V'],
      [1000n, 'LaHPJQa'],
      [123456789n, '3DbaQLb'],
      [KEYSPACE - 1n, 'h9u8z4r'],
    ])('encodes id %s as %s', (id, expected) => {
      expect(encodeShortCode(id)).toBe(expected);
    });
  });

  describe('bijection', () => {
    it('round-trips every id in the keyspace', () => {
      fc.assert(
        fc.property(anyId(), (id) => {
          expect(decodeShortCode(encodeShortCode(id))).toBe(id);
        }),
        { numRuns: 5_000 },
      );
    });

    it('round-trips the boundaries exactly', () => {
      for (const id of [0n, 1n, KEYSPACE - 2n, KEYSPACE - 1n]) {
        expect(decodeShortCode(encodeShortCode(id))).toBe(id);
      }
    });

    it('never maps two distinct ids to the same code', () => {
      // Injectivity is implied by the round-trip property, but a direct collision check
      // over a dense run of consecutive ids is the thing a reader actually wants to see.
      const codes = new Set<string>();
      const count = 20_000;

      for (let id = 0n; id < BigInt(count); id += 1n) {
        codes.add(encodeShortCode(id));
      }

      expect(codes.size).toBe(count);
    });
  });

  describe('shape', () => {
    it('always produces exactly CODE_LENGTH base62 characters', () => {
      fc.assert(
        fc.property(anyId(), (id) => {
          const code = encodeShortCode(id);
          expect(code).toHaveLength(CODE_LENGTH);
          expect(code).toMatch(GENERATED_CODE_PATTERN);
        }),
        { numRuns: 5_000 },
      );
    });

    it('rejects ids outside the keyspace', () => {
      expect(() => encodeShortCode(-1n)).toThrow(RangeError);
      expect(() => encodeShortCode(KEYSPACE)).toThrow(RangeError);
    });

    it('rejects strings that are not generated codes', () => {
      for (const invalid of ['', 'short', 'waytoolongcode', 'has-dash', 'abcdef!', 'abcdefgh']) {
        expect(() => decodeShortCode(invalid)).toThrow(RangeError);
      }
    });
  });

  describe('non-enumerability', () => {
    it('scatters consecutive ids across the keyspace', () => {
      // The whole point of the obfuscation step: knowing one code must not reveal the
      // next. Adjacent ids should not share a long prefix.
      fc.assert(
        fc.property(fc.bigInt({ min: 0n, max: KEYSPACE - 2n }), (id) => {
          const a = encodeShortCode(id);
          const b = encodeShortCode(id + 1n);

          let sharedPrefix = 0;
          while (sharedPrefix < CODE_LENGTH && a[sharedPrefix] === b[sharedPrefix]) {
            sharedPrefix += 1;
          }

          expect(sharedPrefix).toBeLessThan(4);
        }),
        { numRuns: 2_000 },
      );
    });
  });

  describe('mintShortCode', () => {
    it('never returns a reserved or profane code', async () => {
      // `nextId` hands out a FRESH id on every call, because that is what the real
      // allocator does — a block reserved from a Redis counter, never re-drawn.
      //
      // That detail is load-bearing and this test used to get it wrong. It cycled a
      // generated array with `ids[cursor++ % ids.length]`, so a single-element array made
      // every retry re-draw the same id, produce the same disallowed code, and exhaust the
      // attempt budget — a `ShortCodeMintError` that looked like a codec bug and was
      // really the fake allocator being unable to make progress. It failed roughly one run
      // in two hundred; seed -901116927 found id 379812652167, which encodes to `osHIt33`
      // and trips the profanity substring check.
      //
      // With fresh ids the property is effectively deterministic: 0.0025% of codes are
      // disallowed and consecutive ids scatter across the keyspace (see
      // non-enumerability), so eight attempts all failing has probability ~1e-37.
      await fc.assert(
        fc.asyncProperty(anyId(), async (start) => {
          let offset = 0n;
          const nextId = () => (start + offset++) % KEYSPACE;

          const code = await mintShortCode(nextId);
          expect(isDisallowedCode(code)).toBe(false);
        }),
        { numRuns: 2_000 },
      );
    });

    it('skips a profane code and draws the next id', async () => {
      // The companion to the reserved-word case below, and the exact code that exposed the
      // flake above. Pinned as a literal so a blocklist change that stopped catching it
      // fails here rather than silently widening what can be minted.
      const profaneId = 379_812_652_167n;
      expect(encodeShortCode(profaneId)).toBe('osHIt33');

      const queue = [profaneId, 42n];
      const code = await mintShortCode(() => queue.shift() ?? 0n);

      expect(code).toBe(encodeShortCode(42n));
    });

    it('skips an id whose code is disallowed and draws the next one', async () => {
      // 'privacy' is a reserved word and a valid seven-character base62 string, so it is
      // exactly the case the generator has to survive.
      const reservedId = decodeShortCode('privacy');
      const drawn: bigint[] = [];
      const queue = [reservedId, 42n];

      const code = await mintShortCode(() => {
        const id = queue.shift() ?? 0n;
        drawn.push(id);
        return id;
      });

      expect(drawn).toEqual([reservedId, 42n]);
      expect(code).toBe(encodeShortCode(42n));
    });

    it('gives up rather than spinning forever', async () => {
      const reservedId = decodeShortCode('privacy');

      await expect(mintShortCode(() => reservedId, 3)).rejects.toBeInstanceOf(ShortCodeMintError);
    });
  });
});
