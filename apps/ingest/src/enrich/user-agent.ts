import type { DeviceType } from '@shortly/events';
import { UAParser } from 'ua-parser-js';

export interface UserAgentFacts {
  deviceType: DeviceType;
  os: string | null;
  browser: string | null;
  browserVersion: string | null;
  isBot: boolean;
  botReason: string | null;
}

/**
 * Obvious self-identifying automation. Most crawlers say so in the user agent, and taking
 * them at their word catches the overwhelming majority for the cost of one regex.
 */
const CRAWLER_PATTERN =
  /(bot|crawler|spider|crawling|slurp|mediapartners|facebookexternalhit|whatsapp|telegram|discord|slackbot|twitterbot|linkedinbot|embedly|quora link preview|pinterest|redditbot|applebot|bingpreview|headlesschrome|phantomjs|puppeteer|playwright|curl|wget|python-requests|go-http-client|okhttp|axios|node-fetch|libwww-perl|java\/)/i;

export interface BotSignals {
  /** A real browser essentially always sends this; automation frequently does not. */
  hasAcceptLanguage: boolean;
  /**
   * Milliseconds since the last click from the same ip_hash, when known. Human beings do
   * not click the same link twice in under a tenth of a second.
   */
  msSinceLastClick?: number | undefined;
}

const REPEAT_CLICK_THRESHOLD_MS = 100;

/**
 * Parsed user agents, keyed by the raw string.
 *
 * ua-parser-js runs a long list of regexes and is comfortably the most expensive step in
 * enrichment. Real traffic is dominated by a few hundred distinct user-agent strings —
 * one Chrome release accounts for an enormous share — so this turns nearly every parse
 * into a map lookup. Cleared wholesale rather than evicted individually; the set of
 * popular user agents shifts over days, not minutes.
 */
const parseCache = new Map<
  string,
  Omit<UserAgentFacts, 'isBot' | 'botReason' | 'deviceType'> & {
    deviceType: DeviceType;
    isCrawler: boolean;
  }
>();
const PARSE_CACHE_MAX = 10_000;

export function parseUserAgent(
  userAgent: string | null,
  signals: BotSignals = { hasAcceptLanguage: true },
): UserAgentFacts {
  if (userAgent === null || userAgent.trim() === '') {
    // No user agent at all is not a browser. Every real one sends something.
    return {
      deviceType: 'bot',
      os: null,
      browser: null,
      browserVersion: null,
      isBot: true,
      botReason: 'missing_user_agent',
    };
  }

  let cached = parseCache.get(userAgent);

  if (cached === undefined) {
    const parsed = new UAParser(userAgent).getResult();
    const declaredType = parsed.device.type;

    cached = {
      deviceType:
        declaredType === 'mobile'
          ? 'mobile'
          : declaredType === 'tablet'
            ? 'tablet'
            : parsed.browser.name === undefined
              ? 'unknown'
              : 'desktop',
      os: parsed.os.name ?? null,
      browser: parsed.browser.name ?? null,
      browserVersion: parsed.browser.version ?? null,
      isCrawler: CRAWLER_PATTERN.test(userAgent),
    };

    if (parseCache.size >= PARSE_CACHE_MAX) parseCache.clear();
    parseCache.set(userAgent, cached);
  }

  // Ordered by confidence: a self-declared crawler is certain, the heuristics are not.
  // Only the crawler check is cacheable — the others depend on this specific request.
  let botReason: string | null = null;
  if (cached.isCrawler) {
    botReason = 'crawler_user_agent';
  } else if (!signals.hasAcceptLanguage) {
    botReason = 'no_accept_language';
  } else if (
    signals.msSinceLastClick !== undefined &&
    signals.msSinceLastClick < REPEAT_CLICK_THRESHOLD_MS
  ) {
    botReason = 'rapid_repeat_click';
  }

  const isBot = botReason !== null;

  return {
    deviceType: isBot ? 'bot' : cached.deviceType,
    os: cached.os,
    browser: cached.browser,
    browserVersion: cached.browserVersion,
    isBot,
    botReason,
  };
}

/**
 * Referrers are stored twice: the host for grouping, the full URL for drill-down. A
 * breakdown by referrer is nearly always by host — "how much traffic came from Reddit" —
 * and grouping by full URL would produce a long tail of one-hit rows.
 */
export function parseReferrer(referrer: string | null): {
  referrerHost: string | null;
  referrerFull: string | null;
} {
  if (referrer === null || referrer === '') {
    return { referrerHost: null, referrerFull: null };
  }

  try {
    return { referrerHost: new URL(referrer).hostname, referrerFull: referrer.slice(0, 2048) };
  } catch {
    // Malformed referrers are common and are not worth failing an event over.
    return { referrerHost: null, referrerFull: referrer.slice(0, 2048) };
  }
}
