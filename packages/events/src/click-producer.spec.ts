import type { Producer } from 'kafkajs';
import { createRawClickEvent, type RawClickEvent } from './click-event';
import { ClickProducer } from './click-producer';
import { TOPICS } from './topics';

const event = (): RawClickEvent =>
  createRawClickEvent({
    linkId: '019fc3db-0152-7fce-9314-0685781e082c',
    shortCode: 'JTcwrPw',
    ip: '203.0.113.9',
    userAgent: 'Mozilla/5.0',
    referrer: null,
    acceptLanguage: 'en',
  });

interface SendPayload {
  topic: string;
  acks: number;
  messages: { key: string; value: string; headers?: Record<string, string> }[];
}

type SendMock = jest.Mock<Promise<void>, [SendPayload]>;

function fakeProducer(): { producer: Producer; send: SendMock } {
  const send = jest.fn<Promise<void>, [SendPayload]>().mockResolvedValue(undefined);
  return { producer: { send } as unknown as Producer, send };
}

describe('ClickProducer', () => {
  it('emit is synchronous and returns nothing', () => {
    const { producer } = fakeProducer();
    const clicks = new ClickProducer({ producer, flushIntervalMs: 10_000 });

    // The contract the redirect path depends on: no promise, nothing to await, nothing
    // that can throw into a request handler.
    expect(clicks.emit(event())).toBeUndefined();
    expect(clicks.stats.buffered).toBe(1);
  });

  it('does not touch Kafka until a flush', () => {
    const { producer, send } = fakeProducer();
    const clicks = new ClickProducer({ producer, batchSize: 100, flushIntervalMs: 10_000 });

    for (let i = 0; i < 50; i += 1) clicks.emit(event());

    expect(send).not.toHaveBeenCalled();
  });

  it('sends one batch per batchSize, keyed by link', async () => {
    const { producer, send } = fakeProducer();
    const clicks = new ClickProducer({ producer, batchSize: 10, flushIntervalMs: 10_000 });

    for (let i = 0; i < 10; i += 1) clicks.emit(event());
    await clicks.flush();

    expect(send).toHaveBeenCalledTimes(1);
    const call = send.mock.calls[0]?.[0];
    expect(call?.topic).toBe(TOPICS.raw);
    expect(call?.acks).toBe(1);
    expect(call?.messages).toHaveLength(10);
    expect(call?.messages[0]?.key).toBe('019fc3db-0152-7fce-9314-0685781e082c');
  });

  it('captures trace headers at emit, not at flush', async () => {
    // The distinction the whole design turns on. A batch is flushed up to 200 ms after the
    // request that produced it ended, so asking for the trace context at send time would
    // attribute every click to the flush timer. Two emits under different contexts must
    // therefore produce two different traceparents on the same batch.
    const { producer, send } = fakeProducer();
    let current = 'a';
    const clicks = new ClickProducer({
      producer,
      batchSize: 10,
      flushIntervalMs: 10_000,
      captureHeaders: () => ({ traceparent: current }),
    });

    clicks.emit(event());
    current = 'b';
    clicks.emit(event());
    current = 'at-flush-time';

    await clicks.flush();

    const messages = send.mock.calls[0]?.[0].messages;
    expect(messages?.[0]?.headers).toEqual({ traceparent: 'a' });
    expect(messages?.[1]?.headers).toEqual({ traceparent: 'b' });
  });

  it('sends no headers key at all when nothing is tracing', async () => {
    const { producer, send } = fakeProducer();
    const clicks = new ClickProducer({ producer, batchSize: 10, flushIntervalMs: 10_000 });

    clicks.emit(event());
    await clicks.flush();

    const message = send.mock.calls[0]?.[0].messages[0];
    expect(message).toBeDefined();
    // Not `headers: undefined` — kafkajs would still serialise a header block for it.
    expect(message !== undefined && 'headers' in message).toBe(false);
  });

  it('drops the oldest rather than blocking when the buffer is full', () => {
    const { producer } = fakeProducer();
    const clicks = new ClickProducer({
      producer,
      capacity: 10,
      batchSize: 1_000,
      flushIntervalMs: 10_000,
    });

    for (let i = 0; i < 25; i += 1) clicks.emit(event());

    // A link shortener that stops redirecting because its analytics pipeline is unhealthy
    // has failed at the only thing it must do.
    expect(clicks.stats.buffered).toBe(10);
    expect(clicks.stats.droppedTotal).toBe(15);
  });

  it('survives a broker failure without throwing at the caller', async () => {
    const send = jest.fn().mockRejectedValue(new Error('broker unreachable'));
    const producer = { send } as unknown as Producer;
    const errors: string[] = [];
    const clicks = new ClickProducer({
      producer,
      batchSize: 5,
      flushIntervalMs: 10_000,
      onError: (message) => errors.push(message),
    });

    for (let i = 0; i < 5; i += 1) clicks.emit(event());
    await expect(clicks.flush()).resolves.toBe(0);

    expect(clicks.stats.flushFailures).toBe(1);
    expect(errors[0]).toContain('broker unreachable');
  });

  it('has sent every accepted event once shutdown completes', async () => {
    // This is what makes "zero loss on clean shutdown" true rather than aspirational.
    // Note that emit() already triggers a flush once a batch has accumulated, so some
    // events are gone before shutdown starts — what matters is the total, not which
    // flush carried them.
    const { producer } = fakeProducer();
    const clicks = new ClickProducer({ producer, batchSize: 100, flushIntervalMs: 10_000 });

    for (let i = 0; i < 250; i += 1) clicks.emit(event());
    await clicks.drainAndStop();

    expect(clicks.stats.producedTotal).toBe(250);
    expect(clicks.stats.droppedTotal).toBe(0);
    expect(clicks.stats.buffered).toBe(0);
  });

  it('stops accepting once shutdown has begun', async () => {
    const { producer } = fakeProducer();
    const clicks = new ClickProducer({ producer, flushIntervalMs: 10_000 });

    await clicks.drainAndStop();
    clicks.emit(event());

    // Accepting an event we have already promised to drain would lose it.
    expect(clicks.stats.buffered).toBe(0);
  });

  it('does not run two flushes at once', async () => {
    let release!: () => void;
    const send = jest.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const clicks = new ClickProducer({
      producer: { send } as unknown as Producer,
      batchSize: 5,
      flushIntervalMs: 10_000,
    });

    for (let i = 0; i < 5; i += 1) clicks.emit(event());

    const first = clicks.flush();
    const second = clicks.flush();

    release();
    await Promise.all([first, second]);

    // Overlapping flushes would reorder events within a partition.
    expect(send).toHaveBeenCalledTimes(1);
  });
});
