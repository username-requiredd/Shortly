import { activeTraceId } from './propagation';

export interface SampledLoggerOptions {
  /**
   * Emit one line in every `sampleEvery`. 0 or 1 logs everything; anything larger logs
   * deterministically rather than randomly, so a reviewer reading a log can reason about
   * what is missing instead of guessing at a distribution.
   */
  sampleEvery: number;
  write?: (line: string) => void;
  onSuppressed?: () => void;
}

/**
 * Per-request logging for a path that serves thousands of requests a second.
 *
 * Logging every redirect is its own outage, and not in the way people usually mean.
 * The cost is not disk: it is that building the line is synchronous work on the hot path —
 * string concatenation, a timestamp, a JSON serialisation — and `process.stdout.write` to
 * a pipe is a synchronous write that blocks the event loop when the reader is slow. A
 * container whose stdout is being scraped by a busy log agent turns into a redirect
 * service with a p99 nobody can explain.
 *
 * Two things follow, and both are in the signature. The line is passed as a *thunk*, so a
 * suppressed line costs one integer comparison and never builds a string. And what is
 * suppressed is counted, so the log says what it is not saying rather than quietly lying
 * about the request rate.
 */
export class SampledLogger {
  private readonly sampleEvery: number;
  private readonly write: (line: string) => void;
  private readonly onSuppressed: () => void;
  private counter = 0;
  private suppressed = 0;
  private emitted = 0;

  constructor({ sampleEvery, write, onSuppressed }: SampledLoggerOptions) {
    this.sampleEvery = Math.max(1, Math.floor(sampleEvery));
    this.write = write ?? ((line) => process.stdout.write(`${line}\n`));
    this.onSuppressed = onSuppressed ?? ((): void => undefined);
  }

  get stats(): { emitted: number; suppressed: number; sampleEvery: number } {
    return { emitted: this.emitted, suppressed: this.suppressed, sampleEvery: this.sampleEvery };
  }

  /** Sampled. The thunk runs only when the line will actually be written. */
  sampled(line: () => string): void {
    this.counter += 1;
    if (this.counter % this.sampleEvery !== 0) {
      this.suppressed += 1;
      this.onSuppressed();
      return;
    }
    this.emit(line());
  }

  /**
   * Never sampled. Errors are rare by construction, and a sampled error log is a log that
   * tells you an incident happened one time in a hundred.
   */
  always(line: string): void {
    this.emit(line);
  }

  private emit(line: string): void {
    this.emitted += 1;
    const traceId = activeTraceId();
    // The trace id is the join key. A sampled log line that cannot be turned into the
    // trace it came from is a line you can only read, not investigate.
    this.write(traceId === undefined ? line : `${line} trace_id=${traceId}`);
  }
}
