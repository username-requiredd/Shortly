import { Module } from '@nestjs/common';
import { CacheModule } from '../cache/cache.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { CreateRateLimitGuard } from '../common/rate-limit.guard';
import { ExpirySweeperService } from './expiry-sweeper.service';
import { LinksController } from './links.controller';
import { LinksService } from './links.service';
import { ShortCodeAllocator } from './shortcode-allocator';

@Module({
  imports: [PrismaModule, RedisModule, CacheModule],
  controllers: [LinksController],
  providers: [LinksService, ShortCodeAllocator, ExpirySweeperService, CreateRateLimitGuard],
})
export class LinksModule {}
