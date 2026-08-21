import { z } from 'zod';

/**
 * What may be registered as a custom domain.
 *
 * Stricter than "is this a valid hostname", because a shortener that will issue a
 * certificate for whatever it is handed is a shortener that can be pointed at things it
 * should not vouch for. In order:
 *
 *  - Length and label rules per RFC 1035 -- 253 total, 63 per label, letters/digits/hyphen,
 *    no leading or trailing hyphen.
 *  - At least two labels. A single label is either a public suffix or an intranet name, and
 *    no public CA will issue for one.
 *  - No wildcards. A wildcard certificate needs DNS-01, which needs write access to the
 *    customer's zone, which is a different product. Rejected explicitly so the failure is a
 *    clear message rather than an ACME error four steps later.
 *  - No trailing dot. It is a legal FQDN and it is not what goes in a SAN or a Host header,
 *    so accepting it would create two spellings of one domain.
 */
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
export const HOSTNAME_PATTERN = new RegExp(`^${LABEL}(?:\\.${LABEL})+$`);

/**
 * Names that must never be accepted, whatever the caller claims to own.
 *
 * `localhost` and the reserved TLDs would let someone obtain a certificate for a name that
 * resolves differently on every machine. The cloud metadata hostname is here for the same
 * reason `validateLongUrl` refuses 169.254.169.254.
 */
const FORBIDDEN_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain'];
const FORBIDDEN_EXACT = ['localhost', 'metadata.google.internal'];

export const hostnameSchema = z
  .string()
  .trim()
  .min(4)
  .max(253)
  // Lowercased before every other check, so the rules below cannot be sidestepped with
  // `LOCALHOST` and so the value written to a citext column already matches what is read.
  .transform((value) => value.toLowerCase())
  .refine((value) => !value.endsWith('.'), {
    message: 'hostname must not end with a dot',
  })
  .refine((value) => !value.includes('*'), {
    message: 'wildcard domains are not supported: they require DNS-01 and zone access',
  })
  .refine((value) => HOSTNAME_PATTERN.test(value), {
    message: 'must be a valid domain name with at least two labels',
  })
  .refine((value) => !FORBIDDEN_EXACT.includes(value), {
    message: 'that hostname is reserved',
  })
  .refine((value) => !FORBIDDEN_SUFFIXES.some((suffix) => value.endsWith(suffix)), {
    message: 'that top-level domain is reserved and cannot be certified',
  });

export const createDomainSchema = z.object({ hostname: hostnameSchema }).strict();

export type CreateDomainInput = z.infer<typeof createDomainSchema>;
