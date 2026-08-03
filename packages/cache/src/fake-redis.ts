import type { Redis } from 'ioredis';

/**
 * An in-memory stand-in implementing only the commands LinkCache actually issues.
 *
 * Deliberately not a mock library: the tests that matter here are about behaviour under
 * expiry, failure and concurrency, and asserting on call counts would test the
 * implementation rather than the contract. This double can also be told to start failing
 * mid-test, which is how the fail-open path is covered without a container.
 */
export class FakeRedis {
  private readonly store = new Map<string, { value: string; expiresAt: number }>();
  private readonly bloom = new Set<string>();

  /** When set, every command rejects — simulating an unreachable Redis. */
  failing = false;

  /** Commands issued, for the assertions that genuinely are about round trips. */
  readonly calls: string[] = [];

  published: { channel: string; message: string }[] = [];

  private now = () => Date.now();

  /** Overrides the clock so TTL expiry can be tested without waiting. */
  useClock(clock: () => number): void {
    this.now = clock;
  }

  private guard(command: string): void {
    this.calls.push(command);
    if (this.failing) {
      throw new Error('connection refused');
    }
  }

  private live(key: string): string | null {
    const entry = this.store.get(key);
    if (entry === undefined) return null;
    if (entry.expiresAt <= this.now()) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  get(key: string): Promise<string | null> {
    this.guard(`get ${key}`);
    return Promise.resolve(this.live(key));
  }

  set(key: string, value: string, _mode: 'EX', ttlSeconds: number): Promise<'OK'> {
    this.guard(`set ${key}`);
    this.store.set(key, { value, expiresAt: this.now() + ttlSeconds * 1_000 });
    return Promise.resolve('OK');
  }

  del(key: string): Promise<number> {
    this.guard(`del ${key}`);
    return Promise.resolve(this.store.delete(key) ? 1 : 0);
  }

  exists(key: string): Promise<number> {
    this.guard(`exists ${key}`);
    return Promise.resolve(this.live(key) === null ? 0 : 1);
  }

  publish(channel: string, message: string): Promise<number> {
    this.guard(`publish ${channel}`);
    this.published.push({ channel, message });
    return Promise.resolve(1);
  }

  call(command: string, key: string, item: string): Promise<number> {
    this.guard(`${command} ${item}`);

    if (command === 'BF.ADD') {
      const added = this.bloom.has(item) ? 0 : 1;
      this.bloom.add(item);
      // Real Redis creates the filter key on first add, and enableBloomIfReady checks
      // for its existence. Without this the double would report a filter that is not
      // there and the Bloom pre-check would silently never engage.
      this.store.set(key, { value: 'bloom', expiresAt: Number.POSITIVE_INFINITY });
      return Promise.resolve(added);
    }

    if (command === 'BF.EXISTS') {
      return Promise.resolve(this.bloom.has(item) ? 1 : 0);
    }

    throw new Error(`FakeRedis does not implement ${command}`);
  }

  /** Test helper: mark a key present without going through set(). */
  seed(key: string, value: string, ttlSeconds = 3_600): void {
    this.store.set(key, { value, expiresAt: this.now() + ttlSeconds * 1_000 });
  }

  /** Test helper: what is actually stored, ignoring expiry. */
  peek(key: string): string | undefined {
    return this.store.get(key)?.value;
  }

  /** Test helper: wipe everything, as a Redis restart without persistence would. */
  reset(): void {
    this.store.clear();
    this.bloom.clear();
    this.published = [];
  }

  asRedis(): Redis {
    return this as unknown as Redis;
  }
}
