import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { AnalyticsController, WorkspaceController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';

@Module({
  imports: [PrismaModule, RedisModule],
  controllers: [AnalyticsController, WorkspaceController],
  providers: [AnalyticsService],
})
export class AnalyticsModule {}
