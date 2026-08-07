-- Pre-aggregated click counts.
--
-- The point of these tables is that no analytics query ever touches click_events. Reading
-- 50M raw rows to answer "clicks per day for this link last month" is two to three orders
-- of magnitude slower than reading a few hundred pre-summed rows, and that difference is
-- measured in docs/BENCHMARKS.md rather than asserted.
--
-- Written by the aggregator with INSERT ... ON CONFLICT DO UPDATE SET count = count +
-- EXCLUDED.count. That form is what makes late and out-of-order events free: an event that
-- arrives an hour after its bucket closed simply increments the historical row, with no
-- special path and no window to reopen.

-- Dimension columns are NOT NULL with an empty-string sentinel rather than nullable,
-- because a NULL in a primary key is not allowed and every one of these is part of the
-- key. '' means "unknown", which for country and referrer is a real and common answer.
CREATE TABLE IF NOT EXISTS click_rollups_hourly (
  link_id       uuid        NOT NULL,
  bucket_hour   timestamptz NOT NULL,
  country_code  varchar(2)  NOT NULL DEFAULT '',
  device_type   varchar(16) NOT NULL DEFAULT 'unknown',
  referrer_host varchar(255) NOT NULL DEFAULT '',

  -- Not in the brief's dimension tuple, and added deliberately. The analytics API
  -- defaults to ?include_bots=false, and without this column that filter could only be
  -- applied by going back to the raw events — which would defeat the entire purpose of
  -- having rollups.
  is_bot        boolean     NOT NULL DEFAULT false,

  count         bigint      NOT NULL DEFAULT 0,
  updated_at    timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (link_id, bucket_hour, country_code, device_type, referrer_host, is_bot)
);

-- Cross-link queries ("everything in my workspace this week") scan by time first, so they
-- cannot use the link-leading primary key.
CREATE INDEX IF NOT EXISTS click_rollups_hourly_bucket_idx
  ON click_rollups_hourly (bucket_hour DESC);

CREATE TABLE IF NOT EXISTS click_rollups_daily (
  link_id       uuid        NOT NULL,
  bucket_day    date        NOT NULL,
  country_code  varchar(2)  NOT NULL DEFAULT '',
  device_type   varchar(16) NOT NULL DEFAULT 'unknown',
  referrer_host varchar(255) NOT NULL DEFAULT '',
  is_bot        boolean     NOT NULL DEFAULT false,
  count         bigint      NOT NULL DEFAULT 0,
  updated_at    timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (link_id, bucket_day, country_code, device_type, referrer_host, is_bot)
);

CREATE INDEX IF NOT EXISTS click_rollups_daily_bucket_idx
  ON click_rollups_daily (bucket_day DESC);

COMMENT ON TABLE click_rollups_hourly IS
  'Pre-summed clicks per link/hour/dimension. Retention 13 months. Never read from click_events.';
COMMENT ON TABLE click_rollups_daily IS
  'Pre-summed clicks per link/day/dimension. Retained indefinitely; aggregate only.';

-- Unique visitors.
--
-- Exact distinct counts would mean storing every ip_hash per link per day, which is both
-- large and precisely the per-visitor data docs/privacy.md exists to avoid keeping. A
-- HyperLogLog answers "roughly how many distinct visitors" from a fixed 12 KB per key with
-- ~0.81% standard error, and cannot be interrogated for whether a specific person was in
-- the set.
--
-- The live structure lives in Redis; this table holds the periodic snapshot so the number
-- survives a Redis flush and can be read by a plain SQL query alongside everything else.
CREATE TABLE IF NOT EXISTS link_uniques (
  link_id        uuid        NOT NULL,
  bucket_day     date        NOT NULL,
  hll_key        text        NOT NULL,
  approx_uniques bigint      NOT NULL DEFAULT 0,
  updated_at     timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (link_id, bucket_day)
);

CREATE INDEX IF NOT EXISTS link_uniques_bucket_idx ON link_uniques (bucket_day DESC);

-- ---------------------------------------------------------------------------
-- Retention
-- ---------------------------------------------------------------------------

-- Hourly rollups age out; daily ones are small enough to keep indefinitely and are the
-- only thing that can answer a question about last year.
--
-- DELETE rather than partition drop: these tables are orders of magnitude smaller than
-- click_events, and partitioning them would be machinery bought before it is needed.
CREATE OR REPLACE FUNCTION prune_click_rollups(retain_months int DEFAULT 13)
RETURNS bigint AS $$
DECLARE
  removed bigint;
BEGIN
  DELETE FROM click_rollups_hourly
  WHERE bucket_hour < (now() - (retain_months || ' month')::interval);

  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION prune_click_rollups(int) IS
  'Drops hourly rollups older than the retention window. Daily rollups are kept forever.';
