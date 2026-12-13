import { z } from 'zod';
import { modelRefSchema, generateFallbackEntrySchema } from './model-ref';
import { sourceProjectIdentitySchema, sourceRefSchema } from './source-lifecycle';
import { worldPatchAxisSchema } from './world-state';
import { workbenchOperationSchema } from './workbench';

const id = z.string().min(1).max(256);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const positive = z.number().int().positive().safe();
const distinct = <T>(values: T[]) => new Set(values).size === values.length;
export const WORKBENCH_SOURCE_UPDATE_STAGES = [
  'world',
  'summary',
  'index',
  'promise',
  'arc',
  'mention',
  'story-sync',
  'atlas',
  'world-sim',
] as const;
export const workbenchSourceUpdateStageSchema = z.enum(WORKBENCH_SOURCE_UPDATE_STAGES);
export type WorkbenchSourceUpdateStage = z.infer<typeof workbenchSourceUpdateStageSchema>;
const chapters = z.array(id).min(1).max(128).refine(distinct, 'duplicate chapter');
const stages = z
  .array(workbenchSourceUpdateStageSchema)
  .min(1)
  .max(WORKBENCH_SOURCE_UPDATE_STAGES.length)
  .refine(distinct, 'duplicate stage');

/** Genuine main-frame author endpoint only. No renderer-supplied permission,
 * model selection, source revision, after-state, or operation identity. */
export const workbenchSourceUpdatePrepareInputSchema = z.strictObject({
  projectPath: z.string().min(1).max(4096),
  actionId: id,
  chapterIds: chapters,
  stages,
});
export type WorkbenchSourceUpdatePrepareInput = z.infer<
  typeof workbenchSourceUpdatePrepareInputSchema
>;

export const workbenchSourceUpdateSelectionSchema = z.strictObject({
  chapterId: id,
  episodeId: id,
  episodeIndex: z.number().int().nonnegative().safe(),
  sourceRefs: z.array(sourceRefSchema).min(1).max(64),
  rawChapterSha256: hash,
  draftSha256: hash,
});
export const workbenchSourceUpdateStepSpecSchema = z.strictObject({
  id,
  chapterId: id,
  episodeId: id,
  stage: z.literal('world'),
  axis: worldPatchAxisSchema,
  role: id,
  invocationKey: id,
  attempt: z.literal(1),
  systemSha256: hash,
  inputSha256: hash,
});
export const workbenchSourceUpdateModelSchema = z.strictObject({
  role: id,
  modelRef: modelRefSchema,
  fallbacks: z.array(generateFallbackEntrySchema).max(16),
  selectionSha256: hash,
});
/** Immutable original action. Source references and model/budget facts never grant
 * formal writes. packetHash additionally covers the native stored basis/roles. */
