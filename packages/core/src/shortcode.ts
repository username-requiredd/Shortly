import { decodeBase62, encodeBase62 } from './base62';
import { isDisallowedCode } from './blocklist';

/** Generated codes are always exactly this long. Custom aliases are not. */
export const CODE_LENGTH = 7;

/** 62^7 = 3,521,614,606,208 distinct codes. */
export const KEYSPACE = 62n ** BigInt(CODE_LENGTH);

/**
 * Bijective obfuscation: code = (id * MULTIPLIER + OFFSET) mod KEYSPACE.
 *
 * KEYSPACE factors as 2^7 * 31^7, so any multiplier that is odd and not divisible by 31
 * is coprime to it and therefore invertible — which makes the map a permutation of the
 * whole keyspace. Every id in range produces a distinct code, and no id is wasted.
 *
 * MULTIPLIER sits near KEYSPACE * φ⁻¹ so that consecutive ids land far apart: the point
 * of the whole exercise is that seeing /2Qk4mZ9 tells an attacker nothing about which
 * code was issued next. See docs/adr/0001-shortcode-strategy.md.
 *
 * These constants are load-bearing. Changing any of them renumbers every future code
 * and breaks decodeShortCode for every code already issued, so they are asserted in
 * shortcode.spec.ts rather than merely commented.
 */
const MULTIPLIER = 2176477521739n;
const MULTIPLIER_INVERSE = 2496727397347n;
const OFFSET = 1106347857356n;

/** Matches exactly what encodeShortCode can produce, and nothing else. */
export const GENERATED_CODE_PATTERN = /^[0-9A-Za-z]{7}$/;

export function encodeShortCode(id: bigint): string {
  if (id < 0n || id >= KEYSPACE) {
    throw new RangeError(`id ${id} is outside the keyspace [0, ${KEYSPACE})`);
  }

  return encodeBase62((id * MULTIPLIER + OFFSET) % KEYSPACE, CODE_LENGTH);
}

/**
 * Inverse of encodeShortCode. Not used on any request path — lookups go through the
 * database — but it is what proves the map is a bijection, and it makes the codec
 * debuggable when a code looks wrong.
 */
export function decodeShortCode(code: string): bigint {
  if (!GENERATED_CODE_PATTERN.test(code)) {
    throw new RangeError(`${JSON.stringify(code)} is not a generated short code`);
  }

  const value = decodeBase62(code);

  if (value >= KEYSPACE) {
    throw new RangeError(`${JSON.stringify(code)} decodes outside the keyspace`);
  }

  // + KEYSPACE keeps the intermediate non-negative; BigInt % follows the sign of the
  // dividend, so a negative here would produce a negative result rather than wrapping.
  return ((value - OFFSET + KEYSPACE) * MULTIPLIER_INVERSE) % KEYSPACE;
}

export class ShortCodeMintError extends Error {}

/**
 * Draws ids until one encodes to a code that is not reserved or profane.
 *
 * Abandoning an id costs nothing — the keyspace is 3.5 trillion and the counter is
 * monotonic — so rejection sampling is the whole strategy. Disallowed codes are rare
 * enough that a second attempt is already unusual, and `maxAttempts` exists only so a
 * pathological blocklist cannot spin forever.
 *
 * `nextId` is supplied by the caller because id allocation is stateful and lives
 * outside this package: in the API it is a Redis-backed block reservation.
 */
export async function mintShortCode(
  nextId: () => Promise<bigint> | bigint,
  maxAttempts = 8,
): Promise<string> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const code = encodeShortCode(await nextId());

    if (!isDisallowedCode(code)) {
      return code;
    }
  }

  throw new ShortCodeMintError(`could not mint an allowed short code in ${maxAttempts} attempts`);
}
