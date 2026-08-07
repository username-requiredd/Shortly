import type { Pool } from 'pg';
import { describeRetention, pruneOnce } from './retention';

/** A pool whose one connection records every statement it is given. */
function fakePool(responses: Record<string, { rows: unknown[] }>): {
  pool: Pool;
  statements: string[];
  released: number;
} {
  const statements: string[] = [];
  const state = { released: 0 };

  const client = {
    query: (sql: string): Promise<{ rows: unknown[] }> => {
      statements.push(sql);
      const key = Object.keys(responses).find((candidate) => sql.includes(candidate));
      return Promise.resolve(key === undefined ? { rows: [] } : responses[key]!);
    },
    release: (): void => {
      state.released += 1;
    },
  };

  const pool = { connect: () => Promise.resolve(client) } as unknown as Pool;
  return {
    pool,
    statements,
    get released(): number {
      return state.released;
    },
  };
}

describe('pruneOnce', () => {
  it('drops expired partitions and reports the rollup rows removed', async () => {
    const fake = fakePool({
      pg_try_advisory_lock: { rows: [{ acquired: true }] },
      prune_click_events_partitions: {
        rows: [
          { prune_click_events_partitions: 'click_events_2026_01' },
          { prune_click_events_partitions: 'click_events_2026_02' },
        ],
      },
      prune_click_rollups: { rows: [{ prune_click_rollups: '4213' }] },
    });

    const result = await pruneOnce(fake.pool, { rawDays: 90, hourlyMonths: 13 });

    expect(result.ran).toBe(true);
    expect(result.droppedPartitions).toEqual(['click_events_2026_01', 'click_events_2026_02']);
    expect(result.hourlyRowsDeleted).toBe(4213);
  });

  it('does nothing when another replica holds the lock', async () => {
    const fake = fakePool({ pg_try_advisory_lock: { rows: [{ acquired: false }] } });

    const result = await pruneOnce(fake.pool, { rawDays: 90, hourlyMonths: 13 });

    // Skipping is the correct outcome, not a failure: the replica that won the race is
    // doing the work, and blocking on the lock would park a connection on a DDL wait.
    expect(result.ran).toBe(false);
    expect(fake.statements.some((sql) => sql.includes('prune_click_events'))).toBe(false);
    // Critically, no unlock either — unlocking a lock this session never took logs a
    // warning on the server for every replica on every pass.
    expect(fake.statements.some((sql) => sql.includes('pg_advisory_unlock'))).toBe(false);
  });

  it('releases the advisory lock even when pruning throws', async () => {
    const fake = fakePool({
      pg_try_advisory_lock: { rows: [{ acquired: true }] },
      prune_click_rollups: { rows: [] },
    });

    // A connection returned to the pool still holding the lock would deadlock the next
    // pass against itself, so the unlock has to survive the failure path.
    const pool = {
      connect: () =>
        Promise.resolve({
          query: (sql: string) => {
            fake.statements.push(sql);
            if (sql.includes('prune_click_events_partitions')) {
              return Promise.reject(new Error('permission denied'));
            }
            return Promise.resolve({ rows: [{ acquired: true }] });
          },
          release: () => undefined,
        }),
    } as unknown as Pool;

    await expect(pruneOnce(pool, { rawDays: 90, hourlyMonths: 13 })).rejects.toThrow(
      'permission denied',
    );
    expect(fake.statements.some((sql) => sql.includes('pg_advisory_unlock'))).toBe(true);
  });

  it('passes the configured windows through rather than the SQL defaults', async () => {
    const captured: unknown[][] = [];
    const pool = {
      connect: () =>
        Promise.resolve({
          query: (sql: string, values?: unknown[]) => {
            if (values !== undefined && sql.includes('prune_')) captured.push(values);
            return Promise.resolve({ rows: [{ acquired: true }] });
          },
          release: () => undefined,
        }),
    } as unknown as Pool;

    await pruneOnce(pool, { rawDays: 7, hourlyMonths: 2 });

    expect(captured).toEqual([[7], [2]]);
  });
});

describe('describeRetention', () => {
  it('says so when there was nothing to drop', () => {
    expect(
      describeRetention({
        ran: true,
        droppedPartitions: [],
        hourlyRowsDeleted: 0,
        durationMs: 12,
      }),
    ).toContain('no partitions past retention');
  });

  it('names the partitions it dropped', () => {
    expect(
      describeRetention({
        ran: true,
        droppedPartitions: ['click_events_2026_01'],
        hourlyRowsDeleted: 10,
        durationMs: 12,
      }),
    ).toContain('click_events_2026_01');
  });
});
