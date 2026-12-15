import { z } from 'zod';
import { chapterRollbackPolicySchema } from '@closure/shared-contracts/server';

export const extendedChapterDeletePolicySchema = z.union([
  chapterRollbackPolicySchema,
  z.enum(['renumber_shift', 'preserve_gap_freeze']),
]);
export type ExtendedChapterDeletePolicy = z.infer<typeof extendedChapterDeletePolicySchema>;

export const deleteReassignmentsSchema = z
  .object({
    fallbackPhaseId: z.string().min(1).optional(),
    fallbackLocationId: z.string().min(1).optional(),
    fallbackLineId: z.string().min(1).optional(),
    fallbackChapterId: z.string().min(1).optional(),
  })
  .strict();
