/**
 * Histogram bucket boundaries, in seconds.
 *
 * A Prometheus histogram cannot answer a question its buckets do not resolve.
 * `histogram_quantile` interpolates linearly *inside* the bucket a quantile falls into, so
 * the error on any estimate is bounded by the width of that bucket and nothing else — no
 * amount of traffic improves it. prom-client's defaults start at 5 ms and step to 10 s,
 * which is a sensible spread for an ordinary web service and useless here: this project's
 * redirect p50 is under 1 ms and its p99 is a few milliseconds, so *every* observation
 * lands in the first bucket and the reported p99 is a linear guess across `(0, 5 ms]`.
 *
 * bench/histogram-buckets.mjs replays recorded redirect latencies through both sets and
 * reports the estimate error against the true quantile, so the numbers in
 * docs/observability.md are measured rather than asserted.
 */

/**
 * prom-client's defaults, restated here so the comparison benchmark imports the same
 * array the library would have used rather than a hand-copied approximation of it.
 */
export const PROM_CLIENT_DEFAULT_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

/**
 * The redirect hot path. Dense from 0.5 ms to 25 ms because that is the whole of the
 * measured distribution and the range both §2 targets live in (p50 < 3 ms, p99 < 15 ms),
 * with a coarse tail out to 1 s so a pathological request is still counted somewhere
 * rather than falling into `+Inf` with no shape at all.
 */
export const REDIRECT_BUCKETS = [
  0.0005, 0.00075, 0.001, 0.0015, 0.002, 0.003, 0.004, 0.005, 0.0075, 0.01, 0.015, 0.025, 0.05, 0.1,
  0.25, 1,
] as const;

/**
 * The API. Two orders of magnitude slower than a redirect and with a target that matters
 * at 200 ms (§2: analytics p95 < 200 ms), so there is a boundary exactly there — an alert
 * on "p95 over the target" is only as trustworthy as the presence of a bucket edge at the
 * threshold it compares against.
 */
export const API_BUCKETS = [
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.15, 0.2, 0.3, 0.5, 1, 2.5, 5,
] as const;

/** Ingest batch handling: a database write of up to a few hundred rows. */
export const BATCH_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30] as const;

/**
 * Event age — `occurred_at` to the moment the row is durably written. §2 asks for
 * "event visible in analytics < 5 s p95", so the boundaries are placed to resolve
 * *around* 5 s rather than to span the whole range evenly.
 */
export const EVENT_AGE_BUCKETS = [0.1, 0.25, 0.5, 1, 2, 3, 5, 7.5, 10, 30, 60, 300] as const;

/** Mutable copies: prom-client's typings take `number[]`, and these are shared constants. */
export function buckets(boundaries: readonly number[]): number[] {
  return [...boundaries];
}
