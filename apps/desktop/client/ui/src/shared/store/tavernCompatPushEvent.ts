import {
  resolveTavernTrackConfig,
  type TavernActiveScriptButtons,
  type TavernAssetSummary,
  type TavernCompatPushEvent,
  type TavernDiagnosticEntry,
  type TavernProjectBinding,
} from '@closure/shared-contracts';
import { TAVERN_DIAGNOSTIC_RING_LIMIT } from '../../features/tavern-compat/tavernCompatConstants';
import { useAppStore } from './appStore';
import { matchesTavernEventProjectId } from './tavernProjectKey';

export interface TavernCompileProgress {
  presetId: string;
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

export interface TavernPushEventSlice {
  scripts: TavernAssetSummary[];
  globalBinding: TavernProjectBinding | null;
  projectBinding: TavernProjectBinding | null;
  compileProgress: TavernCompileProgress | null;
  smartCompileRevision: number;
  activeScriptButtons: TavernActiveScriptButtons[];
  pendingAllowlistQueue: TavernAllowlistPrompt[];
  diagnostics: TavernDiagnosticEntry[];
  faultByScriptId: Record<string, string>;
  enqueueAllowlistRequest: (prompt: TavernAllowlistPrompt) => void;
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
      const activePresetIds = new Set<string>();
      const bindings = useAppStore.getState().currentProject
        ? [state.projectBinding, state.globalBinding]
        : [state.globalBinding];
      for (const binding of bindings) {
        for (const track of ['all_ages', 'r18'] as const) {
          const presetId = resolveTavernTrackConfig(binding, track).activePresetId;
          if (presetId) activePresetIds.add(presetId);
        }
      }
      if (activePresetIds.size === 0 || !activePresetIds.has(event.presetId)) {
        return;
      }
      if (event.total > 0 && event.completed >= event.total) {
        set({ compileProgress: null });
      } else {
        set({
          compileProgress: {
            presetId: event.presetId,
            completed: event.completed,
            total: event.total,
            ...(event.currentPromptName ? { currentPromptName: event.currentPromptName } : {}),
            backend: event.backend,
          },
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
      if (event.status === 'running') {
        set({
          compileProgress: {
            presetId: event.presetId,
            completed: event.completedEntries,
            total: event.totalEntries,
            backend: event.backend,
            status: 'running',
          },
        });
      } else {
        set((state) => ({
          compileProgress: null,
          smartCompileRevision: state.smartCompileRevision + 1,
        }));
      }
      return;
    }
    case 'sandbox_toast':
      return;
  }
}
