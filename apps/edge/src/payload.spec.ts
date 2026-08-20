import { describe, expect, it } from 'vitest';
import { EDGE_ENVELOPE_VERSION, kvKey, parseEnvelope } from './payload';

// Overrides are deliberately untyped: half of these cases exist to feed the parser values
// the type system would never allow, which is exactly the situation a payload arriving from
// another process over a network is in.
function envelope(overrides: Record<string, unknown> = {}): unknown {
  return {
    v: EDGE_ENVELOPE_VERSION,
    publishedAt: 1_755_000_000_000,
    link: {
      id: '01920000-0000-7000-8000-000000000000',
      longUrl: 'https://example.com/destination',
      isActive: true,
      expiresAt: null,
      maxClicks: null,
      hasPassword: false,
      ...overrides,
    },
  };
}

describe('kvKey', () => {
  it('namespaces the code', () => {
    expect(kvKey('iCsq2SS')).toBe('link:iCsq2SS');
  });
});

describe('parseEnvelope', () => {
  it('accepts a well-formed envelope', () => {
    const parsed = parseEnvelope(envelope());
    expect(parsed?.link.longUrl).toBe('https://example.com/destination');
    expect(parsed?.publishedAt).toBe(1_755_000_000_000);
  });

  it('preserves the nullable fields as null rather than dropping them', () => {
    const parsed = parseEnvelope(envelope());
    expect(parsed?.link.expiresAt).toBeNull();
    expect(parsed?.link.maxClicks).toBeNull();
  });

  it('carries expiresAt and maxClicks through when set', () => {
    const parsed = parseEnvelope(envelope({ expiresAt: 1_800_000_000_000, maxClicks: 10 }));
    expect(parsed?.link.expiresAt).toBe(1_800_000_000_000);
    expect(parsed?.link.maxClicks).toBe(10);
  });

  it('rejects a future envelope version instead of guessing at it', () => {
    expect(parseEnvelope({ ...(envelope() as object), v: 2 })).toBeNull();
  });

  it('rejects an envelope with no version', () => {
    const { v: _v, ...rest } = envelope() as Record<string, unknown>;
    expect(parseEnvelope(rest)).toBeNull();
  });

  it.each([
    ['id', 123],
    ['longUrl', null],
    ['isActive', 'yes'],
    ['hasPassword', 1],
    ['expiresAt', '2026-08-20'],
    ['maxClicks', '10'],
  ])('rejects a payload whose %s has the wrong type', (field, value) => {
    expect(parseEnvelope(envelope({ [field]: value }))).toBeNull();
  });

  it('rejects a longUrl that is not a string', () => {
    // Called out on its own because this field becomes a Location header. Anything other
    // than a string reaching that point is a header-injection question, not a type error.
    expect(
      parseEnvelope(envelope({ longUrl: { toString: () => 'https://evil.test' } })),
    ).toBeNull();
  });

  it.each([[null], [undefined], ['a string'], [42], [[]]])('rejects the non-object %s', (raw) => {
    expect(parseEnvelope(raw)).toBeNull();
  });

  it('rejects an envelope with no link', () => {
    expect(parseEnvelope({ v: EDGE_ENVELOPE_VERSION, publishedAt: 1 })).toBeNull();
  });

  it('defaults a missing publishedAt to 0 rather than failing', () => {
    // publishedAt is diagnostic only — it appears on a debug header and nowhere else. A
    // payload missing it is still perfectly servable, and refusing to serve a link over a
    // missing debug field would be the wrong trade.
    const { publishedAt: _p, ...rest } = envelope() as Record<string, unknown>;
    expect(parseEnvelope(rest)?.publishedAt).toBe(0);
  });

  it('drops unknown fields rather than passing them through', () => {
    const parsed = parseEnvelope({
      ...(envelope() as object),
      link: { ...(envelope() as { link: object }).link, passwordHash: '$argon2id$leaked' },
    });

    // The hash must not survive into anything the Worker holds, even if a future publisher
    // bug puts one in KV. parseEnvelope rebuilds the link field by field for this reason.
    expect(parsed).not.toBeNull();
    expect(Object.keys(parsed?.link ?? {})).toEqual([
      'id',
      'longUrl',
      'isActive',
      'expiresAt',
      'maxClicks',
      'hasPassword',
    ]);
  });
});
