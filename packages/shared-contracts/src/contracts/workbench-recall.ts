import { worldFieldEvidenceProjectionSchema } from './world-field-evidence';
import { z } from 'zod';

export const workbenchLocalSessionInputSchema = z
  .object({
    projectPath: z.string().min(1).max(32768),
    sessionId: z.string().min(1).max(256),
  })
  .strict();
export const workbenchLocalSessionResultSchema = workbenchLocalSessionInputSchema
  .extend({
    conversationId: z.string().regex(/^[1-9]\d*$/),
  })
  .strict();
export type WorkbenchLocalSessionInput = z.infer<typeof workbenchLocalSessionInputSchema>;
export type WorkbenchLocalSessionResult = z.infer<typeof workbenchLocalSessionResultSchema>;

import { workbenchOperationSchema, workbenchCheckpointRefSchema } from './workbench';
import { compileReportSchema } from './research-brief';
import { readEvidenceHandleSchema } from './read-evidence';
import { readContextHSchema, readContextTSchema, readContextPovSchema } from './read-context';
const id = z.string().min(1).max(256);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const nativeId = z
  .string()
  .regex(/^[1-9][0-9]*$/)
  .refine((value) => Number.isSafeInteger(Number(value)), {
    message: 'Native id exceeds safe integer range',
  });
export const workbenchRecallBasisSchema = workbenchLocalSessionInputSchema
  .extend({ entryId: nativeId })
  .strict();
export type WorkbenchRecallBasis = z.infer<typeof workbenchRecallBasisSchema>;
export const workbenchRecallIdentitySchema = workbenchRecallBasisSchema
  .extend({
    conversationId: nativeId,
    operation: workbenchOperationSchema,
    inputEntryId: nativeId,
    inputSha256: sha,
  })
  .strict();
export type WorkbenchRecallIdentity = z.infer<typeof workbenchRecallIdentitySchema>;
export const workbenchRecallEvidenceRowSchema = z
  .object({
    id: z.string().min(1).max(4096),
    title: z.string().max(500).optional(),
    fragment: z.string().max(64000).optional(),
    domain: z.string().max(256),
    state: z.enum(['sent', 'lead', 'prepared', 'omitted', 'gap', 'unknown']),
    reason: z.string().max(1000),
    revision: z.string().max(256).optional(),
    range: z
      .object({ startLine: z.number().int().positive(), endLine: z.number().int().positive() })
      .strict()
      .optional(),
    handle: readEvidenceHandleSchema.optional(),
    nativeToolEntryId: nativeId.optional(),
  })
  .strict();
export type WorkbenchRecallEvidenceRow = z.infer<typeof workbenchRecallEvidenceRowSchema>;
export const workbenchRecallReadResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('ok'),
      identity: workbenchRecallIdentitySchema,
      reports: z
        .array(
          z
            .object({
              runId: id,
              checkpoint: workbenchCheckpointRefSchema,
              report: compileReportSchema,
              association: z.enum(['response-input', 'owned-write-chapter-input']),
            })
            .strict(),
        )
        .max(32),
      sources: z.array(workbenchRecallEvidenceRowSchema).max(256),
      sentCount: z.number().int().nonnegative(),
      delivery: z.enum(['unknown', 'confirmed']),
      gaps: z.array(z.string().max(1000)).max(100),
    })
    .strict(),
  z.object({ status: z.enum(['unavailable', 'refused']), reason: z.string().max(1000) }).strict(),
]);
export type WorkbenchRecallReadResult = z.infer<typeof workbenchRecallReadResultSchema>;
export const workbenchRecallQueryInputSchema = z
  .object({
    basis: workbenchRecallBasisSchema,
    requestId: id,
    question: z.string().min(1).max(8192),
    narrow: z
      .object({
        beforeOrdinal: z.number().int().nonnegative().optional(),
        storyTimeCeiling: z.number().int().optional(),
      })
      .strict()
      .optional(),
    relationSeed: z.string().min(1).max(1024).optional(),
    world: z
      .object({ subjectId: id, attrs: z.array(id).min(1).max(16).optional() })
      .strict()
      .optional(),
    totalTokens: z.number().int().min(512).max(8192).optional(),
  })
  .strict();
export type WorkbenchRecallQueryInput = z.infer<typeof workbenchRecallQueryInputSchema>;
export const workbenchRecallScopeSchema = z
  .object({
    h: readContextHSchema,
    t: readContextTSchema,
    pov: readContextPovSchema,
    contextSha256: sha,
  })
  .strict();
export const workbenchRecallQueryResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.enum(['ok', 'empty', 'ambiguous', 'partial']),
      identity: workbenchRecallIdentitySchema,
      requestId: id,
      question: z.string().max(8192),
      scope: workbenchRecallScopeSchema,
      rows: z.array(workbenchRecallEvidenceRowSchema).max(100),
      text: z.string().max(64000),
      gaps: z.array(z.string().max(1000)).max(100),
      degradation: z.array(z.string().max(1000)).max(32),
      worldFieldEvidence: worldFieldEvidenceProjectionSchema.optional(),
      unknownFields: z.array(z.string().max(1000)).max(100),
      counterevidenceStatus: z.literal('not-evaluated'),
    })
    .strict(),
  z
    .object({
      status: z.enum(['unavailable', 'refused', 'cancelled']),
      reason: z.string().max(1000),
      requestId: id,
      question: z.string().max(8192),
    })
    .strict(),
]);
export type WorkbenchRecallQueryResult = z.infer<typeof workbenchRecallQueryResultSchema>;
export const workbenchRecallCancelInputSchema = z
  .object({ basis: workbenchRecallBasisSchema, requestId: id })
  .strict();
export const workbenchRecallCancelResultSchema = z.object({ cancelled: z.boolean() }).strict();
export const workbenchRecallEvidenceInputSchema = z
  .object({
    basis: workbenchRecallBasisSchema,
    handle: readEvidenceHandleSchema,
    mode: z.enum(['historical', 'current']),
    nativeToolEntryId: nativeId.optional(),
    totalTokens: z.number().int().min(512).max(8192).optional(),
  })
  .strict();
export type WorkbenchRecallEvidenceInput = z.infer<typeof workbenchRecallEvidenceInputSchema>;
export const workbenchRecallEvidenceResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('ok'),
      identity: workbenchRecallIdentitySchema,
      mode: z.enum(['historical', 'current']),
      text: z.string().max(64000),
      revision: id,
      handle: readEvidenceHandleSchema,
      stage: z.enum(['expanded', 'retained-fragment']),
      modelDelivery: z.literal('not-observed'),
      semanticVerification: z.literal('unverified'),
    })
    .strict(),
  z.object({ status: z.enum(['unavailable', 'refused']), reason: z.string().max(1000) }).strict(),
]);
export type WorkbenchRecallEvidenceResult = z.infer<typeof workbenchRecallEvidenceResultSchema>;
export const workbenchRecallAttachmentSchema = z
  .object({ basis: workbenchRecallBasisSchema, handle: readEvidenceHandleSchema })
  .strict();
export type WorkbenchRecallAttachment = z.infer<typeof workbenchRecallAttachmentSchema>;

/** Only produced before the ordinary stream invokes its runtime. No retry claim for later errors. */
export const workbenchRecallSendRejectionSchema = z
  .object({
    status: z.literal('rejected'),
    code: z.literal('recall_evidence_rejected'),
    admission: z.literal('not-started'),
    reason: z.string().min(1).max(180),
    projectPath: z.string().min(1).max(32768),
  })
  .strict();
export type WorkbenchRecallSendRejection = z.infer<typeof workbenchRecallSendRejectionSchema>;
