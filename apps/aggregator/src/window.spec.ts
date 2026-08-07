import type { EnrichedClickEvent } from '@shortly/events';
import { collapseToDaily, collapseToLinkDaily, collapseToWorkspaceDaily } from './rollup-writer';
import { TumblingWindow, hllKey, truncateToHour, utcDay } from './window';

const event = (overrides: Partial<EnrichedClickEvent> = {}): EnrichedClickEvent => ({
  eventId: '01JQABCDEFGHJKMNPQRSTVWXYZ',
  schemaVersion: 1,
  linkId: '019fc3db-0152-7fce-9314-0685781e082c',
  shortCode: 'JTcwrPw',
  occurredAt: '2026-08-04T09:17:33.000Z',
  receivedAt: '2026-08-04T09:17:34.000Z',
  ipHash: 'a'.repeat(64),
  countryCode: 'GB',
  region: 'England',
  city: 'London',
  latitude: 51.5,
  longitude: -0.1,
  referrerHost: 'news.example.com',
  referrerFull: 'https://news.example.com/story',
  deviceType: 'desktop',
  os: 'Windows',
  browser: 'Chrome',
  browserVersion: '131.0.0.0',
  isBot: false,
  botReason: null,
  userAgentHash: 'b'.repeat(64),
  ...overrides,
});

describe('bucketing', () => {
  it('truncates to the hour in UTC', () => {
    expect(truncateToHour('2026-08-04T09:17:33.412Z')).toBe('2026-08-04T09:00:00.000Z');
    expect(truncateToHour('2026-08-04T23:59:59.999Z')).toBe('2026-08-04T23:00:00.000Z');
  });

  it('derives the UTC day', () => {
    expect(utcDay('2026-08-04T23:59:59.999Z')).toBe('2026-08-04');
  });
});

describe('TumblingWindow', () => {
  it('collapses repeated clicks into one cell', () => {
    const window = new TumblingWindow();
    for (let i = 0; i < 1_000; i += 1) window.add(event());

    const drained = window.drain();

    // The entire point: a thousand clicks become one upsert, not a thousand.
    expect(drained.cells).toHaveLength(1);
    expect(drained.cells[0]?.count).toBe(1_000);
    expect(drained.events).toBe(1_000);
  });

  it('keeps distinct dimension tuples apart', () => {
    const window = new TumblingWindow();
    window.add(event({ countryCode: 'GB' }));
    window.add(event({ countryCode: 'US' }));
    window.add(event({ deviceType: 'mobile' }));
    window.add(event({ referrerHost: 'other.example.com' }));
    window.add(event({ isBot: true }));

    expect(window.drain().cells).toHaveLength(5);
  });

  it('separates events in different hours', () => {
    const window = new TumblingWindow();
    window.add(event({ occurredAt: '2026-08-04T09:59:59.000Z' }));
    window.add(event({ occurredAt: '2026-08-04T10:00:00.000Z' }));

    const cells = window.drain().cells;
    expect(cells).toHaveLength(2);
    expect(cells.map((c) => c.bucketHour).sort()).toEqual([
      '2026-08-04T09:00:00.000Z',
      '2026-08-04T10:00:00.000Z',
    ]);
  });

  it('buckets by when the click happened, not when it was processed', () => {
    // This is what makes late events correct rather than a special case: an event that
    // turns up hours after the fact still carries its own occurredAt, so it lands in the
    // historical bucket and the upsert adds to it.
    const window = new TumblingWindow();
    window.add(
      event({ occurredAt: '2026-08-01T03:00:00.000Z', receivedAt: '2026-08-04T09:00:00.000Z' }),
    );

    expect(window.drain().cells[0]?.bucketHour).toBe('2026-08-01T03:00:00.000Z');
  });

  it('treats a missing country or referrer as the empty sentinel', () => {
    // NULL cannot appear in a primary key, and every dimension is part of the key.
    const window = new TumblingWindow();
    window.add(event({ countryCode: null, referrerHost: null }));

    const cell = window.drain().cells[0];
    expect(cell?.countryCode).toBe('');
    expect(cell?.referrerHost).toBe('');
  });

  describe('link counters', () => {
    it('counts humans, not bots', () => {
      const window = new TumblingWindow();
      window.add(event());
      window.add(event());
      window.add(event({ isBot: true }));

      // The dashboard's headline "clicks" number should not be inflated by crawlers,
      // while the rollups keep the bot rows for anyone who wants them.
      expect(window.drain().linkCounts.get(event().linkId)).toBe(2);
    });

    it('keeps separate links separate', () => {
      const window = new TumblingWindow();
      window.add(event({ linkId: '019fc3db-0152-7fce-9314-000000000001' }));
      window.add(event({ linkId: '019fc3db-0152-7fce-9314-000000000002' }));

      expect(window.drain().linkCounts.size).toBe(2);
    });
  });

  describe('unique visitors', () => {
    it('deduplicates hashes within the window', () => {
      const window = new TumblingWindow();
      for (let i = 0; i < 50; i += 1) window.add(event({ ipHash: 'a'.repeat(64) }));
      window.add(event({ ipHash: 'c'.repeat(64) }));

      const key = hllKey(event().linkId, '2026-08-04');
      // One PFADD per distinct visitor per window, not one per click.
      expect(window.drain().uniques.get(key)?.size).toBe(2);
    });

    it('keys by the day the click happened', () => {
      const window = new TumblingWindow();
      window.add(event({ occurredAt: '2026-08-01T03:00:00.000Z' }));

      expect([...window.drain().uniques.keys()][0]).toContain('2026-08-01');
    });

    it('ignores events with no hash and bots', () => {
      const window = new TumblingWindow();
      window.add(event({ ipHash: null }));
      window.add(event({ isBot: true }));

      expect(window.drain().uniques.size).toBe(0);
    });
  });

  it('resets after draining', () => {
    const window = new TumblingWindow();
    window.add(event());
    window.drain();

    expect(window.size).toBe(0);
    expect(window.drain().cells).toHaveLength(0);
  });
});

