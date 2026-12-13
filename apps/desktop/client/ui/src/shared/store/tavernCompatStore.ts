/**
 * Standalone Zustand store for `tavern-compat` (mirrors `agyBridgeStore` / `enhancedGenerationRuntimeStore`).
 *
 * State separation & anti-cross-project-bleed guarantee:
 * - Global library cache (`moduleUnlocked`, `presets`, `scripts`, `regexSets`) survives project switch.
 * - Project-scoped state (`projectBinding`, `activeMatrix`, `compileProgress`, `activeScriptButtons`,
 *   `pendingAllowlistQueue`, `allowlistEntries`, `diagnostics`, `faultByScriptId`,
 *   `openSandboxPanelScriptId`) is atomically wiped via `createProjectEpochGuard` (`registerProjectReset`)
 *   whenever the active project switches or closes, and every async read validates both
 *   `token.isCurrent()` and `useAppStore.getState().projectOpenEpoch`.
 */
import { create } from 'zustand';
import type {
  TavernActiveScriptButtons,
  TavernAssetSummary,
  TavernCompatPushEvent,
  TavernCompileMatrixRequest,
  TavernCompileMatrixResult,
  TavernDiagnosticEntry,
  TavernDomainAllowlistEntry,
  TavernProjectBinding,
  TavernRoleRoutingMatrix,
  TavernSaveBindingResult,
} from '@closure/shared-contracts';
import {
  tavernCompileMatrix,
  tavernQueryAllowlist,
  tavernQueryDiagnostics,
  tavernQueryOverview,
  tavernQueryProjectBinding,
  tavernQueryRoutingMatrix,
  tavernQueryScriptButtons,
  tavernSaveProjectBinding,
} from '../api/tavernCompatApi';
import { createProjectEpochGuard, type ProjectScopeToken } from '../hooks/createProjectResource';
import { isSameCanonicalProjectPath } from './canonicalProjectPath';
import { useAppStore } from './appStore';
import { deriveTavernProjectIdFromPath, matchesTavernEventProjectId } from './tavernProjectKey';
import { TAVERN_DIAGNOSTIC_RING_LIMIT } from '../../features/tavern-compat/tavernCompatConstants';

export { deriveTavernProjectIdFromPath, matchesTavernEventProjectId };

export interface TavernCompileProgress {
  presetId: string;
  completed: number;
  total: number;
  currentPromptName?: string;
  backend: 'decision_model' | 'heuristic_fallback';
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

export interface TavernCompatState {
  // Global library cache (cross-project)
  overviewLoaded: boolean;
  overviewLoading: boolean;
  moduleUnlocked: boolean;
  decisionModelAvailable: boolean | null;
  presets: TavernAssetSummary[];
  scripts: TavernAssetSummary[];
  regexSets: TavernAssetSummary[];
  lastError: string | null;

  // Project-scoped state (cleared on every project switch / close / showcase entry)
  boundProjectPath: string | null;
  projectBinding: TavernProjectBinding | null;
  bindingLoading: boolean;
  activeMatrix: TavernRoleRoutingMatrix | null;
  matrixLoading: boolean;
  compileProgress: TavernCompileProgress | null;
  activeScriptButtons: TavernActiveScriptButtons[];
  pendingAllowlistQueue: TavernAllowlistPrompt[];
  allowlistEntries: TavernDomainAllowlistEntry[];
  diagnostics: TavernDiagnosticEntry[];
  faultByScriptId: Record<string, string>;
  openSandboxPanelScriptId: string | null;

