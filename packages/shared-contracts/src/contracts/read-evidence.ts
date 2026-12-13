import { z } from 'zod';

/** A locator for requalification, never a reading grant or proof of semantic verification. */
export const readEvidenceHandleSchema = z
  .object({
    version: z.literal(1),
    projectId: z.string().min(1),
    workId: z.string().min(1),
    sourceKind: z.literal('chapter'),
    sourceId: z.string().min(1).max(256),
    entryId: z.string().min(1).max(1024),
    sourceRevision: z.string().min(1).max(256),
    contextSha256: z.string().regex(/^[a-f0-9]{64}$/),
    presentationOrderSha256: z.string().regex(/^[a-f0-9]{64}$/),
    charStart: z.number().int().nonnegative(),
    charEnd: z.number().int().nonnegative(),
    spanSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
  .refine((h) => h.charEnd > h.charStart, { message: 'Evidence span must be nonempty' });
export type ReadEvidenceHandle = z.infer<typeof readEvidenceHandleSchema>;

export const readEvidenceBudgetSchema = z
  .object({
    total_tokens: z.number().int().min(128).max(32768).default(4096),
    output_reserve: z.number().int().min(0).max(16384).default(512),
  })
  .refine((b) => b.output_reserve < b.total_tokens, {
    message: 'Output reserve must leave evidence space',
  });
export type ReadEvidenceBudget = z.infer<typeof readEvidenceBudgetSchema>;
