import { z } from 'zod';
import type {
  EnhancedAssertionFailure,
  EnhancedCandidate,
  EnhancedInputBinding,
  EnhancedJson,
  EnhancedScope,
  EnhancedStopReason,
  EnhancedValidation,
  EnhancedValidatorBinding,
} from './types';
import { enhancedCopy, enhancedHash, enhancedRecord, restoreEnhancedCandidate } from './value';

const phases = [
  'normal',
  'validate',
  'initialize-tvd',
  'solver',
  'publish',
  'paused',
  'blocked',
  'cancelled',
  'completed',
] as const;
export type EnhancedEnginePhase = (typeof phases)[number];
type WithoutCause<T> = T extends unknown ? Omit<T, 'cause'> : never;
export type EnhancedCheckpointStopReason = WithoutCause<EnhancedStopReason>;
export interface EnhancedEngineCheckpoint {
  readonly version: 'closure-enhanced-engine/1';
  readonly binding: EnhancedValidatorBinding & {
    readonly operationId: string;
    readonly requestId: string;
    readonly taggedRetries: number;
  };
  readonly phase: EnhancedEnginePhase;
  readonly strategy: 'normal' | 'tagged' | 'tvd';
  readonly tagIndex: number;
  readonly candidate?: EnhancedCandidate;
  readonly validation?: {
    readonly completed: boolean;
    readonly binding: EnhancedInputBinding;
    readonly failures: readonly EnhancedAssertionFailure[];
    readonly fault?: EnhancedCheckpointStopReason;
  };
  readonly rejectedHash?: string;
  readonly rejectedValidatorHash?: string;
  readonly workspace?: { readonly kind: 'tvd-data'; readonly candidate: EnhancedCandidate };
  readonly resumePhase: EnhancedEnginePhase;
  readonly reason?: EnhancedCheckpointStopReason;
  readonly publishInvoked: boolean;
  /** Cumulative TVD solver rounds consumed across checkpoints/resumes (never reset on resume). */
  readonly totalSolverRounds?: number;
  /** Native receipts must themselves be JSON; no synthetic recovery receipt is minted. */
  readonly receipt?: EnhancedJson;
}

const text = z.string().min(1);
const bindingSchema = z
  .object({
    validatorHash: text,
    irHash: text,
    sourceSetHash: text,
    materialSetHash: text,
    dependencyHash: text,
  })
  .strict();
const candidateSchema = z
  .object({
    id: text,
    revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    hash: text,
    data: z.custom<EnhancedCandidate['data']>(enhancedRecord),
  })
  .strict();
const reasonSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cancelled') }).strict(),
  z.object({ kind: z.literal('budget-paused'), dimension: text }).strict(),
  z.object({ kind: z.literal('evaluator-fault'), code: text }).strict(),
  z.object({ kind: z.literal('host-fault'), step: text }).strict(),
  z.object({ kind: z.literal('no-progress') }).strict(),
  z.object({ kind: z.literal('publication-uncertain') }).strict(),
  z.object({ kind: z.literal('yield'), code: z.literal('step-limit') }).strict(),
]);
const checkpointSchema = z
  .object({
    version: z.literal('closure-enhanced-engine/1'),
    binding: bindingSchema.extend({
      operationId: text,
      requestId: text,
      taggedRetries: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    }),
    phase: z.enum(phases),
    strategy: z.enum(['normal', 'tagged', 'tvd']),
    tagIndex: z.number().int().min(-1),
    candidate: candidateSchema.optional(),
    validation: z
      .object({
        completed: z.boolean(),
        binding: bindingSchema.extend({
          evaluationId: text,
          operationId: text,
          requestId: text,
          candidateId: text,
          candidateRevision: z.number().int().min(1),
          candidateHash: text,
        }),
        failures: z.array(
          z
            .object({
              assertionId: text,
              code: text,
              path: z.array(z.union([z.string(), z.number().int()])).optional(),
            })
            .strict(),
        ),
        fault: reasonSchema.optional(),
      })
      .strict()
      .optional(),
    rejectedHash: text.optional(),
    rejectedValidatorHash: text.optional(),
    workspace: z
      .object({ kind: z.literal('tvd-data'), candidate: candidateSchema })
      .strict()
      .optional(),
    resumePhase: z.enum(['normal', 'validate', 'initialize-tvd', 'solver', 'publish']),
    reason: reasonSchema.optional(),
    publishInvoked: z.boolean(),
    totalSolverRounds: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    receipt: z.json().optional(),
  })
  .strict();

