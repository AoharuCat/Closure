import { create } from 'zustand';
import {
  enhancedRuntimeContinueInputSchema,
  sameEnhancedRuntimeRef,
  type EnhancedGenerationRuntimeApi,
  type EnhancedRuntimeGoal,
  type EnhancedRuntimeBudgetUnits,
  type EnhancedRuntimeRatingsResult,
  type EnhancedRuntimeUnavailable,
} from '@closure/shared-contracts';
import {
  enhancedGenerationRuntimeApi,
  extractEnhancedRuntimeControlErrorCode,
  type EnhancedRuntimeEntryError,
} from '../api/enhancedGenerationRuntime';
import { fetchAgentSession } from '../api/agent';
import { deriveChaptersFromDisk } from './chapterDiskDerivation';
import { sameProjectPath } from './projectRunBusy';
import { registerProjectReset } from './resetRegistry';
import {
  deriveEnhancedGoalState,
  resolveEnhancedGoalParentSessionId,
} from '../components/enhanced/enhancedGoalState';
import { getDesktopBridge } from '../api/callDesktop';

export type EnhancedRuntimeScope =
  | { kind: 'session'; projectPath: string; sessionId: string }
  | { kind: 'activity'; projectPath: string; activityId: string }
  | { kind: 'operation'; operation: EnhancedRuntimeGoal['ref']['operation'] };
export type EnhancedRuntimeStatus = 'idle' | 'loading' | 'available' | 'unavailable' | 'error';
export interface EnhancedRuntimeEntry {
  goal: EnhancedRuntimeGoal;
  ratings?: EnhancedRuntimeRatingsResult;
  busy: 'continue' | 'cancel' | null;
  error?: EnhancedRuntimeEntryError;
}
export interface EnhancedRuntimeSnapshot {
  status: EnhancedRuntimeStatus;
  reason?: EnhancedRuntimeUnavailable['reason'];
  error?: 'read-failed';
  refs: string[];
}
export const EMPTY_ENHANCED_RUNTIME_SNAPSHOT: EnhancedRuntimeSnapshot = {
  status: 'idle',
  refs: [],
};
export function enhancedRuntimeScopeKey(scope: EnhancedRuntimeScope): string {
  return scope.kind === 'session'
    ? JSON.stringify(['session', scope.projectPath, scope.sessionId])
    : scope.kind === 'activity'
      ? JSON.stringify(['activity', scope.projectPath, scope.activityId])
      : JSON.stringify([
          'operation',
          scope.operation.projectPath,
          scope.operation.sessionId,
          scope.operation.originalRequestId,
        ]);
}
export function enhancedRuntimeRefKey(ref: EnhancedRuntimeGoal['ref']): string {
  return JSON.stringify([
    ref.operation.projectPath,
    ref.operation.sessionId,
    ref.operation.originalRequestId,
    ref.goalKey,
  ]);
}

export function isEnhancedDialoguePendingError(error: string | null | undefined): boolean {
  if (!error) return false;
  const trimmed = error.trim();
  return (
    trimmed === 'native-enhanced-dialogue-goal-pending' ||
    trimmed.includes('native-enhanced-dialogue-goal-pending') ||
    trimmed === 'enhanced-generation:dialogue-goal-pending'
  );
}

const TRANSIENT_PROJECT_ASSOCIATION_RETRY_DELAY_MS = 150;

function isTransientProjectAssociationError(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
  return message.includes('project-association-changed');
}

function isWildcardSessionScopeKey(scopeKey: string): boolean {
  return scopeKey.startsWith('["session",') && scopeKey.endsWith(',"*"]');
}

function isGoalTerminalForProjectWideList(goal: EnhancedRuntimeGoal): boolean {
  const state = deriveEnhancedGoalState(goal, null);
  return (
    state.isCancelled ||
    state.isTerminalFailed ||
    (state.isCompleted && !state.hasOriginalWorkflowPending)
  );
}

/**
 * Best-effort business view sync after an author explicitly continues an enhanced goal.
 * Ensures chat messages, chapters, world state, source updates, and deep inquiry views
 * reflect newly committed host output without requiring a manual page reload.
 */
