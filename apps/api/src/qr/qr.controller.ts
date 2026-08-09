import { Controller, Get, Headers, Param, ParseUUIDPipe, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import type { QrQuery } from './qr.dto';
import { qrQuerySchema } from './qr.dto';
import { QrService } from './qr.service';

/** A year, per the brief. Safe only because the URL's content cannot change — see below. */
const IMMUTABLE_CACHE_CONTROL = 'public, max-age=31536000, immutable';

@Controller('links/:id')
export class QrController {
  constructor(private readonly qr: QrService) {}

  /**
   * `immutable` for a year is a promise that this response will never change, and breaking
   * it means clients keep a stale image until their cache evicts it. It is safe here for a
   * specific reason: the ETag is the hash of every parameter that affects the pixels, so
   * changing any of them changes the ETag, and the only way to get *these* bytes back is to
   * ask the same question again.
   *
   * The one thing that is not in the hash is the link's target URL — but the QR encodes the
   * short URL, not the destination, and the short URL is immutable for the life of the
   * link. Editing where a link points does not change its QR code, which is the entire
   * reason short links are worth printing on things.
   */
  @Get('qr')
  async qrCode(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Query(new ZodValidationPipe(qrQuerySchema)) query: QrQuery,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() reply: FastifyReply,
  ): Promise<void> {
    const prepared = await this.qr.prepare(id, query);

    // Answered before the object store is touched at all. A strong ETag on content-addressed
    // bytes makes revalidation free: same parameters, same hash, 304, no render and no read.
    if (matches(ifNoneMatch, prepared.etag)) {
      void reply
        .code(304)
        .header('etag', prepared.etag)
        .header('cache-control', IMMUTABLE_CACHE_CONTROL)
        .send();
      return;
    }

    const rendered = await this.qr.render(prepared);

    void reply
      .code(200)
      .header('content-type', prepared.contentType)
      .header('cache-control', IMMUTABLE_CACHE_CONTROL)
      // Strong, not weak: these bytes are byte-identical for identical parameters, so
      // there is nothing to be vague about.
      .header('etag', prepared.etag)
      // Whether the bytes came from the object store or were rendered just now. Not part
      // of the cache key, and not the same question as "is the object store reachable".
      .header('x-qr-cache', rendered.cached ? 'hit' : 'miss')
      // Says out loud when the requested level was overridden, rather than silently
      // returning something other than what was asked for.
      .header('x-qr-error-correction', prepared.errorCorrection)
      .send(rendered.body);
  }
}

/**
 * RFC 9110 If-None-Match: a comma-separated list, `*` matches anything, and a `W/` prefix
 * marks a weak validator. Weak comparison is the correct semantic for If-None-Match, so
 * `W/"x"` and `"x"` both match `"x"`.
 */
function matches(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  if (header.trim() === '*') return true;

  return header
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//, ''))
    .includes(etag);
}
