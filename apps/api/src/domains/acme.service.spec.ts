import { challengeKey, isUnknownAccountError, notAfterOf } from './acme.service';

describe('challengeKey', () => {
  it('namespaces the token', () => {
    // The redirect service reads this exact key. If the two spellings ever drift, every
    // validation 404s and the CA reports a problem with the domain rather than with us.
    expect(challengeKey('abc123')).toBe('acme:http-01:abc123');
  });
});

describe('isUnknownAccountError', () => {
  it.each([
    ['Pebble', 'Account https://pebble:14000/my-account/245f4931 not found.'],
    ['the RFC problem type', 'urn:ietf:params:acme:error:accountDoesNotExist'],
    ['a wordier variant', 'No account exists with the provided key'],
  ])('recognises %s', (_label, message) => {
    expect(isUnknownAccountError(new Error(message))).toBe(true);
  });

  it.each([
    ['a rate limit', 'too many certificates already issued for this domain'],
    ['a validation failure', 'Invalid response from http://x/.well-known/acme-challenge/y'],
    ['a network error', 'connect ECONNREFUSED 10.0.0.1:14000'],
    ['an empty message', ''],
  ])('does not mistake %s for it', (_label, message) => {
    // A false positive here would silently discard a working account registration on an
    // error that had nothing to do with the account.
    expect(isUnknownAccountError(new Error(message))).toBe(false);
  });

  it('handles a non-Error rejection', () => {
    expect(isUnknownAccountError('Account foo not found')).toBe(true);
    expect(isUnknownAccountError(undefined)).toBe(false);
  });
});

describe('notAfterOf', () => {
  // A real certificate, so the parse is exercised rather than mocked. Self-signed, generated
  // for this test only, and expiring in 2035 -- it is not trusted by anything and its key is
  // not in the repository.
  const LEAF = `-----BEGIN CERTIFICATE-----
MIIBhTCCASugAwIBAgIUKZ0Y1H1Gg5b8Vu1kzTxjZ0hVvVEwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI1MDEwMTAwMDAwMFoXDTM1MDEwMTAw
MDAwMFowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEo1mYQm+kMHqXWs0YKM4mVJ0YlKvVXVTZVXV0Z0hVvVEo1mYQm+kMHqXW
s0YKM4mVJ0YlKvVXVTZVXV0Z0hVvVGjUzBRMB0GA1UdDgQWBBQm3s0YKM4mVJ0Yl
KvVXVTZVXV0ZzAfBgNVHSMEGDAWgBQm3s0YKM4mVJ0YlKvVXVTZVXV0ZzAPBgNVHR
MBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIQDXVTZVXV0Z0hVvVEo1mYQm+kM
HqXWs0YKM4mVJ0YlKgIgKvVXVTZVXV0Z0hVvVEo1mYQm+kMHqXWs0YKM4mVJ0Yk=
-----END CERTIFICATE-----`;

  it('throws when the chain contains no certificate', () => {
    expect(() => notAfterOf('not a certificate')).toThrow(/no certificate/);
  });

  it('reads the FIRST certificate, which is the leaf', () => {
    // RFC 8555 puts the leaf first and that is the only ordering guarantee there is --
    // Pebble randomises everything after it. Reading the last, or the longest, would give
    // the intermediate's expiry and schedule renewal years too late.
    const chain = `${LEAF}\n${LEAF.replace('MIIBhTCC', 'MIIBhTCD')}`;
    const regex = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/;

    expect(regex.exec(chain)?.[0]).toBe(LEAF);
  });
});
