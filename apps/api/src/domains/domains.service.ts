import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { ENV } from '../config/env.module';
import type { Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { AcmeNotConfiguredError, AcmeService } from './acme.service';
import { DnsVerifierService } from './dns-verifier.service';
import type { CreateDomainInput } from './domains.dto';

export interface DomainView {
  id: string;
  hostname: string;
  verified: boolean;
  verifiedAt: Date | null;
  sslStatus: string;
  certNotAfter: Date | null;
  lastError: string | null;
  createdAt: Date;
  dns: { name: string; type: 'TXT'; value: string };
}

@Injectable()
export class DomainsService {
  private readonly logger = new Logger(DomainsService.name);

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
    private readonly dns: DnsVerifierService,
    private readonly acme: AcmeService,
  ) {}

  /** Same placeholder owner as api-keys, for the same D9 reason. */
  private async localUserId(): Promise<string> {
    const email = process.env.LOCAL_USER_EMAIL ?? 'local@shortly.dev';

    const user = await this.prisma.user.upsert({
      where: { email },
      update: {},
      create: { email, passwordHash: 'no-login-configured' },
      select: { id: true },
    });

    return user.id;
  }

  async create(input: CreateDomainInput): Promise<DomainView> {
    const userId = await this.localUserId();

    // 32 bytes of base64url. The token is the whole proof of ownership, so it has to be
    // unguessable — a short or sequential value would let someone claim a domain by
    // publishing a token they predicted.
    const dnsTxtToken = randomBytes(32).toString('base64url');

    try {
      const created = await this.prisma.domain.create({
        data: { userId, hostname: input.hostname, dnsTxtToken },
      });

      return this.toView(created);
    } catch (error) {
      // 23505 on the citext unique index. Reported as a conflict rather than leaking
      // whether the existing row belongs to someone else.
      if ((error as { code?: string }).code === 'P2002') {
        throw new ConflictException({ error: 'domain_exists', hostname: input.hostname });
      }
      throw error;
    }
  }

  async list(): Promise<DomainView[]> {
    const rows = await this.prisma.domain.findMany({ orderBy: { createdAt: 'desc' } });
    return rows.map((row) => this.toView(row));
  }

  async get(id: string): Promise<DomainView> {
    const row = await this.prisma.domain.findUnique({ where: { id } });
    if (row === null) throw new NotFoundException({ error: 'domain_not_found', id });
    return this.toView(row);
  }

  /**
   * Checks the ownership TXT record and records the result.
   *
   * Re-checkable at any time and idempotent. It is deliberately not automatic on create:
   * the record cannot exist until the caller has been told what to publish, so an
   * auto-check would always fail once and teach people to ignore the first failure.
   */
  async verify(id: string): Promise<DomainView & { detail?: string }> {
    const row = await this.prisma.domain.findUnique({ where: { id } });
    if (row === null) throw new NotFoundException({ error: 'domain_not_found', id });

    const result = await this.dns.verify(row.hostname, row.dnsTxtToken);

    if (!result.ok) {
      this.logger.warn(`ownership check failed for ${row.hostname}: ${result.detail}`);
      return { ...this.toView(row), detail: result.detail };
    }

    const updated = await this.prisma.domain.update({
      where: { id },
      data: { verifiedAt: row.verifiedAt ?? new Date() },
    });

    return this.toView(updated);
  }

  /**
   * Obtains a certificate. Requires the domain to be verified first, and that ordering is
   * the security property, not a workflow nicety — see DnsVerifierService.
   */
  async issue(id: string): Promise<DomainView> {
    const row = await this.prisma.domain.findUnique({ where: { id } });
    if (row === null) throw new NotFoundException({ error: 'domain_not_found', id });

    if (row.verifiedAt === null) {
      throw new BadRequestException({
        error: 'domain_not_verified',
        detail: 'publish the TXT record and call verify before requesting a certificate',
      });
    }

    if (!this.acme.configured) {
      throw new BadRequestException({
        error: 'acme_not_configured',
        detail: 'ACME_DIRECTORY_URL and CERT_ENCRYPTION_KEY must both be set',
      });
    }

    try {
      const issued = await this.acme.issue(row.hostname);

      const updated = await this.prisma.domain.update({
        where: { id },
        data: {
          certPem: issued.certPem,
          certKeySealed: this.acme.sealKey(issued.keyPem),
          certIssuedAt: new Date(),
          certNotAfter: issued.notAfter,
          sslStatus: 'ACTIVE',
          lastError: null,
          lastAttemptAt: new Date(),
        },
      });

      this.logger.log(
        `issued certificate for ${row.hostname}, expires ${issued.notAfter.toISOString()}`,
      );
      return this.toView(updated);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);

      // The failure is recorded on the row rather than only logged, because "why is my
      // domain not working" is a question the dashboard has to be able to answer without
      // anyone reading container logs.
      const updated = await this.prisma.domain.update({
        where: { id },
        data: {
          sslStatus: 'FAILED',
          lastError: detail.slice(0, 500),
          lastAttemptAt: new Date(),
        },
      });

      this.logger.error(`issuance failed for ${row.hostname}: ${detail}`);

      if (error instanceof AcmeNotConfiguredError) {
        throw new BadRequestException({ error: 'acme_not_configured', detail });
      }

      return this.toView(updated);
    }
  }

  /**
   * Deleting a domain nulls `domain_id` on its links rather than deleting them (the FK is
   * ON DELETE SET NULL), so the links survive on the default host. Losing a domain must not
   * silently destroy every short link that used it.
   */
  async remove(id: string): Promise<{ id: string; hostname: string }> {
    const row = await this.prisma.domain.findUnique({ where: { id } });
    if (row === null) throw new NotFoundException({ error: 'domain_not_found', id });

    await this.prisma.domain.delete({ where: { id } });
    return { id: row.id, hostname: row.hostname };
  }

  private toView(row: {
    id: string;
    hostname: string;
    verifiedAt: Date | null;
    sslStatus: string;
    certNotAfter: Date | null;
    lastError: string | null;
    createdAt: Date;
    dnsTxtToken: string;
  }): DomainView {
    return {
      id: row.id,
      hostname: row.hostname,
      verified: row.verifiedAt !== null,
      verifiedAt: row.verifiedAt,
      sslStatus: row.sslStatus,
      certNotAfter: row.certNotAfter,
      lastError: row.lastError,
      createdAt: row.createdAt,
      // Echoed on every response so the dashboard can show the exact record to publish
      // without a second round trip, and so re-reading a domain after a failed check tells
      // you what you were supposed to have added.
      dns: { name: this.dns.recordName(row.hostname), type: 'TXT', value: row.dnsTxtToken },
    };
  }

  /** Certificates inside the renewal window. Used by the sweeper and exposed for tests. */
  async dueForRenewal(now: Date = new Date()): Promise<{ id: string; hostname: string }[]> {
    const cutoff = new Date(now.getTime() + this.env.CERT_RENEW_BEFORE_DAYS * 86_400_000);

    return this.prisma.domain.findMany({
      where: { certNotAfter: { not: null, lte: cutoff }, verifiedAt: { not: null } },
      select: { id: true, hostname: true },
      orderBy: { certNotAfter: 'asc' },
    });
  }
}
