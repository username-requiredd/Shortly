import { Registry } from 'prom-client';
import { ConsumerLagPoller } from './consumer-lag';
import type { LagAdmin } from './consumer-lag';
import { createConsumerLagGauge } from './metrics';

function fakeAdmin(overrides: Partial<LagAdmin> = {}): LagAdmin {
  return {
    fetchTopicOffsets: () =>
      Promise.resolve([
        { partition: 0, offset: '100', high: '100', low: '0' },
        { partition: 1, offset: '250', high: '250', low: '0' },
      ]),
    fetchOffsets: () =>
      Promise.resolve([
        {
          topic: 'clicks.raw',
          partitions: [
            { partition: 0, offset: '90' },
            { partition: 1, offset: '200' },
          ],
        },
      ]),
    ...overrides,
  };
}

describe('ConsumerLagPoller', () => {
  let registry: Registry;
  let gauge: ReturnType<typeof createConsumerLagGauge>;

  beforeEach(() => {
    registry = new Registry();
    gauge = createConsumerLagGauge(registry);
  });

  async function gaugeValue(partition: string): Promise<number | undefined> {
    const metric = await gauge.get();
    return metric.values.find((value) => value.labels.partition === partition)?.value;
  }

  it('reports high watermark minus committed offset, per partition', async () => {
    const poller = new ConsumerLagPoller({
      admin: fakeAdmin(),
      groupId: 'shortly-ingest',
      topic: 'clicks.raw',
      gauge,
    });

    const total = await poller.pollOnce();

    expect(await gaugeValue('0')).toBe(10);
    expect(await gaugeValue('1')).toBe(50);
    expect(total).toBe(60);
  });

  it('reports the retained backlog, not the whole history, for a group that never committed', async () => {
    // kafkajs returns -1 for "no committed offset". Treating that as 0 would report a
    // freshly-created group as being millions of messages behind, which would trip the
    // lag alert on every deploy of a new consumer group.
    const poller = new ConsumerLagPoller({
      admin: fakeAdmin({
        fetchTopicOffsets: () =>
          Promise.resolve([{ partition: 0, offset: '1000', high: '1000', low: '900' }]),
        fetchOffsets: () =>
          Promise.resolve([{ topic: 'clicks.raw', partitions: [{ partition: 0, offset: '-1' }] }]),
      }),
      groupId: 'brand-new',
      topic: 'clicks.raw',
      gauge,
    });

    expect(await poller.pollOnce()).toBe(100);
  });

  it('leaves the last known value in place when a poll fails', async () => {
    let calls = 0;
    const errors: string[] = [];
    const poller = new ConsumerLagPoller({
      admin: fakeAdmin({
        fetchTopicOffsets: () => {
          calls += 1;
          return calls === 1
            ? Promise.resolve([{ partition: 0, offset: '100', high: '100', low: '0' }])
            : Promise.reject(new Error('broker unreachable'));
        },
      }),
      groupId: 'shortly-ingest',
      topic: 'clicks.raw',
      gauge,
      onError: (message) => errors.push(message),
    });

    await poller.pollOnce();
    expect(await gaugeValue('0')).toBe(10);

    await poller.pollOnce();

    // Not zero. A gauge that falls to zero because the poller broke reads as "the backlog
    // cleared", which is the most dangerous thing this metric could say during an incident.
    expect(await gaugeValue('0')).toBe(10);
    expect(errors[0]).toContain('broker unreachable');
  });

  it('never reports negative lag', async () => {
    // A committed offset can briefly exceed the watermark this poll observed, because the
    // two admin calls are not a consistent snapshot.
    const poller = new ConsumerLagPoller({
      admin: fakeAdmin({
        fetchTopicOffsets: () =>
          Promise.resolve([{ partition: 0, offset: '100', high: '100', low: '0' }]),
        fetchOffsets: () =>
          Promise.resolve([{ topic: 'clicks.raw', partitions: [{ partition: 0, offset: '105' }] }]),
      }),
      groupId: 'shortly-ingest',
      topic: 'clicks.raw',
      gauge,
    });

    expect(await poller.pollOnce()).toBe(0);
    expect(await gaugeValue('0')).toBe(0);
  });

  it('ignores offsets reported for a topic it did not ask about', async () => {
    const poller = new ConsumerLagPoller({
      admin: fakeAdmin({
        fetchOffsets: () =>
          Promise.resolve([
            { topic: 'clicks.enriched', partitions: [{ partition: 0, offset: '99' }] },
            {
              topic: 'clicks.raw',
              partitions: [
                { partition: 0, offset: '90' },
                { partition: 1, offset: '200' },
              ],
            },
          ]),
      }),
      groupId: 'shortly-ingest',
      topic: 'clicks.raw',
      gauge,
    });

    expect(await poller.pollOnce()).toBe(60);
  });
});
