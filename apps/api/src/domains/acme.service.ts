import { Inject, Injectable, Logger } from '@nestjs/common';
import * as acme from 'acme-client';
import { X509Certificate } from 'node:crypto';
import { openSecret, parseEncryptionKey, sealSecret } from '@shortly/core';
import { ENV } from '../config/env.module';
import type { Env } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

/**
 * How long a published HTTP-01 key authorization stays readable by the redirect service.
 *
 * The CA fetches it within seconds of being told to validate. Ten minutes is slack for a
 * slow or retrying CA, and short enough that an abandoned order does not leave a live
 * challenge response lying around indefinitely.
 */
const CHALLENGE_TTL_SECONDS = 600;

/** Redis key the redirect service reads to answer `/.well-known/acme-challenge/:token`. */
export function challengeKey(token: string): string {
  return `acme:http-01:${token}`;
}

export class AcmeNotConfiguredError extends Error {
  constructor() {
    super('ACME_DIRECTORY_URL is not set, so no certificate authority is configured');
  }
}

export interface IssuedCertificate {
  certPem: string;
  keyPem: string;
  notAfter: Date;
}

/**
 * Obtains certificates over ACME, using HTTP-01.
 *
 * ## Why HTTP-01 and not DNS-01
 *
 * DNS-01 is the more capable challenge — it is the only one that can issue wildcards, and
 * it does not require the name to already point at us. It also requires write access to the
 * customer's DNS zone, which means either holding their registrar credentials or asking
 * them to run an API integration. For a custom domain on a link shortener the customer has
 * already pointed the name at us, because that is the entire point; HTTP-01 then proves
 * control using traffic that is already arriving. Wildcards are refused explicitly at
 * validation (see domains.dto.ts) rather than failing obscurely here.
 *
 * ## The two-party split
 *
 * This service creates the order and computes the key authorization, but it cannot answer
 * the challenge: the CA connects to the *hostname*, which resolves to the redirect service,
 * not to the API. So the key authorization is published to Redis and
 * `apps/redirect/src/server.ts` serves it. That is the same shape as every other piece of
 * cross-service state here — the control plane writes, the hot path reads.
 */
@Injectable()
export class AcmeService {
  private readonly logger = new Logger(AcmeService.name);
  private readonly encryptionKey: Buffer | null;

  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {
    this.encryptionKey =
      env.CERT_ENCRYPTION_KEY === undefined ? null : parseEncryptionKey(env.CERT_ENCRYPTION_KEY);
  }

  get configured(): boolean {
    return this.env.ACME_DIRECTORY_URL !== undefined && this.encryptionKey !== null;
  }

  /** Sealed with the same key the redirect service opens with. */
  sealKey(pem: string): string {
    if (this.encryptionKey === null) throw new AcmeNotConfiguredError();
    return sealSecret(pem, this.encryptionKey);
  }

  /**
   * The ACME account, created once per directory URL and then reused.
   *
   * Reusing it matters for more than tidiness: a CA rate-limits new account registrations,
   * and an account key is what can later revoke the certificates issued under it. Losing it
   * means losing the ability to revoke.
   */
  private async accountKey(directoryUrl: string): Promise<{ keyPem: string; url: string | null }> {
    const existing = await this.prisma.acmeAccount.findUnique({ where: { directoryUrl } });

    if (existing !== null) {
      return {
        keyPem: openSecret(existing.accountKeySealed, this.encryptionKey as Buffer),
        url: existing.accountUrl,
      };
    }

    const created = (await acme.crypto.createPrivateKey()).toString();

    await this.prisma.acmeAccount.create({
      data: { directoryUrl, accountKeySealed: this.sealKey(created) },
    });

    this.logger.log(`created a new ACME account key for ${directoryUrl}`);
    return { keyPem: created, url: null };
  }

  /**
   * Issues, and retries once if the CA has forgotten our account.
   *
   * A stored `accountUrl` can stop being valid without anything here changing: a CA can
   * deactivate an account, and Pebble — which keeps accounts in memory — forgets every
   * account it has ever seen when it restarts. Reusing the stale URL then fails with
   * `Account ... not found` on *every* subsequent issuance, permanently, with no path back.
   *
   * The recovery drops the URL and re-registers with the **same key**, which is the
   * important detail: the account key is what can revoke previously issued certificates, so
   * throwing it away to recover from this would be a much worse trade. A CA that still
   * knows the key hands back the existing account; one that does not creates a new one.
   *
   * Found by running the e2e twice with a Pebble restart in between, which is the only way
   * this shows up at all.
   */
  async issue(hostname: string): Promise<IssuedCertificate> {
    try {
      return await this.attemptIssue(hostname);
    } catch (error) {
      if (!isUnknownAccountError(error)) throw error;

      const directoryUrl = this.env.ACME_DIRECTORY_URL as string;
      this.logger.warn(
        `the CA does not recognise our account for ${directoryUrl}; re-registering the same key`,
      );

      await this.prisma.acmeAccount.update({
        where: { directoryUrl },
        data: { accountUrl: null },
      });

      return this.attemptIssue(hostname);
    }
  }

