-- GET /me/stats, third attempt. Phase 5 took it from 13,938 ms to 1,790 ms p50 by adding two
-- coarser grains; the target is 200 ms and it is still ~9x over. This migration is the
-- "top-N and active-link count materialised per standard window" that Phase 5's notes and
-- PLAN.md §17 both name as the remaining fix.
--
-- Why the previous grain is not enough. click_rollups_link_daily is already collapsed to
-- (day, link, is_bot), but /me/stats asks two questions that no amount of collapsing along
-- *dimensions* can make cheap, because they are aggregations across *links*:
--
--   count(DISTINCT link_id) over the window  — measured at 4.9 s
--   top 10 by sum(count) GROUP BY link_id    — measured at 15.2 s
--
-- Both have to touch every row for every link active in the window: ~1.9M rows for 30 days.
-- Ranking 100k links over an arbitrary window means reading all of them, and there is no
-- index that changes that. The only way to make it cheap at read time is to not do it at
-- read time.
--
-- So these two tables hold the *answers*, recomputed on a timer by the aggregator, for the
-- handful of trailing windows the dashboard actually offers. A request for one of those
-- windows becomes a lookup of at most eleven rows. A request for any other window still runs
-- the live query against click_rollups_link_daily and is still correct, just slower — the
-- fallback is a slower rollup read, never a read of raw click_events, which Phase 5
-- established would be a bug rather than a slow path.
--
-- Note on `include_bots`. It is not the same as the `is_bot` column. `is_bot` labels a row;
-- `include_bots` selects a *filter mode* — either both kinds of row are summed, or only the
-- human ones are. The endpoint has exactly these two modes, so each window is materialised
-- twice rather than being keyed by a column that would not answer the question.

CREATE TABLE IF NOT EXISTS click_rollups_workspace_window (
  window_days  smallint    NOT NULL,
  include_bots boolean     NOT NULL,

  -- The window the numbers below actually describe, stored rather than recomputed. A reader
  -- must be able to check that the snapshot covers the window it is being used to answer:
  -- if the aggregator has been down since yesterday, `to_day` says so and the row can be
  -- rejected instead of quietly serving a stale answer as a current one.
  from_day     date        NOT NULL,
  to_day       date        NOT NULL,

  total_clicks bigint      NOT NULL DEFAULT 0,
  active_links bigint      NOT NULL DEFAULT 0,
  computed_at  timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (window_days, include_bots)
);

COMMENT ON TABLE click_rollups_workspace_window IS
  'Materialised /me/stats scalars per standard trailing window. Refreshed by the aggregator.';

CREATE TABLE IF NOT EXISTS click_rollups_workspace_top_links (
  window_days  smallint NOT NULL,
  include_bots boolean  NOT NULL,
  rank         smallint NOT NULL,
  link_id      uuid     NOT NULL,
  clicks       bigint   NOT NULL,

  PRIMARY KEY (window_days, include_bots, rank)
);

COMMENT ON TABLE click_rollups_workspace_top_links IS
  'Materialised /me/stats top-N per standard trailing window. Refreshed by the aggregator.';

-- The refresh.
--
-- Deliberately a function in the database rather than a query in the aggregator. It is one
-- statement per window over tables the aggregator has just written, and shipping ~1.9M rows
-- to a Node process to sum them there would be the N+1 mistake at a larger grain.
--
-- Not a materialised view, for two reasons. REFRESH MATERIALIZED VIEW CONCURRENTLY needs a
-- unique index and still rewrites the whole relation, and a view cannot express "the last 30
-- days" without embedding current_date, which would make the view definition itself depend
-- on when it was last refreshed. Two ordinary tables and an explicit upsert say what is
-- happening.
CREATE OR REPLACE FUNCTION refresh_workspace_windows(windows smallint[] DEFAULT ARRAY[1, 7, 30, 90]::smallint[])
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  w         smallint;
  bots      boolean;
  d_from    date;
  d_to      date;
  refreshed integer := 0;
BEGIN
  d_to := current_date;

  FOREACH w IN ARRAY windows LOOP
    d_from := d_to - w;

    FOREACH bots IN ARRAY ARRAY[true, false] LOOP
      -- Scalars. One pass over the window, both answers from it.
      INSERT INTO click_rollups_workspace_window
        (window_days, include_bots, from_day, to_day, total_clicks, active_links, computed_at)
      SELECT w, bots, d_from, d_to,
             coalesce(sum(count), 0)::bigint,
             count(DISTINCT link_id)::bigint,
             now()
      FROM click_rollups_link_daily
      WHERE bucket_day >= d_from AND bucket_day <= d_to
        AND (bots OR is_bot = false)
      ON CONFLICT (window_days, include_bots) DO UPDATE
        SET from_day     = excluded.from_day,
            to_day       = excluded.to_day,
            total_clicks = excluded.total_clicks,
            active_links = excluded.active_links,
            computed_at  = excluded.computed_at;

      -- Top N. Deleted and reinserted rather than upserted: a link that has dropped out of
      -- the top ten must disappear, and an upsert keyed by rank would leave its row behind
      -- under a rank that no longer belongs to it.
      DELETE FROM click_rollups_workspace_top_links
      WHERE window_days = w AND include_bots = bots;

      INSERT INTO click_rollups_workspace_top_links
        (window_days, include_bots, rank, link_id, clicks)
      SELECT w, bots, row_number() OVER (ORDER BY clicks DESC, link_id)::smallint, link_id, clicks
      FROM (
        SELECT link_id, sum(count)::bigint AS clicks
        FROM click_rollups_link_daily
        WHERE bucket_day >= d_from AND bucket_day <= d_to
          AND (bots OR is_bot = false)
        GROUP BY link_id
        -- Ordered by link_id as a tiebreak so the ranking is deterministic. Without it two
        -- links on equal clicks can swap places between refreshes, which reads as data
        -- flapping in the dashboard.
        ORDER BY clicks DESC, link_id
        LIMIT 10
      ) ranked;

      refreshed := refreshed + 1;
    END LOOP;
  END LOOP;

  RETURN refreshed;
END;
$$;

COMMENT ON FUNCTION refresh_workspace_windows(smallint[]) IS
  'Recomputes the materialised /me/stats windows. Called on a timer by the aggregator.';
