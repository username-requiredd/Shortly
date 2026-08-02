import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { AppModule } from './app.module';
import { ENV } from './config/env.module';
import type { Env } from './config/env';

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

  // Wires SIGTERM through to onModuleDestroy. Phase 4 depends on this to drain the
  // in-memory event buffer before the process exits.
  app.enableShutdownHooks();

  const env = app.get<Env>(ENV);
  await app.listen({ port: env.API_PORT, host: '0.0.0.0' });

  new Logger('Bootstrap').log(`api listening on :${env.API_PORT} (${env.NODE_ENV})`);
}

void bootstrap();
