import { Inject, Injectable, Logger } from '@nestjs/common';
import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ENV } from '../config/env.module';
import type { Env } from '../config/env';
import { AcmeService } from './acme.service';
import { DomainsService } from './domains.service';

/** Twice a day. Renewal has a 30-day window, so the exact firing time is irrelevant. */
const SWEEP_INTERVAL_MS = 12 * 60 * 60 * 1_000;

/**
 * Renews certificates before they expire.
 *
 * The single most important property of this job is that **it is allowed to fail
 * repeatedly**. Certificates are renewed 30 days out against a 90-day lifetime, so a CA
 * outage, a rate limit, or a DNS change has four weeks of twice-daily retries to resolve
 * itself before anything a visitor can see breaks. A renewal job that renewed at T-1 day
 * would convert every transient CA problem into an outage.
 *
 * It follows that a failure here is logged and moved past, never thrown. One domain whose
 * DNS the customer has repointed must not stop every other domain from renewing — which is
 * exactly what a single `await` in a loop with no try/catch would do.
 *
 * Interval rather than a cron library, matching ExpirySweeperService: one fewer dependency
 * for a job whose firing time does not matter. In Kubernetes this becomes a CronJob and the
 * timer is disabled, because in a replicated deployment every replica would otherwise renew
 * the same certificate simultaneously — which, unlike the idempotent expiry sweep, would
 * burn CA rate limit N times over.
 */
@Injectable()
export class CertificateRenewalService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CertificateRenewalService.name);
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly domains: DomainsService,
    private readonly acme: AcmeService,
  ) {}

  onModuleInit(): void {
    if (!this.acme.configured) {
      this.logger.log('no ACME directory configured, certificate renewal is disabled');
      return;
    }

    this.timer = setInterval(() => {
      void this.sweep().catch((error: unknown) => {
        this.logger.error(
          `renewal sweep failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, SWEEP_INTERVAL_MS);

    this.timer.unref();
    this.logger.log(
      `certificate renewal armed, renewing ${this.env.CERT_RENEW_BEFORE_DAYS} days before expiry`,
    );
  }

  onModuleDestroy(): void {
    if (this.timer !== null) clearInterval(this.timer);
  }

  /** Exposed so it can be triggered directly in tests and from an admin path. */
  async sweep(now: Date = new Date()): Promise<{ attempted: number; renewed: number }> {
    const due = await this.domains.dueForRenewal(now);
    let renewed = 0;

    for (const domain of due) {
      try {
        const result = await this.domains.issue(domain.id);
        if (result.sslStatus === 'ACTIVE') {
          renewed += 1;
          this.logger.log(`renewed ${domain.hostname}`);
        } else {
          this.logger.warn(
            `renewal of ${domain.hostname} failed: ${result.lastError ?? 'unknown'}`,
          );
        }
      } catch (error) {
        // Swallowed on purpose, per the note above: one bad domain must not stop the rest.
        this.logger.error(
          `renewal of ${domain.hostname} threw: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    if (due.length > 0) {
      this.logger.log(`renewal sweep: ${renewed} of ${due.length} renewed`);
    }

    return { attempted: due.length, renewed };
  }
}
