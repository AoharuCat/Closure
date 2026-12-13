import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { PiInvocationCarrier } from '@closure/shared-contracts';
import type { ExternalInvocationTarget } from './externalInvocationFacts';

const id = z.string().regex(/^[1-9][0-9]*$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

/** A successful provider loop is an accounting fact, never an execution grant. */
const completionBase = z
  .object({
    version: z.literal(1),
    attemptId: z.string().min(1),
    conversationId: id,
    taskId: id,
    ordinal: z.number().int().positive(),
    actor: z.string().min(1),
    originalRequestId: z.string().min(1),
    model: z.object({ provider: z.string().min(1), modelId: z.string().min(1) }).strict(),
    bindingHash: sha256,
    targetHash: sha256,
    holdHash: sha256,
    completedAtMs: z.number().finite().nonnegative(),
  })
  .strict();
export const cliProviderCompletionSchema = z.discriminatedUnion('phase', [
  completionBase
    .extend({
      phase: z.literal('generation'),
      textSha256: sha256,
      reasoningSha256: sha256.optional(),
    })
    .strict(),
  completionBase
    .extend({ phase: z.literal('compaction-summary'), summaryTextSha256: sha256 })
    .strict(),
]);
export type CliProviderCompletion = z.infer<typeof cliProviderCompletionSchema>;

/** UTF-8 of the exact returned text. Summary placement uses the stock trim rule. */
export function cliCompletionTextHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Main-only call argument. None of its callbacks or text is persisted. */
export interface CliProviderCompletionWrite {
  readonly carrier: PiInvocationCarrier;
  readonly originalRequestId: string;
  readonly target: ExternalInvocationTarget;
  readonly text: string;
  readonly reasoning?: string;
  /** Recheck task/outer cancellation in the actual queued settlement transaction. */
  readonly assertLive: () => void;
}
