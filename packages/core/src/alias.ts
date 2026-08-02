import { containsProfanity, isReservedWord } from './blocklist';

export const ALIAS_MIN_LENGTH = 3;
export const ALIAS_MAX_LENGTH = 32;

/** URL-path-safe and unambiguous: no dots, no percent-encoding, no case folding. */
const ALIAS_PATTERN = /^[A-Za-z0-9_-]+$/;

export type AliasRejection =
  'too_short' | 'too_long' | 'invalid_characters' | 'reserved_word' | 'profanity';

export type AliasValidation = { ok: true } | { ok: false; reason: AliasRejection };

/**
 * Custom aliases are allowed to look exactly like a generated code (seven base62
 * characters). Reserving that shape for the generator would be tidier, but it would
 * also reject perfectly reasonable aliases like `myblog1`, and a link shortener whose
 * whole selling point is short memorable URLs should not do that to its users.
 *
 * The cost is a namespace shared with the generator, which is handled where it belongs:
 * the unique index on links.short_code, plus bounded retry on 23505. The probability of
 * an actual collision is (number of seven-character custom aliases) / 62^7.
 */
export function validateCustomAlias(alias: string): AliasValidation {
  if (alias.length < ALIAS_MIN_LENGTH) {
    return { ok: false, reason: 'too_short' };
  }

  if (alias.length > ALIAS_MAX_LENGTH) {
    return { ok: false, reason: 'too_long' };
  }

  if (!ALIAS_PATTERN.test(alias)) {
    return { ok: false, reason: 'invalid_characters' };
  }

  if (isReservedWord(alias)) {
    return { ok: false, reason: 'reserved_word' };
  }

  if (containsProfanity(alias)) {
    return { ok: false, reason: 'profanity' };
  }

  return { ok: true };
}
