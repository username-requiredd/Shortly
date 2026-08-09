import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { OptionalApiKeyGuard } from '../common/api-key.guard';
import { CreateRateLimitGuard } from '../common/rate-limit.guard';
import { ZodValidationPipe } from '../common/zod-validation.pipe';
import type {
  CreateLinkInput,
  LinkListResponse,
  LinkResponse,
  ListLinksQuery,
  UpdateLinkInput,
} from './links.dto';
import { createLinkSchema, listLinksSchema, updateLinkSchema } from './links.dto';
import { LinksService } from './links.service';

@Controller('links')
export class LinksController {
  constructor(private readonly links: LinksService) {}

  @Post()
  // Order matters: the key guard populates request.apiKey, and the rate-limit guard reads
  // it to choose a tier. Reversed, every caller would be limited as anonymous.
  @UseGuards(OptionalApiKeyGuard, CreateRateLimitGuard)
  async create(
    @Body(new ZodValidationPipe(createLinkSchema)) body: CreateLinkInput,
  ): Promise<LinkResponse> {
    return this.links.create(body);
  }

  @Get()
  async list(
    @Query(new ZodValidationPipe(listLinksSchema)) query: ListLinksQuery,
  ): Promise<LinkListResponse> {
    return this.links.list(query);
  }

  @Get(':id')
  async findOne(@Param('id', new ParseUUIDPipe()) id: string): Promise<LinkResponse> {
    return this.links.findOne(id);
  }

  @Patch(':id')
  async update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(updateLinkSchema)) body: UpdateLinkInput,
  ): Promise<LinkResponse> {
    return this.links.update(id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    return this.links.remove(id);
  }
}
