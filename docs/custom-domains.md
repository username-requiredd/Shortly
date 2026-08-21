# Custom domains and automated SSL

A customer points `links.theirbrand.com` at this service and their short links resolve over
HTTPS with a publicly trusted certificate that renews itself. The reasoning is
[ADR 0016](adr/0016-custom-domain-certificates-over-acme.md); this is how to run and operate
it.

Everything here is **off by default**. With `ACME_DIRECTORY_URL` and `CERT_ENCRYPTION_KEY`
unset, the domains API still registers domains and verifies ownership, no certificate
authority is contacted, and the redirect service starts no TLS listener.

## The flow

```
1. POST /api/v1/domains              -> hostname registered, TXT record returned
2. customer publishes the TXT record under _shortly-challenge.<hostname>
3. POST /api/v1/domains/:id/verify   -> we do a real DNS TXT lookup
4. customer points <hostname> at the redirect service (A or CNAME)
5. POST /api/v1/domains/:id/certificate
        -> ACME order, HTTP-01, CA fetches the challenge from our redirect service,
           CSR, finalize, certificate stored sealed in Postgres
6. redirect serves <hostname> over TLS, choosing the certificate by SNI
```

Steps 3 and 5 are **both** control checks and the order matters. The CA's HTTP-01 proves
that whoever serves content at that name consented — and once the name points here, that is
us. The TXT record is the only step establishing the customer's right to the name before we
ask anyone to certify it. Reversing them, or dropping the first, would let someone register
`links.somebody-elses-bank.com` and be issued a certificate for it.

## Running it locally

The rig uses [Pebble](../deploy/pebble/README.md), Let's Encrypt's own test CA, so the whole
thing is exercised for real without owning a domain.

```powershell
Copy-Item .env.example .env        # then set CERT_ENCRYPTION_KEY
docker compose --profile domains up -d
powershell -File tools/domain-e2e.ps1
```

That script drives all six steps and asserts the two things that matter most: verification
**fails** before the TXT record is published, and the resulting certificate is **rejected**
by a client that does not trust the CA. Without those inverse checks a green run would prove
very little.

```
=== 2. Verification must fail before the record exists
  PASS  refused: no TXT records at _shortly-challenge.links.example.test
=== 5. Issue a certificate over ACME
  PASS  certificate issued, expires 2026-11-19T09:11:23.000Z
=== 7. Create a link and follow it over HTTPS
  PASS  302 over HTTPS, certificate issued by Pebble Intermediate CA 6c7766
=== 8. The certificate must not be accepted without the CA
  PASS  rejected by a client that does not trust Pebble, as it must be
```

## Configuration

| Variable                 | Effect                                                                           |
| ------------------------ | -------------------------------------------------------------------------------- |
| `ACME_DIRECTORY_URL`     | The CA. Unset means issuance is refused with a clear error rather than attempted |
| `ACME_CONTACT_EMAIL`     | Contact on the ACME account; CAs use it for expiry warnings                      |
| `CERT_ENCRYPTION_KEY`    | 32 bytes of base64. Seals private keys at rest. **API and redirect must match**  |
| `DNS_RESOLVER`           | Where ownership TXT lookups go. Unset uses the system resolver                   |
| `CERT_RENEW_BEFORE_DAYS` | Renewal window, default 30                                                       |
| `CUSTOM_DOMAINS_ENABLED` | Starts the redirect service's TLS listener on `:8443`                            |

Real CA directories, for when this stops being local:

```
staging     https://acme-staging-v02.api.letsencrypt.org/directory
production  https://acme-v02.api.letsencrypt.org/directory
```

**Use staging while testing.** Production rate limits are per registrable domain and
measured in weeks; there is no way to undo burning them.

## What a real deployment needs that this rig does not prove

- **Port 80 must reach the redirect service for every custom domain.** HTTP-01 validation
  happens on port 80 and that is not configurable at a public CA. The local rig points
  Pebble at `:8080` instead, so it exercises the client, the challenge plumbing and the
  storage — but nothing here is ever asked to answer on `:80`.
- **Port 443 likewise**, or TLS terminated at a load balancer with the certificates fed to
  it instead. The in-process SNI listener is the no-load-balancer path.
- **The first custom domain needs a restart** of the redirect service. See ADR 0016: Node
  needs a default secure context for connections without SNI, and there is nothing to use
  before any certificate exists. Every later domain and every renewal is picked up live.
- **`CERT_ENCRYPTION_KEY` is an environment variable, not a KMS.** Anything that can read
  the process environment can read every certificate private key. That is a real limitation
  and it is recorded in [threat-model.md](threat-model.md) rather than glossed.

## Renewal

A sweep runs twice a day and renews anything inside `CERT_RENEW_BEFORE_DAYS` of expiry.

The important property is that **it is allowed to fail repeatedly**. Thirty days against a
ninety-day lifetime leaves four weeks of retries, so a CA outage or a customer's DNS change
is a non-event rather than an outage. One domain failing is logged and stepped over; it does
not stop the others.

In Kubernetes this becomes a CronJob and the in-process timer is disabled. Unlike the expiry
sweeper — whose UPDATE is idempotent and harmless to run on every replica — every replica
renewing simultaneously would burn CA rate limit N times over.

## Operating it

```powershell
# what this redirect instance is actually holding
curl.exe -s localhost:8080/internal/cert-stats

# why a domain is not working
curl.exe -s localhost:3001/api/v1/domains | ConvertFrom-Json | Select-Object -Expand data
```

`lastError` on the domain row carries the CA's own reason for the last failed attempt, and
`sslStatus` is `PENDING`, `ACTIVE` or `FAILED`. Those exist so "why is my domain broken" is
answerable without reading container logs.

If the redirect service logs `certificate for <host> could not be loaded ... Is
CERT_ENCRYPTION_KEY identical to the API service?`, that is exactly the problem: the two
services have different keys and nothing else will work until they match.
