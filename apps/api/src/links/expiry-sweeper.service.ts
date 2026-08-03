import { Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { LinkCacheWriter } from '@shortly/cache';
import { PrismaService } from '../prisma/prisma.service';

const SWEEP_INTERVAL_MS = 60 * 60 * 1_000;

/**
 * Flips `is_active` on links whose expiry has passed, and drops them from the cache.
 *
 * This is emphatically **not** how expiry is enforced. Enforcement is lazy, on read, from
 * the cached payload — a link that expires at noon stops redirecting at noon whether or
 * not this job has run. If the sweeper were the enforcement mechanism, an expired link
 * would keep working until the job next fired, which is exactly the bug that makes
 * "expiry" untrustworthy in systems that do it this way.
 *
 * What it is for is hygiene: the dashboard should show an expired link as inactive rather
 * than active-but-dead, and cache entries for links that can never resolve again should
 * not occupy memory until their TTL runs out.
 *
 * Runs on an interval rather than a cron library because that is one fewer dependency for
 * a job whose exact firing time does not matter. In Kubernetes this becomes a CronJob and
 * the in-process timer is disabled — an interval in a replicated deployment means every
 * replica sweeps, which is harmless here (the UPDATE is idempotent) but wasteful.
 */
@Injectable()
export class ExpirySweeperService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExpirySweeperService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: LinkCacheWriter,
  ) {}

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.sweep().catch((error: unknown) => {
        this.logger.error(
          `sweep failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, SWEEP_INTERVAL_MS);

    // Never hold the process open for a housekeeping timer.
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
    }
  }

  /** Exposed so it can be triggered directly in tests and from an admin path. */
  async sweep(): Promise<number> {
    const expired = await this.prisma.$queryRaw<{ short_code: string }[]>`
      UPDATE links
      SET is_active = false, updated_at = now()
      WHERE is_active = true
        AND deleted_at IS NULL
        AND expires_at IS NOT NULL
        AND expires_at <= now()
      RETURNING short_code
    `;

    for (const row of expired) {
      await this.cache.invalidate(row.short_code);
    }

    if (expired.length > 0) {
      this.logger.log(`swept ${expired.length} expired link(s)`);
    }

    return expired.length;
  }
}
