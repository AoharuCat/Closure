import { z } from 'zod';
import { enhancedGenerationStageSchema } from './enhancedGeneration';
import {
  contentRatingCoverageSchema,
  contentRatingLevelsSchema,
  contentRatingSourceSchema,
} from './contentRating';

const text = z.string().min(1);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const enhancedRuntimeOperationSchema = z.strictObject({
  projectPath: text,
  sessionId: text,
  originalRequestId: text,
});
export const enhancedRuntimeRefSchema = z.strictObject({
  operation: enhancedRuntimeOperationSchema,
  goalKey: text,
});
export const enhancedRuntimeResolveInputSchema = z.union([
  z.strictObject({ projectPath: text, sessionId: text }),
  z.strictObject({ projectPath: text, activityId: text }),
]);
export const enhancedRuntimeListInputSchema = z.strictObject({
  operation: enhancedRuntimeOperationSchema,
});
export const enhancedRuntimeReadInputSchema = z.strictObject({ ref: enhancedRuntimeRefSchema });
export const enhancedRuntimeBudgetUnitsSchema = z.strictObject({
  tokens: count.optional(),
  billableRequests: count.optional(),
  decisions: count.optional(),
  moneyMicros: z
    .record(z.string().regex(/^[A-Z]{3}$/), count)
    .refine((value) => Object.keys(value).length > 0)
    .optional(),
});
export type EnhancedRuntimeBudgetUnits = z.infer<typeof enhancedRuntimeBudgetUnitsSchema>;
const addition = enhancedRuntimeBudgetUnitsSchema.refine(
  (value) =>
    [
      value.tokens,
      value.billableRequests,
      value.decisions,
      ...Object.values(value.moneyMicros ?? {}),
    ].some((amount) => amount !== undefined && amount > 0),
  'An explicit positive addition to the original TOTAL caps is required',
);
const control = {
  ref: enhancedRuntimeRefSchema,
  actionId: text.max(256),
  expectedRevision: count.min(1),
};
export const enhancedRuntimeContinueInputSchema = z.strictObject({
  ...control,
  additionalBudget: addition.optional(),
});
export const enhancedRuntimeCancelInputSchema = z.strictObject(control);
export type EnhancedRuntimeResolveInput = z.infer<typeof enhancedRuntimeResolveInputSchema>;
export type EnhancedRuntimeListInput = z.infer<typeof enhancedRuntimeListInputSchema>;
export type EnhancedRuntimeReadInput = z.infer<typeof enhancedRuntimeReadInputSchema>;
export type EnhancedRuntimeContinueInput = z.infer<typeof enhancedRuntimeContinueInputSchema>;
export type EnhancedRuntimeCancelInput = z.infer<typeof enhancedRuntimeCancelInputSchema>;
export const enhancedRuntimeReasonCodeSchema = z.enum([
  'budget-paused',
  'classification-pending',
  'enhancement-not-effective',
  'publication-uncertain',
  'evaluator-fault',
  'host-fault',
  'no-progress',
  'yield',
  'cancelled',
  'goal-incomplete',
]);
export const enhancedRuntimeGoalSchema = z
  .strictObject({
    ref: enhancedRuntimeRefSchema,
    family: z.enum(['write', 'revise', 'world-extraction', 'setting-summary', 'chat', 'research']),
    completed: z.boolean(),
    stage: enhancedGenerationStageSchema,
    publication: z.enum(['pending', 'dispatching', 'confirmed', 'unknown']),
    revision: count.min(1),
    canContinue: z.boolean(),
    /** Host-qualified chapter or research workflow remains pending after confirmed goal effects. */
    originalWorkflowPending: z.boolean().optional(),
    /** Only when the host has a real execution observation. No inference from revision. */
    running: z.boolean(),
    reasonCode: enhancedRuntimeReasonCodeSchema.optional(),
    budget: z
      .strictObject({
        caps: enhancedRuntimeBudgetUnitsSchema,
        known: enhancedRuntimeBudgetUnitsSchema,
        held: enhancedRuntimeBudgetUnitsSchema,
        hasUnknown: z.boolean(),
        hasViolation: z.boolean(),
      })
      .optional(),
  })
  .superRefine((view, ctx) => {
    if (
      view.originalWorkflowPending === true &&
      (!view.completed ||
        view.publication !== 'confirmed' ||
        (view.family !== 'write' && view.family !== 'revise' && view.family !== 'research'))
    )
      ctx.addIssue({
        code: 'custom',
        path: ['originalWorkflowPending'],
        message:
          'Pending original workflows require a completed, confirmed chapter or research goal',
      });
    if (
      (view.stage === 'cancelled' || (view.completed && view.originalWorkflowPending !== true)) &&
      view.canContinue
    )
      ctx.addIssue({
        code: 'custom',
        path: ['canContinue'],
        message:
          'Only a pending original workflow may continue after goal completion; cancelled goals cannot continue',
      });
  });
