import { Module } from '@nestjs/common';
import { AnalyticsModule } from './analytics/analytics.module';
import { ApiKeysModule } from './api-keys/api-keys.module';
import { EnvModule } from './config/env.module';
import { DomainsModule } from './domains/domains.module';
import { HealthModule } from './health/health.module';
import { LinksModule } from './links/links.module';
import { QrModule } from './qr/qr.module';

@Module({
  imports: [
    EnvModule,
    HealthModule,
    LinksModule,
    AnalyticsModule,
    ApiKeysModule,
    QrModule,
    DomainsModule,
  ],
})
export class AppModule {}
