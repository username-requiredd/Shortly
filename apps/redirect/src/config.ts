import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  REDIRECT_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  DATABASE_URL: z.string().url(),
  /** Upper bound on pooled connections. Swept in Phase 7; see docs/database-optimization.md. */
  REDIRECT_DB_POOL_SIZE: z.coerce.number().int().min(1).max(200).default(10),
});

export type RedirectEnv = Readonly<z.infer<typeof envSchema>>;

export function parseEnv(source: NodeJS.ProcessEnv): RedirectEnv {
  const parsed = envSchema.safeParse(source);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');

    throw new Error(`Invalid environment configuration:\n${issues}`);
  }

  return Object.freeze(parsed.data);
}
