-- click_events: the append-only fact table.
--
-- Hand-written rather than generated. Prisma's schema language cannot express declarative
-- partitioning, BRIN indexes, or per-partition unique constraints, and all three are the
-- reason this table stays fast past 50M rows.

CREATE TABLE IF NOT EXISTS click_events (
  id           uuid        NOT NULL DEFAULT uuidv7(),

  -- Producer-generated ULID. The idempotency key: the pipeline is at-least-once, so the
  -- same event will be delivered more than once, and this is what makes reprocessing a
  -- no-op rather than double-counting.
  event_id     char(26)    NOT NULL,

  link_id      uuid        NOT NULL,
  occurred_at  timestamptz NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),

  -- sha256(ip + salt-of-the-day). The raw address is never stored. Rotating the salt
  -- daily means unique-visitor counting works within a day but the same visitor cannot
  -- be linked across days. See docs/privacy.md.
  ip_hash      char(64),

  country_code char(2),
  region       varchar(128),
  city         varchar(128),
  latitude     double precision,
  longitude    double precision,

  referrer_host varchar(255),
  referrer_full varchar(2048),

  device_type     varchar(16) NOT NULL DEFAULT 'unknown',
  os              varchar(64),
  browser         varchar(64),
  browser_version varchar(32),

  -- Bots are classified and kept, not dropped. Dropping them destroys the evidence needed
  -- to tell a traffic anomaly from a crawler; the analytics API filters them by default.
  is_bot     boolean NOT NULL DEFAULT false,
  bot_reason varchar(64),

  -- Hashed rather than stored whole: user-agent strings are long, highly repetitive, and
  -- nothing downstream needs the original text.
  user_agent_hash char(64),

  -- The primary key of a partitioned table must contain the partition key.
  PRIMARY KEY (id, occurred_at)
) PARTITION BY RANGE (occurred_at);

COMMENT ON TABLE click_events IS
  'Append-only click facts, RANGE-partitioned by month on occurred_at. Never updated.';

-- ---------------------------------------------------------------------------
-- Partition management
-- ---------------------------------------------------------------------------

-- Creates the monthly partition containing `target`, with its indexes, if absent.
--
-- Indexes are created per partition rather than on the parent so that attaching and
-- detaching partitions stays cheap: a parent index would have to be rebuilt across every
-- child, which on a table this size is an outage.
CREATE OR REPLACE FUNCTION ensure_click_events_partition(target date)
RETURNS text AS $$
DECLARE
  from_date date := date_trunc('month', target)::date;
  to_date   date := (date_trunc('month', target) + interval '1 month')::date;
  part_name text := format('click_events_%s', to_char(from_date, 'YYYY_MM'));
BEGIN
  IF to_regclass(part_name) IS NOT NULL THEN
    RETURN part_name;
  END IF;

  EXECUTE format(
    'CREATE TABLE %I PARTITION OF click_events FOR VALUES FROM (%L) TO (%L)',
    part_name, from_date, to_date
  );

  -- The analytics access pattern: one link, a time range, newest first.
  EXECUTE format(
    'CREATE INDEX %I ON %I (link_id, occurred_at DESC)',
    part_name || '_link_time_idx', part_name
  );

  -- BRIN on occurred_at. The table is append-only and occurred_at is therefore highly
  -- correlated with physical order, which is the exact case BRIN is built for: a few
  -- kilobytes of index covering a month of rows, versus hundreds of megabytes for a
  -- btree. Phase 7 measures the size difference and the range-scan timing.
  EXECUTE format(
    'CREATE INDEX %I ON %I USING brin (occurred_at) WITH (pages_per_range = 32)',
    part_name || '_occurred_brin', part_name
  );

  -- Per-partition dedupe key. A unique index on the parent would have to include the
  -- partition key and would not give this; scoped to the partition, event_id is unique,
  -- and a replayed event carries the same occurred_at so it lands in the same partition.
  EXECUTE format(
    'CREATE UNIQUE INDEX %I ON %I (event_id)',
    part_name || '_event_id_key', part_name
  );

  -- Append-only: nothing is ever UPDATEd, so autovacuum only ever needs to freeze.
  -- Lowering the scale factor makes freezing happen in small increments instead of one
  -- enormous scan when the table crosses the wraparound threshold.
  EXECUTE format(
    'ALTER TABLE %I SET (autovacuum_vacuum_scale_factor = 0.0, autovacuum_vacuum_threshold = 100000, autovacuum_freeze_min_age = 0)',
    part_name
  );

  RETURN part_name;
END;
$$ LANGUAGE plpgsql;

-- Creates partitions for the current month and the next `months_ahead` months.
--
-- Running ahead of time is the whole point. A missing partition means an INSERT fails
-- outright, so discovering the gap at midnight on the first of the month is the worst
-- possible time to discover it.
CREATE OR REPLACE FUNCTION ensure_click_events_partitions(months_ahead int DEFAULT 2)
RETURNS SETOF text AS $$
DECLARE
  i int;
BEGIN
  FOR i IN 0..months_ahead LOOP
    RETURN NEXT ensure_click_events_partition((current_date + (i || ' month')::interval)::date);
  END LOOP;
END;
$$ LANGUAGE plpgsql;

-- Drops partitions entirely older than the retention window.
--
-- DROP TABLE on a partition is a metadata operation: it reclaims a month of rows
-- instantly, where DELETE would rewrite the heap and leave the space to autovacuum. This
-- is the single largest operational argument for partitioning this table.
CREATE OR REPLACE FUNCTION prune_click_events_partitions(retain_days int DEFAULT 90)
RETURNS SETOF text AS $$
DECLARE
  cutoff date := (current_date - (retain_days || ' day')::interval)::date;
  part   record;
BEGIN
  FOR part IN
    SELECT c.relname,
           pg_get_expr(c.relpartbound, c.oid) AS bound
    FROM pg_class c
    JOIN pg_inherits i ON i.inhrelid = c.oid
    JOIN pg_class p ON p.oid = i.inhparent
    WHERE p.relname = 'click_events'
  LOOP
    -- Bound looks like: FOR VALUES FROM ('2026-01-01 00:00:00+00') TO ('2026-02-01 ...')
    IF (substring(part.bound from 'TO \(''([0-9-]+)'))::date <= cutoff THEN
      EXECUTE format('DROP TABLE %I', part.relname);
      RETURN NEXT part.relname;
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql;

-- Bootstrap: this month plus two ahead.
SELECT ensure_click_events_partitions(2);
