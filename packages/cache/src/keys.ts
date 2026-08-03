/**
 * The single source of truth for every Redis key this system uses.
 *
 * Keys are built here and nowhere else. A key schema that lives as string literals
 * scattered across services is how you end up with two spellings of the same key and a
 * cache that silently never hits. Documented in docs/caching-layers.md.
 */

/** Sentinel stored under a link key to remember that the code does not exist. */
export const NEGATIVE_MARKER = '__MISS__';

export const cacheKeys = {
  /** Resolved link payload, or NEGATIVE_MARKER. */
  link: (code: string): string => `link:${code}`,

  /** Bloom filter of every short code that has ever been issued. */
  bloomCodes: 'bf:codes',

  /** Hot click counter, consulted only by links that set a click limit. */
  clickCounter: (linkId: string): string => `ctr:link:${linkId}`,

  /** Pub/sub channel carrying codes whose L1 entries must be dropped fleet-wide. */
  invalidationChannel: 'shortly:link-invalidated',
} as const;
