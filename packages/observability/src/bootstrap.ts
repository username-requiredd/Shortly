import { startTracing } from './tracing';
import type { TracingHandle } from './tracing';

/**
 * Side-effect entry point: `import '@shortly/observability/bootstrap';` as the very first
 * line of a service's main.
 *
 * This exists purely for module ordering. The OpenTelemetry instrumentations patch `pg`,
 * `ioredis` and `kafkajs` by intercepting `require`, so they have to be installed before
 * anything pulls those modules in. A `startTracing(...)` *call* in main.ts cannot do that:
 * TypeScript emits every import as a `require` at the top of the file, so by the time the
 * first statement of `bootstrap()` runs, the database driver has already been loaded
 * unpatched and no span will ever come out of it. A bare side-effecting import is ordered,
 * and it is the one construct that survives `isolatedModules` without being elided.
 *
 * Configuration comes from the environment rather than from arguments for the same reason:
 * there is no opportunity to pass anything in.
 */
export const tracing: TracingHandle | null = startTracing({
  serviceName: process.env.OTEL_SERVICE_NAME ?? 'shortly-unknown',
  endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
  sampleRatio: parseRatio(process.env.OTEL_TRACES_SAMPLER_ARG),
  onError: (message) => process.stderr.write(`${message}\n`),
});

if (tracing !== null) {
  process.stdout.write(
    `tracing enabled: ${process.env.OTEL_SERVICE_NAME ?? 'shortly-unknown'} -> ` +
      `${process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? ''} ` +
      `at ratio ${process.env.OTEL_TRACES_SAMPLER_ARG ?? '0.05'}\n`,
  );
}

function parseRatio(raw: string | undefined): number {
  if (raw === undefined) return 0.05;
  const value = Number(raw);
  // An unparseable ratio must not silently become "trace everything" on the hot path.
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0.05;
}
