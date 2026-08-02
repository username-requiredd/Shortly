import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { validateCustomAlias, validateLongUrl } from '@shortly/core';
import { Prisma } from '@shortly/db';
import type { Link } from '@shortly/db';
import type { Env } from '../config/env';
import { ENV } from '../config/env.module';
import { PrismaService } from '../prisma/prisma.service';
import type {
  CreateLinkInput,
  LinkListResponse,
  LinkResponse,
  ListLinksQuery,
  UpdateLinkInput,
} from './links.dto';
import { ShortCodeAllocator } from './shortcode-allocator';

/**
 * Generated codes come from a counter, so a collision means the Redis counter was reset
 * or a custom alias happened to occupy the same string. Both are rare enough that three
 * attempts is generous; the unique index is the actual guarantee, this is just the
 * recovery.
 */
const MAX_INSERT_ATTEMPTS = 3;

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

@Injectable()
export class LinksService {
  private readonly baseUrl: string;
  private readonly blockedHosts: readonly string[];

  constructor(
    private readonly prisma: PrismaService,
    private readonly allocator: ShortCodeAllocator,
    @Inject(ENV) env: Env,
  ) {
    this.baseUrl = env.PUBLIC_BASE_URL.replace(/\/+$/, '');
    // Shortening our own short links is a redirect loop, and a chain of them is a way
    // to launder a destination past anyone inspecting the first hop.
    this.blockedHosts = [new URL(env.PUBLIC_BASE_URL).hostname];
  }

  async create(input: CreateLinkInput): Promise<LinkResponse> {
    const url = validateLongUrl(input.longUrl, { blockedHosts: this.blockedHosts });

    if (!url.ok) {
      throw new BadRequestException({
        error: 'invalid_url',
        reason: url.reason,
        ...(url.detail === undefined ? {} : { detail: url.detail }),
      });
    }

    if (input.customAlias !== undefined) {
      const alias = validateCustomAlias(input.customAlias);

      if (!alias.ok) {
        throw new BadRequestException({ error: 'invalid_alias', reason: alias.reason });
      }

      try {
        return this.toResponse(await this.insert(input.customAlias, url.normalised, input));
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new ConflictException({ error: 'alias_taken', alias: input.customAlias });
        }
        throw error;
      }
    }

    for (let attempt = 1; attempt <= MAX_INSERT_ATTEMPTS; attempt += 1) {
      const shortCode = await this.allocator.mint();

      try {
        return this.toResponse(await this.insert(shortCode, url.normalised, input));
      } catch (error) {
        if (isUniqueViolation(error) && attempt < MAX_INSERT_ATTEMPTS) {
          continue;
        }
        throw error;
      }
    }

    throw new InternalServerErrorException({
      error: 'short_code_collision',
      attempts: MAX_INSERT_ATTEMPTS,
    });
  }

  async findOne(id: string): Promise<LinkResponse> {
    const link = await this.prisma.link.findFirst({ where: { id, deletedAt: null } });

    if (link === null) {
      throw new NotFoundException({ error: 'link_not_found', id });
    }

    return this.toResponse(link);
  }

  async list(query: ListLinksQuery): Promise<LinkListResponse> {
    // Keyset, not OFFSET. Page 5,000 costs the same as page 1 because the index seeks
    // straight to the cursor instead of counting past everything before it. Phase 7
    // measures the difference.
    const links = await this.prisma.link.findMany({
      where: {
        deletedAt: null,
        ...(query.cursor === undefined ? {} : { id: { lt: query.cursor } }),
      },
      orderBy: { id: 'desc' },
      take: query.limit + 1,
    });

    const hasMore = links.length > query.limit;
    const page = hasMore ? links.slice(0, query.limit) : links;

    return {
      data: page.map((link) => this.toResponse(link)),
      nextCursor: hasMore ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  async update(id: string, input: UpdateLinkInput): Promise<LinkResponse> {
    await this.findOne(id);

    const data: Prisma.LinkUpdateInput = {};

    if (input.longUrl !== undefined) {
      const url = validateLongUrl(input.longUrl, { blockedHosts: this.blockedHosts });

      if (!url.ok) {
        throw new BadRequestException({
          error: 'invalid_url',
          reason: url.reason,
          ...(url.detail === undefined ? {} : { detail: url.detail }),
        });
      }

      data.longUrl = url.normalised;
    }

    if (input.title !== undefined) data.title = input.title;
    if (input.tags !== undefined) data.tags = input.tags;
    if (input.isActive !== undefined) data.isActive = input.isActive;

    return this.toResponse(await this.prisma.link.update({ where: { id }, data }));
  }

  /**
   * Soft delete. A short code is never released back into circulation: someone has that
   * URL in an email from two years ago, and resolving it to a stranger's destination is
   * the worst failure this system could have.
   */
  async remove(id: string): Promise<void> {
    await this.findOne(id);

    await this.prisma.link.update({
      where: { id },
      data: { deletedAt: new Date(), isActive: false },
    });
  }

  private async insert(shortCode: string, longUrl: string, input: CreateLinkInput): Promise<Link> {
    return this.prisma.link.create({
      data: {
        shortCode,
        longUrl,
        title: input.title ?? null,
        tags: input.tags ?? [],
      },
    });
  }

  private toResponse(link: Link): LinkResponse {
    return {
      id: link.id,
      shortCode: link.shortCode,
      shortUrl: `${this.baseUrl}/${link.shortCode}`,
      longUrl: link.longUrl,
      title: link.title,
      tags: link.tags,
      isActive: link.isActive,
      clickCount: link.clickCount,
      createdAt: link.createdAt.toISOString(),
      updatedAt: link.updatedAt.toISOString(),
    };
  }
}
