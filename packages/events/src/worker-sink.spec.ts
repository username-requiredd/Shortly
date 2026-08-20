import { createRawClickEvent, type RawClickEvent } from './click-event';
import { ClickProducer } from './click-producer';
import type { BufferedClick } from './click-sink';
import { WorkerSink, type WorkerChannel } from './worker-sink';
import type { FromWorker, ToWorker } from './click-producer-worker';

const event = (): RawClickEvent =>
  createRawClickEvent({
    linkId: '019fc3db-0152-7fce-9314-0685781e082c',
    shortCode: 'JTcwrPw',
    ip: '203.0.113.9',
    userAgent: 'Mozilla/5.0',
    referrer: null,
    acceptLanguage: 'en',
  });

/**
 * Stands in for the worker thread. Records what it was posted and lets a test decide when
 * — and whether — each batch is acknowledged, which is the part that matters: the real
 * thread's timing is not reproducible and is not what these assertions are about.
 */
class FakeWorker implements WorkerChannel {
  readonly posted: ToWorker[] = [];
  spawns = 0;
  terminated = false;

  /**
   * On by default, because that is what a working worker does: a batch is acknowledged
   * without the test having to pump anything. Tests that need to observe the unacknowledged
   * state turn it off. Hand-pumping microtasks instead made two of these tests hang on
   * their own scheduling rather than on the behaviour under test.
   */
  constructor(private readonly autoAck = true) {}

  private messageHandler: ((message: FromWorker) => void) | null = null;
  private exitHandler: (() => void) | null = null;

  post(message: ToWorker): void {
    this.posted.push(message);
    if (this.autoAck && message.type === 'batch') {
      queueMicrotask(() => this.messageHandler?.({ type: 'sent', id: message.id }));
    }
  }

  onMessage(handler: (message: FromWorker) => void): void {
    this.messageHandler = handler;
  }

  onExit(handler: () => void): void {
    this.exitHandler = handler;
  }

  terminate(): Promise<void> {
    this.terminated = true;
    return Promise.resolve();
  }

  emitReady(): void {
    this.messageHandler?.({ type: 'ready' });
  }

  ackAll(): void {
    for (const message of this.posted) {
      if (message.type === 'batch') this.messageHandler?.({ type: 'sent', id: message.id });
    }
  }

  failLast(reason: string): void {
    const last = [...this.posted].reverse().find((message) => message.type === 'batch');
    if (last?.type === 'batch') {
      this.messageHandler?.({ type: 'failed', id: last.id, message: reason });
    }
  }

  die(): void {
    this.exitHandler?.();
  }

  get batches(): BufferedClick[][] {
    return this.posted
      .filter((m): m is Extract<ToWorker, { type: 'batch' }> => m.type === 'batch')
      .map((m) => m.batch);
  }
}

function sinkWith(worker: FakeWorker, onError?: (message: string) => void): WorkerSink {
  return new WorkerSink({
    brokers: ['redpanda:9092'],
    onError,
    respawnCooldownMs: 0,
    spawn: () => {
      worker.spawns += 1;
      // Ready is reported asynchronously by a real worker, so report it that way here too:
      // a fake that resolves synchronously would hide an await the production path needs.
      queueMicrotask(() => worker.emitReady());
      return worker;
    },
  });
}

describe('WorkerSink', () => {
  it('resolves a send only once the worker acknowledges it', async () => {
    const worker = new FakeWorker(false);
    const sink = sinkWith(worker);
    await sink.start();

    let settled = false;
    const sending = sink.send([{ event: event(), headers: undefined }]).then(() => {
      settled = true;
    });

    // The batch is on its way, and nothing has confirmed it. Resolving here instead would
    // make drainAndStop return before the events were durable, which is the whole
    // guarantee it exists to provide.
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(worker.batches).toHaveLength(1);

    worker.ackAll();
    await sending;
    expect(settled).toBe(true);
  });

  it('rejects a send the worker reports as failed', async () => {
    const worker = new FakeWorker(false);
    const sink = sinkWith(worker);
    await sink.start();

    const sending = sink.send([{ event: event(), headers: undefined }]);
    await Promise.resolve();
    worker.failLast('broker unreachable');

    await expect(sending).rejects.toThrow('broker unreachable');
  });

  it('rejects everything in flight when the worker dies, rather than hanging', async () => {
    const worker = new FakeWorker(false);
    const errors: string[] = [];
    const sink = sinkWith(worker, (message) => errors.push(message));
    await sink.start();

    const sending = sink.send([{ event: event(), headers: undefined }]);
    await Promise.resolve();
    worker.die();

    // A promise that never settles would wedge ClickProducer's flush loop permanently:
    // `flushing` stays true and no later flush ever runs again.
    await expect(sending).rejects.toThrow('exited');
    expect(errors.join(' ')).toContain('respawned');
  });

  it('respawns on the next send after the worker dies', async () => {
    const worker = new FakeWorker();
    const sink = sinkWith(worker);
    await sink.start();
    expect(worker.spawns).toBe(1);

    worker.die();

    await sink.send([{ event: event(), headers: undefined }]);

    expect(worker.spawns).toBe(2);
  });

  it('does not respawn faster than the cooldown', async () => {
    const worker = new FakeWorker();
    const sink = new WorkerSink({
      brokers: ['redpanda:9092'],
      respawnCooldownMs: 60_000,
      spawn: () => {
        worker.spawns += 1;
        queueMicrotask(() => worker.emitReady());
        return worker;
      },
    });
    await sink.start();
    worker.die();

    // A worker that crashes on every batch must not become a spawn loop competing with
    // the request path for the CPU it was moved off the request path to protect.
    await expect(sink.send([{ event: event(), headers: undefined }])).rejects.toThrow('cooldown');
    expect(worker.spawns).toBe(1);
  });

  it('drains through the sink and stops the worker last', async () => {
    const worker = new FakeWorker();
    const sink = sinkWith(worker);
    await sink.start();

    const clicks = new ClickProducer({ sink, batchSize: 10, flushIntervalMs: 10_000 });
    for (let i = 0; i < 25; i += 1) clicks.emit(event());

    await clicks.drainAndStop();

    // Not drainAndStop's return value: that counts only what its own final flush sent, and
    // emit() had already triggered flushes at 10 and 20. What the shutdown guarantee is
    // actually about is that every accepted event reached the worker, in batches of 10,
    // 10 and 5.
    expect(clicks.stats.producedTotal).toBe(25);
    expect(worker.batches.flat()).toHaveLength(25);

    // Order matters: terminating before the final acknowledgement is exactly how "zero
    // loss on clean shutdown" would quietly stop being true.
    expect(worker.posted.at(-1)).toEqual({ type: 'stop' });
    expect(worker.terminated).toBe(true);
  });
});
