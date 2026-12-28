import { workbenchChildRoundTargetSchema } from './workbench-discussion';
import { z } from 'zod';
import { piNativeUserContentSchema } from './piDialoguePorts';
import { modelRefSchema } from './model-ref';
import { workbenchAuthoritySchema, workbenchMessageTargetSchema } from './workbench';

const id = z.string().min(1).max(4096);
const nativeId = z.string().regex(/^[1-9][0-9]*$/);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const operation = z.object({ projectPath: id, sessionId: id, originalRequestId: id }).strict();
const model = modelRefSchema;
const unavailable = z
  .object({ status: z.literal('unavailable'), reason: z.string().min(1).max(160) })
  .strict();
const fact = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion('status', [
    z.object({ status: z.literal('available'), value }).strict(),
    unavailable,
  ]);

/** Read selection only. expectedTarget protects a view bound to a previously observed live attempt. */
export const workbenchTaskViewInputSchema = z
  .object({
    projectPath: id,
    /** Inspector ancestor context; the exact immediate parent remains in native ancestry/target. */
    parentSessionId: id,
    sessionId: id,
    operation: operation.optional(),
    expectedTarget: workbenchMessageTargetSchema.optional(),
  })
  .strict();
export type WorkbenchTaskViewInput = z.infer<typeof workbenchTaskViewInputSchema>;

export const workbenchTaskRecordViewSchema = z
  .object({
    taskId: nativeId,
    conversationId: nativeId,
    kind: id,
    nativeState: id,
    phase: id.optional(),
    ownerTaskId: nativeId.optional(),
    toolCall: z.object({ assistantEntryId: nativeId, callId: id }).strict().optional(),
    abortRequested: z.boolean().optional(),
    terminalOutcome: z
      .object({ status: id, reason: id.optional(), entryId: nativeId.optional() })
      .strict()
      .optional(),
  })
  .strict();
export type WorkbenchTaskRecordView = z.infer<typeof workbenchTaskRecordViewSchema>;

const attemptSchema = z
  .object({
    attemptId: id,
    conversationId: nativeId,
    taskId: nativeId,
    phase: id,
    ordinal: count.optional(),
    modelRef: model,
    providerId: id,
    status: id,
    physicalTarget: z
      .object({
        protocol: id,
        modelRef: model,
        fallbackIndex: count,
      })
      .strict()
      .optional(),
    usage: z
      .object({
        promptTokens: count.optional(),
        completionTokens: count.optional(),
        totalTokens: count.optional(),
        thinkingTokens: count.optional(),
        cacheReadTokens: count.optional(),
        cacheWriteTokens: count.optional(),
      })
      .strict()
      .optional(),
    tokens: count.optional(),
    observedTokens: count.optional(),
    budgetMode: z.literal('cli-observed').optional(),
    cliObservedRetired: z.literal(true).optional(),
    reservedTokens: count,
    heldTokens: count,
    violationRecorded: z.boolean(),
  })
  .strict();

const authorityConstraintSchema = z
  .object({
    sessionId: id,
    conversationId: nativeId,
    inputRevision: count,
    originRequestId: id.optional(),
    authority: workbenchAuthoritySchema.nullable(),
    nativePermissions: z.array(id).max(128).optional(),
  })
  .strict();
export const workbenchSourceConstraintSchema = z
  .object({
    kind: z.literal('context-continuation'),
    target: workbenchChildRoundTargetSchema,
    budgetOperation: operation,
    ancestry: z
      .array(
        z
          .object({ sessionId: id, conversationId: nativeId, parentSessionId: id.optional() })
          .strict(),
      )
      .min(2)
      .max(32),
    authorities: z.array(authorityConstraintSchema).min(2).max(32),
  })
  .strict();
export const workbenchTaskViewSchema = z
  .object({
    projectPath: id,
    workId: id,
    parentSessionId: id,
    sessionId: id,
    conversationId: nativeId,
    operation,
    /** Observation time is a read timestamp, never a heartbeat or a native state version. */
    observedAtMs: z.number().finite(),
    consistency: z.literal('sequential-reads'),
    selection: z.enum(['current', 'history']),
    ancestry: z
      .array(
        z
          .object({ sessionId: id, conversationId: nativeId, parentSessionId: id.optional() })
          .strict(),
      )
      .min(2)
      .max(32),
    goal: fact(
      z
        .object({
          conversationId: nativeId,
          entryId: nativeId,
          content: piNativeUserContentSchema,
          /** All native text parts, without a title/digest/summary replacement. Original parts remain above. */
          text: z.string().max(256_000),
        })
        .strict(),
    ),
    boundary: fact(
      z
        .object({
          /** Constraints are preserved individually; this is not a synthetic merged execution grant. */
          authorities: z.array(authorityConstraintSchema).min(2).max(32),
          /** Independent source/fork restrictions are never merged into the current leader grant. */
          sourceConstraints: fact(z.array(workbenchSourceConstraintSchema).max(32)).optional(),
        })
        .strict(),
    ),
    current: fact(
      z
        .object({
          target: workbenchMessageTargetSchema,
          task: fact(workbenchTaskRecordViewSchema),
          /** A request is distinct from a terminal aborted outcome. */
          cancellation: z.enum(['not-requested', 'requested', 'confirmed', 'unavailable']),
        })
        .strict(),
    ),
    tasks: z.array(workbenchTaskRecordViewSchema).max(128),
    unavailableTaskIds: z.array(nativeId).max(128),
    recovery: unavailable,
    usage: fact(
      z
        .object({
          scope: z.literal('selected-conversation-tasks'),
          operation,
          complete: z.literal(true),
          knownTokens: count,
          calls: count,
          heldTokens: count,
          hasUnknown: z.boolean(),
          hasViolation: z.boolean(),
          attempts: z.array(attemptSchema).max(512),
          /** The existing native operation usage read has no authoritative cash-cost field. */
          cost: unavailable,
        })
        .strict(),
    ),
  })
  .strict();
export type WorkbenchTaskView = z.infer<typeof workbenchTaskViewSchema>;

export const workbenchTaskViewResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), view: workbenchTaskViewSchema }).strict(),
  z.object({ status: z.literal('unavailable'), reason: z.string().min(1).max(160) }).strict(),
  z.object({ status: z.literal('refused'), reason: z.string().min(1).max(160) }).strict(),
]);
export type WorkbenchTaskViewResult = z.infer<typeof workbenchTaskViewResultSchema>;
