import { IpHasher, hashUserAgent } from './ip-hash';

const SECRET = 'a-test-secret-of-at-least-thirty-two-chars';

describe('IpHasher', () => {
  const hasher = new IpHasher(SECRET);

  it('is stable within a day', () => {
    const day = new Date('2026-08-03T09:00:00Z');
    const later = new Date('2026-08-03T23:59:59Z');

    // Unique-visitor counting within a day depends on this.
    expect(hasher.hash('203.0.113.9', day)).toBe(hasher.hash('203.0.113.9', later));
  });

  it('changes across days', () => {
    // And cross-day re-identification depends on this NOT holding. That is the trade the
    // daily rotation buys, and it is deliberate.
    const monday = new Date('2026-08-03T12:00:00Z');
    const tuesday = new Date('2026-08-04T12:00:00Z');

    expect(hasher.hash('203.0.113.9', monday)).not.toBe(hasher.hash('203.0.113.9', tuesday));
  });

  it('rotates on the UTC boundary regardless of deployment region', () => {
    const beforeMidnight = new Date('2026-08-03T23:59:59Z');
    const afterMidnight = new Date('2026-08-04T00:00:01Z');

    expect(hasher.hash('203.0.113.9', beforeMidnight)).not.toBe(
      hasher.hash('203.0.113.9', afterMidnight),
    );
  });

  it('distinguishes different addresses', () => {
    const day = new Date('2026-08-03T12:00:00Z');

    expect(hasher.hash('203.0.113.9', day)).not.toBe(hasher.hash('203.0.113.10', day));
  });

  it('produces a 64-character hex digest', () => {
    expect(hasher.hash('203.0.113.9')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('never returns the address itself', () => {
    const hashed = hasher.hash('203.0.113.9');

    expect(hashed).not.toContain('203.0.113.9');
  });

  it('passes through a missing address', () => {
    expect(hasher.hash(null)).toBeNull();
    expect(hasher.hash('')).toBeNull();
  });

  it('refuses a secret too short to be worth having', () => {
    // Without a strong salt the hash is reversible by rainbow table: the IPv4 space is
    // only four billion entries.
    expect(() => new IpHasher('short')).toThrow(/at least 32/);
  });

  it('gives different deployments different hashes for the same address', () => {
    const other = new IpHasher('a-completely-different-secret-value-here');
    const day = new Date('2026-08-03T12:00:00Z');

    expect(hasher.hash('203.0.113.9', day)).not.toBe(other.hash('203.0.113.9', day));
  });
});

describe('hashUserAgent', () => {
  it('hashes to hex and handles absence', () => {
    expect(hashUserAgent('Mozilla/5.0')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashUserAgent(null)).toBeNull();
  });

  it('is stable for the same string', () => {
    expect(hashUserAgent('Mozilla/5.0')).toBe(hashUserAgent('Mozilla/5.0'));
  });
});
