import { createDecipheriv, createCipheriv, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Authenticated encryption for secrets that have to live in Postgres.
 *
 * Phase 8b needs this for one thing: the private keys of the TLS certificates issued for
 * custom domains. A TLS private key in a database column is a key that is in every backup,
 * every replica, every `pg_dump` somebody mailed themselves, and every logged query that
 * happened to select it. Encrypting at rest does not make the database trustworthy — it
 * narrows the blast radius of a database compromise to "also needs the KEK", which is a
 * meaningfully different incident.
 *
 * What this is NOT: a substitute for a KMS or an HSM. The key encryption key is an
 * environment variable, so anything that can read the process environment can read the
 * certificates. `docs/threat-model.md` records that honestly rather than implying the
 * private keys are safe from an attacker who already has the host.
 *
 * AES-256-GCM, so a tampered ciphertext fails to open rather than decrypting to garbage
 * that then gets handed to a TLS stack.
 */

const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Wire format version, so the layout can change without misreading old ciphertexts. */
const VERSION = 1;

export class SecretBoxError extends Error {}

/**
 * Parses the key encryption key from its configured form: base64 of exactly 32 bytes.
 *
 * Deliberately not a hash of whatever string was supplied. Accepting a passphrase and
 * running it through sha256 would let `CERT_ENCRYPTION_KEY=changeme` produce a
 * well-formed 32-byte key and a false sense of having configured something. Requiring real
 * key material means a misconfiguration fails at boot instead of at the first breach.
 *
 *   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 */
export function parseEncryptionKey(configured: string): Buffer {
  let key: Buffer;

  try {
    key = Buffer.from(configured, 'base64');
  } catch {
    throw new SecretBoxError('encryption key is not valid base64');
  }

  if (key.length !== KEY_BYTES) {
    throw new SecretBoxError(
      `encryption key must be ${KEY_BYTES} bytes of base64, received ${key.length}`,
    );
  }

  // All-zero key material is what you get from `Buffer.alloc(32).toString('base64')` and
  // from several "generate a key" snippets that forgot the randomness. It is valid base64
  // of the right length and it is not a key.
  if (timingSafeEqual(key, Buffer.alloc(KEY_BYTES))) {
    throw new SecretBoxError('encryption key is all zero bytes');
  }

  return key;
}

/** Encrypts to `v1.<base64 iv>.<base64 tag>.<base64 ciphertext>`. */
export function sealSecret(plaintext: string, key: Buffer): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);

  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [
    `v${VERSION}`,
    iv.toString('base64'),
    tag.toString('base64'),
    ciphertext.toString('base64'),
  ].join('.');
}

/** Reverses `sealSecret`. Throws rather than returning null: a cert that will not open is fatal. */
export function openSecret(sealed: string, key: Buffer): string {
  const parts = sealed.split('.');

  if (parts.length !== 4 || parts[0] !== `v${VERSION}`) {
    throw new SecretBoxError('sealed value is not a recognised envelope');
  }

  const iv = Buffer.from(parts[1] as string, 'base64');
  const tag = Buffer.from(parts[2] as string, 'base64');
  const ciphertext = Buffer.from(parts[3] as string, 'base64');

  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new SecretBoxError('sealed value has a malformed iv or tag');
  }

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(tag);

  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    // GCM's authentication failing means the ciphertext, the iv, the tag or the key is
    // wrong. Which one is not knowable from here and would not be safe to report anyway.
    throw new SecretBoxError('sealed value failed authentication');
  }
}
