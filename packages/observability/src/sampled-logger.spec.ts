import { SampledLogger } from './sampled-logger';

describe('SampledLogger', () => {
  it('emits one line in every N', () => {
    const lines: string[] = [];
    const logger = new SampledLogger({ sampleEvery: 100, write: (line) => lines.push(line) });

    for (let index = 0; index < 1_000; index += 1) {
      logger.sampled(() => `redirect ${index}`);
    }

    expect(lines).toHaveLength(10);
    expect(logger.stats).toEqual({ emitted: 10, suppressed: 990, sampleEvery: 100 });
  });

  it('never builds the line for a suppressed log', () => {
    // This is the entire point of the thunk. If the string were built eagerly the sampling
    // would save the write and keep the concatenation, which at 5k RPS is most of the cost.
    let built = 0;
    const logger = new SampledLogger({
      sampleEvery: 50,
      write: () => undefined,
    });

    for (let index = 0; index < 500; index += 1) {
      logger.sampled(() => {
        built += 1;
        return 'line';
      });
    }

    expect(built).toBe(10);
  });

  it('never samples an error line', () => {
    const lines: string[] = [];
    const logger = new SampledLogger({ sampleEvery: 1_000, write: (line) => lines.push(line) });

    logger.always('resolve failed');
    logger.always('resolve failed again');

    expect(lines).toEqual(['resolve failed', 'resolve failed again']);
  });

  it('reports what it suppressed', () => {
    let suppressed = 0;
    const logger = new SampledLogger({
      sampleEvery: 10,
      write: () => undefined,
      onSuppressed: () => {
        suppressed += 1;
      },
    });

    for (let index = 0; index < 100; index += 1) logger.sampled(() => 'x');

    expect(suppressed).toBe(90);
    expect(logger.stats.emitted).toBe(10);
  });

  it('treats a sample rate below 1 as "log everything" rather than dividing by zero', () => {
    const lines: string[] = [];
    const logger = new SampledLogger({ sampleEvery: 0, write: (line) => lines.push(line) });

    logger.sampled(() => 'a');
    logger.sampled(() => 'b');

    expect(lines).toEqual(['a', 'b']);
  });
});
