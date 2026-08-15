import type { Counter } from 'prom-client';

/**
 * Publishes an externally-owned running total as a real Prometheus counter.
 *
 * The cache, the click producer and the two consumers all keep their own plain-object
 * counters, and they were written before there was any metrics library in the repo. The
 * cheap thing to do is expose those totals as gauges, but `rate()` and `increase()` over a
 * gauge silently lose every counter reset — which is precisely the case that matters,
 * because a reset is a process restart and a restart during an incident is the thing you
 * are looking at the graph to find out about.
 *
 * So the totals stay where they are, on the hot path, costing one integer increment, and
 * this converts them into counter increments at scrape time by differencing. A total that
 * moves backwards is read as a restart and contributes its whole new value, matching what
 * Prometheus itself does with a counter reset.
 */
export class CounterBridge {
  private readonly last = new Map<string, number>();

  constructor(private readonly counter: Counter<string>) {}

  /** Call from a collect() callback with the current running total. */
  observe(labels: Record<string, string>, total: number): void {
    const key = JSON.stringify(labels, Object.keys(labels).sort());
    const previous = this.last.get(key) ?? 0;
    this.last.set(key, total);

    const delta = total < previous ? total : total - previous;
    if (delta > 0) {
      this.counter.inc(labels, delta);
    }
  }
}