export const workbenchSourceUpdatePacketSchema = z
  .strictObject({
    version: z.literal(1),
    purpose: z.literal('source-update'),
    actionId: id,
    projectPath: z.string().min(1).max(4096),
    work: sourceProjectIdentitySchema,
    selections: z.array(workbenchSourceUpdateSelectionSchema).min(1).max(128),
    stages,
    recipe: z.strictObject({
      id: z.literal('world-extractor-v1'),
      parser: z.literal('axis-extraction-v1'),
      sha256: hash,
    }),
    steps: z.array(workbenchSourceUpdateStepSpecSchema).max(640),
    models: z.array(workbenchSourceUpdateModelSchema).max(5),
    budget: z.strictObject({ planId: id, ceilingTokens: positive }).nullable(),
    sourceBasisSha256: hash,
    capturedAtMs: z.number().int().nonnegative().safe(),
    unavailableStages: z
      .array(z.strictObject({ stage: workbenchSourceUpdateStageSchema, reason: id }))
      .max(WORKBENCH_SOURCE_UPDATE_STAGES.length),
  })
  .superRefine((value, ctx) => {
    if (
      !distinct(value.selections.map((item) => item.chapterId)) ||
      !distinct(value.selections.map((item) => item.episodeId))
    )
      ctx.addIssue({ code: 'custom', message: 'selection mapping must be unique' });
    if (
      !distinct(value.steps.map((item) => item.id)) ||
      !distinct(value.steps.map((item) => item.invocationKey))
    )
      ctx.addIssue({ code: 'custom', message: 'step identity must be unique' });
    if (!distinct(value.models.map((item) => item.role)))
      ctx.addIssue({ code: 'custom', message: 'model role must be unique' });
    if (value.steps.length && !value.stages.includes('world'))
      ctx.addIssue({ code: 'custom', message: 'world steps require requested world stage' });
    if (
      !distinct(value.unavailableStages.map((item) => item.stage)) ||
      value.unavailableStages.some((item) => !value.stages.includes(item.stage))
    )
      ctx.addIssue({
        code: 'custom',
        message: 'unavailable stages must belong to the exact request',
      });
    if (value.steps.length && (!value.budget || !value.models.length))
      ctx.addIssue({ code: 'custom', message: 'model steps require a genuine finite model plan' });
    if (!value.steps.length && (value.budget !== null || value.models.length))
      ctx.addIssue({ code: 'custom', message: 'no-model action cannot invent budget or models' });
    for (const step of value.steps)
      if (
        !value.selections.some(
          (item) => item.chapterId === step.chapterId && item.episodeId === step.episodeId,
        ) ||
        !value.models.some((item) => item.role === step.role)
      )
        ctx.addIssue({
          code: 'custom',
          message: 'step must belong to exact selection and frozen model',
        });
    for (const selection of value.selections) {
      if (
        selection.sourceRefs.some(
          (ref) =>
            ref.work.namespace !== 'project' ||
            ref.work.workId !== value.work.workId ||
            ref.work.registryId !== value.work.registryId ||
            ref.clock === undefined ||
            ref.revision === undefined,
        ) ||
        !selection.sourceRefs.some(
          (ref) =>
            ref.domain === 'chapter-file' &&
            ref.sourceId === selection.chapterId &&
            ref.revision === selection.rawChapterSha256,
        )
      )
        ctx.addIssue({
          code: 'custom',
          message: 'selection requires exact versioned same-work chapter sources',
        });
      if (
        value.stages.includes('world') &&
        !value.unavailableStages.some((item) => item.stage === 'world')
      ) {
        const axes = value.steps
          .filter((step) => step.chapterId === selection.chapterId)
          .map((step) => step.axis);
        if (axes.length !== worldPatchAxisSchema.options.length || !distinct(axes))
          ctx.addIssue({
            code: 'custom',
            message: 'world publication requires all five exact axis steps',
          });
      }
    }
  });
export type WorkbenchSourceUpdatePacket = z.infer<typeof workbenchSourceUpdatePacketSchema>;

export const workbenchSourceUpdateReadInputSchema = z.strictObject({
  operation: workbenchOperationSchema,
  cursor: z.string().min(1).max(8192).optional(),
  limit: positive.max(100).optional(),
});
export const workbenchSourceUpdateActionInputSchema = z.strictObject({
  operation: workbenchOperationSchema,
  expectedPacketHash: hash,
});
/** Genuine author action only. A stable resume identity authorizes only proven
 * unfinished work in this original packet; it cannot reset usage or uncertainty. */
export const workbenchSourceUpdateStartInputSchema = workbenchSourceUpdateActionInputSchema.extend({
  resumeActionId: id.optional(),
});
export type WorkbenchSourceUpdateStartInput = z.infer<typeof workbenchSourceUpdateStartInputSchema>;
export const workbenchSourceUpdateFindInputSchema = z.strictObject({
  projectPath: z.string().min(1).max(4096),
  actionId: id.optional(),
  chapterIds: chapters.optional(),
  cursor: z.string().min(1).max(8192).optional(),
  limit: positive.max(100).optional(),
});
export type WorkbenchSourceUpdateReadInput = z.infer<typeof workbenchSourceUpdateReadInputSchema>;
export type WorkbenchSourceUpdateActionInput = z.infer<
  typeof workbenchSourceUpdateActionInputSchema
>;
export type WorkbenchSourceUpdateFindInput = z.infer<typeof workbenchSourceUpdateFindInputSchema>;

export const workbenchSourceUpdateFactSchema = z.strictObject({
  // Native occurrence keys compose request/role/tool/invocation identities;
  // they are not operation IDs and must survive projection without shortening.
  kind: z.enum(['entry', 'submission', 'task', 'attempt', 'effect']),
  key: z.string().min(1).max(8192),
  conversationId: id,
  raw: z.json(),
});
export const workbenchSourceUpdateStageQualificationSchema = z.strictObject({
  status: z.enum(['current', 'stale', 'partial', 'missing', 'unverified', 'unavailable']),
  reason: z.string().max(256).optional(),
  detail: z.string().max(4096).optional(),
});
/** Actual producer outcome and its captured qualification are independent facts:
 * rebuilding an FTS-only index does not prove a complete embedding index. */
