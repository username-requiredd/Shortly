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
import { displayApiKey } from '@shortly/core';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import type { CreateApiKeyInput } from './api-keys.dto';
import { createApiKeySchema } from './api-keys.dto';
import { ApiKeysService } from './api-keys.service';

/**
 * Managing keys is itself unauthenticated, and that is a real gap rather than an oversight.
 *
 * There is no login to protect it with — D11 defers sessions to ADR 0009, and D9 makes the
 * whole deployment single-user. Anyone who can reach this port can mint a key, which means
 * this port must not be exposed. Documented in the README rather than papered over with a
 * shared secret that would look like security without being any.
 */
@Controller('api-keys')
export class ApiKeysController {
  constructor(private readonly apiKeys: ApiKeysService) {}

  @Post()
  async create(@Body(new ZodValidationPipe(createApiKeySchema)) body: CreateApiKeyInput) {
    const created = await this.apiKeys.create(body);

    return {
      ...created,
      // Said in the payload because the UI is not the only client, and a caller who does
      // not persist this value has no way back to it.
      warning: 'Store this key now. It is not recoverable.',
    };
  }

  @Get()
  async list() {
    const keys = await this.apiKeys.list();

    return {
      data: keys.map((key) => ({
        ...key,
        display: displayApiKey(key.prefix),
        active: key.revokedAt === null,
      })),
    };
  }

  @Delete(':id')
  @HttpCode(200)
  async revoke(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.apiKeys.revoke(id);
  }
}
