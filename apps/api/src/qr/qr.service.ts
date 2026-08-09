import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import type { QrQuery } from './qr.dto';
import type { QrErrorCorrection, QrParams } from './qr-render';
import { effectiveErrorCorrection, qrCacheKey, qrObjectName, renderQr } from './qr-render';
import { QrStorageService } from './qr-storage.service';

/**
 * Everything derivable from the request without producing any pixels.
 *
 * Computed once and threaded through, because the alternative — a method that returns the
 * ETag and another that renders — looks up the link twice per request, and the second
 * lookup exists only to recompute a value the first one already had.
 */
export interface PreparedQr {
  params: QrParams;
  hash: string;
  etag: string;
  objectName: string;
  errorCorrection: QrErrorCorrection;
  contentType: string;
}

@Injectable()
export class QrService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: QrStorageService,
  ) {}

  /**
   * The short URL the symbol encodes.
   *
   * Deliberately the redirect service's address, not the API's: a printed QR has to resolve
   * through the path that is actually optimised for resolving, and the API is not it.
   */
  private async shortUrl(linkId: string): Promise<string> {
    const link = await this.prisma.link.findFirst({
      where: { id: linkId, deletedAt: null },
      select: { shortCode: true },
    });

    if (link === null) {
      throw new NotFoundException({ error: 'link_not_found', id: linkId });
    }

    const base = process.env.SHORT_URL_BASE ?? 'http://localhost:8080';
    return `${base.replace(/\/$/, '')}/${link.shortCode}`;
  }

  /**
   * One database lookup, then pure computation. A conditional request that ends in 304
   * costs exactly this and nothing more — no object store, no QR generation.
   */
  async prepare(linkId: string, query: QrQuery): Promise<PreparedQr> {
    const params: QrParams = {
      data: await this.shortUrl(linkId),
      format: query.format,
      size: query.size,
      margin: query.margin,
      dark: query.dark,
      light: query.light,
      // No cast: the zod enum already narrows this to QrErrorCorrection exactly.
      errorCorrection: query.ecLevel,
      logo: query.logo,
    };

    const hash = qrCacheKey(params);

    return {
      params,
      hash,
      etag: `"${hash}"`,
      objectName: qrObjectName(hash, params.format),
      errorCorrection: effectiveErrorCorrection(params.errorCorrection, params.logo),
      contentType: params.format === 'svg' ? 'image/svg+xml; charset=utf-8' : 'image/png',
    };
  }

  async render(prepared: PreparedQr): Promise<{ body: Buffer; cached: boolean }> {
    const stored = await this.storage.get(prepared.hash, prepared.objectName);
    if (stored !== null) {
      return { body: stored, cached: true };
    }

    const rendered = await renderQr(prepared.params);

    // Not awaited: the caller has the bytes, and a slow object store must not delay the
    // response it is only there to speed up next time.
    void this.storage.put(
      prepared.hash,
      prepared.objectName,
      rendered.body,
      rendered.contentType,
    );

    return { body: rendered.body, cached: false };
  }
}
