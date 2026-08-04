/**
 * A fixed-capacity ring buffer that drops the oldest entry when full.
 *
 * This is the piece that keeps the redirect path honest. Click events are written here
 * synchronously — no await, no backpressure, no possibility of the producer making a
 * redirect slower. If Kafka is down or slow the buffer fills and the oldest events are
 * discarded, and that is the correct behaviour for this product: a link shortener that
 * stops redirecting because its analytics pipeline is unhealthy has failed at the only
 * thing it must do.
 *
 * Drop-oldest rather than drop-newest, deliberately. When the buffer is full the flusher
 * is behind, and the events most likely to still be useful are the recent ones. Dropping
 * the newest would also mean the buffer never recovers a current view.
 */
export class RingBuffer<T> {
  private readonly items: (T | undefined)[];
  private head = 0;
  private tail = 0;
  private count = 0;

  /** Total events discarded because the buffer was full. Exported as a metric. */
  private dropped = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError(`capacity must be a positive integer, received ${capacity}`);
    }
    this.items = new Array<T | undefined>(capacity);
  }

  get size(): number {
    return this.count;
  }

  get droppedTotal(): number {
    return this.dropped;
  }

  get isFull(): boolean {
    return this.count === this.capacity;
  }

  /** Returns false if this push discarded an older event to make room. */
  push(item: T): boolean {
    let accepted = true;

    if (this.count === this.capacity) {
      // Discard the oldest.
      this.items[this.tail] = undefined;
      this.tail = (this.tail + 1) % this.capacity;
      this.count -= 1;
      this.dropped += 1;
      accepted = false;
    }

    this.items[this.head] = item;
    this.head = (this.head + 1) % this.capacity;
    this.count += 1;

    return accepted;
  }

  /** Removes and returns up to `max` items, oldest first. */
  drain(max: number): T[] {
    const take = Math.min(max, this.count);
    const out: T[] = new Array<T>(take);

    for (let i = 0; i < take; i += 1) {
      out[i] = this.items[this.tail] as T;
      this.items[this.tail] = undefined;
      this.tail = (this.tail + 1) % this.capacity;
    }

    this.count -= take;
    return out;
  }
}
