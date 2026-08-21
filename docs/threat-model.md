# Threat model

What an attacker can do to this system, what stops them, and what does not.

Scoped to what is actually built. D9 makes this single-user, D11 leaves login unscheduled,
and D6 means there is no cloud deployment — so a section on tenant isolation or IAM
boundaries would be describing a different system. Where a control is missing it is listed
as missing, not as future work.

---

## 1. What is worth attacking

| Asset                   | Why it matters                                                                                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The redirect mapping    | A short link is printed on posters and pasted into two-year-old emails. Changing where one points is the highest-value attack on this system by a distance. |
| Destination URLs        | The product is a machine that sends people to a URL somebody else chose. That is a phishing delivery system with a reputable-looking domain in front of it. |
| Click data              | `ip_hash`, country, device, referrer. Individually weak, collectively a behavioural record.                                                                 |
| Raw IPs in `clicks.raw` | The only place personal data exists in the clear. 24-hour Kafka retention.                                                                                  |
| API keys                | sha256-stored, shown once. A leaked key is full API access under D9.                                                                                        |
| Link passwords          | argon2 hashes, never cached (`hasPassword` is cached; the hash stays in Postgres).                                                                          |
| Availability            | A shortener that stops resolving has failed at the only thing it must do.                                                                                   |

---

## 2. Threats, by what the attacker touches

### 2.1 The redirect destination

**Open redirect / SSRF via the destination URL.** The obvious attack: create a link
pointing at `javascript:`, `file:///etc/passwd`, `http://169.254.169.254/` or an internal
address, then get someone — or something — to follow it.

_Mitigated._ `packages/core/src/url.ts` rejects non-http(s) schemes, embedded credentials,
private and link-local ranges, and the cloud metadata address. Asserted in Phase 1's tests.

The important structural property is that **nothing in this system ever fetches a
destination**. There is no link preview, no unfurl, no title scraper. An SSRF needs a
server that makes the request, and there isn't one — the validation is defence in depth for
the _browser_ being sent somewhere it should not go, not for us.

**Phishing and malware destinations.** Not meaningfully mitigated. There is a manual
blocklist and Google Safe Browsing integration that is **feature-flagged off by default**
because it needs a GCP project (open item O3). With no authentication (D9), anyone who can
reach the API can mint links, so an exposed deployment is an open phishing relay. This is
the single largest gap in this document and it is a policy problem, not a code problem: the
fix is authentication first, reputation checking second.

**Changing where an existing link points.** `PATCH /links/:id` is unauthenticated for the
same reason. See §2.5.

### 2.2 The short code space

**Enumeration.** The codec is a counter plus a bijective obfuscation, and the multiplier and
offset are public constants in the repository ([ADR 0001](adr/0001-shortcode-strategy.md)).
Anyone who reads the source can decode a code to its id and compute the successor. This
defeats casual enumeration only, and the ADR says so.

_Partially mitigated._ Per-IP rate limiting (Phase 3) and the RedisBloom pre-check, which
answers a non-existent code without a database query — Phase 2 measured 60,000 scan requests
producing 59,999 Bloom rejects and **one** database query. That protects the database; it
does not protect the _secrecy_ of the mapping, and nothing does.

If link privacy ever becomes a requirement the fix named in ADR 0001 is to move the codec
constants into a deployment secret. Password-protected links are the mechanism that exists
today for a link that must not be guessable.

**Cache poisoning.** An attacker who could get a wrong `CachedLink` into L2 would redirect
traffic anywhere. Redis is not exposed outside the cluster/compose network and the payload
is written only by the resolve path. Invalidation is a Redis delete plus a pub/sub broadcast
with a delayed second delete to close the read-repopulate race.

The realistic version of this threat is not an attacker — it is the Phase 2 bug, where a
flushed Redis made `BF.EXISTS` answer "definitely absent" for every code in the database and
the service 404-ed 23.77% of a live workload while reporting zero errors. The Bloom
pre-check now latches off on any Redis error and re-verifies on reconnect.

### 2.3 The rate limiter

**Bypass by spoofing `X-Forwarded-For`.** With `trustProxy` enabled, `request.ip` comes from
a header the client controls. An attacker who can set it gets an unlimited per-IP budget and
poisons the geo data at the same time.

_Mitigated by configuration, and the configuration is the whole control._ `TRUST_PROXY`
defaults to `false` — trust nobody, use the socket peer. In Kubernetes it is `true` because
ingress-nginx is the only hop in front of the pods and it overwrites the header. **Setting
it to `true` anywhere the pods are reachable directly is the vulnerability**, and it is one
environment variable away.

The inverse failure is equally real and this project hit it three separate times: with
`trustProxy` off behind a proxy, every request in the fleet shares one counter and the
limiter throttles all traffic at once. Phase 3's cold-start benchmark, Phase 7b's histogram
benchmark and Phase 7c's scale test were each ruined by it.

**Resource exhaustion on the password interstitial.** argon2 verification is expensive by
design, which makes `POST /p/:code` a CPU amplification vector. _Mitigated:_ a much tighter
limit than anything else on the service — 10 attempts per 10 minutes per IP — checked
_before_ the hash is computed.

**No global circuit breaker.** Listed in brief §9 and never built. Phase 3 declined to
choose a threshold without having measured saturation; that measurement now exists (the
scaling curve in [BENCHMARKS.md](BENCHMARKS.md)) and the breaker still does not. Under a
distributed flood the per-IP limiter does nothing, because the whole point of a distributed
flood is that no single IP is over its limit.

### 2.4 Personal data