describe('collapseToDaily', () => {
  it('sums the hours of a day into one row per dimension tuple', () => {
    const window = new TumblingWindow();
    window.add(event({ occurredAt: '2026-08-04T09:10:00.000Z' }));
    window.add(event({ occurredAt: '2026-08-04T10:10:00.000Z' }));
    window.add(event({ occurredAt: '2026-08-04T11:10:00.000Z' }));

    const daily = collapseToDaily(window.drain().cells);

    // Deriving daily from the same hourly cells is what keeps the two grains agreeing:
    // they cannot drift, because one is computed from the other inside one transaction.
    expect(daily).toHaveLength(1);
    expect(daily[0]?.count).toBe(3);
    expect(daily[0]?.bucketHour).toBe('2026-08-04T00:00:00.000Z');
  });

  it('keeps different days apart', () => {
    const window = new TumblingWindow();
    window.add(event({ occurredAt: '2026-08-04T23:30:00.000Z' }));
    window.add(event({ occurredAt: '2026-08-05T00:30:00.000Z' }));

    expect(collapseToDaily(window.drain().cells)).toHaveLength(2);
  });

  it('keeps different dimension tuples apart within a day', () => {
    const window = new TumblingWindow();
    window.add(event({ occurredAt: '2026-08-04T09:00:00.000Z', countryCode: 'GB' }));
    window.add(event({ occurredAt: '2026-08-04T10:00:00.000Z', countryCode: 'US' }));

    expect(collapseToDaily(window.drain().cells)).toHaveLength(2);
  });
});

describe('collapseToLinkDaily', () => {
  const OTHER_LINK = '019fc3db-0152-7fce-9314-0685781e0999';

  it('sums the dimension cross-product away', () => {
    const window = new TumblingWindow();
    window.add(event({ occurredAt: '2026-08-04T09:00:00.000Z', countryCode: 'GB' }));
    window.add(event({ occurredAt: '2026-08-04T10:00:00.000Z', countryCode: 'US' }));
    window.add(event({ occurredAt: '2026-08-04T11:00:00.000Z', deviceType: 'mobile' }));

    const rows = collapseToLinkDaily(collapseToDaily(window.drain().cells));

    // Three distinct daily rows, one link-day: this collapse is the entire reason the
    // workspace endpoint stopped scanning a 2 GB table.
    expect(rows).toHaveLength(1);
    expect(rows[0]?.count).toBe(3);
    expect(rows[0]?.bucketDay).toBe('2026-08-04');
  });

  it('keeps links, days and the bot flag apart', () => {
    const window = new TumblingWindow();
    window.add(event({ occurredAt: '2026-08-04T09:00:00.000Z' }));
    window.add(event({ occurredAt: '2026-08-05T09:00:00.000Z' }));
    window.add(event({ occurredAt: '2026-08-04T09:00:00.000Z', linkId: OTHER_LINK }));
    window.add(event({ occurredAt: '2026-08-04T09:00:00.000Z', isBot: true, botReason: 'ua' }));

    expect(collapseToLinkDaily(collapseToDaily(window.drain().cells))).toHaveLength(4);
  });

  it('agrees with the daily grain on the total', () => {
    const window = new TumblingWindow();
    for (let i = 0; i < 12; i += 1) {
      window.add(
        event({
          occurredAt: `2026-08-04T0${i % 10}:00:00.000Z`,
          countryCode: i % 2 === 0 ? 'GB' : 'US',
          linkId: i % 3 === 0 ? OTHER_LINK : undefined,
        }),
      );
    }

    const daily = collapseToDaily(window.drain().cells);
    const total = (rows: { count: number }[]) => rows.reduce((sum, row) => sum + row.count, 0);

    expect(total(collapseToLinkDaily(daily))).toBe(total(daily));
  });
});

describe('collapseToWorkspaceDaily', () => {
  it('sums every link into two rows per day', () => {
    const window = new TumblingWindow();
    window.add(event({ occurredAt: '2026-08-04T09:00:00.000Z' }));
    window.add(
      event({
        occurredAt: '2026-08-04T10:00:00.000Z',
        linkId: '019fc3db-0152-7fce-9314-0685781e0999',
      }),
    );
    window.add(event({ occurredAt: '2026-08-04T11:00:00.000Z', isBot: true, botReason: 'ua' }));

    const rows = collapseToWorkspaceDaily(
      collapseToLinkDaily(collapseToDaily(window.drain().cells)),
    );

    // Humans and bots stay separate rows so ?include_bots=false remains answerable here.
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => !row.isBot)?.count).toBe(2);
    expect(rows.find((row) => row.isBot)?.count).toBe(1);
  });
});
