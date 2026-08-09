import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { QrController } from './qr.controller';
import { QrService } from './qr.service';
import { QrStorageService } from './qr-storage.service';

@Module({
  imports: [PrismaModule, RedisModule],
  controllers: [QrController],
  providers: [QrService, QrStorageService],
})
export class QrModule {}
