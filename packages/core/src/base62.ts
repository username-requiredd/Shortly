/**
 * Base62 with a case-sensitive alphabet.
 *
 * Digits first, then uppercase, then lowercase, so that the numeric value of a code is
 * lexicographically ordered under plain byte comparison for the digit-only prefix. The
 * ordering is not depended on anywhere; it is simply the least surprising arrangement.
 */
export const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

const BASE = 62n;

/** char code -> digit value, or -1. Sized for ASCII; anything above is invalid anyway. */
const DECODE_TABLE: Int8Array = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE62_ALPHABET.length; i += 1) {
    table[BASE62_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

/**
 * Encodes to exactly `length` characters, zero-padded on the left.
 *
 * Fixed width matters: it makes the generated-code shape a single regex, which is what
 * the redirect path uses to reject malformed requests before touching any I/O.
 */
export function encodeBase62(value: bigint, length: number): string {
  if (value < 0n) {
    throw new RangeError(`encodeBase62 expects a non-negative value, received ${value}`);
  }

  const out = new Array<string>(length);
  let remaining = value;

  for (let i = length - 1; i >= 0; i -= 1) {
    out[i] = BASE62_ALPHABET.charAt(Number(remaining % BASE));
    remaining /= BASE;
  }

  if (remaining !== 0n) {
    throw new RangeError(`value ${value} does not fit in ${length} base62 characters`);
  }

  return out.join('');
}

export function decodeBase62(code: string): bigint {
  if (code.length === 0) {
    throw new RangeError('decodeBase62 expects a non-empty string');
  }

  let value = 0n;

  for (let i = 0; i < code.length; i += 1) {
    const charCode = code.charCodeAt(i);
    const digit = charCode < 128 ? DECODE_TABLE[charCode] : undefined;

    if (digit === undefined || digit < 0) {
      throw new RangeError(`invalid base62 character ${JSON.stringify(code[i])} at index ${i}`);
    }

    value = value * BASE + BigInt(digit);
  }

  return value;
}
