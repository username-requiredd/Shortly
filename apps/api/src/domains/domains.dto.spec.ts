import { createDomainSchema, hostnameSchema } from './domains.dto';

const accepts = (value: string): string => hostnameSchema.parse(value);
const rejects = (value: string): boolean => !hostnameSchema.safeParse(value).success;

describe('hostnameSchema', () => {
  describe('accepts what a customer would actually register', () => {
    it.each([
      'links.example.com',
      'go.example.co.uk',
      'l.example.io',
      'a-b.example.com',
      'sub.deep.example.com',
      'x1.example2.com',
    ])('%s', (value) => {
      expect(accepts(value)).toBe(value);
    });
  });

  it('lowercases, because hostnames are case-insensitive', () => {
    // The column is citext, but normalising here means the value written and the value
    // compared are the same string, and that every rule below sees one spelling.
    expect(accepts('Links.EXAMPLE.Com')).toBe('links.example.com');
  });

  it('trims surrounding whitespace', () => {
    expect(accepts('  links.example.com  ')).toBe('links.example.com');
  });

  it('applies the reserved-name rules after lowercasing', () => {
    // The check that would be trivially bypassable if case were preserved.
    expect(rejects('LOCALHOST')).toBe(true);
    expect(rejects('Anything.LOCAL')).toBe(true);
  });

  describe('refuses names no CA would certify, or that we should not vouch for', () => {
    it.each([
      ['a single label', 'example'],
      ['localhost', 'localhost'],
      ['a .local name', 'links.local'],
      ['a .localhost name', 'links.localhost'],
      ['a .internal name', 'links.internal'],
      ['the GCP metadata host', 'metadata.google.internal'],
    ])('%s', (_label, value) => {
      expect(rejects(value)).toBe(true);
    });
  });

  it('refuses a wildcard with a message naming the actual reason', () => {
    // Rejected here rather than four steps later inside an ACME order, where the error
    // would be a CA response about an unsupported identifier.
    const result = hostnameSchema.safeParse('*.example.com');

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.message).toMatch(/wildcard/i);
    }
  });

  it('refuses a trailing dot, which is a legal FQDN and a second spelling', () => {
    expect(rejects('links.example.com.')).toBe(true);
  });

  describe('refuses malformed labels', () => {
    it.each([
      ['a leading hyphen', '-links.example.com'],
      ['a trailing hyphen', 'links-.example.com'],
      ['an empty label', 'links..example.com'],
      ['an underscore', 'my_links.example.com'],
      ['a space', 'links .example.com'],
      ['a slash', 'links.example.com/path'],
      ['a scheme', 'https://links.example.com'],
      ['a port', 'links.example.com:8443'],
      ['a label over 63 characters', `${'a'.repeat(64)}.example.com`],
    ])('%s', (_label, value) => {
      expect(rejects(value)).toBe(true);
    });
  });

  it('accepts a label of exactly 63 characters', () => {
    const value = `${'a'.repeat(63)}.example.com`;
    expect(accepts(value)).toBe(value);
  });

  it('refuses a name longer than 253 characters', () => {
    expect(rejects(`${'a'.repeat(60)}.`.repeat(5) + 'example.com')).toBe(true);
  });
});

describe('createDomainSchema', () => {
  it('accepts a well-formed body', () => {
    expect(createDomainSchema.parse({ hostname: 'links.example.com' })).toEqual({
      hostname: 'links.example.com',
    });
  });

  it('refuses unrecognised fields rather than ignoring them', () => {
    // strict(), so a caller that sends `verified: true` hoping it sticks gets a 400 rather
    // than a silently discarded field.
    expect(
      createDomainSchema.safeParse({ hostname: 'links.example.com', verified: true }).success,
    ).toBe(false);
  });
});
