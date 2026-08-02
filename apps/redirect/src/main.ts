import { parseEnv } from './config';
import { LinkRepository, createPool } from './link-repository';
import { buildServer } from './server';

async function bootstrap(): Promise<void> {
  const env = parseEnv(process.env);
  const pool = createPool(env.DATABASE_URL, env.REDIRECT_DB_POOL_SIZE);
  const links = new LinkRepository(pool);
  const server = buildServer({ links });

  // The pool connects lazily, so an unreachable database does not stop the process from
  // starting. Readiness reports it and the pod stays out of the load balancer.
  await server.listen({ port: env.REDIRECT_PORT, host: '0.0.0.0' });
  process.stdout.write(`redirect listening on :${env.REDIRECT_PORT} (${env.NODE_ENV})\n`);

  const shutdown = (signal: string): void => {
    void (async () => {
      process.stdout.write(`\n${signal} received, draining\n`);
      try {
        await server.close();
        await links.close();
      } finally {
        process.exit(0);
      }
    })();
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

void bootstrap();
