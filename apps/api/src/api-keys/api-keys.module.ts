import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { OptionalApiKeyGuard } from '../common/api-key.guard';
import { ApiKeysController } from './api-keys.controller';
import { ApiKeysService } from './api-keys.service';

@Module({
  imports: [PrismaModule],
  controllers: [ApiKeysController],
  providers: [ApiKeysService, OptionalApiKeyGuard],
  // LinksModule applies both guards to link creation, so it needs the service the key
  // guard resolves through.
  exports: [ApiKeysService, OptionalApiKeyGuard],
})
export class ApiKeysModule {}
