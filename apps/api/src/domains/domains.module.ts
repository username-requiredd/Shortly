import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { RedisModule } from '../redis/redis.module';
import { AcmeService } from './acme.service';
import { CertificateRenewalService } from './certificate-renewal.service';
import { DnsVerifierService } from './dns-verifier.service';
import { DomainsController } from './domains.controller';
import { DomainsService } from './domains.service';

@Module({
  // Redis is here for one thing: publishing HTTP-01 key authorizations for the redirect
  // service to serve. The CA connects to the hostname, which resolves to the redirect
  // service and not to this one, so the challenge response has to cross a process boundary.
  imports: [PrismaModule, RedisModule],
  controllers: [DomainsController],
  providers: [DomainsService, DnsVerifierService, AcmeService, CertificateRenewalService],
  exports: [DomainsService],
})
export class DomainsModule {}