**Raw IPs in transit.** Geo enrichment needs the address and happens in the ingest consumer,
so the raw IP travels through `clicks.raw` and sits in Kafka for 24 hours. This is the
honest weak point, documented in [privacy.md](privacy.md) with the alternative named
(enrich at the edge, never publish the address).

**Re-identification from `ip_hash`.** sha256(secret + day + ip). The daily salt rotation
means a hash cannot be correlated across days, which is what stops it functioning as a
persistent identifier. The IPv4 space is four billion entries, so **the secret is what makes
this irreversible** — with the salt, a rainbow table is trivial. `IP_HASH_SECRET` therefore
has no default in code.

**Analytics dimensions.** City, OS and browser are deliberately not rolled up
([ADR 0008](adr/0008-postgres-rollups-over-clickhouse.md)) — nominally for cardinality, with
the side effect that the aggregate store holds less that identifies a person.

### 2.5 Authentication, or its absence

**There is none.** D11 leaves login unscheduled, and ADR 0009 — which would record the
argon2 + jose decision — is still listed as planned rather than written. API keys exist and work — sha256-stored, shown once, revocable,
and they make Phase 3's rate-limit tiers real — but **the key management page is not itself
authenticated**, so anyone who can reach the API can mint one.

The consequence is blunt and worth stating plainly: **an exposed deployment of this system
is fully controlled by anyone who can reach its API port.** They can create links, repoint
existing ones, read all analytics, and mint keys. The README says so, the dashboard says so,
and the mitigation is the deployment boundary — do not expose the API port — which is not a
security control so much as an admission.

Hiding this behind a shared secret was considered and rejected: it would look like security
without being any.

### 2.6 Supply chain and secrets

**Committed secrets.** `deploy/k8s/base/secrets.yaml` and `.env.example` contain real values
that are worthless outside a laptop, committed so `kubectl apply -k` is one command.
gitleaks runs in CI over the **full history**, because a secret that was committed and later
removed is still leaked.

The structural note: in a real deployment that file is the one thing that does not exist —
it becomes a SealedSecret or an External Secrets reference. Nothing around it changes.

**Dependencies.** `pnpm-lock.yaml` is committed and CI installs `--frozen-lockfile`. The
only postinstall script in the tree is `@shortly/db`'s `prisma generate`. No `--ignore-scripts`
enforcement, and no dependency scanning beyond what GitHub does by default — an unmitigated
gap.

**TLS private keys for custom domains (Phase 8b).** `domains.cert_key_sealed` and
`acme_accounts.account_key_sealed` hold private key material. Both are sealed with
AES-256-GCM under `CERT_ENCRYPTION_KEY` rather than stored in the clear, which is what stops
a TLS private key living in every backup, every replica and every `pg_dump`. The ACME account
key is the more valuable of the two: whoever holds it can revoke every certificate this
deployment has issued.

_Not mitigated:_ the key encryption key is an environment variable. **Anything that can read
the process environment can read every certificate private key**, so this narrows a database
compromise, not a host compromise. A real deployment puts the KEK in a KMS and gives the
application a decrypt call rather than the key — the code boundary for that already exists
(`@shortly/core`'s secret-box is the only thing that touches key material), but nothing here
implements it.

The certificate _chains_ are stored unsealed, deliberately: they are transmitted to every
client in every TLS handshake and are not secret.

### 2.7 The runtime

_Mitigated:_ the three pipeline containers run as UID 1000 with `readOnlyRootFilesystem`,
`allowPrivilegeEscalation: false` and all capabilities dropped. Since Phase 7c they are
two-stage builds carrying only their production dependency closure — no compilers, no
TypeScript, no Prisma CLI, no shell tooling beyond what Alpine ships. That is a smaller
attack surface by roughly 500 MB of packages.

_Not mitigated:_

- **The api container is not read-only** and is still the single-stage image, because
  Prisma writes into its own package directory at startup. Listed as remaining work.
- **No network policies.** Every pod can reach every other pod and every dependency. A
  compromised web pod can talk to Postgres directly.
- **No TLS anywhere.** The ingress is HTTP; `insecureSkipTLSVerify: true` on both metrics
  APIServices. Deliberate omissions on a laptop, and the first things to change.
- **No pod security admission, no seccomp profile, no image signing or scanning.**

### 2.8 Availability

**Dependency failure.** Redis down is survivable by design and asserted by a chaos test that
fails on a single 5xx or wrong answer ([ADR 0005](adr/0005-fail-open-cache-policy.md)).
Kafka down is invisible to redirects — the click producer is a synchronous push into an
in-process ring buffer — and what degrades instead is analytics completeness, visibly, via
`shortly_click_events_dropped_total`.

Postgres down is **not** survivable for cache misses, and link creation fails closed
deliberately: the id allocator has no safe fallback, and issuing one code for two links is
corruption that outlives the outage.

**The rule the fail-open policy expresses:** fail open when the cost of being unavailable
exceeds the cost of being slow, and fail closed when the alternative is being wrong.

---

## 3. Summary of what is not mitigated

Ordered by what I would fix first.

1. **No authentication.** Everything in §2.5. Every other gap here is smaller.
2. **No destination reputation checking.** Safe Browsing is flagged off (O3), so an exposed
   deployment is an open phishing relay.
3. **No global rate limit or circuit breaker.** Per-IP limiting does nothing against a
   distributed flood.
4. **Short codes are enumerable by anyone who reads the repository.** By design, documented,
   with the fix named.
5. **Raw IPs live in Kafka for 24 hours.**
6. **No network policies, no TLS, no image scanning.**
7. **The api container runs writable and single-stage.**