export async function syncBusinessStateAfterEnhancedContinue(
  goal: EnhancedRuntimeGoal,
): Promise<void> {
  try {
    const projectPath = goal.ref.operation.projectPath;
    if (!projectPath) return;
    const { useAppStore } = await import('./appStore');
    const state = useAppStore.getState();
    if (!state.currentProject?.path || !sameProjectPath(state.currentProject.path, projectPath))
      return;

    if (isEnhancedDialoguePendingError(state.agentError)) {
      state.clearAgentError();
    }

    const desktop = typeof window !== 'undefined' ? getDesktopBridge() : undefined;
    const targetSessionId = resolveEnhancedGoalParentSessionId(goal);

    const refreshMatchingChatSession = async () => {
      if (!targetSessionId || typeof desktop?.agent?.getAgentSession !== 'function') return;
      const before = useAppStore.getState();
      if (before.agentSessionId && before.agentSessionId !== targetSessionId) return;
      const detail = await fetchAgentSession(targetSessionId, projectPath);
      const after = useAppStore.getState();
      if (!after.currentProject?.path || !sameProjectPath(after.currentProject.path, projectPath))
        return;
      if (after.agentSessionId && after.agentSessionId !== targetSessionId) return;
      if (detail && Array.isArray(detail.messages)) {
        useAppStore.setState({
          agentMessages: detail.messages,
          ...(detail.status ? { agentSessionStatus: detail.status } : {}),
          ...(isEnhancedDialoguePendingError(after.agentError) ? { agentError: null } : {}),
        });
      }
    };

    if (goal.family === 'chat') {
      await refreshMatchingChatSession();
      if (typeof desktop?.agent?.listInterruptedWork === 'function') {
        await state.loadInterruptedWork?.();
      }
      return;
    }

    if (goal.family === 'write' || goal.family === 'revise') {
      const canDerive =
        typeof (desktop as { project?: { reconcileChaptersMeta?: unknown } } | undefined)?.project
          ?.reconcileChaptersMeta === 'function' ||
        typeof desktop?.fs?.readDirectory === 'function';
      if (canDerive) {
        const chapters = await deriveChaptersFromDisk(projectPath, state.novelChapters);
        const latest = useAppStore.getState();
        if (
          latest.currentProject?.path &&
          sameProjectPath(latest.currentProject.path, projectPath)
        ) {
          latest.setNovelChapters(chapters, { persist: false });
        }
      }
      if (typeof desktop?.chapter?.chapterDerivationStatus === 'function') {
        await state.loadChapterDerivationStatus?.();
      }
      await refreshMatchingChatSession();
      if (typeof desktop?.agent?.listInterruptedWork === 'function') {
        await state.loadInterruptedWork?.();
      }
      return;
    }

    if (goal.family === 'world-extraction' || goal.family === 'setting-summary') {
      const [{ useWorldStateStore }, { useSourceUpdatesStore }] = await Promise.all([
        import('./worldStateStore'),
        import('./sourceUpdatesStore'),
      ]);
      const world = useWorldStateStore.getState();
      world.loadWorldDataForView();
      await world.loadWorldOverview(true);
      const su = useSourceUpdatesStore.getState();
      if (su.sourceUpdatesView) {
        await su.refreshSourceUpdate();
      }
      if (su.sourceUpdatesMode !== 'closed') {
        await su.loadSourceUpdatesTasks();
      }
      return;
    }

    if (goal.family === 'research') {
      const { useDeepInquiryStore } = await import('./deepInquiryStore');
      const di = useDeepInquiryStore.getState();
      if (di.diCurrentRunId) {
        await di.diRefreshCurrentRun();
      }
      await di.diLoadRuns();
    }
  } catch {
    // Best-effort refresh: never override or fail the host control outcome.
  }
}

interface RuntimeState {
  snapshots: Record<string, EnhancedRuntimeSnapshot>;
  entries: Record<string, EnhancedRuntimeEntry>;
  refresh(scope: EnhancedRuntimeScope): Promise<void>;
  control(
    ref: EnhancedRuntimeGoal['ref'],
    action: 'continue' | 'cancel',
    additionalBudget?: EnhancedRuntimeBudgetUnits,
  ): Promise<void>;
  reset(): void;
}

/** Display cache only. Native ports retain authority, budget accounting and
 * revision CAS. Nothing here persists candidates, grants or a second engine. */
