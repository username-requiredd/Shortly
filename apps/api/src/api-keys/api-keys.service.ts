import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { generateApiKey, hashApiKey } from '@shortly/core';
import { PrismaService } from '../prisma/prisma.service';
import type { CreateApiKeyInput } from './api-keys.dto';

/**
 * How stale `last_used_at` is allowed to get before a request pays to update it.
 *
 * Writing it on every authenticated request would turn a read-only auth check into a write
 * on the hot path, and it is a field nobody reads to the minute. One update per key per
 * minute is enough to answer "is this key still in use" and costs nothing at any realistic
 * request rate.
 */
const LAST_USED_STALE_MS = 60_000;

export interface ResolvedApiKey {
  id: string;
  userId: string;
  tier: 'FREE' | 'PRO';
}

@Injectable()
export class ApiKeysService {
  private readonly logger = new Logger(ApiKeysService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * The owner of everything, because D9 says single-user.
   *
   * Created on demand rather than by a migration or a seed step: `api_keys.user_id` is a
   * non-nullable foreign key, so a key cannot exist without a user, and requiring the
   * operator to run a seed before they can mint a key is a papercut with no upside on a
   * single-tenant deployment. When real authentication lands (D11/ADR 0009) this is the
   * function that gets deleted, and the caller's identity comes from the session instead.
   */
  private async localUserId(): Promise<string> {
    const email = process.env.LOCAL_USER_EMAIL ?? 'local@shortly.dev';

    const user = await this.prisma.user.upsert({
      where: { email },
      update: {},
      // There is no login, so nothing ever verifies this. It is a non-null placeholder in
      // a required column, and it is deliberately not a hash of anything guessable.
      create: { email, passwordHash: 'no-login-configured' },
      select: { id: true },
    });

    return user.id;
  }

  async create(input: CreateApiKeyInput): Promise<{
    id: string;
    name: string;
    prefix: string;
    tier: string;
    createdAt: Date;
    key: string;
  }> {
    const userId = await this.localUserId();
    const generated = generateApiKey();

    const record = await this.prisma.apiKey.create({
      data: {
        userId,
        name: input.name,
        prefix: generated.prefix,
        keyHash: generated.hash,
        rateLimitTier: input.tier,
      },
      select: { id: true, name: true, prefix: true, rateLimitTier: true, createdAt: true },
    });

    return {
      id: record.id,
      name: record.name,
      prefix: record.prefix,
      tier: record.rateLimitTier,
      createdAt: record.createdAt,
      // The only time this value exists outside the caller's process. It is not stored and
      // cannot be recovered — losing it means minting a new key.
      key: generated.raw,
    };
  }

  async list(): Promise<
    {
      id: string;
      name: string;
      prefix: string;
      tier: string;
      lastUsedAt: Date | null;
      revokedAt: Date | null;
      createdAt: Date;
    }[]
  > {
    const rows = await this.prisma.apiKey.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        prefix: true,
        rateLimitTier: true,
        lastUsedAt: true,
        revokedAt: true,
        createdAt: true,
      },
    });

    // keyHash is not in the select list, and that is not an oversight to tidy up later.
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      tier: row.rateLimitTier,
      lastUsedAt: row.lastUsedAt,
      revokedAt: row.revokedAt,
      createdAt: row.createdAt,
    }));
  }

  /**
   * Revoke, not delete. A deleted key loses the audit trail of what was issued and when,
   * and `revoked_at` is what makes "this key stopped working on Tuesday" answerable.
   */
  async revoke(id: string): Promise<{ id: string; revokedAt: Date }> {
    const existing = await this.prisma.apiKey.findUnique({ where: { id }, select: { id: true } });

    if (existing === null) {
      throw new NotFoundException({ error: 'api_key_not_found', id });
    }

    const updated = await this.prisma.apiKey.update({
      where: { id },
      data: { revokedAt: new Date() },
      select: { id: true, revokedAt: true },
    });

    return { id: updated.id, revokedAt: updated.revokedAt as Date };
  }

  /**
   * Presented key -> the record it authenticates, or null.
   *
   * The lookup is by hash, which is both the fast path and the safe one: it is a unique
   * index probe on a value the caller cannot steer toward a partial match, so there is no
   * string comparison whose timing could leak how much of a guess was correct.
   */
  async resolve(raw: string): Promise<ResolvedApiKey | null> {
    const record = await this.prisma.apiKey.findUnique({
      where: { keyHash: hashApiKey(raw) },
      select: { id: true, userId: true, rateLimitTier: true, revokedAt: true, lastUsedAt: true },
    });

    if (record === null || record.revokedAt !== null) return null;

    const stale =
      record.lastUsedAt === null || Date.now() - record.lastUsedAt.getTime() > LAST_USED_STALE_MS;

    if (stale) {
      // Deliberately not awaited. Recording that a key was used must not add latency to
      // the request that used it, and if the write fails the only casualty is a slightly
      // stale timestamp.
      this.prisma.apiKey
        .update({ where: { id: record.id }, data: { lastUsedAt: new Date() } })
        .catch((error: unknown) => {
          this.logger.warn(
            `failed to record api key usage: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }

    return {
      id: record.id,
      userId: record.userId,
      tier: record.rateLimitTier === 'PRO' ? 'PRO' : 'FREE',
    };
  }
}
