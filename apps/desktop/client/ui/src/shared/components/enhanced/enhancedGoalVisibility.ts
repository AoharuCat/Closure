import { useEffect, useState } from 'react';
import type { EnhancedRuntimeGoal } from '@closure/shared-contracts';
import { canonicalProjectPath } from '../../store/canonicalProjectPath';
import { sameProjectPath } from '../../store/projectRunBusy';
import { STORAGE_KEYS, readTypedJsonStorage, writeTypedJsonStorage } from '../../store/storage';
import { deriveEnhancedGoalState, type EnhancedGoalStateInput } from './enhancedGoalState';

export interface EnhancedGoalEntryLike {
  goal: EnhancedGoalStateInput;
  busy: 'continue' | 'cancel' | null;
  error?: unknown;
}

export interface EnhancedSnapshotLike {
  status: string;
}

export interface StatusBarEnhancedSummary {
  kind: 'paused' | 'running' | 'error';
  count: number;
  targetGoal: EnhancedRuntimeGoal | null;
}

const DISMISSED_CAP = 100;
const dismissedListeners = new Set<() => void>();

export function getEnhancedGoalIdentity(goal: EnhancedGoalStateInput): string {
  const proj = canonicalProjectPath(goal.ref.operation.projectPath);
  return `${proj}\0${goal.ref.operation.sessionId}\0${goal.ref.operation.originalRequestId}\0${goal.ref.goalKey}`;
}

export function getEnhancedGoalTargetKey(goal: EnhancedGoalStateInput): string {
  const proj = canonicalProjectPath(goal.ref.operation.projectPath);
  return `${proj}\0${goal.ref.operation.sessionId}\0${goal.family}\0${goal.ref.goalKey}`;
}

export function isEnhancedGoalBudgetTriggered(goal: EnhancedGoalStateInput): boolean {
  return goal.reasonCode === 'budget-paused' || goal.budget?.hasViolation === true;
}

function isUnactionablePausedFailure(
  goal: EnhancedGoalStateInput,
  busy: 'continue' | 'cancel' | null = null,
): boolean {
  const state = deriveEnhancedGoalState(goal, busy);
  if (!state.isPaused) return false;
  return goal.canContinue !== true && goal.publication !== 'unknown' && busy !== 'continue';
}

/**
 * Single-source inline strip visibility gate shared by AgentMessages, WritingPage,
 * DeepInquiryWorkbench, StatusBar, and WorkbenchTaskCapsule.
 * Pure terminal failed / cancelled / completed / unactionable goals never stack inline.
 */
export function isEnhancedGoalActionableForInlineStrip(
  goal: EnhancedGoalStateInput,
  busy: 'continue' | 'cancel' | null = null,
): boolean {
  const state = deriveEnhancedGoalState(goal, busy);
  if (state.isRunning || state.canContinueOriginalWorkflow) return true;
  return state.isPaused && !isUnactionablePausedFailure(goal, busy);
}

function goalPriorityScore(entry: EnhancedGoalEntryLike): number {
  const state = deriveEnhancedGoalState(entry.goal, entry.busy);
  if (state.isRunning) return 3;
  if (state.isPaused) return 2;
  if (state.canContinueOriginalWorkflow) return 1;
  return 0;
}

function deduplicateGoalsByTarget<T extends EnhancedGoalEntryLike>(entries: readonly T[]): T[] {
  const byTarget = new Map<string, T>();
  for (const entry of entries) {
    const targetKey = getEnhancedGoalTargetKey(entry.goal);
    const existing = byTarget.get(targetKey);
    if (!existing) {
      byTarget.set(targetKey, entry);
      continue;
    }
    const nextPri = goalPriorityScore(entry);
    const prevPri = goalPriorityScore(existing);
    if (
      nextPri > prevPri ||
      (nextPri === prevPri && entry.goal.revision >= existing.goal.revision)
    ) {
      byTarget.set(targetKey, entry);
    }
  }
  return Array.from(byTarget.values());
}

export function selectInlineEnhancedGoals<T extends EnhancedGoalEntryLike>(
  entries: readonly T[],
  dismissedIds?: ReadonlySet<string>,
): T[] {
  const actionable = entries.filter((entry) => {
    const state = deriveEnhancedGoalState(entry.goal, entry.busy);
    if (!isEnhancedGoalActionableForInlineStrip(entry.goal, entry.busy)) {
      return false;
    }
    if (!state.isRunning && dismissedIds?.has(getEnhancedGoalIdentity(entry.goal))) {
      return false;
    }
    return true;
  });
  return deduplicateGoalsByTarget(actionable);
}