  private async attemptIssue(hostname: string): Promise<IssuedCertificate> {
    const directoryUrl = this.env.ACME_DIRECTORY_URL;
    if (directoryUrl === undefined || this.encryptionKey === null) {
      throw new AcmeNotConfiguredError();
    }

    const account = await this.accountKey(directoryUrl);

    const client = new acme.Client({
      directoryUrl,
      accountKey: account.keyPem,
      ...(account.url === null ? {} : { accountUrl: account.url }),
    });

    // A fresh key per issuance rather than reusing the previous one. Key reuse on renewal
    // means a key compromised once stays compromised across every renewal, and rotating
    // costs nothing here.
    const [keyBuffer, csr] = await acme.crypto.createCsr({
      commonName: hostname,
      altNames: [hostname],
    });

    const published: string[] = [];

    const certPem = await client.auto({
      csr,
      termsOfServiceAgreed: true,
      ...(this.env.ACME_CONTACT_EMAIL === undefined ? {} : { email: this.env.ACME_CONTACT_EMAIL }),
      // http-01 only. Offering dns-01 as a fallback would be a lie: nothing here can write
      // to the customer's zone, so the order would stall rather than fail cleanly.
      challengePriority: ['http-01'],
      /**
       * Skip acme-client's own pre-flight fetch of the challenge URL.
       *
       * By default it resolves the customer's hostname and fetches the challenge itself
       * before asking the CA to validate, as an early-failure convenience. That check asks
       * the wrong question: it tests whether *this* process can reach the hostname, and
       * this process is in a completely different network position from the CA. An API
       * server behind a firewall, or one whose NAT will not hairpin its own public name,
       * fails the pre-check and is then refused an issuance that would have succeeded.
       *
       * It bit immediately here. The API container resolves through Docker's embedded DNS,
       * which knows nothing of the test domain, so the pre-check hung until the request
       * timed out — while the CA, pointed at pebble-challtestsrv, could resolve it fine.
       * Pebble never even received the request to validate.
       *
       * The CA's validation is the authoritative one and it is not skipped. What is lost is
       * a faster error message, and `lastError` on the domain row carries the CA's own
       * reason instead.
       */
      skipChallengeVerification: true,
      challengeCreateFn: async (_authz, challenge, keyAuthorization) => {
        if (challenge.type !== 'http-01') {
          throw new Error(`unsupported challenge type ${challenge.type}`);
        }

        await this.redis.client.set(
          challengeKey(challenge.token),
          keyAuthorization,
          'EX',
          CHALLENGE_TTL_SECONDS,
        );
        published.push(challenge.token);
        this.logger.log(`published http-01 challenge for ${hostname}`);
      },
      challengeRemoveFn: async (_authz, challenge) => {
        await this.redis.client.del(challengeKey(challenge.token));
      },
    });

    if (account.url === null) {
      // Recorded only now, because the URL does not exist until `auto()` has registered.
      await this.prisma.acmeAccount.update({
        where: { directoryUrl },
        data: { accountUrl: client.getAccountUrl() },
      });
    }

    // Belt and braces: challengeRemoveFn runs on the happy path, but a throw between
    // publish and removal would otherwise leave a live challenge response behind.
    for (const token of published) {
      await this.redis.client.del(challengeKey(token)).catch(() => undefined);
    }

    return {
      certPem,
      keyPem: keyBuffer.toString(),
      notAfter: notAfterOf(certPem),
    };
  }
}

/**
 * Whether a failure means "the CA has never heard of this account".
 *
 * Matched on both the RFC 8555 problem type and the human message, because CAs differ on
 * which they send: Pebble returns a plain `Account ... not found`, while the RFC-defined
 * `urn:ietf:params:acme:error:accountDoesNotExist` is what a stricter implementation uses.
 * Matching only one of them would leave the other unrecoverable.
 */
export function isUnknownAccountError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);

  return (
    message.includes('accountDoesNotExist') ||
    /account\b.*\bnot found/i.test(message) ||
    /no account exists/i.test(message)
  );
}

/**
 * Reads the leaf's expiry out of the issued chain.
 *
 * Parsed rather than assumed. Computing "now + 90 days" would be wrong the moment a CA
 * changes its lifetime — Let's Encrypt has both shortened it and offered six-day profiles —
 * and the renewal sweep queries this column, so an assumed value means renewing on a
 * schedule unrelated to when the certificate actually dies.
 *
 * The leaf is first in the chain by RFC 8555, which is the one ordering guarantee there is;
 * Pebble deliberately randomises everything after it.
 */
export function notAfterOf(chainPem: string): Date {
  const match = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(chainPem);

  if (match === null) {
    throw new Error('issued chain contained no certificate');
  }

  return new Date(new X509Certificate(match[0]).validTo);
}
