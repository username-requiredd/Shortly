// First import, and it has to stay first — see packages/observability/src/bootstrap.ts.
import { tracing } from '@shortly/observability/bootstrap';
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { createHttpMetrics, createRegistry } from '@shortly/observability';
import { AppModule } from './app.module';
import { ENV } from './config/env.module';
import type { Env } from './config/env';

const OBSERVATION = Symbol('observation');

interface Timed {
  [OBSERVATION]?: bigint;
}

async function bootstrap(): Promise<void> {
  // Fastify, not Express. The control plane does not need the throughput, but running
  // one HTTP stack across both services keeps middleware, hooks and instrumentation
  // shared with apps/redirect, where the throughput is the whole point.
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ logger: false }),
  );

  // Health probes stay unversioned at the root: they are consumed by Kubernetes, not by
  // API clients, and an orchestrator should never have to care what version the API is on.
  app.setGlobalPrefix('api/v1', { exclude: ['health/live', 'health/ready'] });

  const registry = createRegistry({ service: 'api' });
  const metrics = createHttpMetrics(registry);
  const fastify = app.getHttpAdapter().getInstance();

  // Registered on the Fastify instance directly rather than as a Nest controller, so it
  // sits at /metrics rather than /api/v1/metrics. A scrape config is infrastructure and
  // should not move when the API version does.
  fastify.get('/metrics', async (_request, reply) =>
    reply.type(registry.contentType).send(await registry.metrics()),
  );

  fastify.addHook('onRequest', (request, _reply, done) => {
    (request as Timed)[OBSERVATION] = process.hrtime.bigint();
    done();
  });

  fastify.addHook('onResponse', (request, reply, done) => {
    const startedAt = (request as Timed)[OBSERVATION];
    // `routeOptions.url` is the route *template*: /api/v1/links/:id, never the id itself.
    // Labelling with request.url instead would create one time series per link, which is
    // the classic way to take a Prometheus server down with a link shortener.
    const route = request.routeOptions.url;

    if (startedAt !== undefined && route !== undefined && route !== '/metrics') {
      metrics.duration.observe(
        { method: request.method, route, status: String(reply.statusCode) },
        Number(process.hrtime.bigint() - startedAt) / 1e9,
      );
    }
    done();
  });

  // Wires SIGTERM through to onModuleDestroy. Phase 4 depends on this to drain the
  // in-memory event buffer before the process exits.
  app.enableShutdownHooks();

  const env = app.get<Env>(ENV);
  await app.listen({ port: env.API_PORT, host: '0.0.0.0' });

  new Logger('Bootstrap').log(`api listening on :${env.API_PORT} (${env.NODE_ENV})`);

  const shutdown = (): void => {
    void tracing?.shutdown();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

void bootstrap();
