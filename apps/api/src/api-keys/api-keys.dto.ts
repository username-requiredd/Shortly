import { z } from 'zod';

export const createApiKeySchema = z
  .object({
    name: z.string().min(1).max(100),
    tier: z.enum(['FREE', 'PRO']).default('FREE'),
  })
  .strict();

export type CreateApiKeyInput = z.infer<typeof createApiKeySchema>;
