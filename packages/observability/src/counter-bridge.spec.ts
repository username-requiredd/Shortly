import { Counter, Registry } from 'prom-client';
import { CounterBridge } from './counter-bridge';

describe('CounterBridge', () => {
  let registry: Registry;
  let counter: Counter<'layer'>;
  let bridge: CounterBridge;

  beforeEach(() => {
    registry = new Registry();
    counter = new Counter({
      name: 'test_total',
      help: 'test',
      labelNames: ['layer'],
      registers: [registry],
    });
    bridge = new CounterBridge(counter);
  });

  async function valueOf(layer: string): Promise<number> {
    const metric = await counter.get();
    return metric.values.find((v) => v.labels.layer === layer)?.value ?? 0;
  }

  it('turns a running total into increments', async () => {
    bridge.observe({ layer: 'l1' }, 10);
    expect(await valueOf('l1')).toBe(10);

    bridge.observe({ layer: 'l1' }, 25);
    expect(await valueOf('l1')).toBe(25);
  });

  it('does not double count when a total is unchanged between scrapes', async () => {
    bridge.observe({ layer: 'l1' }, 10);
    bridge.observe({ layer: 'l1' }, 10);
    bridge.observe({ layer: 'l1' }, 10);
    expect(await valueOf('l1')).toBe(10);
  });

  it('treats a total that moves backwards as a restart, not a negative delta', async () => {
    // Counter.inc() throws on a negative value, so getting this wrong is not a subtle
    // reporting error — it takes down the /metrics endpoint the moment a process restarts.
    bridge.observe({ layer: 'l1' }, 1_000);
    expect(() => bridge.observe({ layer: 'l1' }, 7)).not.toThrow();
    expect(await valueOf('l1')).toBe(1_007);
  });

  it('tracks label sets independently', async () => {
    bridge.observe({ layer: 'l1' }, 5);
    bridge.observe({ layer: 'l2' }, 3);
    bridge.observe({ layer: 'l1' }, 9);

    expect(await valueOf('l1')).toBe(9);
    expect(await valueOf('l2')).toBe(3);
  });
});
