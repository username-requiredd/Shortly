import fc from 'fast-check';
import { ALIAS_MAX_LENGTH, ALIAS_MIN_LENGTH, validateCustomAlias } from './alias';
import { RESERVED_WORDS } from './blocklist';

const expectRejected = (alias: string, reason: string) => {
  const result = validateCustomAlias(alias);
  expect(result.ok).toBe(false);
  expect(result.ok === false && result.reason).toBe(reason);
};

describe('validateCustomAlias', () => {
  it.each(['abc', 'my-blog', 'my_blog', 'Launch2026', 'a'.repeat(ALIAS_MAX_LENGTH), 'myblog1'])(
    'accepts %s',
    (alias) => {
      expect(validateCustomAlias(alias).ok).toBe(true);
    },
  );

  it('rejects aliases shorter than the minimum', () => {
    expectRejected('ab', 'too_short');
  });

  it('rejects aliases longer than the maximum', () => {
    expectRejected('a'.repeat(ALIAS_MAX_LENGTH + 1), 'too_long');
  });

  it.each(['has space', 'has.dot', 'has/slash', 'has%20', 'emoji🎉', 'qu?ery', 'hash#tag'])(
    'rejects %s for invalid characters',
    (alias) => {
      expectRejected(alias, 'invalid_characters');
    },
  );

  it('rejects reserved words regardless of case', () => {
    expectRejected('api', 'reserved_word');
    expectRejected('API', 'reserved_word');
    expectRejected('Admin', 'reserved_word');
    expectRejected('_next', 'reserved_word');
  });

  it('rejects every reserved word of a permissible length', () => {
    for (const word of RESERVED_WORDS) {
      if (word.length < ALIAS_MIN_LENGTH || word.length > ALIAS_MAX_LENGTH) {
        continue;
      }
      expect(validateCustomAlias(word).ok).toBe(false);
    }
  });

  it('rejects profanity', () => {
    expectRejected('what-the-fuck', 'profanity');
  });

  it('accepts anything matching the pattern that is not reserved or profane', () => {
    fc.assert(
      fc.property(
        fc
          .stringMatching(/^[A-Za-z0-9_-]+$/)
          .filter((s) => s.length >= ALIAS_MIN_LENGTH && s.length <= ALIAS_MAX_LENGTH),
        (alias) => {
          const result = validateCustomAlias(alias);
          if (!result.ok) {
            // The only permitted reasons for a well-formed alias.
            expect(['reserved_word', 'profanity']).toContain(result.reason);
          }
        },
      ),
      { numRuns: 2_000 },
    );
  });
});
