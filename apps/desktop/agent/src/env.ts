import { readNamespaceEnvironment } from '@closure/shared-contracts/contracts/namespace-env';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().default(18422),
  LOG_LEVEL: z.string().default('info'),
  CLOSURE_AGENT_EXTERNAL_SKILL_ROOTS: z.string().default(''),
});

export const env = envSchema.parse({
  ...process.env,
  CLOSURE_AGENT_EXTERNAL_SKILL_ROOTS: readNamespaceEnvironment('AGENT_EXTERNAL_SKILL_ROOTS'),
});
