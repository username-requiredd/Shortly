import { Module } from '@nestjs/common';
import { CacheModule } from '../cache/cache.module';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { LinksController } from './links.controller';
import { LinksService } from './links.service';
import { ShortCodeAllocator } from './shortcode-allocator';

@Module({
  imports: [PrismaModule, RedisModule, CacheModule],
  controllers: [LinksController],
  providers: [LinksService, ShortCodeAllocator],
})
export class LinksModule {}