export type EnhancedRuntimeGoal = z.infer<typeof enhancedRuntimeGoalSchema>;
const unavailable = z.strictObject({
  status: z.literal('unavailable'),
  reason: z.enum([
    'host-unavailable',
    'mapping-unavailable',
    'not-armed',
    'checkpoint-unavailable',
    'goal-unavailable',
    'projection-unavailable',
    'control-refused',
  ]),
});
export const enhancedRuntimeListResultSchema = z.discriminatedUnion('status', [
  unavailable,
  z.strictObject({ status: z.literal('available'), goals: z.array(enhancedRuntimeGoalSchema) }),
]);
export const enhancedRuntimeGoalResultSchema = z.discriminatedUnion('status', [
  unavailable,
  z.strictObject({ status: z.literal('available'), goal: enhancedRuntimeGoalSchema }),
]);
const status = z.enum(['current', 'unknown', 'stale', 'error']);
const cache = z.enum(['hit', 'miss', 'shared-inflight']);
export const enhancedRuntimeSourceRatingSchema = z
  .strictObject({
    observationId: text,
    targetKind: z.literal('source'),
    source: contentRatingSourceSchema,
    status,
    levels: contentRatingLevelsSchema.optional(),
    complete: z.boolean(),
    cache,
    coverage: contentRatingCoverageSchema,
    rubricVersion: text,
    observedAt: z.string().datetime({ offset: true }),
  })
  .superRefine((rating, ctx) => {
    if ((rating.status === 'current') !== (rating.levels !== undefined))
      ctx.addIssue({
        code: 'custom',
        path: ['levels'],
        message: 'Only a current observation has levels',
      });
    // Coverage describes the observed bytes. Live source qualification may since
    // have failed even when that historical observation covered every unit.
    if (rating.complete && !rating.coverage.complete)
      ctx.addIssue({ code: 'custom', path: ['complete'], message: 'Coverage projection mismatch' });
    if (rating.status === 'current' && !rating.complete)
      ctx.addIssue({
        code: 'custom',
        path: ['complete'],
        message: 'Current source levels require complete qualification',
      });
  });
/** A private candidate can affect its current goal only. No candidate ID, hash,
 * level, SourceRef, evidence or body crosses this boundary. */
export const enhancedRuntimeCandidateSummarySchema = z.strictObject({
  status,
  complete: z.boolean(),
  cache,
});
export const enhancedRuntimeRatingsResultSchema = z.discriminatedUnion('status', [
  unavailable,
  z.strictObject({
    status: z.literal('available'),
    ref: enhancedRuntimeRefSchema,
    sources: z.array(enhancedRuntimeSourceRatingSchema),
    candidateSummaries: z.array(enhancedRuntimeCandidateSummarySchema),
  }),
]);
export type EnhancedRuntimeListResult = z.infer<typeof enhancedRuntimeListResultSchema>;
export type EnhancedRuntimeGoalResult = z.infer<typeof enhancedRuntimeGoalResultSchema>;
export type EnhancedRuntimeRatingsResult = z.infer<typeof enhancedRuntimeRatingsResultSchema>;
export type EnhancedRuntimeSourceRating = z.infer<typeof enhancedRuntimeSourceRatingSchema>;
export type EnhancedRuntimeUnavailable = z.infer<typeof unavailable>;

export interface EnhancedGenerationRuntimeApi {
  resolveGoals(input: EnhancedRuntimeResolveInput): Promise<EnhancedRuntimeListResult>;
  listGoals(input: EnhancedRuntimeListInput): Promise<EnhancedRuntimeListResult>;
  readGoal(input: EnhancedRuntimeReadInput): Promise<EnhancedRuntimeGoalResult>;
  readContentRatings(input: EnhancedRuntimeReadInput): Promise<EnhancedRuntimeRatingsResult>;
  continueGoal(input: EnhancedRuntimeContinueInput): Promise<EnhancedRuntimeGoalResult>;
  cancelGoal(input: EnhancedRuntimeCancelInput): Promise<EnhancedRuntimeGoalResult>;
}
export function sameEnhancedRuntimeOperation(
  a: z.infer<typeof enhancedRuntimeOperationSchema>,
  b: z.infer<typeof enhancedRuntimeOperationSchema>,
): boolean {
  return (
    a.projectPath === b.projectPath &&
    a.sessionId === b.sessionId &&
    a.originalRequestId === b.originalRequestId
  );
}
export function sameEnhancedRuntimeRef(
  a: z.infer<typeof enhancedRuntimeRefSchema>,
  b: z.infer<typeof enhancedRuntimeRefSchema>,
): boolean {
  return sameEnhancedRuntimeOperation(a.operation, b.operation) && a.goalKey === b.goalKey;
}
export function parseEnhancedRuntimeList(
  input: EnhancedRuntimeResolveInput | EnhancedRuntimeListInput,
  raw: unknown,
): EnhancedRuntimeListResult {
  const result = enhancedRuntimeListResultSchema.parse(raw);
  if (
    result.status === 'available' &&
    result.goals.some((goal) =>
      'operation' in input
        ? !sameEnhancedRuntimeOperation(goal.ref.operation, input.operation)
        : goal.ref.operation.projectPath !== input.projectPath,
    )
  )
    throw new Error('enhanced-generation:response-scope-mismatch');
  return result;
}
export function parseEnhancedRuntimeGoal(
  input: EnhancedRuntimeReadInput,
  raw: unknown,
): EnhancedRuntimeGoalResult {
  const result = enhancedRuntimeGoalResultSchema.parse(raw);
  if (result.status === 'available' && !sameEnhancedRuntimeRef(result.goal.ref, input.ref))
    throw new Error('enhanced-generation:response-ref-mismatch');
  return result;
}
export function parseEnhancedRuntimeRatings(
  input: EnhancedRuntimeReadInput,
  raw: unknown,
): EnhancedRuntimeRatingsResult {
  const result = enhancedRuntimeRatingsResultSchema.parse(raw);
  if (result.status === 'available' && !sameEnhancedRuntimeRef(result.ref, input.ref))
    throw new Error('enhanced-generation:response-ref-mismatch');
  return result;
}
