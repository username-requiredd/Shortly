import { Inject, Injectable, Logger } from '@nestjs/common';
import { Resolver, lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { ENV } from '../config/env.module';
import type { Env } from '../config/env';

/**
 * The DNS label the ownership token is published under.
 *
 * An underscore-prefixed subdomain, per the convention RFC 8552 describes: it cannot
 * collide with a real hostname, because `_` is not legal in one. Putting the token on the
 * apex instead would fight with SPF, DMARC and everything else that lives there.
 */
export const CHALLENGE_LABEL = '_shortly-challenge';

export type VerificationResult =
  | { ok: true }
  | { ok: false; reason: 'no_records' | 'token_absent' | 'lookup_failed'; detail: string };

/**
 * Proves the caller controls a domain before we will ask a CA to certify it.
 *
 * This is not the ACME challenge — ACME runs its own, and does not care what we think. It
 * is the check that stops one user adding `links.someone-elses-bank.com`, having us serve
 * it, and getting a certificate issued for a name they do not own. The CA's HTTP-01 would
 * actually pass in that situation, because by then traffic for the name really does reach
 * us; the DNS TXT record is the only step that establishes the *right* to that traffic.
 */
@Injectable()
export class DnsVerifierService {
  private readonly logger = new Logger(DnsVerifierService.name);
  private readonly resolver: Resolver;

  private readonly configuredResolver: string | undefined;
  private resolverReady: Promise<void> | null = null;

  constructor(@Inject(ENV) env: Env) {
    this.resolver = new Resolver();
    this.configuredResolver = env.DNS_RESOLVER;
  }

  /**
   * Points the resolver at DNS_RESOLVER, resolving a service name to an address first.
   *
   * `Resolver.setServers` takes addresses, not names — passing `challtestsrv:8053` throws
   * `EINVAL`. In compose the DNS server is a sibling container whose address is assigned at
   * network creation and changes on every `docker compose down`, so the address cannot be
   * configured statically either. Resolving the name once, with the *system* resolver
   * (Docker's embedded DNS at 127.0.0.11), is what bridges the two.
   *
   * Done lazily because a constructor cannot await, and cached because the answer does not
   * change for the life of the process.
   */
  private async ensureResolver(): Promise<void> {
    if (this.configuredResolver === undefined) return;
    if (this.resolverReady !== null) return this.resolverReady;

    this.resolverReady = (async () => {
      const configured = this.configuredResolver as string;
      const match = /^(?<host>\[[^\]]+\]|[^:]+)(?::(?<port>\d+))?$/.exec(configured);
      const host = match?.groups?.['host'] ?? configured;
      const port = match?.groups?.['port'];

      // Already an address: use it as configured and skip the lookup entirely.
      const isAddress = isIP(host.replace(/^\[|\]$/g, '')) !== 0;
      const address = isAddress ? host : (await lookup(host)).address;

      const server = port === undefined ? address : `${address}:${port}`;

      // Scoped to this Resolver instance rather than dns.setServers(), which is global and
      // would redirect every lookup in the process, including any the OTLP exporter makes.
      this.resolver.setServers([server]);
      this.logger.log(`ownership lookups will use resolver ${server} (from ${configured})`);
    })();

    return this.resolverReady;
  }

  /** `_shortly-challenge.links.example.com` */
  recordName(hostname: string): string {
    return `${CHALLENGE_LABEL}.${hostname}`;
  }

  async verify(hostname: string, expectedToken: string): Promise<VerificationResult> {
    const name = this.recordName(hostname);

    let records: string[][];
    try {
      await this.ensureResolver();
      records = await this.resolver.resolveTxt(name);
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'UNKNOWN';

      // NODATA and NXDOMAIN are the ordinary "you have not added it yet" answers and
      // deserve a different message from "your nameserver is broken", because the fix is
      // different.
      if (code === 'ENOTFOUND' || code === 'ENODATA') {
        return { ok: false, reason: 'no_records', detail: `no TXT records at ${name}` };
      }

      return {
        ok: false,
        reason: 'lookup_failed',
        detail: `TXT lookup for ${name} failed: ${code}`,
      };
    }

    // A TXT record arrives as an array of strings because a single record may be split into
    // 255-byte chunks on the wire. Joining without a separator is what the RFC says to do,
    // and getting it wrong means a long token silently never matches.
    const values = records.map((chunks) => chunks.join(''));

    if (values.length === 0) {
      return { ok: false, reason: 'no_records', detail: `no TXT records at ${name}` };
    }

    // Compared in constant time and against every record, because a domain legitimately
    // carries several TXT records and ours may not be first.
    const matched = values.some((value) => constantTimeEquals(value.trim(), expectedToken));

    if (!matched) {
      return {
        ok: false,
        reason: 'token_absent',
        detail: `${values.length} TXT record(s) at ${name}, none matching the expected token`,
      };
    }

    return { ok: true };
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');

  // Length necessarily leaks; what must not is how many leading characters matched.
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
