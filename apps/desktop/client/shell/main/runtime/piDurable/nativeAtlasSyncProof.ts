import { z } from 'zod';
import {
  atlasSyncShaSchema,
  atlasSyncOperationSchema,
  atlasSyncOccurrenceSchema,
  atlasSyncProposalLocatorSchema,
} from '@closure/shared-contracts';

const sha = atlasSyncShaSchema,
  id = z.string().min(1).max(4096),
  positive = z.number().int().positive();
export const producerCaptureSchema = z
  .object({
    operation: atlasSyncOperationSchema,
    occurrence: atlasSyncOccurrenceSchema,
    conversationId: id,
    submissionId: positive,
    inputEntryId: positive,
    taskId: positive,
    toolTaskId: positive,
    paramsSha256: sha,
    bindingSha256: sha,
    preparedOrigin: z.unknown(),
  })
  .strict();
export type AtlasSyncProducerCapture = z.infer<typeof producerCaptureSchema>;

export const atlasSyncApplyProofSchema = z
  .object({
    kind: z.literal('native-atlas-sync-parent'),
    version: z.literal(1),
    producer: producerCaptureSchema,
    proposal: atlasSyncProposalLocatorSchema,
    review: z
      .object({
        operation: atlasSyncOperationSchema,
        conversationId: id,
        requestId: id,
        occurrence: atlasSyncOccurrenceSchema,
        occurrenceKey: id,
        toolResultEntryId: id,
        paramsSha256: sha,
        resultSha256: sha,
      })
      .strict(),
    commandSha256: sha,
    reviewWitnessSha256: sha,
    approval: z
      .object({
        revision: positive,
        stateSha256: sha,
        questionEntryId: id,
        answerEntryId: id,
        questionSha256: sha,
        answerSha256: sha,
      })
      .strict(),
  })
  .strict();
export type AtlasSyncApplyProof = z.infer<typeof atlasSyncApplyProofSchema>;
