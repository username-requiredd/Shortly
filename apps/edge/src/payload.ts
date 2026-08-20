/**
 * What the origin publishes into Workers KV, and what the Worker reads back.
 *
 * This is deliberately a *separate* envelope from the Redis one in `@shortly/cache`, even
 * though `EdgeLink` and `CachedLink` currently carry identical fields. They are two stores
 * with two consistency models and two invalidation stories: Redis has pub/sub and a
 * double-delete, KV has neither and reaches global consistency somewhere under a minute.
 * Sharing one envelope would mean a version bump on either side silently invalidating the
 * other's payloads. `payload.spec.ts` asserts the two link shapes stay structurally
 * interchangeable, which is the property that actually matters; the envelopes are free to
 * diverge.
 */

/** Bumped whenever EdgeLink changes shape. Unknown versions are ignored, not guessed at. */
export const EDGE_ENVELOPE_VERSION = 1 as const;

/**
 * Everything the edge needs to answer a redirect, pre-resolved by the publisher.
 *
 * Structurally identical to `@shortly/cache`'s `CachedLink` — see the parity test. The
 * password hash is absent here for the same reason it is absent there: credential material
 * does not get copied into a third datastore, and the edge cannot verify argon2 anyway.
 */
export interface EdgeLink {
  id: string;
  longUrl: string;
  isActive: boolean;
  expiresAt: number | null;
  maxClicks: number | null;
  hasPassword: boolean;
}

export interface EdgeEnvelope {
  v: typeof EDGE_ENVELOPE_VERSION;
  link: EdgeLink;
  /** Epoch ms at which the publisher wrote this. Surfaced on the debug header. */
  publishedAt: number;
}

/** KV key for a short code. Namespaced so the binding can be shared later without collisions. */
export function kvKey(code: string): string {
  return `link:${code}`;
}

/**
 * Parses a KV value into an envelope, or null if it is unusable for any reason.
 *
 * Returning null for a version mismatch rather than attempting a migration is the same
 * call `LinkCache.parseEnvelope` makes: a payload written by a different shape is treated
 * as a miss and falls through to origin, which is always correct and merely slower. The
 * alternative is guessing at what the fields used to mean.
 */
export function parseEnvelope(raw: unknown): EdgeEnvelope | null {
  if (typeof raw !== 'object' || raw === null) return null;

  const candidate = raw as Partial<EdgeEnvelope>;
  if (candidate.v !== EDGE_ENVELOPE_VERSION) return null;

  const link = candidate.link;
  if (typeof link !== 'object' || link === null) return null;

  // Checked field by field rather than trusted: this value crossed a network boundary and
  // was written by a different process, possibly a different release. `longUrl` in
  // particular becomes a Location header, so a non-string here would be a header injection
  // question rather than a type error.
  if (
    typeof link.id !== 'string' ||
    typeof link.longUrl !== 'string' ||
    typeof link.isActive !== 'boolean' ||
    typeof link.hasPassword !== 'boolean' ||
    !isNullableNumber(link.expiresAt) ||
    !isNullableNumber(link.maxClicks)
  ) {
    return null;
  }

  return {
    v: EDGE_ENVELOPE_VERSION,
    link: {
      id: link.id,
      longUrl: link.longUrl,
      isActive: link.isActive,
      expiresAt: link.expiresAt,
      maxClicks: link.maxClicks,
      hasPassword: link.hasPassword,
    },
    publishedAt: typeof candidate.publishedAt === 'number' ? candidate.publishedAt : 0,
  };
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || typeof value === 'number';
}
