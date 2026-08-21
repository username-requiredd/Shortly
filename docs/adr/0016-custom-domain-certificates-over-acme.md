# 0016. Custom domain certificates over ACME, with HTTP-01 answered by the redirect service

- **Status:** accepted
- **Date:** 2026-08-21
- **Phase:** 8b

## Context

[D10](../../PLAN.md) put the `domains` table in the schema in Phase 0 and deferred the
implementation "indefinitely". Phase 8 asked for custom domains **with automated SSL**,
which is the whole difficulty: registering a hostname is a CRUD form, and obtaining a
publicly trusted certificate for a name somebody else owns is a protocol, a proof of
control, a private key that has to be stored somewhere, and a renewal that must not fail
quietly.

Three things had to be decided: how control of the name is proved, which ACME challenge is
used, and where the resulting private key lives.

## Options considered

### Proving control: DNS TXT before issuance, or trust the CA's challenge alone

It is tempting to let ACME be the only check — the CA will not issue without validating, so
why validate twice?

Because the CA validates something subtly different. HTTP-01 proves that whoever controls
the _content served at that name_ consented. Once a customer has pointed `links.bank.com` at
this service, **we** control that content, so the CA's challenge would pass for a name we
were merely handed. The DNS TXT record under `_shortly-challenge` is the only step that
establishes the customer's right to that traffic before we ask anyone to certify it. Both
checks are kept, in that order, and the ordering is a security property rather than a
workflow nicety.

### The challenge: HTTP-01 (chosen) versus DNS-01

DNS-01 is more capable: it is the only challenge that can issue wildcards, and it works
before the name points anywhere. It also requires write access to the customer's DNS zone —
either their registrar credentials or an API integration per provider. That is a different
product.

For a custom domain on a link shortener the name already points here, because that is the
entire point of the feature. HTTP-01 then proves control using traffic that is already
arriving. Wildcards are refused explicitly at input validation, with a message saying why,
rather than failing several steps later inside an ACME order.

### Who answers the challenge: the API, or the redirect service (chosen)

The API creates the order, but the CA connects to the **hostname**, and the hostname resolves
to the redirect service. The API is not reachable at that name and never will be.

So the key authorization is published to Redis by the API and served by the redirect service
at `/.well-known/acme-challenge/:token`. This is the same shape as every other piece of
cross-service state here — control plane writes, hot path reads — and it is the same shape
as the click-ingest endpoint added in 8a, in the opposite direction.

### Where the private key lives: Postgres, sealed (chosen) versus files on disk

Files work for one instance and fail at two. The ACME order can only be completed by whichever
instance the CA reached, so the key exists there and nowhere else; a second replica serves a
name it has no certificate for. Postgres is already the one thing every instance shares.

The key is sealed with AES-256-GCM under `CERT_ENCRYPTION_KEY` rather than stored plainly. A
TLS private key in a plain column is a key in every backup, every replica, every `pg_dump`,
and every logged query that selected it. This does not make the database trustworthy — the
KEK is an environment variable, so anything that can read the process environment can read
the keys — and `docs/threat-model.md` says so rather than implying otherwise.

## Decision

DNS TXT for ownership, then ACME HTTP-01 answered by the redirect service, with the
certificate and its sealed private key in Postgres and an SNI lookup on the hot path.

Verified against a real CA — Let's Encrypt's own Pebble, on the compose network — through
`tools/domain-e2e.ps1`: registration, a verification that **fails** before the TXT record
exists, a real DNS lookup that then passes, a real ACME order, and a 302 served over TLS
whose chain is verified against the CA's root. The run also asserts the inverse: a client
that does not trust that root must be refused, or the verification proved nothing.

## Consequences

### The renewal job is allowed to fail, and that is the design

Certificates are renewed 30 days before a 90-day expiry, so a CA outage, a rate limit or a
DNS change has four weeks of twice-daily retries before a visitor sees anything. A job that
renewed at T-1 day would convert every transient CA problem into an outage. It follows that
one domain's failure is logged and stepped over rather than thrown — a single `await` in a
loop with no `try`/`catch` would let one customer's repointed DNS stop every other renewal.

### Adding the _first_ custom domain needs a restart

Node needs a default secure context when a connection arrives with no SNI, and there is
nothing sensible to use for that before any certificate exists. Rather than generate a
self-signed placeholder — which answers with a certificate no client will accept, reading as
"TLS is broken" instead of "no domains configured" — the TLS listener simply does not start
until at least one certificate is loaded. Every subsequent domain, and every renewal, is
picked up by the cert store's refresh with no restart.

### acme-client's pre-flight check is disabled, on purpose

`auto()` fetches the challenge URL itself before asking the CA, as an early-failure
convenience. It asks the wrong question: whether _this process_ can reach the hostname. The
API is in a different network position from the CA, and an API behind a firewall — or one
whose NAT will not hairpin its own public name — fails a check that the CA would pass.

It bit immediately: the API container resolves through Docker's embedded DNS, which knows
nothing of the test domain, so the pre-check hung until the request timed out while Pebble,
pointed at the test DNS server, could resolve it perfectly well. Pebble never even received
the request to validate. The CA's validation is authoritative and is not skipped; what is
lost is a faster error message, and the CA's own reason is recorded on the domain row.

### The hot path grew a TLS listener, and the plain one is unchanged

`buildServer` is called twice with the same deps: once for `:8080`, once for `:8443` with an
`SNICallback`. Identical routes by construction, so the two listeners cannot disagree about
what a redirect does. With `CUSTOM_DOMAINS_ENABLED` unset — the default — the second call
never happens and the service is byte-for-byte what Phase 8a measured.

No latency number is published for the TLS path. It would be a handshake cost measured on
one laptop against a CA that issues instantly, and the interesting question — what TLS
termination costs at the tail under load — needs the measurement rig Phase 7d showed this
hardware cannot provide.

### `prisma migrate dev` is now actively dangerous, and always was

Not caused by this ADR, but discovered by it. `schema.prisma` describes the control plane
only; `click_events` and all seven rollup tables are declarative RANGE partitions created by
raw SQL because Prisma's schema language cannot express them. `migrate dev` diffs the schema
against the live database, sees eight tables it does not know, and generates `DROP TABLE` for
every one — 53 million click rows on this machine. The migration for this phase is
hand-written, like every migration after `init`, and the reason is now a comment at the top
of it.
