import { describe, expect, it } from 'vitest';
import { decide } from './decide';
import type { EdgeLink } from './payload';

const NOW = Date.UTC(2026, 7, 20, 12, 0, 0);

function link(overrides: Partial<EdgeLink> = {}): EdgeLink {
  return {
    id: '01920000-0000-7000-8000-000000000000',
    longUrl: 'https://example.com/destination',
    isActive: true,
    expiresAt: null,
    maxClicks: null,
    hasPassword: false,
    ...overrides,
  };
}

describe('decide', () => {
  it('answers a plain active link at the edge', () => {
    expect(decide(link(), NOW)).toEqual({ kind: 'redirect', link: link() });
  });

  it('sends a deactivated link to origin', () => {
    expect(decide(link({ isActive: false }), NOW)).toEqual({
      kind: 'origin',
      reason: 'inactive',
    });
  });

  it('sends a password-protected link to origin', () => {
    expect(decide(link({ hasPassword: true }), NOW)).toEqual({
      kind: 'origin',
      reason: 'password',
    });
  });

  it('sends a click-limited link to origin even when the limit is not yet reached', () => {
    // The edge cannot know whether the limit is reached — that is an atomic counter in
    // Redis. Any link that carries a limit is origin's, unconditionally.
    expect(decide(link({ maxClicks: 1_000_000 }), NOW)).toEqual({
      kind: 'origin',
      reason: 'click_limit',
    });
  });

  describe('expiry', () => {
    it('sends an expired link to origin', () => {
      expect(decide(link({ expiresAt: NOW - 1 }), NOW)).toEqual({
        kind: 'origin',
        reason: 'expired',
      });
    });

    it('treats the expiry instant itself as expired, matching the origin', () => {
      // server.ts uses `now() >= link.expiresAt`. If this used `>` instead, a link would
      // serve for one extra millisecond at the edge and not at the origin — the kind of
      // divergence that is invisible until it is a support ticket.
      expect(decide(link({ expiresAt: NOW }), NOW)).toEqual({
        kind: 'origin',
        reason: 'expired',
      });
    });

    it('serves a link that has not expired yet', () => {
      expect(decide(link({ expiresAt: NOW + 1 }), NOW).kind).toBe('redirect');
    });
  });

  it('reports inactive before expired when a link is both', () => {
    // Not arbitrary: server.ts checks isActive first, so the origin's 410 says
    // "deactivated" for this link. The edge only proxies here, but the reason travels on
    // the decision header and feeds the benchmark's tallies, so it should agree.
    expect(decide(link({ isActive: false, expiresAt: NOW - 1 }), NOW)).toEqual({
      kind: 'origin',
      reason: 'inactive',
    });
  });

  it('prefers the password gate over the click limit, matching the origin', () => {
    // server.ts checks the password cookie before consuming a click, so that a failed
    // unlock attempt cannot burn a link's remaining clicks. The order is load-bearing.
    expect(decide(link({ hasPassword: true, maxClicks: 5 }), NOW)).toEqual({
      kind: 'origin',
      reason: 'password',
    });
  });
});
