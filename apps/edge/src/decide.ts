import type { EdgeLink } from './payload';

/**
 * Why a request was handed to the origin instead of being answered here.
 *
 * Surfaced on the `x-shortly-edge` response header, which is the only observability this
 * service has: a Worker cannot be scraped by Prometheus, so the decision has to travel on
 * the response or it is not measurable at all. `bench/edge-vs-origin.mjs` counts these.
 */
export type OriginReason =
  'kv_miss' | 'kv_unreadable' | 'kv_error' | 'inactive' | 'expired' | 'password' | 'click_limit';

export type EdgeDecision =
  { kind: 'redirect'; link: EdgeLink } | { kind: 'origin'; reason: OriginReason };

/**
 * The edge answers exactly one case: an active, unexpired, unlimited, password-free link.
 * Everything else goes to origin.
 *
 * That boundary is the central design decision of this service and it is drawn where it is
 * on purpose — see ADR 0015. The three cases sent home are the three that need state or
 * secrets the edge does not have and should not get: argon2 verification, an atomic click
 * counter, and the HTML interstitials. Duplicating any of them here would mean two
 * implementations of one policy, drifting independently, with the copy that is hardest to
 * observe running in front of the copy that is tested.
 *
 * The cases it *does* answer are ~95% of real traffic, which is the entire point.
 */
export function decide(link: EdgeLink, now: number): EdgeDecision {
  if (!link.isActive) return { kind: 'origin', reason: 'inactive' };

  // Evaluated from the payload rather than from KV's own expirationTtl, for exactly the
  // reason the origin evaluates it from the cached payload rather than the Redis TTL: a
  // link that expires at noon must stop working at noon, whatever the cache entry's
  // lifetime happens to be. KV's TTL is a storage-reclamation mechanism, not policy.
  if (link.expiresAt !== null && now >= link.expiresAt) {
    return { kind: 'origin', reason: 'expired' };
  }

  // Sent to origin rather than 410'd here so there is one renderer for the gone page and
  // one place that decides what "expired" looks like to a browser.
  if (link.hasPassword) return { kind: 'origin', reason: 'password' };

  // A click limit needs an atomic increment against shared state. KV cannot do it — it is
  // eventually consistent and has no counters — and doing it approximately at the edge
  // would turn a bounded overshoot into an unbounded one.
  if (link.maxClicks !== null) return { kind: 'origin', reason: 'click_limit' };

  return { kind: 'redirect', link };
}
