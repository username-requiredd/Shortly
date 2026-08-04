import fc from 'fast-check';
import { RingBuffer } from './ring-buffer';

describe('RingBuffer', () => {
  it('returns items oldest first', () => {
    const buffer = new RingBuffer<number>(10);
    for (const n of [1, 2, 3]) buffer.push(n);

    expect(buffer.drain(10)).toEqual([1, 2, 3]);
    expect(buffer.size).toBe(0);
  });

  it('drops the oldest when full, never the newest', () => {
    // When the buffer is full the flusher is behind, and the recent events are the ones
    // still worth having. Dropping the newest would mean it never catches up to current.
    const buffer = new RingBuffer<number>(3);
    for (const n of [1, 2, 3, 4, 5]) buffer.push(n);

    expect(buffer.drain(10)).toEqual([3, 4, 5]);
    expect(buffer.droppedTotal).toBe(2);
  });

  it('reports whether a push displaced something', () => {
    const buffer = new RingBuffer<number>(2);

    expect(buffer.push(1)).toBe(true);
    expect(buffer.push(2)).toBe(true);
    expect(buffer.push(3)).toBe(false);
  });

  it('never exceeds capacity, whatever the sequence of pushes and drains', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 50 }),
        fc.array(fc.oneof(fc.integer({ min: 0, max: 1000 }), fc.constant('drain' as const)), {
          maxLength: 500,
        }),
        (capacity, operations) => {
          const buffer = new RingBuffer<number>(capacity);

          for (const operation of operations) {
            if (operation === 'drain') {
              buffer.drain(7);
            } else {
              buffer.push(operation);
            }
            expect(buffer.size).toBeLessThanOrEqual(capacity);
            expect(buffer.size).toBeGreaterThanOrEqual(0);
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  it('preserves order across wraps', () => {
    const buffer = new RingBuffer<number>(4);
    for (const n of [1, 2, 3]) buffer.push(n);
    expect(buffer.drain(2)).toEqual([1, 2]);

    for (const n of [4, 5, 6]) buffer.push(n);
    expect(buffer.drain(10)).toEqual([3, 4, 5, 6]);
  });

  it('drains at most what it holds', () => {
    const buffer = new RingBuffer<number>(5);
    buffer.push(1);

    expect(buffer.drain(100)).toEqual([1]);
    expect(buffer.drain(100)).toEqual([]);
  });

  it('rejects a nonsensical capacity', () => {
    expect(() => new RingBuffer<number>(0)).toThrow(RangeError);
    expect(() => new RingBuffer<number>(-1)).toThrow(RangeError);
  });
});
