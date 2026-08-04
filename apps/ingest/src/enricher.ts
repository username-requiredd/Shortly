import type { EnrichedClickEvent, RawClickEvent } from '@shortly/events';
import { CLICK_EVENT_SCHEMA_VERSION } from '@shortly/events';
import type { GeoResolver } from './enrich/geo';
import { hashUserAgent, type IpHasher } from './enrich/ip-hash';
import { parseReferrer, parseUserAgent } from './enrich/user-agent';

/**
 * Turns a raw click into an enriched one. This is the only place the visitor's IP address
 * is ever in scope, and it does not survive the function: what comes out carries the
 * salted hash and the geo derived from it, never the address itself.
 */
export class Enricher {
  /**
   * Last seen time per ip_hash, for the rapid-repeat-click heuristic. Bounded by
   * clearing wholesale rather than by an LRU — the map is only consulted for a
   * hundred-millisecond window, so precision across a longer span is worthless and an
   * eviction policy would be machinery for nothing.
   */
  private readonly lastSeen = new Map<string, number>();
  private static readonly LAST_SEEN_MAX = 100_000;

  constructor(
    private readonly geo: GeoResolver,
    private readonly ipHasher: IpHasher,
  ) {}

  enrich(raw: RawClickEvent, receivedAt = new Date()): EnrichedClickEvent {
    const occurredAt = new Date(raw.occurredAt);
    // Hash with the salt of the day the click happened, not the day it was processed —
    // otherwise a replay or a backlog drained after midnight would produce a different
    // hash for the same visitor and inflate the unique count.
    const ipHash = this.ipHasher.hash(raw.ip, occurredAt);

    const msSinceLastClick = this.trackRepeat(ipHash, occurredAt.getTime());

    const facts = parseUserAgent(raw.userAgent, {
      hasAcceptLanguage: raw.acceptLanguage !== null && raw.acceptLanguage !== '',
      msSinceLastClick,
    });

    const geo = this.geo.lookup(raw.ip);
    const referrer = parseReferrer(raw.referrer);

    return {
      eventId: raw.eventId,
      schemaVersion: CLICK_EVENT_SCHEMA_VERSION,
      linkId: raw.linkId,
      shortCode: raw.shortCode,
      occurredAt: raw.occurredAt,
      receivedAt: receivedAt.toISOString(),
      ipHash,
      ...geo,
      ...referrer,
      deviceType: facts.deviceType,
      os: facts.os,
      browser: facts.browser,
      browserVersion: facts.browserVersion,
      isBot: facts.isBot,
      botReason: facts.botReason,
      userAgentHash: hashUserAgent(raw.userAgent),
    };
  }

  private trackRepeat(ipHash: string | null, at: number): number | undefined {
    if (ipHash === null) return undefined;

    const previous = this.lastSeen.get(ipHash);

    if (this.lastSeen.size >= Enricher.LAST_SEEN_MAX) {
      this.lastSeen.clear();
    }
    this.lastSeen.set(ipHash, at);

    return previous === undefined ? undefined : at - previous;
  }
}
