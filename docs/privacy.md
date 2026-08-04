# Privacy

What this system collects about the people who click links, what it deliberately does not,
and where the uncomfortable trade-offs are.

A link shortener sits between a person and where they are going. That is an unusually
sensitive position, and "we collect everything and figure it out later" is the default a
product like this falls into unless the decisions are made explicitly.

## The one-line summary

**No raw IP address is ever stored.** Addresses exist in memory during enrichment and in
the raw Kafka topic for at most 24 hours. What is persisted is a salted hash whose salt
rotates daily.

## What is stored per click

| Field                            | Example                      | Why                                             |
| -------------------------------- | ---------------------------- | ----------------------------------------------- |
| `ip_hash`                        | `0f830a38…`                  | Unique-visitor counting within a day            |
| `country_code`, `region`, `city` | `GB`, `England`, `London`    | Geographic breakdown                            |
| `latitude`, `longitude`          | `51.51`, `-0.09`             | City centroid for the map, **not the visitor**  |
| `referrer_host`, `referrer_full` | `news.example.com`           | Traffic source                                  |
| `device_type`, `os`, `browser`   | `mobile`, `iOS`, `Safari`    | Audience breakdown                              |
| `user_agent_hash`                | `a1b2…`                      | Deduplication signal without keeping the string |
| `is_bot`, `bot_reason`           | `true`, `crawler_user_agent` | Filtering automation from real traffic          |

Note what is absent: no cookies are set on the redirect path, no identifier follows a
person between links, and no fingerprint is assembled.

## The daily-rotating salt

`ip_hash = sha256(secret + ':' + YYYY-MM-DD + ':' + ip)`

The rotation is the whole design.

- **Without a salt**, the hash is reversible. The IPv4 space is four billion entries; a
  rainbow table over it is a weekend project, and "we hashed it" would be theatre.
- **With a fixed salt**, the same visitor produces the same hash forever, so the dataset
  becomes a pseudonymous history of everyone who ever clicked anything.
- **With a daily salt**, unique-visitor counting works within a day — which is what the
  analytics actually need — and the same person on two different days is two unrelated
  hashes.

The cost is real and worth stating: **cross-day unique visitor counts are impossible.**
"How many distinct people this week" cannot be answered, only "how many distinct people
each day". That is a deliberate trade, not an oversight.

The salt is hashed with the day the click _occurred_, not the day it was processed.
Otherwise a backlog drained after midnight would rehash the same visitor differently and
inflate the count.

`IP_HASH_SECRET` has no default. A fallback compiled into an open-source repository would
be a published secret, and every hash in every deployment would be reversible by anyone
who read the source.

## Where raw IP addresses exist, and for how long

This is the part that deserves scrutiny rather than reassurance.

| Location                 | Raw IP present? | Lifetime                        |
| ------------------------ | --------------- | ------------------------------- |
| Redirect service memory  | Yes             | Microseconds, per request       |
| `clicks.raw` Kafka topic | **Yes**         | **24 hours** (`retention.ms`)   |
| Ingest service memory    | Yes             | Milliseconds, during enrichment |
| `clicks.enriched` topic  | No — hash only  | 7 days                          |
| `click_events` table     | No — hash only  | 90 days                         |
| Backups                  | No              | —                               |

**`clicks.raw` is the honest weak point.** Geo enrichment needs the address, and
enrichment happens in the ingest consumer, so the address has to travel — which means it
lands on disk in the Kafka log. Twenty-four hours is short enough to replay a bad deploy
and short enough that the topic is not an archive of who visited what, but it is not zero.

The alternative was to do the geo lookup in the redirect service so the address never
leaves the process. That was rejected because it puts a memory-mapped database and a
lookup on the hot path, and because brief §12 specifies enrichment in the ingest service.
It remains the better answer if this ever handles genuinely sensitive links, and it is a
small change: the mmdb loader already works standalone.

## Referrer policy

The redirect sends `Referrer-Policy: unsafe-url`, so the destination site learns which
short link the visitor came from.

This is a product decision, and it costs the visitor something. Referrer breakdown is a
headline analytics feature and destinations expect to see where their traffic came from —
but a visitor following a link from a private context is disclosing that context to the
destination. `no-referrer` would be the privacy-preserving choice; `strict-origin-when-
cross-origin` a middle ground. The current setting is the permissive one, chosen for the
product, and named here rather than left buried in a header.

## Bots are classified, not deleted

Automated traffic is recorded with `is_bot` and a reason rather than dropped. Dropping it
would destroy the evidence needed to tell a traffic anomaly from a crawler wave, and the
analytics API filters bots out by default anyway. No additional personal data is collected
in the process — the classification uses only the user agent, the presence of an
`Accept-Language` header, and timing between clicks from the same daily hash.

## Retention

| Data                        | Retention  | Mechanism                                                |
| --------------------------- | ---------- | -------------------------------------------------------- |
| `clicks.raw` (contains IPs) | 24 hours   | Kafka `retention.ms`                                     |
| `clicks.enriched`           | 7 days     | Kafka `retention.ms`                                     |
| `click_events`              | 90 days    | `prune_click_events_partitions()` drops whole partitions |
| Hourly rollups              | 13 months  | Phase 5                                                  |
| Daily rollups               | indefinite | Phase 5 — aggregate only, no per-visitor data            |

Dropping a partition is a metadata operation, so expiry is immediate and complete rather
than a `DELETE` that leaves rows to be vacuumed.

## What is not implemented

Stated plainly rather than implied:

- **No subject access or erasure endpoint.** Because `ip_hash` is salted per day and the
  salt is not stored per-visitor, a person's clicks cannot be located from their IP
  address without knowing which day to look at and re-deriving the hash — which is a
  privacy property, but it also means there is no built-in way to service a deletion
  request. For a production deployment this needs a documented manual procedure.
- **No consent mechanism.** This service records clicks on links its users publish. In a
  jurisdiction requiring consent for analytics, that obligation sits with whoever publishes
  the link.
- **No geo data by default.** GeoLite2 requires a MaxMind account, so it is not shipped.
  What is checked in is MaxMind's MIT-licensed _test_ database, which resolves only a
  handful of synthetic ranges; with it, `country_code` is null for real traffic.
