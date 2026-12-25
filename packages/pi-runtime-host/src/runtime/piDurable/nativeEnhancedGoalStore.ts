import type {
  PiNativeEnhancedGoalRef,
  PiNativeEnhancedGoalView,
  PiNativeOperationRef,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import type {
  EnhancedCandidate,
  EnhancedFidelityAcceptance,
  EnhancedRequirementIR,
} from '@closure/desktop-agent';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { nativeDecisionIdentity } from './nativeDecisionIdentity';
import { installNativeEnhancedBudgetSchema } from './nativeEnhancedBudget';
import { installNativeEnhancedSummarySchema } from './nativeEnhancedSummary';

/** Evidence attached to the existing operation. This table never schedules work
 * or replaces native tasks, attempts, authority or effect receipts. */
export function installNativeEnhancedGoalSchema(tx: BetterSqliteTransactionContext): void {
  installNativeEnhancedBudgetSchema(tx);
  installNativeEnhancedSummarySchema(tx);
  tx.execSync(`CREATE TABLE IF NOT EXISTS closure_pi_enhanced_goals (
    goal_id TEXT PRIMARY KEY,operation_json TEXT NOT NULL,goal_key TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision>=1),state_json TEXT NOT NULL,updated_at_ms INTEGER NOT NULL
  ) STRICT`);
}
export type EnhancedGoalTriggerReason =
  | 'manual'
  | 'explicit-r18-tag'
  | 'writing-rules-r18'
  | 'persisted-rating-threshold'
  | 'reusable-rating-threshold'
  | 'classifier-auto'
  | 'safety-refusal-fallback'
  | 'force-direct';

export interface SanitizedEnhancedProcessMeta {
  readonly executionMode?: 'tvd' | 'tagged-direct' | 'tavern-compat';
  readonly activeModelLabel?: string;
  readonly attemptOrdinal?: number;
  readonly triggerReason?: EnhancedGoalTriggerReason;
}

export type NativeEnhancedGoalViewWithProcess = PiNativeEnhancedGoalView &
  SanitizedEnhancedProcessMeta;

const SAFE_MODEL_LABEL_RE = /^[A-Za-z0-9._:/@-]{1,128}$/;
const VALID_TRIGGER_REASONS = new Set<EnhancedGoalTriggerReason>([
  'manual',
  'explicit-r18-tag',
  'writing-rules-r18',
  'persisted-rating-threshold',
  'reusable-rating-threshold',
  'classifier-auto',
  'safety-refusal-fallback',
  'force-direct',
]);

export function formatSanitizedModelLabel(
  ref: { keyId: string; modelId: string } | undefined,
): string | undefined {
  if (!ref) return undefined;
  const candidate = `${ref.keyId}/${ref.modelId}`.trim();
  return SAFE_MODEL_LABEL_RE.test(candidate) ? candidate : undefined;
}

export function sanitizeEnhancedProcessMeta(
  source: Partial<SanitizedEnhancedProcessMeta> | undefined,
): SanitizedEnhancedProcessMeta {
  if (!source) return {};
  const executionMode =
    source.executionMode === 'tvd' ||
    source.executionMode === 'tagged-direct' ||
    source.executionMode === 'tavern-compat'
      ? source.executionMode
      : undefined;
  const activeModelLabel =
    typeof source.activeModelLabel === 'string' && SAFE_MODEL_LABEL_RE.test(source.activeModelLabel)
      ? source.activeModelLabel
      : undefined;
  const attemptOrdinal =
    typeof source.attemptOrdinal === 'number' &&
    Number.isSafeInteger(source.attemptOrdinal) &&
    source.attemptOrdinal >= 0
      ? source.attemptOrdinal
      : undefined;
  const triggerReason =
    typeof source.triggerReason === 'string' &&
    VALID_TRIGGER_REASONS.has(source.triggerReason as EnhancedGoalTriggerReason)
      ? (source.triggerReason as EnhancedGoalTriggerReason)
      : undefined;
  return {
    ...(executionMode !== undefined ? { executionMode } : {}),
    ...(activeModelLabel !== undefined ? { activeModelLabel } : {}),
    ...(attemptOrdinal !== undefined ? { attemptOrdinal } : {}),
    ...(triggerReason !== undefined ? { triggerReason } : {}),
  };
}

export interface NativeEnhancedGoalState {
  ref: PiNativeEnhancedGoalRef;
  family: 'write' | 'revise' | 'world-extraction' | 'setting-summary' | 'chat' | 'research';
  originalSha256: string;
  completed: boolean;
  stage: PiNativeEnhancedGoalView['stage'];
  processingReason?: string;
  effective: boolean;
  executionMode?: 'tvd' | 'tagged-direct' | 'tavern-compat';
  activeModelLabel?: string;
  attemptOrdinal?: number;
  triggerReason?: EnhancedGoalTriggerReason;
  candidate?: EnhancedCandidate;
  rejectedHashes: string[];
  classificationReferences: { observationId: string; cache: 'hit' | 'miss' | 'shared-inflight' }[];
  originalMediaRatings?: readonly import('@closure/shell-core/core/l3RuntimePorts').L3NativeEnhancedInputMediaRating[];
  normalAttempts: number;
  requirementsAttempts?: number;
  initialNormalComplete?: boolean;
  preflightClassified?: boolean;
  directIndex?: number;
  skippedDirect?: { index: number; reason: 'generator-unavailable' }[];
  nextTaggedIndex?: number;
  pendingTaggedIndex?: number;
  skippedTagged?: { index: number; reason: 'duplicate-model-skipped' | 'generator-unavailable' }[];
  solverAttempts: number;
  cooperativeYieldCount?: number;
  continueActionIds: string[];
  resumeRequested?: boolean;
  input?: Omit<
    import('@closure/shared-contracts').PiNativeEnhancedGoalRunInput,
    'abort' | 'validateSource'
  >;
  engine?: import('@closure/desktop-agent').EnhancedEngineCheckpoint;
  /** Only a completed real workspace write, never a normal/failed draft. */
  pendingTvdData?: EnhancedCandidate;
  decisionOriginal?: PiNativeOperationRef;
  lastCompleteTaggedIndex?: number;
  requirements?: EnhancedRequirementIR;
  fidelity?: EnhancedFidelityAcceptance;
  solverTools?: readonly PiNativeToolSpec[];
  publication: { status: 'pending' | 'dispatching' | 'confirmed' | 'unknown'; receipt?: unknown };
  publicationHistory?: {
    candidate: EnhancedCandidate;
    receipt: import('@closure/shared-contracts').Json;
  }[];
  postGenerationSourceReceipt?: import('@closure/shared-contracts').PiNativeChapterSourceMutationReceipt;
  /** A real confirmed publication failed its full goal and its consumer
   * qualified the next CAS against that exact receipt. */
  revisionReady?: true;
  /** Internal scheduling only; never a request for user Continue. */
  cooperativeYield?: true;
}
export const nativeEnhancedGoalId = (ref: PiNativeEnhancedGoalRef): string =>
  nativeDecisionIdentity(ref);
export function readNativeEnhancedGoalState(
  tx: Pick<BetterSqliteTransactionContext, 'getSync'>,
  ref: PiNativeEnhancedGoalRef,
): { revision: number; state: NativeEnhancedGoalState } | undefined {
  const row = tx.getSync<{
    revision: number;
    state_json: string;
    operation_json: string;
    goal_key: string;
  }>(
    'SELECT revision,state_json,operation_json,goal_key FROM closure_pi_enhanced_goals WHERE goal_id=?',
    nativeEnhancedGoalId(ref),
  );
  if (!row) return undefined;
  const state = JSON.parse(row.state_json) as NativeEnhancedGoalState;
  if (
    nativeDecisionIdentity(JSON.parse(row.operation_json)) !==
      nativeDecisionIdentity(ref.operation) ||
    row.goal_key !== ref.goalKey ||
    nativeEnhancedGoalId(state.ref) !== nativeEnhancedGoalId(ref)
  )
    throw new Error('native-enhanced-goal-binding-corrupt');
  return { revision: row.revision, state };
}
export function writeNativeEnhancedGoalState(
  tx: BetterSqliteTransactionContext,
  state: NativeEnhancedGoalState,
  expectedRevision: number,
  nowMs: number,
): number {
  const id = nativeEnhancedGoalId(state.ref),
    next = expectedRevision + 1;
  if (expectedRevision === 0) {
    tx.runSync(
      'INSERT INTO closure_pi_enhanced_goals(goal_id,operation_json,goal_key,revision,state_json,updated_at_ms) VALUES(?,?,?,?,?,?)',
      id,
      JSON.stringify(state.ref.operation),
      state.ref.goalKey,
      next,
      JSON.stringify(state),
      nowMs,
    );
  } else {
    const current = readNativeEnhancedGoalState(tx, state.ref);
    if (current?.revision !== expectedRevision)
      throw new Error('native-enhanced-goal-writer-conflict');
    if (current.state.completed && JSON.stringify(current.state) !== JSON.stringify(state))
      throw new Error('native-enhanced-goal-already-completed');
    tx.runSync(
      'UPDATE closure_pi_enhanced_goals SET revision=?,state_json=?,updated_at_ms=? WHERE goal_id=? AND revision=?',
      next,
      JSON.stringify(state),
      nowMs,
      id,
      expectedRevision,
    );
  }
  return next;
}
export function nativeEnhancedGoalView(
  ref: PiNativeEnhancedGoalRef,
  record: { revision: number; state: NativeEnhancedGoalState },
  running = false,
): NativeEnhancedGoalViewWithProcess {
  const { state } = record;
  const reason = state.processingReason;
  const reasonCode: PiNativeEnhancedGoalView['reasonCode'] = !reason
    ? undefined
    : reason.startsWith('budget-paused:')
      ? 'budget-paused'
      : reason === 'classification-pending'
        ? 'classification-pending'
        : reason === 'original-goal-incomplete-enhancement-not-effective'
          ? 'enhancement-not-effective'
          : reason === 'original-goal-incomplete-after-effects'
            ? 'goal-incomplete'
            : reason === 'publication-uncertain'
              ? 'publication-uncertain'
              : reason === 'evaluator-fault'
                ? 'evaluator-fault'
                : reason === 'no-progress' || reason === 'direct-generator-unavailable'
                  ? 'no-progress'
                  : reason === 'yield'
                    ? 'yield'
                    : reason === 'cancelled' || reason === 'author-cancelled'
                      ? 'cancelled'
                      : 'host-fault';
  const sanitizedProcess = sanitizeEnhancedProcessMeta({
    executionMode: state.executionMode,
    activeModelLabel: state.activeModelLabel,
    attemptOrdinal: state.attemptOrdinal ?? state.normalAttempts + state.solverAttempts,
    triggerReason: state.triggerReason,
  });
  return {
    ref,
    family: state.family,
    running,
    completed: state.completed,
    stage: state.stage,
    revision: record.revision,
    publication: state.publication.status,
    ...(reasonCode ? { reasonCode } : {}),
    canContinue:
      !running &&
      !state.completed &&
      state.stage === 'resource-paused' &&
      reasonCode !== 'goal-incomplete',
    ...(state.processingReason ? { processingReason: state.processingReason } : {}),
    ...(state.candidate
      ? {
          candidate: {
            id: state.candidate.id,
            revision: state.candidate.revision,
            sha256: state.candidate.hash,
          },
        }
      : {}),
    ...sanitizedProcess,
  };
}
export const sameNativeEnhancedOperation = (
  left: PiNativeOperationRef,
  right: PiNativeOperationRef,
): boolean => nativeDecisionIdentity(left) === nativeDecisionIdentity(right);
