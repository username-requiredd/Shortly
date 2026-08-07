-- Two coarser grains, added because GET /me/stats measured at 13.9s p50 / 71.4s p95 over a
-- 30M-row dataset against a 200ms target (docs/BENCHMARKS.md, Phase 5).
--
-- Every other analytics query filters by link_id and rides the primary key of
-- click_rollups_daily. The workspace endpoint is the one that does not: it aggregates every
-- link, so it scans a third of a 2 GB table whose rows are mostly one click each. The
-- dimension columns it scans past — country, device, referrer — are exactly the ones it
-- does not use.
--
-- So the fix is not an index. It is rolling up along the dimensions the query does not ask
-- about, which is the same argument that justified the rollups over raw events in the first
-- place, applied one level further.

-- Per-link daily totals with the dimension cross-product collapsed away.
--
-- Measured: 11,276,972 rows in click_rollups_daily collapse to 4,187,452 here, and the row
-- is narrow — no varchar dimensions — so the relation is roughly an eighth of the size.
-- This is what answers "top 10 links" and "how many links were active".
--
-- Keyed by day first: every query against this table is a range over days across all links,
-- never a lookup of one link, so the day has to lead for the range to be contiguous.
CREATE TABLE IF NOT EXISTS click_rollups_link_daily (
  bucket_day date    NOT NULL,
  link_id    uuid    NOT NULL,
  is_bot     boolean NOT NULL DEFAULT false,
  count      bigint  NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (bucket_day, link_id, is_bot)
);

COMMENT ON TABLE click_rollups_link_daily IS
  'Clicks per link per day, no other dimensions. Serves workspace top-N and active-link counts.';

-- Whole-workspace daily totals. Two rows per day — bot and human — so a 30-day window is
-- 60 rows and the total is a sum over a handful of pages rather than over millions.
--
-- Deliberately holds only `count`. An "active links" column cannot live here: the writer
-- upserts incrementally, and a distinct count is not additive across flushes, so a column
-- summing per-window link counts would drift upward every time a link was seen twice. The
-- distinct count is derived from click_rollups_link_daily at read time instead, where it is
-- correct by construction.
CREATE TABLE IF NOT EXISTS click_rollups_workspace_daily (
  bucket_day date    NOT NULL,
  is_bot     boolean NOT NULL DEFAULT false,
  count      bigint  NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (bucket_day, is_bot)
);

COMMENT ON TABLE click_rollups_workspace_daily IS
  'Clicks per day across every link. Two rows per day; serves the workspace totals.';
