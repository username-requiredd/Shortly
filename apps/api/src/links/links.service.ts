import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { hash as argon2Hash } from '@node-rs/argon2';
import { LinkCacheWriter } from '@shortly/cache';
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

/**
 * argon2id via the Rust binding: considerably faster than the node-gyp package and no
 * native build step on Windows. Defaults are the library's OWASP-aligned parameters.
 */
async function hashPassword(password: string): Promise<string> {
  return argon2Hash(password);
}

/**
 * An expiry in the past would create a link that is dead on arrival — almost always a
 * client bug (a timezone mistake, or seconds passed as milliseconds) rather than an
 * intention, and silently accepting it produces a link that never works with no
 * explanation.
 */
function assertFuture(value: Date | null): Date | null {
  if (value !== null && value.getTime() <= Date.now()) {
    throw new BadRequestException({ error: 'invalid_expiry', reason: 'must_be_in_the_future' });
  }
  return value;
}

@Injectable()
export class LinksService {
  private readonly baseUrl: string;
  private readonly blockedHosts: readonly string[];

  constructor(
    private readonly prisma: PrismaService,
    private readonly allocator: ShortCodeAllocator,
    private readonly cache: LinkCacheWriter,
    @Inject(ENV) env: Env,
  ) {
    this.baseUrl = env.PUBLIC_BASE_URL.replace(/\/+$/, '');
    // Shortening our own short links is a redirect loop, and a chain of them is a way
    // to launder a destination past anyone inspecting the first hop.
    this.blockedHosts = [new URL(env.PUBLIC_BASE_URL).hostname];
  }

  async create(input: CreateLinkInput): Promise<LinkResponse> {
    assertFuture(input.expiresAt ?? null);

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
    // `contains` compiles to LIKE '%term%', and a leading wildcard cannot use a btree
    // index — this is a sequential scan filtered by the keyset window. Acceptable at the
    // scale a single user's link list reaches, and deliberately not solved with a trigram
    // index or a tsvector column: that is an index to maintain on every write, bought for
    // a feature nobody has yet used on more than a few thousand rows. Phase 7's §17 work
    // is where it gets measured and, if the number justifies it, indexed.
    const search = query.search?.trim();

    const links = await this.prisma.link.findMany({
      where: {
        deletedAt: null,
        ...(query.cursor === undefined ? {} : { id: { lt: query.cursor } }),
        ...(query.tag === undefined ? {} : { tags: { has: query.tag } }),
        ...(search === undefined || search === ''
          ? {}
          : {
              OR: [
                // Case-sensitive by necessity, not choice: short_code is citext-free on
                // purpose (ADR 0001) because folding case would halve the keyspace.
                { shortCode: { contains: search } },
                { title: { contains: search, mode: 'insensitive' as const } },
                { longUrl: { contains: search, mode: 'insensitive' as const } },
              ],
            }),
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
    if (input.expiresAt !== undefined) data.expiresAt = assertFuture(input.expiresAt);
    if (input.maxClicks !== undefined) data.maxClicks = input.maxClicks;
    if (input.password !== undefined) {
      data.passwordHash = input.password === null ? null : await hashPassword(input.password);
    }

    const updated = await this.prisma.link.update({ where: { id }, data });

    // Every redirect instance is holding its own copy of this link. Deleting the shared
    // L2 entry is not enough on its own — the pub/sub broadcast inside invalidate() is
    // what makes the change visible fleet-wide rather than in this process only.
    await this.cache.invalidate(updated.shortCode);

    return this.toResponse(updated);
  }

  /**
   * Soft delete. A short code is never released back into circulation: someone has that
   * URL in an email from two years ago, and resolving it to a stranger's destination is
   * the worst failure this system could have.
   */
  async remove(id: string): Promise<void> {
    await this.findOne(id);

    const deleted = await this.prisma.link.update({
      where: { id },
      data: { deletedAt: new Date(), isActive: false },
    });

    await this.cache.invalidate(deleted.shortCode);
  }

  private async insert(shortCode: string, longUrl: string, input: CreateLinkInput): Promise<Link> {
    const link = await this.prisma.link.create({
      data: {
        shortCode,
        longUrl,
        title: input.title ?? null,
        tags: input.tags ?? [],
        expiresAt: input.expiresAt ?? null,
        maxClicks: input.maxClicks ?? null,
        passwordHash: input.password === undefined ? null : await hashPassword(input.password),
      },
    });

    // Record the code in the Bloom filter so the redirect path can reject codes that
    // were never issued without touching Postgres. Best-effort by design: a missed add
    // costs one database query later, never a wrong answer, because the filter is only
    // ever trusted for its negative.
    await this.cache.remember(link.shortCode);

    return link;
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
      expiresAt: link.expiresAt === null ? null : link.expiresAt.toISOString(),
      maxClicks: link.maxClicks,
      hasPassword: link.passwordHash !== null,
      createdAt: link.createdAt.toISOString(),
      updatedAt: link.updatedAt.toISOString(),
    };
  }
}
