import jsQR from 'jsqr';
import { PNG } from 'pngjs';
import {
  effectiveErrorCorrection,
  qrCacheKey,
  qrObjectName,
  renderQr,
  type QrParams,
} from './qr-render';

/**
 * jsQR is a pure-JS decoder and its cost grows with the pixel count. 256px is well above
 * the resolution needed to read a symbol this dense and decodes about four times faster
 * than the 512px default, which is the difference between a test suite that runs and one
 * that trips Jest's timeout.
 */
const DECODE_TIMEOUT_MS = 30_000;

// Applied to the file rather than per test: every case here rasterises and decodes at least
// one symbol, and Jest's 5s default is tuned for tests that do not do image processing.
jest.setTimeout(DECODE_TIMEOUT_MS);

const baseParams = (overrides: Partial<QrParams> = {}): QrParams => ({
  data: 'http://localhost:8080/iCsq2SS',
  format: 'png',
  size: 256,
  margin: 4,
  dark: '#000000',
  light: '#ffffff',
  errorCorrection: 'M',
  logo: false,
  ...overrides,
});

/** Rasterised PNG -> the string a phone camera would read out of it. */
function decode(png: Buffer): string | null {
  const image = PNG.sync.read(png);
  const result = jsQR(Uint8ClampedArray.from(image.data), image.width, image.height);

  return result?.data ?? null;
}

describe('renderQr', () => {
  // The Phase 6 definition-of-done condition. Generating an image that *looks* like a QR
  // code is easy and proves nothing; the only claim worth making is that a decoder gets the
  // original URL back out of the pixels.
  it('produces a PNG that decodes back to the short URL', async () => {
    const params = baseParams();
    const { body, contentType } = await renderQr(params);

    expect(contentType).toBe('image/png');
    expect(decode(body)).toBe(params.data);
  });

  it('still decodes at every error-correction level', async () => {
    for (const level of ['L', 'M', 'Q', 'H'] as const) {
      const params = baseParams({ errorCorrection: level });
      const { body } = await renderQr(params);

      expect(decode(body)).toBe(params.data);
    }
  });

  it('still decodes with an unusual size and margin', async () => {
    const params = baseParams({ size: 128, margin: 0 });
    const { body } = await renderQr(params);

    expect(decode(body)).toBe(params.data);
  });

  it('still decodes with inverted colours', async () => {
    // Contrast, not hue, is what a scanner needs. Dark-on-light is conventional but the
    // decoder does not care as long as the dark modules are actually darker.
    const params = baseParams({ dark: '#003366', light: '#ffffcc' });
    const { body } = await renderQr(params);

    expect(decode(body)).toBe(params.data);
  });

  it('renders SVG as text containing a path', async () => {
    const { body, contentType } = await renderQr(baseParams({ format: 'svg' }));
    const svg = body.toString('utf8');

    expect(contentType).toContain('image/svg+xml');
    expect(svg).toContain('<svg');
    expect(svg).toContain('</svg>');
  });

  it('adds a logo cut-out only when asked', async () => {
    const withLogo = (await renderQr(baseParams({ format: 'svg', logo: true }))).body.toString();
    const without = (await renderQr(baseParams({ format: 'svg', logo: false }))).body.toString();

    expect(withLogo).toContain('<rect');
    expect(without).not.toContain('<rect');
  });
});

describe('effectiveErrorCorrection', () => {
  it('passes the requested level through when there is no logo', () => {
    for (const level of ['L', 'M', 'Q', 'H'] as const) {
      expect(effectiveErrorCorrection(level, false)).toBe(level);
    }
  });

  it('forces H whenever a logo is overlaid', () => {
    // A logo destroys modules. At level L or M there is not enough redundancy to
    // reconstruct them, and the result is a code that scans on one phone and not another.
    for (const level of ['L', 'M', 'Q', 'H'] as const) {
      expect(effectiveErrorCorrection(level, true)).toBe('H');
    }
  });
});

describe('qrCacheKey', () => {
  it('is stable for identical parameters', () => {
    expect(qrCacheKey(baseParams())).toBe(qrCacheKey(baseParams()));
  });

  it('changes when any rendered parameter changes', () => {
    const base = qrCacheKey(baseParams());

    const variants: Partial<QrParams>[] = [
      { data: 'http://localhost:8080/other' },
      { format: 'svg' },
      { size: 512 },
      { margin: 2 },
      { dark: '#111111' },
      { light: '#eeeeee' },
      { errorCorrection: 'H' },
      { logo: true },
    ];

    // Any collision here is a cache serving one image under another's parameters.
    const hashes = variants.map((overrides) => qrCacheKey(baseParams(overrides)));

    expect(new Set([base, ...hashes]).size).toBe(variants.length + 1);
  });

  it('does not distinguish levels that the logo rule collapses', () => {
    // logo=true forces H, so requesting M-with-logo and H-with-logo asks for the same
    // pixels. Hashing the requested level rather than the effective one would store the
    // same image twice under two keys.
    expect(qrCacheKey(baseParams({ errorCorrection: 'M', logo: true }))).toBe(
      qrCacheKey(baseParams({ errorCorrection: 'H', logo: true })),
    );
  });
});

describe('qrObjectName', () => {
  it('keeps the format in the name', () => {
    expect(qrObjectName('abc123', 'png')).toBe('qr/abc123.png');
    expect(qrObjectName('abc123', 'svg')).toBe('qr/abc123.svg');
  });
});
