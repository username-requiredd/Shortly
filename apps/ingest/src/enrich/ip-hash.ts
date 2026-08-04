import { createHash } from 'node:crypto';

/**
 * Salted, daily-rotating IP hash.
 *
 * The rotation is the interesting part. A fixed salt would let the same visitor be
 * followed across the entire history of the dataset; no salt at all would be worse still,
 * because the IPv4 space is only four billion entries and a rainbow table over it is a
 * weekend project. Rotating daily means unique-visitor counting works *within* a day —
 * which is what the analytics actually need — while the same person on two different days
 * produces two unrelated hashes.
 *
 * The trade is deliberate and documented: cross-day unique counts are not possible.
 * That is a feature. See docs/privacy.md.
 */
export class IpHasher {
  private cachedDay = '';
  private cachedSalt = '';

  constructor(private readonly secret: string) {
    if (secret.length < 32) {
      throw new Error('IP_HASH_SECRET must be at least 32 characters');
    }
  }

  /** UTC day, so the rotation point does not depend on where a pod is deployed. */
  private saltFor(when: Date): string {
    const day = when.toISOString().slice(0, 10);

    if (day !== this.cachedDay) {
      this.cachedDay = day;
      this.cachedSalt = `${this.secret}:${day}`;
    }

    return this.cachedSalt;
  }

  hash(ip: string | null, when: Date = new Date()): string | null {
    if (ip === null || ip === '') {
      return null;
    }

    return createHash('sha256')
      .update(`${this.saltFor(when)}:${ip}`)
      .digest('hex');
  }
}

/** User-agent strings are long and highly repetitive; nothing downstream needs the text. */
export function hashUserAgent(userAgent: string | null): string | null {
  if (userAgent === null || userAgent === '') {
    return null;
  }

  return createHash('sha256').update(userAgent).digest('hex');
}
