import { z } from 'zod';

/** `#rgb` or `#rrggbb`. Anything else would end up interpolated straight into an SVG. */
const colour = z.string().regex(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);

export const qrQuerySchema = z
  .object({
    format: z.enum(['svg', 'png']).default('svg'),
    // Upper bound because a PNG is rasterised in-process: 4096px is a ~16MP allocation per
    // request, and an unbounded size parameter is a memory-exhaustion primitive.
    size: z.coerce.number().int().min(64).max(2048).default(512),
    margin: z.coerce.number().int().min(0).max(16).default(4),
    dark: colour.default('#000000'),
    light: colour.default('#ffffff'),
    // M by default: enough redundancy for a printed code without inflating the symbol.
    // Forced to H when logo=true — see effectiveErrorCorrection.
    ecLevel: z.enum(['L', 'M', 'Q', 'H']).default('M'),
    logo: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
  })
  .strict();

export type QrQuery = z.infer<typeof qrQuerySchema>;
