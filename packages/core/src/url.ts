/**
 * Destination URL validation.
 *
 * Open redirect abuse is the defining risk of a link shortener: the product is
 * literally "we will send anyone who asks to an arbitrary URL". Everything here exists
 * to narrow that from "arbitrary" to "arbitrary public web page".
 *
 * Out of scope here on purpose: reputation checks (Safe Browsing) and redirect-chain
 * following, both of which need network calls and belong off the creation path.
 */

export const MAX_URL_LENGTH = 2048;

export type UrlRejection =
  | 'empty'
  | 'too_long'
  | 'malformed'
  | 'unsupported_scheme'
  | 'embedded_credentials'
  | 'private_host'
  | 'blocked_host';

export type UrlValidation =
  { ok: true; normalised: string } | { ok: false; reason: UrlRejection; detail?: string };

export interface UrlValidationOptions {
  /**
   * Hostnames this shortener answers on. Pointing a link at our own domain creates a
   * redirect loop at best, and a way to launder a chain of our own links at worst.
   */
  blockedHosts?: readonly string[];
}

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Suffixes that only ever resolve inside a private network. */
const PRIVATE_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

function isPrivateIpv4(hostname: string): boolean {
  const match = IPV4_PATTERN.exec(hostname);
  if (match === null) {
    return false;
  }

  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);

  // Out-of-range octets are not a valid address at all. Treat as unsafe rather than
  // letting the runtime's lenient parsing decide what it means.
  if ([a, b, c, d].some((octet) => !Number.isInteger(octet) || octet > 255)) {
    return true;
  }

  if (a === 0 || a === 10 || a === 127) return true; // this-host, private, loopback
  if (a === 169 && b === 254) return true; // link-local, includes 169.254.169.254
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a >= 224) return true; // multicast and reserved

  return false;
}

function isPrivateIpv6(hostname: string): boolean {
  const inner =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  const lower = inner.toLowerCase();

  if (lower === '::' || lower === '::1') return true; // unspecified, loopback
  if (lower.startsWith('fe80:')) return true; // link-local
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // unique local
  if (lower.startsWith('::ffff:')) return true; // IPv4-mapped; refuse rather than re-parse

  return false;
}

function isPrivateHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();

  if (lower === 'localhost') return true;
  if (PRIVATE_HOST_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
  if (isPrivateIpv4(lower)) return true;
  if (lower.includes(':') && isPrivateIpv6(lower)) return true;

  // A bare label with no dot is a host only resolvable via local search domains.
  if (!lower.includes('.') && !lower.includes(':')) return true;

  return false;
}

export function validateLongUrl(input: string, options: UrlValidationOptions = {}): UrlValidation {
  const trimmed = input.trim();

  if (trimmed.length === 0) {
    return { ok: false, reason: 'empty' };
  }

  if (trimmed.length > MAX_URL_LENGTH) {
    return { ok: false, reason: 'too_long' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  // This is the check that stops javascript:, data:, file: and every other scheme that
  // turns a redirect into code execution or local file access in the victim's browser.
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return { ok: false, reason: 'unsupported_scheme', detail: parsed.protocol };
  }

  // https://evil.test@bank.example is a phishing primitive, not a destination.
  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, reason: 'embedded_credentials' };
  }

  if (isPrivateHostname(parsed.hostname)) {
    return { ok: false, reason: 'private_host', detail: parsed.hostname };
  }

  const blocked = options.blockedHosts ?? [];
  if (blocked.some((host) => host.toLowerCase() === parsed.hostname.toLowerCase())) {
    return { ok: false, reason: 'blocked_host', detail: parsed.hostname };
  }

  // href rather than the raw input: normalises the host case and percent-encoding, so
  // two spellings of the same destination store identically.
  if (parsed.href.length > MAX_URL_LENGTH) {
    return { ok: false, reason: 'too_long' };
  }

  return { ok: true, normalised: parsed.href };
}
