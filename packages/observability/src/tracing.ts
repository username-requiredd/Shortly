import { diag, DiagLogLevel } from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';
import { KafkaJsInstrumentation } from '@opentelemetry/instrumentation-kafkajs';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
} from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
  SEMRESATTRS_DEPLOYMENT_ENVIRONMENT,
} from '@opentelemetry/semantic-conventions';

export interface TracingOptions {
  serviceName: string;
  /** OTLP/HTTP base URL, e.g. http://jaeger:4318. Tracing is off when absent. */
  endpoint?: string | undefined;
  /**
   * Head sampling ratio for traces this process *starts*. Wrapped in ParentBased, so a
   * request that arrives already sampled is always recorded and one that arrives sampled
   * out is always dropped — which is what makes a single trace span four services instead
   * of stopping at whichever hop rolled the dice differently.
   */
  sampleRatio?: number;
  environment?: string;
  onError?: (message: string) => void;
}

export interface TracingHandle {
  shutdown: () => Promise<void>;
}

/**
 * Starts tracing. Returns null when no endpoint is configured, which is the normal state
 * for unit tests and for anyone running the stack without the observability profile.
 *
 * Must run before `pg`, `ioredis` or `kafkajs` are required: the instrumentations patch
 * module exports through require-in-the-middle, and a module already in the require cache
 * is a module that will never be patched. That ordering constraint is why services import
 * `@shortly/observability/bootstrap` as their first statement rather than calling this
 * directly — see bootstrap.ts.
 */
export function startTracing(options: TracingOptions): TracingHandle | null {
  const { serviceName, endpoint, sampleRatio = 0.05, environment, onError } = options;

  if (endpoint === undefined || endpoint === '') {
    return null;
  }

  if (onError !== undefined) {
    diag.setLogger(
      {
        error: (message, ...args) => onError(`otel: ${message} ${args.join(' ')}`),
        warn: () => undefined,
        info: () => undefined,
        debug: () => undefined,
        verbose: () => undefined,
      },
      DiagLogLevel.ERROR,
    );
  }

  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      [ATTR_SERVICE_NAME]: serviceName,
      [ATTR_SERVICE_VERSION]: process.env.GIT_COMMIT ?? '0.0.0',
      [SEMRESATTRS_DEPLOYMENT_ENVIRONMENT]: environment ?? process.env.NODE_ENV ?? 'development',
    }),
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(sampleRatio) }),
    spanProcessors: [
      new BatchSpanProcessor(
        new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, '')}/v1/traces` }),
        {
          // Export off the hot path in chunks. The defaults hold 2048 spans and flush every
          // 5 s, which at redirect rates is a queue that overflows between flushes and
          // silently drops the spans you most wanted.
          maxQueueSize: 8_192,
          maxExportBatchSize: 512,
          scheduledDelayMillis: 2_000,
          exportTimeoutMillis: 10_000,
        },
      ),
    ],
  });

  provider.register({ propagator: new W3CTraceContextPropagator() });

  registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [
      new HttpInstrumentation({
        // Health and scrape traffic is constant, uninteresting, and would dominate any
        // sample of the trace store.
        ignoreIncomingRequestHook: (request) => {
          const url = request.url ?? '';
          return url.startsWith('/health') || url.startsWith('/metrics');
        },
      }),
      new PgInstrumentation({ enhancedDatabaseReporting: false }),
      new IORedisInstrumentation(),
      // Produces and consumes get spans automatically. The link from a *redirect* to the
      // produce it caused does not come from here — see propagation.ts for why.
      new KafkaJsInstrumentation(),
    ],
  });

  return {
    shutdown: async () => {
      await provider.shutdown();
    },
  };
}
