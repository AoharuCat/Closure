import type { EnhancedStopReason } from '@closure/desktop-agent';
import type {
  PiNativeEnhancedGoalRef,
  PiNativeEnhancedGoalView,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import {
  type NativeEnhancedGoalState,
  writeNativeEnhancedGoalState,
} from './nativeEnhancedGoalStore';

export type EnhancedGoalArchiveReason = 'orphan-cold-reconciled' | 'superseded';

export type ArchivableNativeEnhancedGoalState = NativeEnhancedGoalState & {
  archiveReason?: EnhancedGoalArchiveReason;
  targetKey?: string;
};

const INFLIGHT_GOAL_STAGES = new Set<NativeEnhancedGoalState['stage']>([
  'normal',
  'tagged',
  'validating',
  'tvd',
]);

const CANCELLATION_PATTERNS: readonly RegExp[] = [
  /\bturn-parent-[a-z0-9-]+\b/i,
  /\bturn-conversation-cancelled\b/i,
  /\bnative-original-request-cancelled\b/i,
  /\bnative-budget-original-cancelled\b/i,
  /\bturn-cancel-generation-mismatch\b/i,
  /\bauthority-conversation-cancelled\b/i,
  /\benhanced-author-cancel\b/i,
];

function extractCauseMessages(cause: unknown, depth = 0): string[] {
  if (depth > 4 || cause === null || cause === undefined) return [];
  const messages: string[] = [];
  if (cause instanceof Error) {
    if (cause.name === 'AbortError') messages.push('aborted');
    if (cause.message) messages.push(cause.message);
    if ('cause' in cause && cause.cause !== undefined) {
      messages.push(...extractCauseMessages(cause.cause, depth + 1));
    }
    return messages;
  }
  if (typeof cause === 'string') {
    messages.push(cause);
    return messages;
  }
  if (typeof cause === 'object') {
    const rec = cause as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
    if (rec.name === 'AbortError') messages.push('aborted');
    if (typeof rec.message === 'string') messages.push(rec.message);
    if (typeof rec.code === 'string') messages.push(rec.code);
    if (rec.cause !== undefined) {
      messages.push(...extractCauseMessages(rec.cause, depth + 1));
    }
    return messages;
  }
  messages.push(String(cause));
  return messages;
}

export function isEnhancedGoalCancellationCause(cause: unknown): boolean {
  for (const raw of extractCauseMessages(cause)) {
    const normalized = raw
      .replace(/^pi one-shot:\s*/i, '')
      .replace(/^model request admission denied:\s*/i, '')
      .replace(/^native-enhanced-/i, '')
      .trim();
    if (
      normalized === 'aborted' ||
      normalized === 'cancelled' ||
      normalized === 'canceled' ||
      CANCELLATION_PATTERNS.some((pattern) => pattern.test(raw) || pattern.test(normalized))
    ) {
      return true;
    }
  }
  return false;
}

export function classifyEnhancedStopReason(
  cause: unknown,
  signalAborted: boolean,
  resolveBudgetDimension: (message: string) => string | undefined,
): EnhancedStopReason {
  if (signalAborted || isEnhancedGoalCancellationCause(cause)) {
    return { kind: 'cancelled' };
  }
  const message = cause instanceof Error ? cause.message : String(cause);
  const dimension = resolveBudgetDimension(message);
  if (dimension || /quota|rate.limit|budget-paused|insufficient_quota/i.test(message)) {
    return { kind: 'budget-paused', dimension: dimension ?? 'provider-quota' };
  }
  return { kind: 'host-fault', step: message };
}

/** Terminal cancellation or non-resuming stop-state saves may commit against history binding. */
export function isEnhancedGoalStopSaveState(state: NativeEnhancedGoalState): boolean {
  if (state.stage === 'cancelled') return true;
  return (
    !state.completed &&
    state.stage === 'resource-paused' &&
    !state.resumeRequested &&
    typeof state.processingReason === 'string' &&
    state.processingReason.length > 0
  );
}

export function isArchivedEnhancedGoalState(state: NativeEnhancedGoalState): boolean {
  const archived = (state as ArchivableNativeEnhancedGoalState).archiveReason;
  return archived === 'orphan-cold-reconciled' || archived === 'superseded';
}

export function extractTargetChapterFromGoalState(
  goalKey: string,
  family: NativeEnhancedGoalState['family'],
  state?: NativeEnhancedGoalState,
): string | undefined {
  const directMatch = /^chapter(?:-(?:write|revise))?:([A-Za-z0-9_-]+)$/.exec(goalKey);
  if (directMatch) return directMatch[1];
  // For `write`, input.materials holds basis.priorChapters (preceding reference chapters),
  // not the target chapter; only `revise` may fall back to the chapter-file material.
  if (family !== 'revise') return undefined;
  const chapterMaterial = state?.input?.materials?.find(
    (item) => item.source.domain === 'chapter-file' && item.source.sourceId,
  );
  if (chapterMaterial?.source.sourceId) return chapterMaterial.source.sourceId;
  return undefined;
}

export function extractChapterIdFromCheckpointSnapshot(snapshot: unknown): string | undefined {
  if (!snapshot || typeof snapshot !== 'object') return undefined;
  const artifacts = (snapshot as { artifacts?: Record<string, unknown> }).artifacts;
  const accept = artifacts?.chapter_accept as { chapterId?: unknown } | undefined;
  if (typeof accept?.chapterId === 'string' && accept.chapterId) return accept.chapterId;
  const target = artifacts?.native_enhanced_chapter_target as { chapterId?: unknown } | undefined;
  if (typeof target?.chapterId === 'string' && target.chapterId) return target.chapterId;
  return undefined;
}

export function collectLiveEnhancedGoalIds(
  controllers: ReadonlyMap<string, unknown>,
  continuations: ReadonlyMap<string, unknown>,
): Set<string> {
  return new Set<string>([...controllers.keys(), ...continuations.keys()]);
}

export function parseArchivedGoalRow(stateJson: string): boolean {
  try {
    return isArchivedEnhancedGoalState(JSON.parse(stateJson) as NativeEnhancedGoalState);
  } catch {
    return false;
  }
}

export function deriveEnhancedGoalTargetKey(
  goalKey: string,
  family: NativeEnhancedGoalState['family'],
  targetChapterId?: string,
  state?: NativeEnhancedGoalState,
): string {
  const persistedTarget = (state as ArchivableNativeEnhancedGoalState | undefined)?.targetKey;
  if (typeof persistedTarget === 'string' && persistedTarget.length > 0) return persistedTarget;
  if (family === 'write' || family === 'revise') {
    const chapterId = targetChapterId || extractTargetChapterFromGoalState(goalKey, family, state);
    if (chapterId) return `chapter:${chapterId}`;
  }
  return goalKey;
}

interface GoalDbRow {
  goal_id: string;
  goal_key: string;
  revision: number;
  state_json: string;
}

function archiveGoalRowInTx(
  tx: BetterSqliteTransactionContext,
  row: GoalDbRow,
  state: ArchivableNativeEnhancedGoalState,
  archiveReason: EnhancedGoalArchiveReason,
  nowMs: number,
): void {
  state.completed = false;
  state.stage = 'cancelled';
  state.processingReason = 'cancelled';
  state.archiveReason = archiveReason;
  delete state.resumeRequested;
  delete state.cooperativeYield;
  if (state.publication.status === 'dispatching') {
    state.publication.status = 'unknown';
  }
  writeNativeEnhancedGoalState(tx, state, row.revision, nowMs);
}

/**
 * Converges cold-restarted orphan rows (completed=false and stage in an active
 * execution stage without a live in-process controller) to archived cancelled state.
 * Retains SQLite rows for audit and never touches admission latches.
 */
export function reconcileOrphanEnhancedGoalsInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    projectPath: string;
    sessionIds?: readonly string[];
    liveGoalIds: ReadonlySet<string>;
    nowMs: number;
  },
): number {
  const rows =
    input.sessionIds && input.sessionIds.length > 0
      ? tx.allSync<GoalDbRow>(
          `SELECT goal_id,goal_key,revision,state_json FROM closure_pi_enhanced_goals
           WHERE json_valid(operation_json)=1
             AND json_extract(operation_json,'$.projectPath')=?
             AND json_extract(operation_json,'$.sessionId') IN (SELECT value FROM json_each(?))`,
          input.projectPath,
          JSON.stringify(input.sessionIds),
        )
      : tx.allSync<GoalDbRow>(
          `SELECT goal_id,goal_key,revision,state_json FROM closure_pi_enhanced_goals
           WHERE json_valid(operation_json)=1
             AND json_extract(operation_json,'$.projectPath')=?`,
          input.projectPath,
        );
  let reconciled = 0;
  for (const row of rows) {
    if (input.liveGoalIds.has(row.goal_id)) continue;
    let state: ArchivableNativeEnhancedGoalState;
    try {
      state = JSON.parse(row.state_json) as ArchivableNativeEnhancedGoalState;
    } catch {
      continue;
    }
    if (state.completed || !INFLIGHT_GOAL_STAGES.has(state.stage)) continue;
    archiveGoalRowInTx(tx, row, state, 'orphan-cold-reconciled', input.nowMs);
    reconciled++;
  }
  return reconciled;
}

