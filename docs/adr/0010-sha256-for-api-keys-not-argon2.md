# 0010. sha256 for API keys, not argon2

- **Status:** accepted
- **Date:** 2026-08-08
- **Phase:** 6

## Context

Phase 6 adds API keys. [D11](../../PLAN.md) already chose `@node-rs/argon2` for
authentication, and the obvious move is to reuse it — a key is a credential, credentials
get hashed with a password hash, done.

That reasoning is wrong, and it is wrong in a way that costs latency on every authenticated
request. The `api_keys.key_hash` column comment in the schema said sha256 from Phase 0; this
ADR records why that was right and why the apparently-safer choice is not.

## What a slow KDF is actually for

Argon2 is deliberately expensive — tens of milliseconds and megabytes of memory per
verification. That cost buys exactly one thing: it makes _guessing_ expensive when the
secret is guessable.

A human password carries perhaps 30 bits of entropy, and the candidates are not uniformly
distributed — an attacker holding the hash works through a wordlist, not the keyspace. At a
million guesses per second an unsalted fast hash falls in minutes. Making each attempt cost
50 ms and 64 MB turns that into centuries. The slowness is the product.

## Why that does not transfer

A key minted here is 32 random base62 characters: **~190 bits of uniform entropy**, from
`randomBytes` with rejection sampling to avoid modulo bias. There is no wordlist. There is no
distribution to exploit. An attacker who steals the entire `api_keys` table gains nothing
they could act on, because reversing sha256 over a uniformly random 190-bit preimage is not
a computation anyone performs.

So argon2 would make an already-infeasible attack more infeasible, and charge for it on the
hot path — because verifying a presented key means hashing it, on **every authenticated
request**, not once per login. That is a latency regression bought with no security.

This is why GitHub and Stripe hash their tokens with sha256. The entropy is in the secret.

## Options considered

### A — argon2, consistent with D11

Rejected. Consistency with a decision made for passwords is not a reason to import its
costs into a case with different properties. ~50–100 ms added to every request that presents
a key, to defend against an attack the entropy already precludes.

### B — sha256 of the raw key, looked up by hash (chosen)

One hash per request, sub-microsecond. The lookup is `WHERE key_hash = $1` against a unique
index.

### C — HMAC-SHA256 with a server-side pepper

Strictly better than B against an attacker who has the database but not the application
secret, since they cannot even confirm a guessed key offline. Rejected as premature: it adds
a secret that must be present in every environment and rotated coherently, to protect a
value that is already unguessable. Worth revisiting if keys ever become low-entropy or
user-chosen — which would be the actual mistake.

## Decision

Option B. sha256, hex-encoded, unique-indexed.

Argon2 stays exactly where D11 put it: hashing the passwords in `users.password_hash`, when
login is eventually built (ADR 0009). The rule is not "credentials get argon2" — it is
**slow hashes for low-entropy secrets, fast hashes for high-entropy ones.**

## Consequences

- **Timing attacks are handled by the lookup shape, not by the hash.** There is no
  comparison against a stored secret that could leak how far a guess matched. The presented
  key is hashed and used as an index probe, and an index probe's timing does not vary with
  how nearly a non-existent key matched an existing one.
- **A stolen database does not yield working keys**, but it does yield the ability to
  confirm a guess offline. That is the gap option C would close, and it is only worth
  closing if the entropy assumption ever weakens.
- **Keys are unrecoverable.** Only the hash is stored, so the raw value exists once, in the
  create response. The UI says so; there is no "show key again" endpoint to build later
  without undoing this decision.
- **Revoked, not deleted.** `revoked_at` keeps the audit trail that a delete would destroy,
  and the resolve path treats a revoked key as absent.
- **`last_used_at` is written at most once a minute per key.** Recording usage on every
  request would turn a read-only auth check into a write on the hot path, and the field is
  not read to the minute by anyone.
