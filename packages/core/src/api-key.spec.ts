import fc from 'fast-check';
import {
  API_KEY_PATTERN,
  API_KEY_PREFIX,
  KEY_ID_LENGTH,
  SECRET_LENGTH,
  displayApiKey,
  generateApiKey,
  hashApiKey,
  parseAuthorizationHeader,
} from './api-key';

describe('generateApiKey', () => {
  it('produces a key of the documented shape', () => {
    const key = generateApiKey();

    expect(key.raw).toMatch(API_KEY_PATTERN);
    expect(key.raw).toHaveLength(API_KEY_PREFIX.length + KEY_ID_LENGTH + SECRET_LENGTH);
    expect(key.prefix).toHaveLength(KEY_ID_LENGTH);
  });

  it('puts the stored prefix where the raw key actually starts', () => {
    const key = generateApiKey();

    // The prefix is shown in the UI to identify a key whose secret is gone. If it were not
    // literally the leading characters of the raw key, a user comparing the two would be
    // told their key does not match when it does.
    expect(key.raw.startsWith(`${API_KEY_PREFIX}${key.prefix}`)).toBe(true);
  });

  it('never repeats', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2_000; i += 1) seen.add(generateApiKey().raw);

    expect(seen.size).toBe(2_000);
  });

  it('uses the whole alphabet', () => {
    // A biased or truncated sampler is not visible in any single key. Pooling a few
    // thousand characters is what would catch, say, a modulo that can never emit 'z'.
    const pooled = Array.from({ length: 500 }, () => generateApiKey().raw.slice(3)).join('');
    const distinct = new Set(pooled).size;

    expect(distinct).toBe(62);
  });

  it('hashes to something that is not the key', () => {
    const key = generateApiKey();

    expect(key.hash).toHaveLength(64);
    expect(key.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(key.hash).not.toContain(key.raw);
  });
});

describe('hashApiKey', () => {
  it('is deterministic', () => {
    fc.assert(
      fc.property(fc.string(), (value) => {
        expect(hashApiKey(value)).toBe(hashApiKey(value));
      }),
    );
  });

  it('separates keys that differ by one character', () => {
    const key = generateApiKey();
    const tampered = `${key.raw.slice(0, -1)}${key.raw.endsWith('a') ? 'b' : 'a'}`;

    expect(hashApiKey(tampered)).not.toBe(key.hash);
  });
});

describe('parseAuthorizationHeader', () => {
  it('accepts a well-formed bearer header', () => {
    const key = generateApiKey();

    expect(parseAuthorizationHeader(`Bearer ${key.raw}`)).toBe(key.raw);
    expect(parseAuthorizationHeader(`bearer ${key.raw}`)).toBe(key.raw);
    expect(parseAuthorizationHeader(`  Bearer   ${key.raw}  `)).toBe(key.raw);
  });

  it('returns null for anything else', () => {
    const key = generateApiKey();

    // Every one of these is "unauthenticated", not "bad request". Distinguishing them
    // would tell an attacker which of their guesses was at least the right shape.
    expect(parseAuthorizationHeader(undefined)).toBeNull();
    expect(parseAuthorizationHeader('')).toBeNull();
    expect(parseAuthorizationHeader(key.raw)).toBeNull();
    expect(parseAuthorizationHeader(`Basic ${key.raw}`)).toBeNull();
    expect(parseAuthorizationHeader('Bearer sk_tooshort')).toBeNull();
    expect(parseAuthorizationHeader(`Bearer ${key.raw}extra`)).toBeNull();
    expect(parseAuthorizationHeader(`Bearer ${key.raw.replace('sk_', 'pk_')}`)).toBeNull();
  });

  it('never accepts a key containing whitespace', () => {
    fc.assert(
      fc.property(fc.stringMatching(/^\s+$/), (space) => {
        const key = generateApiKey();
        const split = `${key.raw.slice(0, 10)}${space}${key.raw.slice(10)}`;

        expect(parseAuthorizationHeader(`Bearer ${split}`)).toBeNull();
      }),
    );
  });
});

describe('displayApiKey', () => {
  it('shows the prefix and no secret', () => {
    const key = generateApiKey();
    const shown = displayApiKey(key.prefix);

    expect(shown).toContain(key.prefix);
    expect(key.raw).not.toBe(shown);
    expect(shown.length).toBeLessThan(key.raw.length);
  });
});
