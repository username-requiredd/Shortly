import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import type { CreateDomainInput } from './domains.dto';
import { createDomainSchema } from './domains.dto';
import { DomainsService } from './domains.service';

/**
 * Custom domains, in the order they are meant to be used:
 *
 *   POST   /domains          register, and receive the TXT record to publish
 *   POST   /domains/:id/verify   check the TXT record
 *   POST   /domains/:id/certificate  obtain a certificate over ACME
 *
 * Unauthenticated, like every other control-plane route here, and for the same reason
 * recorded on ApiKeysController: there is no login to protect it with (D9/D11) and this
 * port must not be exposed. That matters more here than elsewhere — this endpoint causes a
 * certificate authority to be contacted, and CA rate limits are per registrable domain and
 * measured in weeks.
 */
@Controller('domains')
export class DomainsController {
  constructor(private readonly domains: DomainsService) {}

  @Post()
  async create(@Body(new ZodValidationPipe(createDomainSchema)) body: CreateDomainInput) {
    const domain = await this.domains.create(body);

    return {
      ...domain,
      next: `Publish the TXT record above, then POST /domains/${domain.id}/verify`,
    };
  }

  @Get()
  async list() {
    return { data: await this.domains.list() };
  }

  @Get(':id')
  async get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.domains.get(id);
  }

  @Post(':id/verify')
  @HttpCode(200)
  async verify(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.domains.verify(id);
  }

  /**
   * Issuance is a POST because it is emphatically not idempotent: each call consumes CA
   * rate limit and mints a new key pair. It returns 200 with `sslStatus: FAILED` and a
   * `lastError` rather than a 5xx when the CA refuses, because a CA refusal is an expected
   * outcome the caller has to be able to read and act on, not a server fault.
   */
  @Post(':id/certificate')
  @HttpCode(200)
  async issue(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.domains.issue(id);
  }

  @Delete(':id')
  @HttpCode(200)
  async remove(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.domains.remove(id);
  }
}
