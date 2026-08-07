import { z } from 'zod';

/**
 * Dimensions the rollups can answer.
 *
 * Deliberately not city, os or browser, even though brief §11 lists them. Every dimension
 * is part of the rollup's primary key, so adding one multiplies the row count by its
 * cardinality. Country (~200), device (4) and referrer host (hundreds) are bounded.
 * Browser × OS × city is not: cities alone run to tens of thousands, and a rollup keyed on
 * them would be *larger* than the raw events it exists to avoid reading.
 *
 * Serving them would mean either a second narrower rollup per dimension, or querying
 * click_events — and querying raw events for a UI request is the one thing these tables
 * exist to prevent. Recorded as a limitation rather than quietly served from the wrong
 * table.
 */
export const breakdownDimensionSchema = z.enum(['country', 'device', 'referrer']);
export type BreakdownDimension = z.infer<typeof breakdownDimensionSchema>;

const isoDate = z.coerce.date();

export const analyticsRangeSchema = z
  .object({
    from: isoDate.optional(),
    to: isoDate.optional(),
    granularity: z.enum(['hour', 'day']).default('day'),
    /**
     * IANA zone. The user's "today" is not UTC's today, and a dashboard that disagrees
     * with the user's calendar is a bug report waiting to happen.
     */
    timezone: z.string().min(1).max(64).default('UTC'),
    /**
     * Bots are excluded by default. They are recorded and filterable, but a headline
     * click count inflated by crawlers is worse than useless — it is misleading.
     */
    includeBots: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
  })
  .strict();

export type AnalyticsRange = z.infer<typeof analyticsRangeSchema>;

export const breakdownQuerySchema = analyticsRangeSchema.extend({
  dimension: breakdownDimensionSchema,
  limit: z.coerce.number().int().min(1).max(500).default(50),
});

export type BreakdownQuery = z.infer<typeof breakdownQuerySchema>;

export interface TimeseriesPoint {
  bucket: string;
  clicks: number;
}

export interface BreakdownRow {
  value: string;
  clicks: number;
  share: number;
}

/**
 * Every analytics response carries this. Rollups are eventually consistent by design, and
 * a UI that cannot tell the difference between "zero clicks" and "the aggregator is thirty
 * seconds behind" will show the user a confident wrong answer.
 */
export interface Freshness {
  dataFreshnessSeconds: number | null;
}