export function createEnhancedGenerationRuntimeStore(
  api: EnhancedGenerationRuntimeApi = enhancedGenerationRuntimeApi,
  actionId: () => string = () => crypto.randomUUID(),
) {
  let epoch = 0,
    controls = 0;
  const reads = new Map<string, Promise<void>>();
  const actionVersions = new Map<string, number>();
  return create<RuntimeState>((set, get) => {
    function accept(view: EnhancedRuntimeGoal): void {
      const key = enhancedRuntimeRefKey(view.ref),
        previous = get().entries[key];
      if (
        previous &&
        (previous.goal.revision > view.revision ||
          previous.busy === 'cancel' ||
          (previous.goal.stage === 'cancelled' && view.stage !== 'cancelled'))
      )
        return;
      const nextEntries: Record<string, EnhancedRuntimeEntry> = {
        ...get().entries,
        [key]: {
          goal: view,
          busy: previous?.busy ?? null,
          ...(previous?.error && previous.error !== 'ratings-failed'
            ? { error: previous.error }
            : {}),
          ...(previous?.goal.revision === view.revision && previous.ratings
            ? { ratings: previous.ratings }
            : {}),
        },
      };
      if (isGoalTerminalForProjectWideList(view)) {
        const currentSnapshots = get().snapshots;
        let snapshotsChanged = false;
        const nextSnapshots: Record<string, EnhancedRuntimeSnapshot> = { ...currentSnapshots };
        for (const [scopeKey, snap] of Object.entries(currentSnapshots)) {
          if (isWildcardSessionScopeKey(scopeKey) && snap.refs.includes(key)) {
            nextSnapshots[scopeKey] = { ...snap, refs: snap.refs.filter((r) => r !== key) };
            snapshotsChanged = true;
          }
        }
        if (snapshotsChanged) {
          set({ entries: nextEntries, snapshots: nextSnapshots });
          return;
        }
      }
      set({ entries: nextEntries });
    }
    return {
      snapshots: {},
      entries: {},
      reset() {
        epoch++;
        reads.clear();
        actionVersions.clear();
        set({ snapshots: {}, entries: {} });
      },
      refresh(scope) {
        const key = enhancedRuntimeScopeKey(scope),
          pending = reads.get(key);
        if (pending) return pending;
        const readEpoch = epoch,
          controlVersion = controls;
        const current = () => epoch === readEpoch && controls === controlVersion;
        if (!get().snapshots[key])
          set({ snapshots: { ...get().snapshots, [key]: { status: 'loading', refs: [] } } });
        const fetchScopeResult = () =>
          scope.kind === 'session'
            ? api.resolveGoals({ projectPath: scope.projectPath, sessionId: scope.sessionId })
            : scope.kind === 'activity'
              ? api.resolveGoals({ projectPath: scope.projectPath, activityId: scope.activityId })
              : api.listGoals({ operation: scope.operation });
        const task = (async () => {
          try {
            let result;
            try {
              result = await fetchScopeResult();
            } catch (firstCause) {
              if (!current() || !isTransientProjectAssociationError(firstCause)) {
                throw firstCause;
              }
              await new Promise<void>((resolve) => {
                setTimeout(resolve, TRANSIENT_PROJECT_ASSOCIATION_RETRY_DELAY_MS);
              });
              if (!current()) return;
              result = await fetchScopeResult();
            }
            if (!current()) return;
            if (result.status === 'unavailable') {
              set({
                snapshots: {
                  ...get().snapshots,
                  [key]: { status: 'unavailable', reason: result.reason, refs: [] },
                },
              });
              return;
            }
            result.goals.forEach(accept);
            set({
              snapshots: {
                ...get().snapshots,
                [key]: {
                  status: 'available',
                  refs: result.goals.map((view) => enhancedRuntimeRefKey(view.ref)),
                },
              },
            });
            await Promise.all(
              result.goals.map(async (view) => {
                const refKey = enhancedRuntimeRefKey(view.ref);
                try {
                  const ratings = await api.readContentRatings({ ref: view.ref });
                  const entry = get().entries[refKey];
                  if (!current() || !entry || entry.busy || entry.goal.revision !== view.revision)
                    return;
                  set({
                    entries: {
                      ...get().entries,
                      [refKey]: {
                        ...entry,
                        ratings,
                        error: entry.error === 'ratings-failed' ? undefined : entry.error,
                      },
                    },
                  });
                } catch {
                  const entry = get().entries[refKey];
                  if (current() && entry && !entry.busy && entry.goal.revision === view.revision)
                    set({
                      entries: {
                        ...get().entries,
                        [refKey]: {
                          ...entry,
                          ratings: undefined,
                          error: entry.error ?? 'ratings-failed',
                        },
                      },
                    });
                }
              }),
            );
          } catch (cause) {
            if (!current()) return;
            if (
              cause instanceof Error &&
              cause.message === 'enhanced-generation:bridge-unavailable'
            ) {
              set({
                snapshots: {
                  ...get().snapshots,
                  [key]: { status: 'unavailable', reason: 'host-unavailable', refs: [] },
                },
              });
              return;
            }
            set({
              snapshots: {
                ...get().snapshots,
                [key]: { status: 'error', error: 'read-failed', refs: [] },
              },
            });
          }
        })();
        reads.set(key, task);
        void task.finally(() => {
          if (reads.get(key) === task) reads.delete(key);
        });
        return task;
      },
      async control(ref, action, additionalBudget) {
        const key = enhancedRuntimeRefKey(ref),
          entry = get().entries[key];
        if (!entry || !sameEnhancedRuntimeRef(entry.goal.ref, ref))
          throw new Error('enhanced-generation:goal-unavailable');
        // The host may qualify only the original chapter workflow for recovery
        // after confirmed goal effects. This does not reopen the goal or Cancel.
        const resumeOriginalWorkflow =
          action === 'continue' &&
          entry.goal.completed &&
          entry.goal.originalWorkflowPending === true &&
          entry.goal.canContinue &&
          entry.goal.publication === 'confirmed' &&
          (entry.goal.family === 'write' ||
            entry.goal.family === 'revise' ||
            entry.goal.family === 'research');
        if (
          (entry.busy && !(action === 'cancel' && entry.busy === 'continue')) ||
          (entry.goal.completed && !resumeOriginalWorkflow) ||
          entry.goal.stage === 'cancelled' ||
          (action === 'continue' && !entry.goal.canContinue)
        )
          throw new Error('enhanced-generation:control-unavailable');
        if (action === 'cancel' && additionalBudget !== undefined)
          throw new Error('enhanced-generation:cancel-budget-invalid');
        let input = {
          ref,
          actionId: actionId(),
          expectedRevision: entry.goal.revision,
          ...(additionalBudget === undefined ? {} : { additionalBudget }),
        };
        if (action === 'continue') enhancedRuntimeContinueInputSchema.parse(input);
        const controlEpoch = epoch;
        const version = (actionVersions.get(key) ?? 0) + 1;
        actionVersions.set(key, version);
        const current = () => epoch === controlEpoch && actionVersions.get(key) === version;
        controls++; // All earlier reads must yield to this explicit action.
        reads.clear();
        set({ entries: { ...get().entries, [key]: { ...entry, busy: action, error: undefined } } });
        let continuedGoal: EnhancedRuntimeGoal | null = null;
        try {
          if (action === 'cancel') {
            // Continue may still be awaiting a long native run. Use the current
            // host revision, rather than the pre-Continue display snapshot.
            const read = await api.readGoal({ ref });
            if (!current()) return;
            if (
              read.status !== 'available' ||
              read.goal.completed ||
              read.goal.stage === 'cancelled'
            )
              throw new Error('enhanced-generation:control-unavailable');
            input = { ...input, expectedRevision: read.goal.revision };
            set({
              entries: { ...get().entries, [key]: { ...get().entries[key]!, goal: read.goal } },
            });
          }
          const result =
            action === 'continue' ? await api.continueGoal(input) : await api.cancelGoal(input);
          if (!current()) return;
          const latest = get().entries[key]!;
          set({ entries: { ...get().entries, [key]: { ...latest, busy: null } } });
          if (result.status === 'available') {
            accept(result.goal);
            if (action === 'continue') continuedGoal = result.goal;
          } else {
            set({
              entries: {
                ...get().entries,
                [key]: { ...get().entries[key]!, error: 'control-refused' },
              },
            });
            throw new Error('enhanced-generation:control-refused');
          }
        } catch (cause) {
          if (!current()) return;
          const whitelisted = extractEnhancedRuntimeControlErrorCode(cause);
          const failure: EnhancedRuntimeEntryError =
            get().entries[key]?.error === 'control-refused'
              ? 'control-refused'
              : (whitelisted ?? 'control-failed');
          if (epoch === controlEpoch) {
            const latest = get().entries[key]!;
            set({
              entries: { ...get().entries, [key]: { ...latest, busy: null, error: failure } },
            });
          }
          throw new Error(`enhanced-generation:${failure}`);
        } finally {
          // A response can be lost after an effect. Re-read, never re-issue the
          // author action or optimistically restore a previous running state.
          if (current()) {
            controls++;
            reads.clear();
            const scopes = Object.keys(get().snapshots).filter((scopeKey) =>
              get().snapshots[scopeKey]?.refs.includes(key),
            );
            if (scopes.length) await get().refresh({ kind: 'operation', operation: ref.operation });
            if (continuedGoal) await syncBusinessStateAfterEnhancedContinue(continuedGoal);
          }
        }
      },
    };
  });
}
export const useEnhancedGenerationRuntimeStore = createEnhancedGenerationRuntimeStore();
registerProjectReset(() => useEnhancedGenerationRuntimeStore.getState().reset());
