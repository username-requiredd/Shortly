import { MAX_URL_LENGTH, validateLongUrl } from './url';

const expectRejected = (url: string, reason: string, options?: { blockedHosts: string[] }) => {
  const result = validateLongUrl(url, options);
  expect(result.ok).toBe(false);
  expect(result.ok === false && result.reason).toBe(reason);
};

describe('validateLongUrl', () => {
  it.each([
    'https://example.com',
    'http://example.com/path?query=1#frag',
    'https://sub.example.co.uk/a/b/c',
    'https://example.com:8443/deep/path',
  ])('accepts %s', (url) => {
    expect(validateLongUrl(url).ok).toBe(true);
  });

  it('normalises the stored form', () => {
    const result = validateLongUrl('https://EXAMPLE.com/a b');
    expect(result.ok && result.normalised).toBe('https://example.com/a%20b');
  });

  describe('scheme', () => {
    // The defining risk: a redirect to any of these turns a link click into code
    // execution or local file access in the victim's browser.
    it.each([
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.com/x',
      'vbscript:msgbox(1)',
    ])('rejects %s', (url) => {
      expectRejected(url, 'unsupported_scheme');
    });
  });

  describe('SSRF and internal hosts', () => {
    it.each([
      'http://localhost/admin',
      'http://LOCALHOST:8080/',
      'http://app.localhost/',
      'http://printer.local/',
      'http://service.internal/',
      'http://127.0.0.1/',
      'http://127.9.9.9/',
      'http://0.0.0.0/',
      'http://10.1.2.3/',
      'http://172.16.0.1/',
      'http://172.31.255.255/',
      'http://192.168.1.1/',
      'http://100.64.0.1/',
      'http://239.1.1.1/',
      'http://[::1]/',
      'http://[fe80::1]/',
      'http://[fd00::1]/',
      'http://intranet/',
    ])('rejects %s', (url) => {
      expectRejected(url, 'private_host');
    });

    it('rejects the cloud metadata endpoint', () => {
      // The single most valuable SSRF target: instance credentials.
      expectRejected('http://169.254.169.254/latest/meta-data/', 'private_host');
      expectRejected('http://metadata.google.internal/', 'private_host');
    });

    it('still accepts public addresses that merely look adjacent', () => {
      expect(validateLongUrl('http://172.32.0.1/').ok).toBe(true);
      expect(validateLongUrl('http://11.0.0.1/').ok).toBe(true);
      expect(validateLongUrl('http://169.253.0.1/').ok).toBe(true);
    });
  });

  describe('phishing and loops', () => {
    it('rejects embedded credentials', () => {
      expectRejected('https://evil.test@bank.example/login', 'embedded_credentials');
    });

    it('rejects links back to the shortener itself', () => {
      expectRejected('https://shortly.test/abc123', 'blocked_host', {
        blockedHosts: ['shortly.test'],
      });
      expectRejected('https://SHORTLY.TEST/abc123', 'blocked_host', {
        blockedHosts: ['shortly.test'],
      });
    });
  });

  describe('bounds', () => {
    it('rejects an empty or whitespace-only url', () => {
      expectRejected('', 'empty');
      expectRejected('   ', 'empty');
    });

    it('rejects unparseable input', () => {
      expectRejected('not a url', 'malformed');
      expectRejected('http://', 'malformed');
    });

    it('rejects urls longer than the column allows', () => {
      expectRejected(`https://example.com/${'a'.repeat(MAX_URL_LENGTH)}`, 'too_long');
    });
  });
});