/**
 * When a new enhanced goal starts for the same (sessionId, family, targetKey),
 * archive older incomplete/failed non-live goals so they cannot stack in UI.
 */
export function supersedePriorEnhancedGoalsInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    projectPath: string;
    sessionId: string;
    family: NativeEnhancedGoalState['family'];
    targetKey: string;
    excludeGoalId: string;
    liveGoalIds: ReadonlySet<string>;
    nowMs: number;
  },
): number {
  const rows = tx.allSync<GoalDbRow>(
    `SELECT goal_id,goal_key,revision,state_json FROM closure_pi_enhanced_goals
     WHERE json_extract(operation_json,'$.projectPath')=?
       AND json_extract(operation_json,'$.sessionId')=?
       AND goal_id!=?`,
    input.projectPath,
    input.sessionId,
    input.excludeGoalId,
  );
  let superseded = 0;
  for (const row of rows) {
    if (input.liveGoalIds.has(row.goal_id)) continue;
    let state: ArchivableNativeEnhancedGoalState;
    try {
      state = JSON.parse(row.state_json) as ArchivableNativeEnhancedGoalState;
    } catch {
      continue;
    }
    if (state.completed || state.stage === 'cancelled') continue;
    if (state.family !== input.family) continue;
    const rowTargetKey = deriveEnhancedGoalTargetKey(row.goal_key, state.family, undefined, state);
    if (rowTargetKey !== input.targetKey) continue;
    archiveGoalRowInTx(tx, row, state, 'superseded', input.nowMs);
    superseded++;
  }
  return superseded;
}