export function checkpointReason(reason: EnhancedStopReason): EnhancedCheckpointStopReason {
  // Causes may contain Error objects or private host data; only the actionable typed reason persists.
  const { cause: _cause, ...plain } = reason as EnhancedStopReason & { cause?: unknown };
  return enhancedCopy(plain);
}
export function checkpointValidation(
  validation: EnhancedValidation,
): NonNullable<EnhancedEngineCheckpoint['validation']> {
  const { fault, ...plain } = validation;
  return { ...plain, ...(fault ? { fault: checkpointReason(fault) } : {}) };
}

/** Persisted JSON is a boundary. A saved true is never authorization to skip final validation. */
export function readEnhancedEngineCheckpoint(
  value: unknown,
  scope: EnhancedScope,
  validator: EnhancedValidatorBinding,
  taggedRetries: number,
): EnhancedEngineCheckpoint {
  const saved = checkpointSchema.parse(enhancedCopy(value));
  const expected = {
    ...validator,
    operationId: scope.operationId,
    requestId: scope.requestId,
    taggedRetries,
  };
  if (enhancedHash(saved.binding) !== enhancedHash(expected))
    throw new TypeError('enhanced-checkpoint:binding-mismatch');
  if (
    saved.tagIndex >= taggedRetries ||
    (saved.strategy === 'normal' && saved.tagIndex !== -1) ||
    (saved.strategy === 'tagged' && saved.tagIndex < 0) ||
    (['initialize-tvd', 'solver'].includes(saved.phase) && saved.strategy !== 'tvd') ||
    (saved.phase === 'normal' && saved.strategy === 'tvd') ||
    (saved.workspace && saved.strategy !== 'tvd')
  )
    throw new TypeError('enhanced-checkpoint:route-mismatch');
  if (saved.candidate) restoreEnhancedCandidate(saved.candidate);
  if (saved.workspace) {
    restoreEnhancedCandidate(saved.workspace.candidate);
    if (
      !saved.candidate ||
      enhancedHash(saved.workspace.candidate) !== enhancedHash(saved.candidate)
    )
      throw new TypeError('enhanced-checkpoint:workspace-mismatch');
  }
  if (
    !!saved.rejectedHash !== !!saved.rejectedValidatorHash ||
    (saved.rejectedValidatorHash && saved.rejectedValidatorHash !== validator.validatorHash)
  )
    throw new TypeError('enhanced-checkpoint:rejection-binding');
  if (saved.validation) {
    const candidate = saved.candidate;
    const binding = candidate && {
      ...validator,
      evaluationId: '$validation',
      operationId: scope.operationId,
      requestId: scope.requestId,
      candidateId: candidate.id,
      candidateRevision: candidate.revision,
      candidateHash: candidate.hash,
    };
    if (
      !binding ||
      enhancedHash(saved.validation.binding) !== enhancedHash(binding) ||
      (saved.validation.completed && saved.validation.failures.length > 0) ||
      (saved.validation.fault && (saved.validation.completed || saved.validation.failures.length))
    )
      throw new TypeError('enhanced-checkpoint:validation-binding');
  }
  if (
    (['validate', 'publish', 'completed'].includes(saved.phase) && !saved.candidate) ||
    (['publish', 'completed'].includes(saved.phase) &&
      (!saved.validation?.completed || saved.validation.fault)) ||
    (saved.phase === 'completed' && (!saved.publishInvoked || !Object.hasOwn(saved, 'receipt'))) ||
    (Object.hasOwn(saved, 'receipt') && !saved.publishInvoked)
  )
    throw new TypeError('enhanced-checkpoint:publication-state');
  return enhancedCopy(saved) as EnhancedEngineCheckpoint;
}
