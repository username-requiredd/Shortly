/**
 * API key generation, hashing and parsing.
 *
 * ## Why sha256 and not argon2
 *
 * D11 chose `@node-rs/argon2` for authentication, and that decision stands — for
 * *passwords*. It does not transfer to API keys, and applying it here would be a
 * misreading of what a slow KDF is for.
 *
 * Argon2 exists to make guessing expensive when the secret is guessable. A human password
 * carries maybe 30 bits of entropy, so an attacker with the hash can enumerate the likely
 * candidates; the defence is to make each attempt cost milliseconds and megabytes.
 *
 * A key minted here carries {@link SECRET_LENGTH} random base62 characters — about 190
 * bits. There is no candidate list to enumerate. Making each guess a million times more
 * expensive changes an infeasible attack into a slightly more infeasible one, while making
 * *every authenticated request* pay the same cost, because verifying a key means hashing
 * the presented one. That is a latency regression on the hot path bought with no security.
 *
 * sha256 is what GitHub and Stripe use on their tokens, for this reason. The entropy is in
 * the secret, not in the hash function.
 *
 * The one property argon2 would give that sha256 does not is constant-time comparison, and
 * that is handled by looking the key up *by its hash* — an index probe on a value the
 * attacker cannot steer, rather than a comparison against a stored secret.
 */
import { createHash, randomBytes } from 'node:crypto';
import { BASE62_ALPHABET } from './base62';

/** Marks a string as one of ours at a glance, in logs and in support tickets. */
export const API_KEY_PREFIX = 'sk_';

/**
 * Stored in `api_keys.prefix` and shown in the UI so a key is identifiable after its
 * secret is gone. Not a lookup key — it is displayed, not trusted.
 */
export const KEY_ID_LENGTH = 8;

/** The part that actually authenticates. 32 base62 characters is ~190 bits. */
export const SECRET_LENGTH = 32;

/** `sk_` + 8 identifying characters + 32 secret characters. */
export const API_KEY_PATTERN = new RegExp(
  `^${API_KEY_PREFIX}[0-9A-Za-z]{${KEY_ID_LENGTH}}[0-9A-Za-z]{${SECRET_LENGTH}}$`,
);

export interface GeneratedApiKey {
  /** Shown to the caller exactly once and never stored. */
  raw: string;
  /** sha256 of `raw`, hex. This is what the database holds and what lookups probe. */
  hash: string;
  /** The identifying characters, safe to display. */
  prefix: string;
}

/**
 * Random base62 via rejection sampling.
 *
 * `randomBytes(n) % 62` would be biased: 256 is not a multiple of 62, so the first four
 * characters of the alphabet come up slightly more often. The bias is small and it would
 * never be noticed, which is exactly why it is worth not writing — entropy claims in the
 * comment above are only true if the sampling is actually uniform.
 */
function randomBase62(length: number): string {
  const max = Math.floor(256 / BASE62_ALPHABET.length) * BASE62_ALPHABET.length;
  let out = '';

  while (out.length < length) {
    for (const byte of randomBytes(length * 2)) {
      if (byte >= max) continue;
      out += BASE62_ALPHABET.charAt(byte % BASE62_ALPHABET.length);
      if (out.length === length) break;
    }
  }

  return out;
}

export function hashApiKey(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function generateApiKey(): GeneratedApiKey {
  const prefix = randomBase62(KEY_ID_LENGTH);
  const raw = `${API_KEY_PREFIX}${prefix}${randomBase62(SECRET_LENGTH)}`;

  return { raw, hash: hashApiKey(raw), prefix };
}

/**
 * Pulls a key out of an Authorization header.
 *
 * Returns null rather than throwing for anything malformed. A caller presenting a broken
 * header is indistinguishable from one presenting none — both are simply unauthenticated,
 * and treating them differently leaks whether a string looked key-shaped.
 */
export function parseAuthorizationHeader(header: string | undefined): string | null {
  if (header === undefined) return null;

  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  const candidate = match?.[1];

  if (candidate === undefined || !API_KEY_PATTERN.test(candidate)) return null;

  return candidate;
}

/** `sk_AbC12XyZ…`, for display next to a key the user can no longer read in full. */
export function displayApiKey(prefix: string): string {
  return `${API_KEY_PREFIX}${prefix}…`;
}
