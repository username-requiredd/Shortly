import { z } from 'zod';

// Validation at the process boundary. Every other boundary (HTTP bodies, query params,
// Kafka payloads) gets the same treatment as it arrives in later phases.
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  // Origin the redirect service answers on. Used to build shortUrl in responses, and to
  // refuse links that point back at us.
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:8080'),
});

export type Env = Readonly<z.infer<typeof envSchema>>;

/**
 * Parses and validates process environment. Throws with every problem listed at once —
 * fixing env vars one error per restart is miserable.
 */
export function parseEnv(source: NodeJS.ProcessEnv): Env {
  const parsed = envSchema.safeParse(source);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');

    throw new Error(
      `Invalid environment configuration:\n${issues}\n\nSee .env.example for the expected shape.`,
    );
  }

  return Object.freeze(parsed.data);
}
