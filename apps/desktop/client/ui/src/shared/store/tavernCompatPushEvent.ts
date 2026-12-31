import {
  resolveTavernTrackConfig,
  type TavernActiveScriptButtons,
  type TavernAssetSummary,
  type TavernCompatPushEvent,
  type TavernDiagnosticEntry,
  type TavernDomainAllowlistEntry,
  type TavernProjectBinding,
  type TavernPromptSmartAnnotation,
  type TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import { tavernCompileMatrix } from '../api/tavernCompatApi';
import { TAVERN_DIAGNOSTIC_RING_LIMIT } from '../../features/tavern-compat/tavernCompatConstants';
import { isSameCanonicalProjectPath } from './canonicalProjectPath';
import { useAppStore } from './appStore';
import { matchesTavernEventProjectId } from './tavernProjectKey';

export interface TavernCompileProgress {
  presetId: string;
  runId?: string;
  phase?: 'matrix' | 'annotations' | 'unified';
  completed: number;
  total: number;
  currentPromptName?: string;
  backend: 'decision_model' | 'heuristic_fallback';
  status?: 'running' | 'completed' | 'failed' | 'cancelled';
  error?: string;
}

export interface TavernAllowlistPrompt {
  requestId: string;
  projectId: string;
  scriptId: string;
  scriptName: string;
  hostname: string;
  path: string;
  method: string;
}

export function clearTavernPresetProgress(
  compileProgressByPresetId: Record<string, TavernCompileProgress>,
  viewedPresetId: string | null,
  presetId: string,
) {
  const nextByPreset = { ...compileProgressByPresetId };
  delete nextByPreset[presetId];
  return {
    compileProgressByPresetId: nextByPreset,
    compileProgress: viewedPresetId ? (nextByPreset[viewedPresetId] ?? null) : null,
  };
}

export function clearTavernLiveAnnotations(
  liveAnnotationsByPresetId: Record<string, Record<string, TavernPromptSmartAnnotation>>,
  presetId: string,
) {
  if (!(presetId in liveAnnotationsByPresetId)) return {};
  const nextLive = { ...liveAnnotationsByPresetId };
  delete nextLive[presetId];
  return { liveAnnotationsByPresetId: nextLive };
}

export function isTavernCompileCancelled(result: { cancelled?: boolean; error?: string }): boolean {
  return Boolean(result.cancelled) || result.error === 'tavern-matrix-compile-aborted';
}

export const EMPTY_TAVERN_PROJECT_SCOPED_STATE = {
  boundProjectPath: null as string | null,
  projectBinding: null as TavernProjectBinding | null,
  hasProjectOverride: false,
  editingScope: 'global' as 'global' | 'project',
  bindingLoading: false,
  activeMatrix: null as TavernRoleRoutingMatrix | null,
  viewedPresetId: null as string | null,
  matrixLoading: false,
  evaluatingPromptIds: {} as Record<string, boolean>,
  liveAnnotationsByPresetId: {} as Record<string, Record<string, TavernPromptSmartAnnotation>>,
  compileProgress: null as TavernCompileProgress | null,
  compileProgressByPresetId: {} as Record<string, TavernCompileProgress>,
  smartCompileRevision: 0,
  activeScriptButtons: [] as TavernActiveScriptButtons[],
  pendingAllowlistQueue: [] as TavernAllowlistPrompt[],
  allowlistEntries: [] as TavernDomainAllowlistEntry[],
  diagnostics: [] as TavernDiagnosticEntry[],
  faultByScriptId: {} as Record<string, string>,
  openSandboxPanelScriptId: null as string | null,
};

export interface TavernPushEventSlice {
  scripts: TavernAssetSummary[];
  globalBinding: TavernProjectBinding | null;
  projectBinding: TavernProjectBinding | null;
  activeMatrix: TavernRoleRoutingMatrix | null;
  viewedPresetId: string | null;
  evaluatingPromptIds: Record<string, boolean>;
  liveAnnotationsByPresetId: Record<string, Record<string, TavernPromptSmartAnnotation>>;
  lastError: string | null;
  compileProgress: TavernCompileProgress | null;
  compileProgressByPresetId: Record<string, TavernCompileProgress>;
  smartCompileRevision: number;
  activeScriptButtons: TavernActiveScriptButtons[];
  pendingAllowlistQueue: TavernAllowlistPrompt[];
  diagnostics: TavernDiagnosticEntry[];
  faultByScriptId: Record<string, string>;
  enqueueAllowlistRequest: (prompt: TavernAllowlistPrompt) => void;
}

function isTrackedPresetId(state: TavernPushEventSlice, presetId: string): boolean {
  const activePresetIds = new Set<string>();
  const bindings = useAppStore.getState().currentProject
    ? [state.projectBinding, state.globalBinding]
    : [state.globalBinding];
  for (const binding of bindings) {
    for (const track of ['all_ages', 'r18'] as const) {
      const id = resolveTavernTrackConfig(binding, track).activePresetId;
      if (id) activePresetIds.add(id);
    }
  }
  if (state.viewedPresetId) activePresetIds.add(state.viewedPresetId);
  if (state.activeMatrix?.presetId) activePresetIds.add(state.activeMatrix.presetId);
  return activePresetIds.has(presetId);
}

function shouldAcceptProgressRun(
  current: TavernCompileProgress | null,
  eventRunId: string | undefined,
  eventPresetId: string,
  isRunning: boolean,
  completed: number,
  total: number,
): boolean {
  if (!current?.runId) return true;
  if (eventRunId && eventRunId === current.runId) return true;
  // Allow a newly started run for the same/tracked preset to supersede the old run.
  if (isRunning && (total <= 0 || completed <= total)) {
    return Boolean(eventRunId) || eventPresetId !== current.presetId;
  }
  // Ignore stale terminal or untagged events so they never clear an active run.
  return false;
}

function clampMonotonicCompleted(
  current: TavernCompileProgress | null,
  eventRunId: string | undefined,
  presetId: string,
  completed: number,
  total: number,
): number {
  const bounded = total > 0 ? Math.min(Math.max(0, completed), total) : Math.max(0, completed);
  if (!current || current.presetId !== presetId) return bounded;
  const sameRun = eventRunId
    ? current.runId === eventRunId
    : !current.runId && current.total === total;
  if (!sameRun) return bounded;
  return Math.max(current.completed, bounded);
}

function mergeStreamedAnnotation(
  activeMatrix: TavernRoleRoutingMatrix | null,
  presetId: string,
  updatedEntryId: string | undefined,
  updatedAnnotation: TavernPromptSmartAnnotation | undefined,
): TavernRoleRoutingMatrix | null | undefined {
  if (!updatedEntryId || !updatedAnnotation || activeMatrix?.presetId !== presetId) {
    return undefined;
  }
  return {
    ...activeMatrix,
    smartAnnotations: {
      ...(activeMatrix.smartAnnotations ?? {}),
      [updatedEntryId]: updatedAnnotation,
    },
  };
}

export async function runTavernSingleEntryEvaluation(
  presetId: string,
  promptId: string,
  projectPath: string | undefined,
  get: () => TavernPushEventSlice,
  set: (
    partial:
      | Partial<TavernPushEventSlice>
      | ((state: TavernPushEventSlice) => Partial<TavernPushEventSlice> | TavernPushEventSlice),
  ) => void,
): Promise<boolean> {
  if (!presetId || !promptId) return false;
  const openEpoch = useAppStore.getState().projectOpenEpoch;
  set((prev) => ({
    evaluatingPromptIds: { ...prev.evaluatingPromptIds, [promptId]: true },
  }));
  try {
    const result = await tavernCompileMatrix({
      presetId,
      targetPromptId: promptId,
      ...(projectPath ? { projectPath } : {}),
    });
    const currentPath = useAppStore.getState().currentProject?.path ?? null;
    if (
      useAppStore.getState().projectOpenEpoch !== openEpoch ||
      (projectPath && !isSameCanonicalProjectPath(currentPath, projectPath))
    ) {
      return false;
    }
    if (!result.ok) {
      const isCancelled =
        Boolean((result as { cancelled?: boolean }).cancelled) ||
        result.error === 'tavern-matrix-compile-aborted';
      if (!isCancelled) set({ lastError: result.error });
      return false;
    }
    const state = get();
    if (state.viewedPresetId === presetId || state.activeMatrix?.presetId === presetId) {
      set({ activeMatrix: result.matrix, lastError: null });
    }
    return true;
  } catch (err) {
    if (useAppStore.getState().projectOpenEpoch === openEpoch) {
      set({ lastError: err instanceof Error ? err.message : String(err) });
    }
    return false;
  } finally {
    if (useAppStore.getState().projectOpenEpoch === openEpoch) {
      set((prev) => {
        if (!(promptId in prev.evaluatingPromptIds)) return prev;
        const next = { ...prev.evaluatingPromptIds };
        delete next[promptId];
        return { evaluatingPromptIds: next };
      });
    }
  }
}

export function applyTavernPushEvent(
  event: TavernCompatPushEvent,
  get: () => TavernPushEventSlice,
  set: (
    partial:
      | Partial<TavernPushEventSlice>
      | ((state: TavernPushEventSlice) => Partial<TavernPushEventSlice> | TavernPushEventSlice),
  ) => void,
): void {
  switch (event.type) {
    case 'matrix_compile_progress': {
      const state = get();
      if (!isTrackedPresetId(state, event.presetId)) return;
      const isTerminal = event.total > 0 && event.completed >= event.total;
      const currentForPreset = state.compileProgressByPresetId[event.presetId] ?? null;
      if (
        !shouldAcceptProgressRun(
          currentForPreset,
          undefined,
          event.presetId,
          !isTerminal,
          event.completed,
          event.total,
        )
      ) {
        return;
      }
      if (isTerminal) {
        set((prev) => {
          const nextByPreset = { ...prev.compileProgressByPresetId };
          delete nextByPreset[event.presetId];
          return {
            compileProgressByPresetId: nextByPreset,
            compileProgress: prev.viewedPresetId
              ? (nextByPreset[prev.viewedPresetId] ?? null)
              : null,
            smartCompileRevision: prev.smartCompileRevision + 1,
          };
        });
      } else {
        const nextCompleted = clampMonotonicCompleted(
          currentForPreset,
          undefined,
          event.presetId,
          event.completed,
          event.total,
        );
        const nextEntry: TavernCompileProgress = {
          presetId: event.presetId,
          completed: nextCompleted,
          total: event.total,
          ...(event.currentPromptName ? { currentPromptName: event.currentPromptName } : {}),
          backend: event.backend,
          status: 'running',
        };
        set((prev) => {
          const nextByPreset = { ...prev.compileProgressByPresetId, [event.presetId]: nextEntry };
          return {
            compileProgressByPresetId: nextByPreset,
            compileProgress: prev.viewedPresetId
              ? (nextByPreset[prev.viewedPresetId] ?? null)
              : nextEntry,
          };
        });
      }
      return;
    }
    case 'script_buttons_changed': {
      if (!matchesTavernEventProjectId(event.projectId)) return;
      const visibleButtons = event.buttons.filter((b) => b.visible !== false);
      set((state) => {
        const existing = state.activeScriptButtons.find((g) => g.scriptId === event.scriptId);
        const knownScriptName =
          existing?.scriptName ??
          state.scripts.find((s) => s.id === event.scriptId)?.name ??
          event.scriptId;
        const rest = state.activeScriptButtons.filter((g) => g.scriptId !== event.scriptId);
        if (visibleButtons.length === 0) {
          return { activeScriptButtons: rest };
        }
        return {
          activeScriptButtons: [
            ...rest,
            { scriptId: event.scriptId, scriptName: knownScriptName, buttons: visibleButtons },
          ],
        };
      });
      return;
    }
    case 'allowlist_request': {
      if (!matchesTavernEventProjectId(event.projectId)) return;
      get().enqueueAllowlistRequest({
        requestId: event.requestId,
        projectId: event.projectId,
        scriptId: event.scriptId,
        scriptName: event.scriptName,
        hostname: event.hostname,
        path: event.path,
        method: event.method,
      });
      return;
    }
    case 'diagnostic': {
      if (event.entry.projectId && !matchesTavernEventProjectId(event.entry.projectId)) return;
      set((state) => {
        if (state.diagnostics.some((d) => d.id === event.entry.id)) return state;
        const next = [...state.diagnostics, event.entry];
        return {
          diagnostics:
            next.length > TAVERN_DIAGNOSTIC_RING_LIMIT
              ? next.slice(next.length - TAVERN_DIAGNOSTIC_RING_LIMIT)
              : next,
        };
      });
      return;
    }
    case 'sandbox_lane_fault': {
      if (!matchesTavernEventProjectId(event.projectId)) return;
      set((state) => ({
        faultByScriptId: { ...state.faultByScriptId, [event.scriptId]: event.reason },
      }));
      return;
    }
    case 'matrix_progress': {
      const state = get();
      if (!isTrackedPresetId(state, event.presetId)) return;
      const isRunning = event.status === 'running';
      const currentForPreset = state.compileProgressByPresetId[event.presetId] ?? null;
      if (
        !shouldAcceptProgressRun(
          currentForPreset,
          event.runId,
          event.presetId,
          isRunning,
          event.completedEntries,
          event.totalEntries,
        )
      ) {
        return;
      }
      if (isRunning) {
        const nextCompleted = clampMonotonicCompleted(
          currentForPreset,
          event.runId,
          event.presetId,
          event.completedEntries,
          event.totalEntries,
        );
        const nextEntry: TavernCompileProgress = {
          presetId: event.presetId,
          ...(event.runId ? { runId: event.runId } : {}),
          ...(event.phase ? { phase: event.phase } : {}),
          completed: nextCompleted,
          total: event.totalEntries,
          backend: event.backend,
          status: 'running',
        };
        set((prev) => {
          const nextByPreset = { ...prev.compileProgressByPresetId, [event.presetId]: nextEntry };
          const mergedMatrix = mergeStreamedAnnotation(
            prev.activeMatrix,
            event.presetId,
            event.updatedEntryId,
            event.updatedAnnotation,
          );
          const nextLive =
            event.updatedEntryId && event.updatedAnnotation
              ? {
                  liveAnnotationsByPresetId: {
                    ...prev.liveAnnotationsByPresetId,
                    [event.presetId]: {
                      ...(prev.liveAnnotationsByPresetId[event.presetId] ?? {}),
                      [event.updatedEntryId]: event.updatedAnnotation,
                    },
                  },
                }
              : {};
          return {
            compileProgressByPresetId: nextByPreset,
            compileProgress: prev.viewedPresetId
              ? (nextByPreset[prev.viewedPresetId] ?? null)
              : nextEntry,
            ...(mergedMatrix ? { activeMatrix: mergedMatrix } : {}),
            ...nextLive,
          };
        });
      } else {
        set((prev) => {
          const nextByPreset = { ...prev.compileProgressByPresetId };
          delete nextByPreset[event.presetId];
          const mergedMatrix = mergeStreamedAnnotation(
            prev.activeMatrix,
            event.presetId,
            event.updatedEntryId,
            event.updatedAnnotation,
          );
          const nextLive =
            event.updatedEntryId && event.updatedAnnotation
              ? {
                  liveAnnotationsByPresetId: {
                    ...prev.liveAnnotationsByPresetId,
                    [event.presetId]: {
                      ...(prev.liveAnnotationsByPresetId[event.presetId] ?? {}),
                      [event.updatedEntryId]: event.updatedAnnotation,
                    },
                  },
                }
              : mergedMatrix
                ? clearTavernLiveAnnotations(prev.liveAnnotationsByPresetId, event.presetId)
                : {};
          return {
            compileProgressByPresetId: nextByPreset,
            compileProgress: prev.viewedPresetId
              ? (nextByPreset[prev.viewedPresetId] ?? null)
              : null,
            smartCompileRevision: prev.smartCompileRevision + 1,
            ...(mergedMatrix ? { activeMatrix: mergedMatrix } : {}),
            ...nextLive,
          };
        });
      }
      return;
    }
    case 'sandbox_toast':
      return;
  }
}