export const workbenchSourceUpdateStageRunResultSchema = z.strictObject({
  chapterId: id,
  stage: workbenchSourceUpdateStageSchema,
  outcome: z.enum(['current-reused', 'rebuilt', 'host-required', 'cancelled', 'failed']),
  detail: z.string().max(4096).optional(),
  qualification: workbenchSourceUpdateStageQualificationSchema.optional(),
});
export const workbenchSourceUpdateLastResultSchema = z
  .strictObject({
    actionId: id,
    entryId: id.regex(/^[1-9][0-9]*$/),
    kind: z.enum(['initial', 'resume']),
    state: z.enum(['completed', 'stopped', 'recovery', 'blocked']),
    /** Only recorded stage rows. A missing row is no receipt, not proof that the
     * stage never executed. There are at most 128 selected chapters × stage count. */
    stages: z
      .array(workbenchSourceUpdateStageRunResultSchema)
      .max(128 * WORKBENCH_SOURCE_UPDATE_STAGES.length),
  })
  .superRefine((value, ctx) => {
    if (!distinct(value.stages.map((row) => JSON.stringify([row.chapterId, row.stage]))))
      ctx.addIssue({ code: 'custom', message: 'duplicate stage receipt' });
    if (new Set(value.stages.map((row) => row.chapterId)).size > 128)
      ctx.addIssue({ code: 'custom', message: 'stage receipt exceeds 128 chapter limit' });
  });
export type WorkbenchSourceUpdateLastResult = z.infer<typeof workbenchSourceUpdateLastResultSchema>;
const sourceUpdateViewBaseSchema = z.strictObject({
  operation: workbenchOperationSchema,
  conversationId: id,
  submissionId: id,
  inputEntryId: id,
  packetHash: hash,
  packet: workbenchSourceUpdatePacketSchema,
  state: z.enum(['prepared', 'running', 'completed', 'stopped', 'recovery', 'blocked']),
  /** Readonly native projection. An unfinished exact author resume must not be
   * mistaken for the preceding initial result or a confirmed terminal receipt. */
  latestResume: z
    .strictObject({
      actionId: id,
      state: z.enum(['unfinished', 'completed', 'stopped', 'recovery', 'blocked']),
    })
    .optional(),
  /** Last exact closed native result, possibly older than an unfinished resume.
   * This historical receipt never substitutes the current source catalog. */
  lastResult: workbenchSourceUpdateLastResultSchema.optional(),
  facts: z.array(workbenchSourceUpdateFactSchema).max(100),
  nextCursor: z.string().max(8192).optional(),
  reason: z.string().min(1).max(4096).optional(),
});
function validateLastResultPacket(
  value: Pick<z.infer<typeof sourceUpdateViewBaseSchema>, 'packet' | 'lastResult' | 'latestResume'>,
  ctx: z.RefinementCtx,
): void {
  const result = value.lastResult;
  if (!result) return;
  if (result.kind === 'initial' && result.actionId !== value.packet.actionId)
    ctx.addIssue({
      code: 'custom',
      path: ['lastResult', 'actionId'],
      message: 'initial result must match the original action',
    });
  if (
    value.latestResume &&
    value.latestResume.state !== 'unfinished' &&
    (result.kind !== 'resume' ||
      result.actionId !== value.latestResume.actionId ||
      result.state !== value.latestResume.state)
  )
    ctx.addIssue({
      code: 'custom',
      path: ['lastResult'],
      message: 'latest closed resume must match its result',
    });
  if (
    result.kind === 'resume' &&
    (!value.latestResume ||
      (value.latestResume.state !== 'unfinished' &&
        value.latestResume.actionId !== result.actionId) ||
      (value.latestResume.state === 'unfinished' &&
        value.latestResume.actionId === result.actionId))
  )
    ctx.addIssue({
      code: 'custom',
      path: ['lastResult', 'actionId'],
      message: 'result must describe a closed resume',
    });
  for (const [index, row] of result.stages.entries()) {
    if (
      !value.packet.selections.some((selected) => selected.chapterId === row.chapterId) ||
      !value.packet.stages.includes(row.stage)
    )
      ctx.addIssue({
        code: 'custom',
        path: ['lastResult', 'stages', index],
        message: 'stage receipt must belong to the exact frozen packet',
      });
  }
}
export const workbenchSourceUpdateViewSchema =
  sourceUpdateViewBaseSchema.superRefine(validateLastResultPacket);
export type WorkbenchSourceUpdateView = z.infer<typeof workbenchSourceUpdateViewSchema>;
export const workbenchSourceUpdateFindResultSchema = z.strictObject({
  items: z
    .array(
      sourceUpdateViewBaseSchema
        .omit({ facts: true, nextCursor: true })
        .superRefine(validateLastResultPacket),
    )
    .max(100),
  nextCursor: z.string().max(8192).optional(),
});
export type WorkbenchSourceUpdateFindResult = z.infer<typeof workbenchSourceUpdateFindResultSchema>;
