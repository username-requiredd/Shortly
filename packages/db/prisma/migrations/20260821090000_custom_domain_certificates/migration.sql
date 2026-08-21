-- Phase 8b: certificate storage for custom domains, and the ACME account that issues them.
--
-- Hand-written, like every migration here after `init`, and that is not a style preference.
-- `prisma migrate dev` diffs the live database against schema.prisma, and schema.prisma
-- deliberately describes only the control plane -- click_events and all seven rollup tables
-- are declarative RANGE partitions created by raw SQL because Prisma's schema language
-- cannot express them. Prisma therefore sees eight tables it does not know about and
-- generates DROP TABLE for every one of them. Running `pnpm db:migrate` against a seeded
-- database would delete 50 million click rows. Use `migrate:deploy`, and write the SQL.

-- Hostnames are case-insensitive (RFC 4343), so `Links.Example.Com` and
-- `links.example.com` are one name. As plain text they would be two rows in a UNIQUE index
-- and two people could each "own" one spelling of the same domain. citext is already
-- installed for users.email.
ALTER TABLE "domains"
  ALTER COLUMN "hostname" TYPE CITEXT;

ALTER TABLE "domains"
  -- Full chain, leaf first. Public by definition: every TLS client is handed it.
  ADD COLUMN "cert_pem" TEXT,
  -- Sealed with CERT_ENCRYPTION_KEY (AES-256-GCM). Never the clear key: a TLS private key
  -- in a plain column is a key in every backup, replica and pg_dump.
  ADD COLUMN "cert_key_sealed" TEXT,
  ADD COLUMN "cert_issued_at" TIMESTAMPTZ(3),
  -- Read out of the issued leaf, not computed from an assumed lifetime.
  ADD COLUMN "cert_not_after" TIMESTAMPTZ(3),
  ADD COLUMN "last_error" TEXT,
  ADD COLUMN "last_attempt_at" TIMESTAMPTZ(3);

-- The renewal sweep's only query. Partial: a domain with no certificate can never be a
-- renewal candidate, so those rows have no business in the index.
CREATE INDEX "domains_cert_not_after_idx"
  ON "domains" ("cert_not_after")
  WHERE "cert_not_after" IS NOT NULL;

-- One account per directory URL rather than a singleton, so moving between Pebble, a
-- staging CA and a production CA cannot silently reuse an account key the new CA has never
-- issued -- a failure that reads as "ACME is broken" rather than "wrong account".
CREATE TABLE "acme_accounts" (
  "id"                 UUID         PRIMARY KEY DEFAULT uuidv7(),
  "directory_url"      TEXT         NOT NULL,
  "account_key_sealed" TEXT         NOT NULL,
  "account_url"        TEXT,
  "created_at"         TIMESTAMPTZ(3) NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX "acme_accounts_directory_url_key"
  ON "acme_accounts" ("directory_url");
