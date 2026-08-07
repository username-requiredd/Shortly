# 0008. Pre-aggregated Postgres rollups, not ClickHouse

- **Status:** accepted
- **Date:** 2026-08-04
- **Phase:** 5

## Context

50M click rows and growing, with a dashboard that needs time series, dimensional
breakdowns and unique counts in under 200 ms p95. This is the shape of workload people
reach for a column store to solve, so not reaching for one needs a reason.

## Options considered

### A — Query the raw events directly

No extra tables, no aggregation lag, and every question answerable at full fidelity.

Rejected on arithmetic. "Clicks per day for this link over the last month" against 50M
rows is a scan of every row for that link, and the dashboard issues several such queries
per page load. The rollups-versus-raw comparison in `docs/BENCHMARKS.md` measures exactly
this gap.

### B — ClickHouse

Genuinely the right tool for this shape of problem. Columnar storage, vectorised
execution, and aggregate queries over hundreds of millions of rows in the tens of
milliseconds without any pre-aggregation at all.

Rejected for reasons that are about _this_ system, not about ClickHouse:

1. **It is a second database with a second operational story.** Backups, migrations,
   monitoring, a different SQL dialect, and a replication model to understand. That cost
   is paid forever, in exchange for a query pattern already served.
2. **The data would have to be in both.** ClickHouse is not the system of record here —
   links, users and API keys are relational and stay in Postgres — so every analytics
   query that needs a link's title or owner either joins across two databases in
   application code or duplicates the link table into ClickHouse and keeps it in sync.
3. **The pre-aggregation is not the hard part.** The aggregator already exists to maintain
   `links.click_count` and unique-visitor sketches. Rollup upserts are three more
   statements in a transaction it was already running.
4. **7.6 GB of RAM at the time this was decided** (now 10.7), shared with Postgres, Redis,
   Redpanda and five Node services. Adding a second database meant neither getting enough
   page cache, and a benchmark comparing them would have measured memory starvation rather
   than the engines.

### C — TimescaleDB

Continuous aggregates are essentially this design with the maintenance automated, staying
inside Postgres. A real contender.

Rejected because it is an extension that has to be present in every environment including
CI, and because continuous aggregates would hide the mechanism. A rollup written by hand
with `ON CONFLICT DO UPDATE SET count = count + EXCLUDED.count` is four lines whose
late-event behaviour is obvious by inspection; the same behaviour delegated to a
refresh policy is something you have to go and read about.

### D — Pre-aggregated rollup tables in Postgres (chosen)

`click_rollups_hourly` and `click_rollups_daily`, keyed on the dimension tuple, maintained
incrementally by the aggregator and rebuildable from `click_events` with two `GROUP BY`
statements.

## Decision

Option D. **No analytics query reads `click_events`.** Falling back to raw events for a UI
request is treated as a bug, not a slow path.

The upsert form is the load-bearing detail:

```sql
INSERT INTO click_rollups_hourly (…, count) VALUES (…)
ON CONFLICT (link_id, bucket_hour, country_code, device_type, referrer_host, is_bot)
DO UPDATE SET count = click_rollups_hourly.count + EXCLUDED.count
```

Late and out-of-order events need no special handling whatsoever. Buckets are keyed by the
event's own `occurred_at`, so an event arriving hours after the fact lands in its
historical bucket and adds to whatever is there. There is no watermark to tune, no lateness
threshold to breach, and no window to reopen — and the totals do not depend on arrival
order at all, which is exactly right for an at-least-once pipeline whose consumers
rebalance.

`is_bot` is part of the key even though brief §5 does not list it, because the analytics
API defaults to `?include_bots=false` and that filter has to be satisfiable from the
rollups.

## Measured outcome

Daily clicks for one link over 30 days, against 50,000,000 rows: **3.4 ms from
`click_rollups_daily`, 417,000 ms from `click_events`** — 124,225× (`bench/analytics-queries.mjs`).

The arithmetic above underestimated the gap, for a reason worth recording: at 24 GB the raw
table no longer fits the page cache, so raw aggregation is bound by disk rather than CPU.
The same comparison at 30.5M rows gave 460×. Growing the table 1.6× made raw aggregation
143× slower. **The argument for pre-aggregation is not that scans are linearly expensive —
it is that they stop being linear at exactly the scale where you need them not to be.**

## Consequences

- **Only low-cardinality dimensions can be rolled up.** Every dimension is part of the
  primary key, so each one multiplies the row count. Country (~200), device (4) and
  referrer host (hundreds) are bounded; city, OS and browser are not. Brief §11 lists
  city, os and browser as breakdown dimensions and **they are not implemented** — a rollup
  keyed on city would be larger than the raw events it exists to avoid reading. Serving
  them needs either narrower per-dimension rollups or a deliberate raw-table query, and
  neither is built.
- **Analytics are eventually consistent.** Every response carries
  `data_freshness_seconds`, read from the aggregator's last flush rather than computed from
  the rollups — `max(updated_at)` on a quiet link reports the age of its last click, not
  the age of the pipeline.
- **Timezone-aware daily buckets cannot come from the daily rollup.** It is keyed on UTC
  days, and no amount of summing moves a day boundary. Non-UTC requests re-bucket from the
  hourly rollup with `AT TIME ZONE`; UTC requests use the cheaper daily table.
- **Rollups are derived data and can be rebuilt.** `pnpm seed:bulk --rollups-only`
  recomputes both grains from `click_events` in two statements. A bad aggregator deploy is
  recoverable rather than a permanent corruption.
- **Two grains were not enough, and the shortfall was structural.** Both
  `click_rollups_hourly` and `click_rollups_daily` are keyed link-first, so a query with no
  `link_id` in its predicate — the workspace endpoint — could use neither and scanned a
  third of a 4.5 GB table, at 13,938 ms p50 against a 200 ms target. Two coarser grains were
  added in response: `click_rollups_link_daily` (link, day, bot) and
  `click_rollups_workspace_daily` (day, bot), the latter 186 rows and 56 kB.
  **The general rule this exposes: a rollup only helps queries whose predicate matches its
  key prefix.** Every grain is another table to maintain, and adding one is the same trade
  as adding an index.
- **Compression is a property of the dimension tuple, not of aggregation.** Measured at
  50M events, the hourly grain holds 29.8M rows — 1.7×. With 448 dimension combinations per
  link-hour, most rows in the Zipfian tail hold a single click, stored more expensively than
  the raw event. The grains that drop dimensions compress 8.9× and 268,817×. Pre-aggregation
  buys orders of magnitude only when events per bucket exceed the tuple space.
- **If this outgrows Postgres, the migration path is clean.** Analytics reads are already
  isolated behind one service that only touches rollup tables. Swapping what backs them is
  a change to that service, not to the pipeline, the schema, or the product.
