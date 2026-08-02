/**
 * Words that must never resolve to a user's link, because the shortener itself needs
 * them (or will need them). This list is consulted twice: custom aliases are rejected
 * if they match, and the generator skips any id whose code lands on one.
 *
 * The seven-character entries are the ones that matter for the generator — a generated
 * code is always exactly seven characters, so shorter reserved words can never collide.
 * They are still listed because custom aliases can be any length.
 */
export const RESERVED_WORDS: ReadonlySet<string> = new Set([
  // Routes this service owns or will own.
  'api',
  'health',
  'healthz',
  'metrics',
  'qr',
  'p', // password interstitial, Phase 3
  'r',
  'report',
  'abuse',
  'status',
  'callback',
  'webhook',
  'webhooks',

  // Framework and static-asset paths.
  '_next',
  'static',
  'assets',
  'public',
  'favicon',
  'robots',
  'sitemap',
  'manifest',

  // Auth and account surfaces.
  'login',
  'logout',
  'signin',
  'signup',
  'register',
  'auth',
  'oauth',
  'session',
  'sessions',
  'token',
  'tokens',
  'refresh',
  'account',
  'accounts',
  'profile',
  'settings',
  'billing',
  'admin',
  'root',
  'user',
  'users',
  'me',
  'my',

  // Product surfaces.
  'dashboard',
  'links',
  'link',
  'analytics',
  'stats',
  'export',
  'import',
  'search',
  'tags',
  'new',
  'edit',
  'delete',

  // Marketing and legal pages a shortener inevitably grows.
  'about',
  'blog',
  'contact',
  'docs',
  'help',
  'support',
  'pricing',
  'privacy',
  'terms',
  'legal',
  'security',

  // Hostname-ish words that read as infrastructure.
  'www',
  'mail',
  'ftp',
  'cdn',
  'static1',
  'assets1',

  // Values that break naive clients when they appear in a URL path.
  'null',
  'undefined',
  'true',
  'false',
  'nan',
  'index',
]);

/**
 * Deliberately short and conservative. Matching is by substring, which means it is
 * subject to the Scunthorpe problem — so entries are limited to strings unlikely to
 * appear inside an innocent word, and short roots that commonly do (for example the
 * three-letter ones) are omitted on purpose.
 *
 * This is illustrative rather than exhaustive. A production system would use a
 * maintained, locale-aware list behind the same interface.
 */
const PROFANITY_SUBSTRINGS: readonly string[] = [
  'fuck',
  'shit',
  'cunt',
  'bitch',
  'bastard',
  'wanker',
  'nigger',
  'nigga',
  'faggot',
  'rape',
  'nazi',
  'porn',
  'whore',
  'slut',
];

export function isReservedWord(candidate: string): boolean {
  return RESERVED_WORDS.has(candidate.toLowerCase());
}

export function containsProfanity(candidate: string): boolean {
  const normalised = candidate.toLowerCase();
  return PROFANITY_SUBSTRINGS.some((term) => normalised.includes(term));
}

/**
 * The single predicate the generator consults. If this returns true for a freshly
 * encoded code, that id is abandoned and the next one is drawn.
 */
export function isDisallowedCode(code: string): boolean {
  return isReservedWord(code) || containsProfanity(code);
}