  // Actions
  loadOverview: (projectPath?: string | null) => Promise<void>;
  loadProjectBinding: (projectPath: string) => Promise<TavernProjectBinding | null>;
  saveProjectBinding: (
    projectPath: string,
    binding: TavernProjectBinding,
  ) => Promise<TavernSaveBindingResult>;
  loadRoutingMatrix: (
    projectPath: string,
    presetId: string,
  ) => Promise<TavernRoleRoutingMatrix | null>;
  compileRoutingMatrix: (req: TavernCompileMatrixRequest) => Promise<TavernCompileMatrixResult>;
  loadScriptButtons: (projectPath: string) => Promise<TavernActiveScriptButtons[]>;
  loadDiagnostics: (
    projectPath?: string | null,
    limit?: number,
  ) => Promise<TavernDiagnosticEntry[]>;
  loadAllowlist: (projectPath?: string | null) => Promise<TavernDomainAllowlistEntry[]>;
  setModuleUnlocked: (unlocked: boolean) => void;
  setProjectBindingLocal: (
    projectPath: string | null,
    binding: TavernProjectBinding | null,
  ) => void;
  setOpenSandboxPanelScriptId: (scriptId: string | null) => void;
  clearScriptFault: (scriptId: string) => void;
  enqueueAllowlistRequest: (prompt: TavernAllowlistPrompt) => void;
  dequeueAllowlistRequest: (requestId: string) => void;
  applyPushEvent: (event: TavernCompatPushEvent) => void;
  resetProjectScopedState: () => void;
}

const EMPTY_PROJECT_SCOPED_STATE = {
  boundProjectPath: null as string | null,
  projectBinding: null as TavernProjectBinding | null,
  bindingLoading: false,
  activeMatrix: null as TavernRoleRoutingMatrix | null,
  matrixLoading: false,
  compileProgress: null as TavernCompileProgress | null,
  activeScriptButtons: [] as TavernActiveScriptButtons[],
  pendingAllowlistQueue: [] as TavernAllowlistPrompt[],
  allowlistEntries: [] as TavernDomainAllowlistEntry[],
  diagnostics: [] as TavernDiagnosticEntry[],
  faultByScriptId: {} as Record<string, string>,
  openSandboxPanelScriptId: null as string | null,
};

let globalOverviewSeq = 0;
let inFlightBinding: {
  path: string;
  openEpoch: number;
  promise: Promise<TavernProjectBinding | null>;
} | null = null;

function matchesCurrentProject(projectPath: string | null | undefined): boolean {
  return isSameCanonicalProjectPath(
    useAppStore.getState().currentProject?.path ?? null,
    projectPath ?? null,
  );
}

function isScopeValid(
  token: ProjectScopeToken,
  openEpoch: number,
  projectPath?: string | null,
): boolean {
  return (
    token.isCurrent() &&
    useAppStore.getState().projectOpenEpoch === openEpoch &&
    (!projectPath || matchesCurrentProject(projectPath))
  );
}

export const useTavernCompatStore = create<TavernCompatState>((set, get) => ({
  overviewLoaded: false,
  overviewLoading: false,
  moduleUnlocked: false,
  decisionModelAvailable: null,
  presets: [],
  scripts: [],
  regexSets: [],
  lastError: null,
  ...EMPTY_PROJECT_SCOPED_STATE,

  loadOverview: async (projectPath) => {
    const reqSeq = ++globalOverviewSeq;
    const effectivePath = projectPath ?? useAppStore.getState().currentProject?.path ?? undefined;
    const token = projectGuard.begin('overview');
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    set({ overviewLoading: true, lastError: null });
    try {
      const overview = await tavernQueryOverview(effectivePath);
      if (reqSeq !== globalOverviewSeq) return;
      if (!overview) {
        set({ overviewLoading: false });
        return;
      }
      const sameProjectScope =
        Boolean(effectivePath) && isScopeValid(token, openEpoch, effectivePath);
      set({
        overviewLoaded: true,
        overviewLoading: false,
        moduleUnlocked: overview.moduleUnlocked,
        decisionModelAvailable:
          typeof overview.decisionModelAvailable === 'boolean'
            ? overview.decisionModelAvailable
            : null,
        presets: overview.presets,
        scripts: overview.scripts,
        regexSets: overview.regexSets,
        ...(sameProjectScope
          ? { boundProjectPath: effectivePath ?? null, projectBinding: overview.binding }
          : {}),
      });
    } catch (err) {
      if (reqSeq !== globalOverviewSeq) return;
      set({ overviewLoading: false, lastError: err instanceof Error ? err.message : String(err) });
    }
  },

  loadProjectBinding: async (projectPath) => {
    if (!projectPath) return null;
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    if (
      inFlightBinding &&
      inFlightBinding.openEpoch === openEpoch &&
      isSameCanonicalProjectPath(inFlightBinding.path, projectPath)
    ) {
      return inFlightBinding.promise;
    }
    const token = projectGuard.begin('binding');
    set({ bindingLoading: true });
    const promise = (async (): Promise<TavernProjectBinding | null> => {
      try {
        const binding = await tavernQueryProjectBinding(projectPath);
        if (!isScopeValid(token, openEpoch, projectPath)) return null;
        set({ boundProjectPath: projectPath, projectBinding: binding, bindingLoading: false });
        return binding;
      } catch {
        if (token.isCurrent() && useAppStore.getState().projectOpenEpoch === openEpoch)
          set({ bindingLoading: false });
        return null;
      }
    })();
    inFlightBinding = { path: projectPath, openEpoch, promise };
    void promise.finally(() => {
      if (inFlightBinding?.promise === promise) inFlightBinding = null;
    });
    return promise;
  },

  saveProjectBinding: async (projectPath, binding) => {
    const token = projectGuard.begin('binding-save');
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    const result = await tavernSaveProjectBinding({ projectPath, binding });
    if (
      result.ok &&
      token.isSameScope() &&
      useAppStore.getState().projectOpenEpoch === openEpoch &&
      matchesCurrentProject(projectPath)
    ) {
      set({ boundProjectPath: projectPath, projectBinding: result.binding, lastError: null });
    } else if (!result.ok && token.isSameScope()) {
      set({ lastError: result.error });
    }
    return result;
  },

  loadRoutingMatrix: async (projectPath, presetId) => {
    if (!projectPath || !presetId) return null;
    const token = projectGuard.begin('matrix');
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    set({ matrixLoading: true });
    try {
      const matrix = await tavernQueryRoutingMatrix(projectPath, presetId);
      if (!isScopeValid(token, openEpoch, projectPath)) return null;
      set({ activeMatrix: matrix, matrixLoading: false });
      return matrix;
    } catch {
      if (token.isCurrent() && useAppStore.getState().projectOpenEpoch === openEpoch)
        set({ matrixLoading: false });
      return null;
    }
  },

  compileRoutingMatrix: async (req) => {
    const token = projectGuard.begin('matrix-compile');
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    set({ matrixLoading: true, lastError: null });
    const result = await tavernCompileMatrix(req);
    if (!isScopeValid(token, openEpoch, req.projectPath)) return result;
    if (result.ok) {
      set({ activeMatrix: result.matrix, matrixLoading: false, compileProgress: null });
    } else {
      set({ matrixLoading: false, compileProgress: null, lastError: result.error });
    }
    return result;
  },

  loadScriptButtons: async (projectPath) => {
    if (!projectPath) return [];
    const token = projectGuard.begin('script-buttons');
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    const groups = await tavernQueryScriptButtons(projectPath);
    if (!isScopeValid(token, openEpoch, projectPath)) return [];
    set({ activeScriptButtons: groups });
    return groups;
  },

  loadDiagnostics: async (projectPath, limit = TAVERN_DIAGNOSTIC_RING_LIMIT) => {
    const token = projectGuard.begin('diagnostics');
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    const entries = await tavernQueryDiagnostics(projectPath ?? undefined, limit);
    if (!isScopeValid(token, openEpoch, projectPath)) return [];
    set({ diagnostics: entries.slice(-TAVERN_DIAGNOSTIC_RING_LIMIT) });
    return entries;
  },

  loadAllowlist: async (projectPath) => {
    const token = projectGuard.begin('allowlist');
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    const entries = await tavernQueryAllowlist(projectPath ?? undefined);
    if (!isScopeValid(token, openEpoch, projectPath)) return [];
    set({ allowlistEntries: entries });
    return entries;
  },

  setModuleUnlocked: (unlocked) => {
    globalOverviewSeq += 1;
    set({ moduleUnlocked: unlocked, overviewLoading: false });
  },
  setProjectBindingLocal: (projectPath, binding) =>
    set({ boundProjectPath: projectPath, projectBinding: binding }),
  setOpenSandboxPanelScriptId: (scriptId) => set({ openSandboxPanelScriptId: scriptId }),
  clearScriptFault: (scriptId) =>
    set((state) => {
      if (!(scriptId in state.faultByScriptId)) return state;
      const next = { ...state.faultByScriptId };
      delete next[scriptId];
      return { faultByScriptId: next };
    }),
  enqueueAllowlistRequest: (prompt) =>
    set((state) =>
      state.pendingAllowlistQueue.some((item) => item.requestId === prompt.requestId)
        ? state
        : { pendingAllowlistQueue: [...state.pendingAllowlistQueue, prompt] },
    ),
  dequeueAllowlistRequest: (requestId) =>
    set((state) => ({
      pendingAllowlistQueue: state.pendingAllowlistQueue.filter(
        (item) => item.requestId !== requestId,
      ),
    })),

  applyPushEvent: (event) => {
    switch (event.type) {
      case 'matrix_compile_progress': {
        const curProject = useAppStore.getState().currentProject;
        const activePresetId = get().projectBinding?.activePresetId ?? null;
        if (!curProject || !activePresetId || event.presetId !== activePresetId) {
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
      case 'sandbox_toast':
        // Presented by `useTavernCompatEventBridge` via `showAppToast`.
        return;
    }
  },

  resetProjectScopedState: () => {
    inFlightBinding = null;
    set({ ...EMPTY_PROJECT_SCOPED_STATE });
  },
}));

const projectGuard = createProjectEpochGuard({
  getProject: () => useAppStore.getState().currentProject,
  onReset: () => {
    useTavernCompatStore.getState().resetProjectScopedState();
  },
});

/** Test helper: resets global + project-scoped tavernCompat state and invalidates in-flight reads. */
export function __resetTavernCompatStoreForTest(): void {
  globalOverviewSeq += 1;
  inFlightBinding = null;
  projectGuard.invalidate();
  useTavernCompatStore.setState({
    overviewLoaded: false,
    overviewLoading: false,
    moduleUnlocked: false,
    decisionModelAvailable: null,
    presets: [],
    scripts: [],
    regexSets: [],
    lastError: null,
    ...EMPTY_PROJECT_SCOPED_STATE,
  });
}
