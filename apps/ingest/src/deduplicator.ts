import type { Redis } from 'ioredis';

/**
 * Cheap pre-filter for events already processed.
 *
 * This is an optimisation, not the guarantee. The authority is the per-partition unique
 * index on `click_events.event_id` plus `ON CONFLICT DO NOTHING` — Redis only saves the
 * database round trip for the common case of an immediate redelivery.
 *
 * The ordering matters and is the opposite of the obvious one. `SET NX` as the *check*
 * would mark an event seen before it was written, so a failed insert followed by a
 * redelivery would find the marker, skip the event, and lose it silently. Marking happens
 * only after the write has succeeded.
 */
export class Deduplicator {
  constructor(
    private readonly redis: Redis | null,
    private readonly ttlSeconds = 3_600,
    private readonly onError: (message: string) => void = () => undefined,
  ) {}

  private key(eventId: string): string {
    return `dedupe:event:${eventId}`;
  }

  /** Returns the subset of ids Redis has not seen. Fails open: on error, nothing filtered. */
  async unseen(eventIds: string[]): Promise<Set<string>> {
    if (this.redis === null || eventIds.length === 0) {
      return new Set(eventIds);
    }

    try {
      const pipeline = this.redis.pipeline();
      for (const id of eventIds) {
        pipeline.exists(this.key(id));
      }

      const results = await pipeline.exec();
      const out = new Set<string>();

      eventIds.forEach((id, index) => {
        const entry = results?.[index];
        // [error, value]. Treat anything unexpected as "not seen" — a false negative
        // costs one ON CONFLICT no-op, a false positive would drop a real event.
        if (entry === undefined || entry[0] !== null || entry[1] !== 1) {
          out.add(id);
        }
      });

      return out;
    } catch (error) {
      this.onError(
        `dedupe lookup failed, falling through to the database: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return new Set(eventIds);
    }
  }

  /** Called only after a successful write. */
  async markSeen(eventIds: string[]): Promise<void> {
    if (this.redis === null || eventIds.length === 0) return;

    try {
      const pipeline = this.redis.pipeline();
      for (const id of eventIds) {
        pipeline.set(this.key(id), '1', 'EX', this.ttlSeconds, 'NX');
      }
      await pipeline.exec();
    } catch (error) {
      // Losing a marker costs an ON CONFLICT no-op later. Not worth failing a batch.
      this.onError(
        `dedupe marking failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
