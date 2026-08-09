import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { cacheKeys } from '@shortly/cache';
import { Client } from 'minio';
import { RedisService } from '../redis/redis.service';

/**
 * Redis remembers where an object lives, not what is in it.
 *
 * The bytes are in MinIO; this entry only says "that object exists, stop checking". It
 * exists to skip a `statObject` round trip on a repeat request, and losing it costs one
 * extra call to MinIO rather than a wrong answer. Content-addressed names mean it never
 * needs invalidating, so the TTL is long.
 */
const OBJECT_LOCATION_TTL_SECONDS = 7 * 24 * 60 * 60;

@Injectable()
export class QrStorageService implements OnModuleInit {
  private readonly logger = new Logger(QrStorageService.name);
  private readonly bucket = process.env.MINIO_BUCKET ?? 'shortly-qr';
  private readonly client: Client;

  /** Null until the bucket is confirmed. See {@link available}. */
  private ready = false;

  constructor(private readonly redis: RedisService) {
    const endpoint = process.env.MINIO_ENDPOINT ?? 'minio';

    this.client = new Client({
      endPoint: endpoint,
      port: Number(process.env.MINIO_PORT ?? 9000),
      useSSL: (process.env.MINIO_USE_SSL ?? 'false') === 'true',
      accessKey: process.env.MINIO_ROOT_USER ?? 'shortly',
      secretKey: process.env.MINIO_ROOT_PASSWORD ?? 'shortly_local_dev',
    });
  }

  /**
   * Creating the bucket at boot rather than on first write, so a misconfigured endpoint
   * surfaces in the startup logs instead of as a failed user request an hour later.
   *
   * Failure here is not fatal. QR generation is cheap enough to do on every request, so an
   * unreachable object store degrades to "no cache" rather than "no QR codes" — the same
   * fail-open posture as ADR 0005, for the same reason.
   */
  async onModuleInit(): Promise<void> {
    try {
      if (!(await this.client.bucketExists(this.bucket))) {
        await this.client.makeBucket(this.bucket);
        this.logger.log(`created bucket ${this.bucket}`);
      }
      this.ready = true;
      this.logger.log(`QR object storage ready (bucket ${this.bucket})`);
    } catch (error) {
      this.logger.warn(
        `object storage unavailable, QR codes will be rendered per request: ${describe(error)}`,
      );
    }
  }

  get available(): boolean {
    return this.ready;
  }

  async get(hash: string, objectName: string): Promise<Buffer | null> {
    if (!this.ready) return null;

    try {
      // The Redis entry is only a hint that the object exists. A miss still checks MinIO,
      // because an evicted key does not mean an evicted object.
      const cached = await this.redis.client.get(cacheKeys.qrObject(hash)).catch(() => null);

      const stream = await this.client.getObject(this.bucket, objectName);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);

      if (cached === null) void this.remember(hash, objectName);

      return Buffer.concat(chunks);
    } catch {
      // A missing object is the normal cold path, not an error worth logging per request.
      return null;
    }
  }

  async put(hash: string, objectName: string, body: Buffer, contentType: string): Promise<void> {
    if (!this.ready) return;

    try {
      await this.client.putObject(this.bucket, objectName, body, body.length, {
        'Content-Type': contentType,
        // Content-addressed: the name is the hash of everything that produced these bytes,
        // so an object is never overwritten with different content.
        'x-amz-meta-shortly-hash': hash,
      });
      await this.remember(hash, objectName);
    } catch (error) {
      // Failing to cache is not failing to serve. The caller already has the bytes.
      this.logger.warn(`failed to store QR object ${objectName}: ${describe(error)}`);
    }
  }

  private async remember(hash: string, objectName: string): Promise<void> {
    await this.redis.client
      .set(cacheKeys.qrObject(hash), objectName, 'EX', OBJECT_LOCATION_TTL_SECONDS)
      .catch(() => undefined);
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
