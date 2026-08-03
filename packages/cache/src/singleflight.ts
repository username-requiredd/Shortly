/**
 * Collapses concurrent calls for the same key into one execution.
 *
 * The scenario this exists for: a popular link's cache entry expires, and in the
 * milliseconds before it is repopulated, five hundred in-flight requests all miss and all
 * decide to query the database. Postgres receives five hundred identical queries for one
 * row. With singleflight it receives one, and the other 499 await the same promise.
 *
 * This is per-process. Across N instances the worst case is N concurrent queries rather
 * than one, which is a completely different order of problem. A cross-instance Redis lock
 * would close that gap, and is deliberately not built here: it adds a round trip to the
 * miss path to solve a problem that has not been measured yet. See
 * docs/adr/0005-fail-open-cache-policy.md.
 */
export class Singleflight<T> {
  private readonly inflight = new Map<string, Promise<T>>();

  /** Number of calls currently sharing a result. Exposed for tests and metrics. */
  get size(): number {
    return this.inflight.size;
  }

  async do(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);

    if (existing !== undefined) {
      return existing;
    }

    let promise: Promise<T>;
    try {
      promise = fn();
    } catch (error) {
      // A synchronous throw from fn must not leave a hole where the entry should be.
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }

    const tracked = promise.finally(() => {
      this.inflight.delete(key);
    });

    // Store the chained promise: every waiter gets the same settlement, and the map entry
    // is removed exactly once regardless of how many callers are attached.
    this.inflight.set(key, tracked);

    return tracked;
  }
}
