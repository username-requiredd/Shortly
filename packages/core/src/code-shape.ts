import { ALIAS_MAX_LENGTH } from './alias';

/**
 * The shape check the redirect hot path runs before doing anything else.
 *
 * It must accept both generated codes (seven base62 characters) and custom aliases
 * (3..32 of [A-Za-z0-9_-]), so it is the union of the two — which is just the alias
 * pattern, since every generated code satisfies it.
 *
 * This exists to reject malformed requests in-process, with zero I/O. A scanner walking
 * /wp-admin, /.env and /../../etc/passwd should cost us one regex each, not a database
 * round trip each.
 */
export const LOOKUP_CODE_PATTERN = new RegExp(`^[A-Za-z0-9_-]{1,${ALIAS_MAX_LENGTH}}$`);

export function isLookupCodeShape(code: string): boolean {
  return LOOKUP_CODE_PATTERN.test(code);
}
