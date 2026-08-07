import { Module } from '@nestjs/common';
import { AnalyticsModule } from './analytics/analytics.module';
import { EnvModule } from './config/env.module';
import { HealthModule } from './health/health.module';
import { LinksModule } from './links/links.module';

@Module({
  imports: [EnvModule, HealthModule, LinksModule, AnalyticsModule],
})
export class AppModule {}
