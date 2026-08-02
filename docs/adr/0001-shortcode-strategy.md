# 0001. Generate short codes from a counter with bijective obfuscation

- **Status:** accepted
- **Date:** 2026-08-02
- **Phase:** 1

## Context

Short codes must be collision-free, roughly seven characters, and cheap to produce. The
creation path is not the hot path — it is about 1% of traffic — but it must not need a
round of coordination per link, and the codes it emits must not let someone walk the
whole catalogue by incrementing.

The keyspace is 62⁷ = 3,521,614,606,208.

## Options considered

### A — Random code, rely on the unique index, retry on conflict

Draw seven random base62 characters, insert, retry on `23505`.

Genuinely unpredictable: there is no function from one code to the next. Collision cost
is bounded by the birthday problem — the chance of _any_ collision among n codes is
about 1 − e^(−n²/2M), so at 1M links it is ~13% and at 10M it is a certainty. That sounds
alarming and isn't: what matters operationally is the per-insert conflict probability,
n/M, which at 10M stored links is 2.8×10⁻⁶. Roughly three retries per million creates.

The real cost is that uniqueness is only ever probabilistic, so the retry path must exist
and be correct forever.

### B — Hash of the destination URL

Truncated hash, so identical URLs collapse to one code.

Rejected on two counts. It makes short codes an oracle: anyone can hash a guessed URL and
learn whether someone shortened it, which leaks user behaviour. And it makes two links to
the same destination with different titles, owners, or expiry impossible without salting —
at which point the dedupe benefit that motivated it is gone.

### C — Monotonic counter, then a bijective permutation (chosen)

Reserve ids from Redis a thousand at a time, then map id → code with
`(id × A + B) mod 62⁷`, base62-encoded to a fixed seven characters.

62⁷ factors as 2⁷ · 31⁷, so any `A` that is odd and not divisible by 31 is coprime to the
modulus and the map is a permutation of the entire keyspace. Uniqueness is therefore a
property of the construction, not a probability. `A` sits near 62⁷·φ⁻¹ so consecutive ids
land far apart: ids 0, 1, 2 encode to `JTcwrPw`, `vnLkjl1`, `Y74Yc66`.

Cost is one Redis `INCRBY` per thousand links and no database round trip for uniqueness.

## Decision

Option C, with option A's retry path kept anyway. The unique index on `links.short_code`
is the real guarantee; three bounded retries on `23505` handle a reset counter or a custom
alias that happens to occupy a generated code's string.

Custom aliases are allowed to look like generated codes. Reserving the seven-character
base62 shape for the generator would be tidier, but it would reject `myblog1`, and a
shortener whose selling point is short memorable URLs should not do that to its users.

## Consequences

**The obfuscation is not a security boundary, and this is the important caveat.** The
multiplier and offset are compiled into an open-source repository. Anyone who reads it can
decode a code they were given into its id, then encode id+1, id+2, … and enumerate every
link in the system. The permutation defeats _casual_ enumeration — someone eyeballing a
URL learns nothing — but not a determined attacker.

That is acceptable only because short codes are treated as unguessable-by-default
conveniences, not as secrets. Anything genuinely sensitive needs the password-protected
links in Phase 3. Two follow-ups are worth doing and are not done yet:

- Per-IP rate limiting on the redirect path (Phase 3) raises the cost of a full walk.
- Moving `A` and `B` into a deployment secret would make the permutation keyed, which
  restores unpredictability at the cost of environment-specific codes and golden-vector
  tests that can no longer be checked into the repo. Worth doing if link privacy ever
  becomes a stated requirement; not worth it today.

Other consequences:

- A process that dies mid-block abandons up to 999 ids. Irrelevant against 3.5 trillion.
- Redis is a hard dependency of link _creation_. The allocator deliberately does not fail
  open: everywhere else an unavailable Redis degrades to a slower path, but guessing an id
  risks issuing one code for two links, so creation returns 503 instead.
- The codec costs ~449 ns per encode (see `docs/BENCHMARKS.md`), dominated by BigInt
  arithmetic, because 62⁷ · A exceeds 2⁵³ and cannot be done in doubles. A Feistel network
  over Numbers with cycle-walking would be several times faster. It would also be harder
  to prove bijective, and 449 ns sits next to a ~1 ms INSERT, so it buys nothing.