export function selectRecentFailedEnhancedGoals<T extends EnhancedGoalEntryLike>(
  entries: readonly T[],
  dismissedIds?: ReadonlySet<string>,
): T[] {
  const failed = entries.filter((entry) => {
    const state = deriveEnhancedGoalState(entry.goal, entry.busy);
    const isFailed =
      state.isTerminalFailed ||
      state.isTerminalGoalIncompleteAfterEffects ||
      isUnactionablePausedFailure(entry.goal, entry.busy);
    if (!isFailed) {
      return false;
    }
    if (dismissedIds?.has(getEnhancedGoalIdentity(entry.goal))) {
      return false;
    }
    return true;
  });
  return deduplicateGoalsByTarget(failed);
}

export function selectStatusBarEnhancedSummary(
  entries: Record<string, EnhancedGoalEntryLike>,
  snapshots: Record<string, EnhancedSnapshotLike>,
  projectPath: string | null | undefined,
  dismissedIds?: ReadonlySet<string>,
): StatusBarEnhancedSummary | null {
  if (!projectPath) return null;
  const projectEntries = Object.values(entries).filter((entry) =>
    sameProjectPath(entry.goal.ref.operation.projectPath, projectPath),
  );
  const pausedEntries = deduplicateGoalsByTarget(
    projectEntries.filter((entry) => {
      if (dismissedIds?.has(getEnhancedGoalIdentity(entry.goal))) {
        return false;
      }
      const state = deriveEnhancedGoalState(entry.goal, entry.busy);
      return (
        (state.isPaused &&
          !state.isTerminalGoalIncompleteAfterEffects &&
          !isUnactionablePausedFailure(entry.goal, entry.busy)) ||
        state.canContinueOriginalWorkflow
      );
    }),
  );
  if (pausedEntries.length > 0) {
    return {
      kind: 'paused',
      count: pausedEntries.length,
      targetGoal: pausedEntries[0]!.goal as EnhancedRuntimeGoal,
    };
  }

  const runningEntries = deduplicateGoalsByTarget(
    projectEntries.filter((entry) => deriveEnhancedGoalState(entry.goal, entry.busy).isRunning),
  );
  if (runningEntries.length > 0) {
    return {
      kind: 'running',
      count: runningEntries.length,
      targetGoal: runningEntries[0]!.goal as EnhancedRuntimeGoal,
    };
  }

  const hasProjectSnapshotError = Object.entries(snapshots).some(([scopeKey, snapshot]) => {
    if (snapshot.status !== 'error') return false;
    try {
      const parsed = JSON.parse(scopeKey) as unknown;
      return (
        Array.isArray(parsed) &&
        typeof parsed[1] === 'string' &&
        sameProjectPath(parsed[1], projectPath)
      );
    } catch {
      return false;
    }
  });
  if (hasProjectSnapshotError) {
    return { kind: 'error', count: 1, targetGoal: null };
  }

  return null;
}

function readDismissedList(projectPath: string | null | undefined): string[] {
  const key = canonicalProjectPath(projectPath);
  if (!key) return [];
  return readTypedJsonStorage<string[]>(STORAGE_KEYS.dismissedEnhancedGoals(key), [], {
    validate: (parsed) =>
      Array.isArray(parsed) && parsed.every((item) => typeof item === 'string') ? parsed : null,
  });
}

export function readDismissedEnhancedGoalIds(projectPath: string | null | undefined): Set<string> {
  return new Set(readDismissedList(projectPath));
}

export function dismissEnhancedGoalIds(
  projectPath: string | null | undefined,
  ids: readonly string[],
): void {
  const key = canonicalProjectPath(projectPath);
  if (!key || ids.length === 0) return;
  const nextSet = new Set(readDismissedList(projectPath));
  let changed = false;
  for (const id of ids) {
    if (id && !nextSet.has(id)) {
      nextSet.add(id);
      changed = true;
    }
  }
  if (!changed) return;
  writeTypedJsonStorage(
    STORAGE_KEYS.dismissedEnhancedGoals(key),
    Array.from(nextSet).slice(-DISMISSED_CAP),
  );
  for (const listener of dismissedListeners) listener();
}

export function dismissEnhancedGoalId(projectPath: string | null | undefined, id: string): void {
  dismissEnhancedGoalIds(projectPath, [id]);
}

export function useDismissedEnhancedGoalIds(
  projectPath: string | null | undefined,
): ReadonlySet<string> {
  const [ids, setIds] = useState<ReadonlySet<string>>(() =>
    readDismissedEnhancedGoalIds(projectPath),
  );
  useEffect(() => {
    const sync = () => setIds(readDismissedEnhancedGoalIds(projectPath));
    sync();
    dismissedListeners.add(sync);
    return () => {
      dismissedListeners.delete(sync);
    };
  }, [projectPath]);
  return ids;
}