export async function persistEnhancedGoalStopState<
  TRecord extends { state: NativeEnhancedGoalState },
>(options: {
  cause: unknown;
  record: TRecord;
  ref: unknown;
  resolveStopReason: (cause: unknown) => EnhancedStopReason;
  readLatest: () => Promise<TRecord | undefined>;
  save: () => Promise<void>;
  warn: (meta: Record<string, unknown>, message: string) => void;
}): Promise<TRecord> {
  const rawReason = options.resolveStopReason(options.cause);
  const reason: EnhancedStopReason =
    rawReason.kind !== 'cancelled' && isEnhancedGoalCancellationCause(options.cause)
      ? { kind: 'cancelled' }
      : rawReason;
  if (reason.kind === 'cancelled') {
    try {
      const latest = await options.readLatest();
      if (latest?.state.stage === 'cancelled') return latest;
    } catch (readErr) {
      options.warn(
        { err: readErr instanceof Error ? readErr.message : String(readErr), ref: options.ref },
        'nativeEnhancedGoal: failed reading latest state during cancellation handling',
      );
    }
  }
  options.record.state.completed = false;
  options.record.state.stage = reason.kind === 'cancelled' ? 'cancelled' : 'resource-paused';
  options.record.state.processingReason =
    reason.kind === 'budget-paused' ? `budget-paused:${reason.dimension}` : reason.kind;
  if (options.record.state.publication.status === 'dispatching')
    options.record.state.publication.status = 'unknown';
  delete options.record.state.resumeRequested;
  try {
    await options.save();
  } catch (saveErr) {
    options.warn(
      {
        saveError: saveErr instanceof Error ? saveErr.message : String(saveErr),
        originalError:
          options.cause instanceof Error ? options.cause.message : String(options.cause),
        ref: options.ref,
      },
      'nativeEnhancedGoal: failed persisting paused/cancelled state in catch; rethrowing original cause',
    );
    throw options.cause;
  }
  return options.record;
}

export function collectWildcardEnhancedGoalViewsInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    projectPath: string;
    liveGoalIds: ReadonlySet<string>;
    nowMs: number;
    goalIdOf: (ref: PiNativeEnhancedGoalRef) => string;
    isWorkflowPending: (ref: PiNativeEnhancedGoalRef, state: NativeEnhancedGoalState) => boolean;
    buildView: (ref: PiNativeEnhancedGoalRef) => PiNativeEnhancedGoalView | undefined;
  },
): PiNativeEnhancedGoalView[] {
  reconcileOrphanEnhancedGoalsInTx(tx, {
    projectPath: input.projectPath,
    liveGoalIds: input.liveGoalIds,
    nowMs: input.nowMs,
  });
  const rows = tx.allSync<{ operation_json: string; goal_key: string; state_json: string }>(
    `SELECT operation_json,goal_key,state_json FROM closure_pi_enhanced_goals WHERE json_extract(operation_json,'$.projectPath')=? ORDER BY updated_at_ms DESC`,
    input.projectPath,
  );
  const goals: PiNativeEnhancedGoalView[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const operation = JSON.parse(row.operation_json) as PiNativeOperationRef;
    const ref: PiNativeEnhancedGoalRef = { operation, goalKey: row.goal_key };
    const goalId = input.goalIdOf(ref);
    if (seen.has(goalId)) continue;
    const state = JSON.parse(row.state_json) as NativeEnhancedGoalState;
    const nonTerminal = !state.completed && state.stage !== 'cancelled';
    const workflowPending = state.completed && input.isWorkflowPending(ref, state);
    if (!nonTerminal && !workflowPending) continue;
    try {
      const view = input.buildView(ref);
      if (view) {
        seen.add(goalId);
        goals.push(view);
      }
    } catch {
      /* skip orphaned/unmapped historical rows */
    }
  }
  return goals;
}

export async function resolveEnhancedGoalTargetChapterIds(options: {
  family: NativeEnhancedGoalState['family'];
  goalKey: string;
  materials: readonly { source: { domain: string; sourceId?: string } }[];
  boundChapterId?: string;
  readCheckpointSnapshot: (goalKey: string) => Promise<unknown>;
}): Promise<{ targetChapterIdFromGoal?: string; cachedTargetChapterId?: string }> {
  if (options.family !== 'write' && options.family !== 'revise') {
    const bound = options.boundChapterId?.trim() || undefined;
    return bound ? { cachedTargetChapterId: bound } : {};
  }
  const directMatch = /^chapter(?:-(?:write|revise))?:([A-Za-z0-9_-]+)$/.exec(options.goalKey);
  let targetChapterIdFromGoal = directMatch?.[1];
  if (!targetChapterIdFromGoal && options.goalKey.startsWith('chapter:{')) {
    try {
      targetChapterIdFromGoal = extractChapterIdFromCheckpointSnapshot(
        await options.readCheckpointSnapshot(options.goalKey),
      );
    } catch {
      /* fall through to material inspection */
    }
  }
  const cachedTargetChapterId =
    targetChapterIdFromGoal ??
    options.materials.find((m) => m.source.domain === 'chapter-file' && m.source.sourceId)?.source
      .sourceId ??
    (options.boundChapterId?.trim() || undefined);
  return { targetChapterIdFromGoal, cachedTargetChapterId };
}
