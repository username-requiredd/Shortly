import { Logger, Module } from '@nestjs/common';
import { LinkCacheWriter, RateLimiter } from '@shortly/cache';
import { RedisModule } from '../redis/redis.module';
import { RedisService } from '../redis/redis.service';

/**
 * The control plane only ever writes to the cache — it records new codes in the Bloom
 * filter and invalidates changed links. It never reads, because nothing here is on a
 * latency-sensitive path.
 */
@Module({
  imports: [RedisModule],
  providers: [
    {
      provide: LinkCacheWriter,
      inject: [RedisService],
      useFactory: (redis: RedisService): LinkCacheWriter => {
        const logger = new Logger(LinkCacheWriter.name);
        return new LinkCacheWriter({
          redis: redis.client,
          onError: (message) => logger.warn(message),
        });
      },
    },
    {
      provide: RateLimiter,
      inject: [RedisService],
      useFactory: (redis: RedisService): RateLimiter => {
        const logger = new Logger(RateLimiter.name);
        return new RateLimiter({
          redis: redis.client,
          // Token bucket over sliding window; the comparison is in
          // docs/adr/0006-token-bucket-over-sliding-window.md.
          algorithm: 'token-bucket',
          onError: (message) => logger.warn(message),
        });
      },
    },
  ],
  exports: [LinkCacheWriter, RateLimiter],
})
export class CacheModule {}
