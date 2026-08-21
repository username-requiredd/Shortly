import { randomBytes } from 'node:crypto';
import { SecretBoxError, openSecret, parseEncryptionKey, sealSecret } from './secret-box';

const key = randomBytes(32);
const otherKey = randomBytes(32);

describe('parseEncryptionKey', () => {
  it('accepts 32 bytes of base64', () => {
    const configured = randomBytes(32).toString('base64');
    expect(parseEncryptionKey(configured)).toHaveLength(32);
  });

  it.each([
    ['too short', randomBytes(16).toString('base64')],
    ['too long', randomBytes(64).toString('base64')],
    ['empty', ''],
  ])('rejects a key that is %s', (_label, configured) => {
    expect(() => parseEncryptionKey(configured)).toThrow(SecretBoxError);
  });

  it('rejects an all-zero key', () => {
    // Valid base64, correct length, and not a key. It is what several "generate a key"
    // snippets produce when the randomness is left out, and it would otherwise sail
    // through every check here.
    expect(() => parseEncryptionKey(Buffer.alloc(32).toString('base64'))).toThrow(/all zero bytes/);
  });

  it('names the length it got, so a misconfiguration is diagnosable', () => {
    expect(() => parseEncryptionKey(randomBytes(16).toString('base64'))).toThrow(/received 16/);
  });
});

describe('sealSecret and openSecret', () => {
  it('round-trips a private key', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIE...\n-----END PRIVATE KEY-----\n';
    expect(openSecret(sealSecret(pem, key), key)).toBe(pem);
  });

  it('round-trips unicode and empty strings', () => {
    for (const value of ['', 'a non-ascii em dash — here', 'x'.repeat(10_000)]) {
      expect(openSecret(sealSecret(value, key), key)).toBe(value);
    }
  });

  it('produces a different ciphertext every time for the same plaintext', () => {
    // A fresh IV per seal. Without it, identical certificates would produce identical
    // ciphertext and the column would leak which domains share a key.
    const a = sealSecret('same', key);
    const b = sealSecret('same', key);

    expect(a).not.toBe(b);
    expect(openSecret(a, key)).toBe(openSecret(b, key));
  });

  it('is versioned so the layout can change without misreading old values', () => {
    expect(sealSecret('x', key).startsWith('v1.')).toBe(true);
  });

  it('refuses to open with the wrong key', () => {
    expect(() => openSecret(sealSecret('secret', key), otherKey)).toThrow(/failed authentication/);
  });

  it('refuses a tampered ciphertext rather than returning garbage', () => {
    // The reason for GCM rather than CBC. A flipped bit must not decrypt to something a
    // TLS stack then tries to parse as a private key.
    const sealed = sealSecret('secret', key);
    const parts = sealed.split('.');
    const bytes = Buffer.from(parts[3] as string, 'base64');
    bytes[0] = (bytes[0] as number) ^ 0xff;

    const tampered = [parts[0], parts[1], parts[2], bytes.toString('base64')].join('.');
    expect(() => openSecret(tampered, key)).toThrow(/failed authentication/);
  });

  it('refuses a tampered authentication tag', () => {
    const parts = sealSecret('secret', key).split('.');
    const tag = Buffer.from(parts[2] as string, 'base64');
    tag[0] = (tag[0] as number) ^ 0xff;

    const tampered = [parts[0], parts[1], tag.toString('base64'), parts[3]].join('.');
    expect(() => openSecret(tampered, key)).toThrow(/failed authentication/);
  });

  it.each([
    ['not an envelope at all', 'just a string'],
    ['the wrong number of parts', 'v1.aaaa.bbbb'],
    ['an unknown version', 'v2.aaaa.bbbb.cccc'],
  ])('refuses %s', (_label, value) => {
    expect(() => openSecret(value, key)).toThrow(/not a recognised envelope/);
  });

  it('refuses an envelope whose iv is the wrong length', () => {
    const parts = sealSecret('secret', key).split('.');
    const shortIv = Buffer.alloc(8).toString('base64');

    expect(() => openSecret([parts[0], shortIv, parts[2], parts[3]].join('.'), key)).toThrow(
      /malformed iv or tag/,
    );
  });
});
