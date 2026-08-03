import { Singleflight } from './singleflight';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('Singleflight', () => {
  it('collapses concurrent calls for the same key into one execution', async () => {
    const flight = new Singleflight<string>();
    const gate = deferred<string>();
    const fn = jest.fn().mockReturnValue(gate.promise);

    const callers = Array.from({ length: 500 }, () => flight.do('hot', fn));
    gate.resolve('value');

    expect(await Promise.all(callers)).toEqual(Array(500).fill('value'));
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('keeps different keys independent', async () => {
    const flight = new Singleflight<string>();
    const fn = jest.fn().mockImplementation((): Promise<string> => Promise.resolve('v'));

    await Promise.all([flight.do('a', fn), flight.do('b', fn), flight.do('c', fn)]);

    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('releases the key once settled so later calls execute again', async () => {
    const flight = new Singleflight<string>();
    const fn = jest.fn().mockImplementation((): Promise<string> => Promise.resolve('v'));

    await flight.do('k', fn);
    expect(flight.size).toBe(0);

    await flight.do('k', fn);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('propagates a rejection to every waiter and does not wedge the key', async () => {
    const flight = new Singleflight<string>();
    const gate = deferred<string>();
    const failing = jest.fn().mockReturnValue(gate.promise);

    const callers = [flight.do('k', failing), flight.do('k', failing), flight.do('k', failing)];
    gate.reject(new Error('database down'));

    await expect(Promise.all(callers)).rejects.toThrow('database down');
    expect(failing).toHaveBeenCalledTimes(1);
    expect(flight.size).toBe(0);

    // A failed load must not poison the key forever.
    const recovered = jest.fn().mockImplementation((): Promise<string> => Promise.resolve('ok'));
    expect(await flight.do('k', recovered)).toBe('ok');
  });

  it('survives a synchronous throw without leaving an entry behind', async () => {
    const flight = new Singleflight<string>();

    await expect(
      flight.do('k', () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(flight.size).toBe(0);
  });
});
