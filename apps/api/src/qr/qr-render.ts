import { createHash } from 'node:crypto';
import QRCode from 'qrcode';

export type QrFormat = 'svg' | 'png';
export type QrErrorCorrection = 'L' | 'M' | 'Q' | 'H';

export interface QrParams {
  /** The URL encoded into the symbol. */
  data: string;
  format: QrFormat;
  size: number;
  margin: number;
  dark: string;
  light: string;
  errorCorrection: QrErrorCorrection;
  /** Whether a logo is overlaid in the centre. */
  logo: boolean;
}

export interface RenderedQr {
  body: Buffer;
  contentType: string;
}

/**
 * Error correction, and the one case where the caller does not get what it asked for.
 *
 * A QR symbol carries redundancy so it still scans when part of it is dirty, torn or
 * covered. Overlaying a logo deliberately destroys the modules underneath it, which is only
 * safe if the symbol carries enough redundancy to reconstruct them: level H tolerates ~30%
 * loss, level M about 15%, and a typical centred logo eats 10-25% of the area.
 *
 * So a logo request at level M produces a code that looks right, passes visual inspection,
 * and fails to scan on some phones in some lighting — the worst failure mode available,
 * because it is intermittent and nobody tests it. The level is forced to H instead, and the
 * response says so in a header rather than silently overriding the caller.
 */
export function effectiveErrorCorrection(
  requested: QrErrorCorrection,
  logo: boolean,
): QrErrorCorrection {
  return logo ? 'H' : requested;
}

/**
 * The cache key: sha256 over every input that changes a pixel.
 *
 * Order and separator are fixed here rather than derived from object key order, because
 * `JSON.stringify` over an object built in a different order would hash differently for
 * identical parameters and quietly halve the hit rate. The unit separator cannot appear in
 * any of the values, so two different parameter sets cannot collide by concatenation.
 */
export function qrCacheKey(params: QrParams): string {
  const canonical = [
    'v1',
    params.data,
    params.format,
    String(params.size),
    String(params.margin),
    params.dark,
    params.light,
    effectiveErrorCorrection(params.errorCorrection, params.logo),
    params.logo ? 'logo' : 'plain',
  ].join('');

  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function qrObjectName(hash: string, format: QrFormat): string {
  return `qr/${hash}.${format}`;
}

export async function renderQr(params: QrParams): Promise<RenderedQr> {
  const options = {
    errorCorrectionLevel: effectiveErrorCorrection(params.errorCorrection, params.logo),
    margin: params.margin,
    width: params.size,
    color: { dark: params.dark, light: params.light },
  } as const;

  if (params.format === 'svg') {
    const svg = await QRCode.toString(params.data, { ...options, type: 'svg' });
    return {
      body: Buffer.from(logoOverlay(svg, params), 'utf8'),
      contentType: 'image/svg+xml; charset=utf-8',
    };
  }

  return {
    body: await QRCode.toBuffer(params.data, { ...options, type: 'png' }),
    contentType: 'image/png',
  };
}

/**
 * A knocked-out square in the middle of the symbol, where a brand mark would sit.
 *
 * Drawn rather than composited from an uploaded image: accepting an arbitrary image to
 * overlay means accepting an upload, which means decoding untrusted image data in the API
 * process, and that is a large attack surface bought for a placeholder. What this proves is
 * the part that is actually interesting — that the error-correction level is raised and the
 * result still decodes with a chunk of the symbol destroyed.
 */
function logoOverlay(svg: string, params: QrParams): string {
  if (!params.logo) return svg;

  const side = Math.round(params.size * 0.2);
  const origin = Math.round((params.size - side) / 2);
  const radius = Math.round(side * 0.15);

  const overlay =
    `<rect x="${origin}" y="${origin}" width="${side}" height="${side}" ` +
    `rx="${radius}" ry="${radius}" fill="${params.light}" stroke="${params.dark}" ` +
    `stroke-width="${Math.max(1, Math.round(side * 0.06))}"/>`;

  return svg.replace('</svg>', `${overlay}</svg>`);
}
