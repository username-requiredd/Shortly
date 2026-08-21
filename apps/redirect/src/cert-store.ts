import { createSecureContext } from 'node:tls';
import type { SecureContext } from 'node:tls';
import { openSecret } from '@shortly/core';
import type { Pool } from 'pg';

/**
 * Certificates for custom domains, kept in memory and refreshed from Postgres.
 *
 * ## Why the certificates live in the database at all
 *
 * The obvious alternative is files on disk. That works for one instance and falls apart at
 * two: the ACME order can only be answered by whichever instance the CA happened to reach,
 * so the private key exists on that instance and nowhere else. Postgres is already the one
 * thing every instance shares, and putting the certificate there means the API can issue it
 * and every redirect instance can serve it, with no shared filesystem and no orchestration.
 *
 * ## Why the private key is opened here rather than stored plainly
 *
 * `cert_key_sealed` is AES-256-GCM ciphertext. This process holds the key encryption key,
 * so a database compromise on its own yields certificate chains — which are public anyway —
 * and no private keys. See `@shortly/core`'s secret-box for what that does and does not buy.
 *
 * ## The refresh interval is the renewal mechanism
 *
 * Nothing pushes a renewed certificate to this process. The API writes the new one and this
 * cache picks it up on its next pass, which is why the interval is a minute rather than an
 * hour: it bounds how long a fleet can keep serving a certificate that has been replaced.
 */
export interface CertStoreOptions {
  pool: Pool;
  encryptionKey: Buffer;
  refreshIntervalMs?: number;
  onError?: (message: string) => void;
}

interface LoadedCert {
  hostname: string;
  context: SecureContext;
  notAfter: Date;
  /** Kept because Node needs a default key/cert pair, not a context, at server creation. */
  certPem: string;
  keyPem: string;
}

/** Only ACTIVE certificates, and only the columns needed to build a TLS context. */
const LOAD_SQL = `
  SELECT hostname, cert_pem, cert_key_sealed, cert_not_after
  FROM domains
  WHERE ssl_status = 'ACTIVE'
    AND cert_pem IS NOT NULL
    AND cert_key_sealed IS NOT NULL
`;

interface CertRow {
  hostname: string;
  cert_pem: string;
  cert_key_sealed: string;
  cert_not_after: Date | null;
}

export class CertStore {
  private readonly pool: Pool;
  private readonly encryptionKey: Buffer;
  private readonly refreshIntervalMs: number;
  private readonly onError: (message: string) => void;

  private contexts = new Map<string, LoadedCert>();
  private timer: NodeJS.Timeout | null = null;

  constructor(options: CertStoreOptions) {
    this.pool = options.pool;
    this.encryptionKey = options.encryptionKey;
    this.refreshIntervalMs = options.refreshIntervalMs ?? 60_000;
    this.onError = options.onError ?? (() => undefined);
  }

  get size(): number {
    return this.contexts.size;
  }

  get hostnames(): string[] {
    return [...this.contexts.keys()];
  }

  /**
   * Reloads every certificate.
   *
   * Builds the whole new map before swapping it in, so a failure partway through leaves the
   * previous certificates serving rather than replacing them with a half-loaded set. A
   * single unreadable row must not take a working fleet offline.
   */
  async refresh(): Promise<number> {
    const result = await this.pool.query<CertRow>(LOAD_SQL);
    const next = new Map<string, LoadedCert>();

    for (const row of result.rows) {
      try {
        const key = openSecret(row.cert_key_sealed, this.encryptionKey);

        next.set(row.hostname.toLowerCase(), {
          hostname: row.hostname.toLowerCase(),
          context: createSecureContext({ cert: row.cert_pem, key }),
          notAfter: row.cert_not_after ?? new Date(0),
          certPem: row.cert_pem,
          keyPem: key,
        });
      } catch (error) {
        // Most likely a CERT_ENCRYPTION_KEY that does not match the API's. Named loudly,
        // because the symptom otherwise is "TLS just does not work for that one domain"
        // with nothing pointing at the cause.
        this.onError(
          `certificate for ${row.hostname} could not be loaded: ${describe(error)}. ` +
            'Is CERT_ENCRYPTION_KEY identical to the API service?',
        );
      }
    }

    this.contexts = next;
    return next.size;
  }

  start(): void {
    this.timer = setInterval(() => {
      void this.refresh().catch((error: unknown) => {
        this.onError(`certificate refresh failed: ${describe(error)}`);
      });
    }, this.refreshIntervalMs);

    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
  }

  /**
   * The SNI lookup. Exact match only, lowercased.
   *
   * No wildcard handling, because no wildcard certificate can be obtained here: HTTP-01
   * cannot issue one (see AcmeService), so a `*.` context could never be populated and
   * matching against it would be dead code pretending to be a feature.
   */
  contextFor(servername: string): SecureContext | undefined {
    return this.contexts.get(servername.toLowerCase())?.context;
  }

  /**
   * A certificate to use as the TLS server's default context.
   *
   * Node requires one at server creation, for connections that send no SNI at all — an old
   * client, or anything connecting by IP. Whichever real certificate happens to be first is
   * used: such a connection is going to fail name verification regardless, and answering
   * with a real certificate for the wrong name is no worse than a self-signed placeholder
   * while being one fewer thing to generate and explain.
   */
  defaultPair(): { cert: string; key: string } | undefined {
    const first = this.contexts.values().next();
    if (first.done === true) return undefined;
    return { cert: first.value.certPem, key: first.value.keyPem };
  }

  /** For /internal/cert-stats, so an operator can see what this instance actually holds. */
  summary(): { hostname: string; notAfter: string }[] {
    return [...this.contexts.values()].map((entry) => ({
      hostname: entry.hostname,
      notAfter: entry.notAfter.toISOString(),
    }));
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
