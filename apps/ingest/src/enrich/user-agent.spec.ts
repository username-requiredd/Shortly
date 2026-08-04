import { parseReferrer, parseUserAgent } from './user-agent';

const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';

describe('parseUserAgent', () => {
  it('reads a desktop browser', () => {
    const facts = parseUserAgent(CHROME);

    expect(facts.deviceType).toBe('desktop');
    expect(facts.browser).toBe('Chrome');
    expect(facts.os).toBe('Windows');
    expect(facts.isBot).toBe(false);
  });

  it('reads a mobile browser', () => {
    expect(parseUserAgent(IPHONE).deviceType).toBe('mobile');
  });

  describe('bot classification', () => {
    it.each([
      ['Googlebot/2.1 (+http://www.google.com/bot.html)', 'crawler_user_agent'],
      ['Mozilla/5.0 (compatible; bingbot/2.0)', 'crawler_user_agent'],
      ['facebookexternalhit/1.1', 'crawler_user_agent'],
      ['curl/8.4.0', 'crawler_user_agent'],
      ['python-requests/2.31.0', 'crawler_user_agent'],
      ['Slackbot-LinkExpanding 1.0', 'crawler_user_agent'],
    ])('flags %s', (userAgent, reason) => {
      const facts = parseUserAgent(userAgent);

      expect(facts.isBot).toBe(true);
      expect(facts.botReason).toBe(reason);
      expect(facts.deviceType).toBe('bot');
    });

    it('treats a missing user agent as automation', () => {
      // Every real browser sends one.
      expect(parseUserAgent(null).botReason).toBe('missing_user_agent');
      expect(parseUserAgent('').botReason).toBe('missing_user_agent');
    });

    it('flags a real-looking browser with no Accept-Language', () => {
      const facts = parseUserAgent(CHROME, { hasAcceptLanguage: false });

      expect(facts.isBot).toBe(true);
      expect(facts.botReason).toBe('no_accept_language');
    });

    it('flags a repeat click too fast to be human', () => {
      const facts = parseUserAgent(CHROME, { hasAcceptLanguage: true, msSinceLastClick: 20 });

      expect(facts.botReason).toBe('rapid_repeat_click');
    });

    it('does not flag a normal gap between clicks', () => {
      expect(
        parseUserAgent(CHROME, { hasAcceptLanguage: true, msSinceLastClick: 4_000 }).isBot,
      ).toBe(false);
    });

    it('prefers the certain signal over the heuristic ones', () => {
      // A self-declared crawler is a fact; the heuristics are guesses. When both fire,
      // the reason recorded should be the one that is actually reliable.
      const facts = parseUserAgent('Googlebot/2.1', {
        hasAcceptLanguage: false,
        msSinceLastClick: 5,
      });

      expect(facts.botReason).toBe('crawler_user_agent');
    });
  });
});

describe('parseReferrer', () => {
  it('splits host from full URL', () => {
    const result = parseReferrer('https://news.example.com/a/story?utm=x');

    // Host for grouping, full URL for drill-down: a referrer breakdown is nearly always
    // "how much came from Reddit", and grouping by full URL is a long tail of one-hit rows.
    expect(result.referrerHost).toBe('news.example.com');
    expect(result.referrerFull).toBe('https://news.example.com/a/story?utm=x');
  });

  it('keeps a malformed referrer without failing the event', () => {
    const result = parseReferrer('not a url');

    expect(result.referrerHost).toBeNull();
    expect(result.referrerFull).toBe('not a url');
  });

  it('handles an absent referrer', () => {
    expect(parseReferrer(null)).toEqual({ referrerHost: null, referrerFull: null });
  });
});
