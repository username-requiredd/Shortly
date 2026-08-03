import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Proof that this visitor already entered the password for a given link.
 *
 * A signed value rather than server-side session state, so the redirect service stays
 * stateless and horizontally scalable: any instance can verify a token issued by any
 * other. The token is scoped to one short code, so unlocking one protected link does not
 * unlock the rest.
 */
const COOKIE_PREFIX = 'sl_p_';

export function passwordCookieName(code: string): string {
  return `${COOKIE_PREFIX}${code}`;
}

function sign(code: string, expiresAt: number, secret: string): string {
  return createHmac('sha256', secret).update(`${code}.${expiresAt}`).digest('base64url');
}

export function issuePasswordToken(code: string, secret: string, ttlSeconds: number): string {
  const expiresAt = Math.floor(Date.now() / 1_000) + ttlSeconds;
  return `${expiresAt}.${sign(code, expiresAt, secret)}`;
}

export function verifyPasswordToken(token: string, code: string, secret: string): boolean {
  const separator = token.indexOf('.');
  if (separator <= 0) {
    return false;
  }

  const expiresAt = Number(token.slice(0, separator));
  const provided = token.slice(separator + 1);

  if (!Number.isFinite(expiresAt) || expiresAt < Math.floor(Date.now() / 1_000)) {
    return false;
  }

  const expected = sign(code, expiresAt, secret);
  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);

  // Length must match before timingSafeEqual, which throws on differing lengths — and
  // comparing lengths first leaks only the length, which the signature scheme fixes anyway.
  if (providedBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return timingSafeEqual(providedBuffer, expectedBuffer);
}

/**
 * Minimal cookie header parser.
 *
 * Deliberately not @fastify/cookie: that registers an onRequest hook which parses cookies
 * for every request in the process, including the redirects that have nothing to do with
 * passwords. Password-protected links are a small minority, so the parse happens only
 * when one is actually involved.
 */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined) {
    return undefined;
  }

  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;

    if (part.slice(0, separator).trim() === name) {
      return decodeURIComponent(part.slice(separator + 1).trim());
    }
  }

  return undefined;
}

export function serialiseCookie(name: string, value: string, maxAgeSeconds: number): string {
  return [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
    'HttpOnly',
    'SameSite=Lax',
  ].join('; ');
}
