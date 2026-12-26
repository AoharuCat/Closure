/**
 * Standalone Zustand store for `tavern-compat`.
 * Global library cache survives project switch; project-scoped state is atomically wiped via
 * `createProjectEpochGuard` (`registerProjectReset`) on switch/close, and async reads check
 * both `token.isCurrent()` and `useAppStore.getState().projectOpenEpoch`.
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
  tavernQueryGlobalBinding,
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
import {
  applyTavernPushEvent,
  type TavernAllowlistPrompt,
  type TavernCompileProgress,
} from './tavernCompatPushEvent';

export { deriveTavernProjectIdFromPath, matchesTavernEventProjectId };
export type { TavernAllowlistPrompt, TavernCompileProgress };

export type TavernCompileMatrixStoreResult =
  | (TavernCompileMatrixResult & { stale?: false; cancelled?: boolean })
  | { ok: false; code: 'COMPILE_FAILED'; error: string; stale?: boolean; cancelled?: boolean };

export interface TavernCompatState {
  // Global library cache & primary default binding (cross-project)
  overviewLoaded: boolean;
  overviewLoading: boolean;
  moduleUnlocked: boolean;
  decisionModelAvailable: boolean | null;
  presets: TavernAssetSummary[];
  scripts: TavernAssetSummary[];
  regexSets: TavernAssetSummary[];
  globalBinding: TavernProjectBinding | null;
  lastError: string | null;
  // Project-scoped state (cleared on every project switch / close / showcase entry)
  boundProjectPath: string | null;
  projectBinding: TavernProjectBinding | null;
  hasProjectOverride: boolean;
  editingScope: 'global' | 'project';
  bindingLoading: boolean;
  activeMatrix: TavernRoleRoutingMatrix | null;
  viewedPresetId: string | null;
  matrixLoading: boolean;
  compileProgress: TavernCompileProgress | null;
  compileProgressByPresetId: Record<string, TavernCompileProgress>;
  smartCompileRevision: number;
  activeScriptButtons: TavernActiveScriptButtons[];
  pendingAllowlistQueue: TavernAllowlistPrompt[];
  allowlistEntries: TavernDomainAllowlistEntry[];
  diagnostics: TavernDiagnosticEntry[];
  faultByScriptId: Record<string, string>;
  openSandboxPanelScriptId: string | null;
  // Actions
  loadOverview: (projectPath?: string | null, scope?: 'global' | 'project') => Promise<void>;
  loadGlobalBinding: () => Promise<TavernProjectBinding | null>;
  loadProjectBinding: (projectPath: string) => Promise<TavernProjectBinding | null>;
  saveGlobalBinding: (binding: TavernProjectBinding) => Promise<TavernSaveBindingResult>;
  saveProjectBinding: (
    projectPath: string,
    binding: TavernProjectBinding,
  ) => Promise<TavernSaveBindingResult>;
  resetProjectToGlobal: (projectPath: string) => Promise<TavernSaveBindingResult>;
  setEditingScope: (scope: 'global' | 'project') => void;
  setGlobalBindingLocal: (binding: TavernProjectBinding | null) => void;
  loadRoutingMatrix: (
    projectPath: string | null | undefined,
    presetId: string,
  ) => Promise<TavernRoleRoutingMatrix | null>;
  compileRoutingMatrix: (
    req: TavernCompileMatrixRequest,
  ) => Promise<TavernCompileMatrixStoreResult>;
  setViewedPresetId: (presetId: string | null) => void;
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
  hasProjectOverride: false,
  editingScope: 'global' as 'global' | 'project',
  bindingLoading: false,
  activeMatrix: null as TavernRoleRoutingMatrix | null,
  viewedPresetId: null as string | null,
  matrixLoading: false,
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

let globalOverviewSeq = 0;
let scopeTouchedForEpoch = -1;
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
  globalBinding: null,
  lastError: null,
  ...EMPTY_PROJECT_SCOPED_STATE,

  loadOverview: async (projectPath, scope) => {
    const reqSeq = ++globalOverviewSeq;
    const effectivePath = projectPath ?? useAppStore.getState().currentProject?.path ?? undefined;
    const token = projectGuard.begin('overview');
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    set({ overviewLoading: true, lastError: null });
    try {
      const overview = await tavernQueryOverview(effectivePath, scope);
      if (reqSeq !== globalOverviewSeq) return;
      if (!overview) {
        set({ overviewLoading: false });
        return;
      }
      const sameProjectScope =
        Boolean(effectivePath) && isScopeValid(token, openEpoch, effectivePath);
      const nextHasOverride =
        typeof overview.hasProjectOverride === 'boolean'
          ? overview.hasProjectOverride
          : Boolean(effectivePath && overview.binding);
      const nextGlobalBinding =
        overview.globalBinding !== undefined
          ? overview.globalBinding
          : !effectivePath
            ? overview.binding
            : get().globalBinding;
      const shouldAutoPickScope = scopeTouchedForEpoch !== openEpoch;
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
        ...(nextGlobalBinding !== undefined ? { globalBinding: nextGlobalBinding } : {}),
        ...(sameProjectScope
          ? {
              boundProjectPath: effectivePath ?? null,
              projectBinding: overview.binding,
              hasProjectOverride: nextHasOverride,
              ...(shouldAutoPickScope
                ? { editingScope: scope ?? (nextHasOverride ? 'project' : 'global') }
                : {}),
            }
          : !effectivePath
            ? { editingScope: 'global' }
            : {}),
      });
    } catch (err) {
      if (reqSeq !== globalOverviewSeq) return;
      set({ overviewLoading: false, lastError: err instanceof Error ? err.message : String(err) });
    }
  },

  loadGlobalBinding: async () => {
    const reqSeq = globalOverviewSeq;
    const binding = await tavernQueryGlobalBinding();
    if (reqSeq !== globalOverviewSeq || !binding) return binding;
    set({ globalBinding: binding });
    return binding;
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

  saveGlobalBinding: async (binding) => {
    const result = await tavernSaveProjectBinding({ scope: 'global', binding });
    if (result.ok) {
      globalOverviewSeq += 1;
      const syncProject = Boolean(get().boundProjectPath && !get().hasProjectOverride);
      set({
        globalBinding: result.binding,
        ...(syncProject ? { projectBinding: result.binding } : {}),
        overviewLoading: false,
        lastError: null,
      });
    } else {
      set({ lastError: result.error });
    }
    return result;
  },

  saveProjectBinding: async (projectPath, binding) => {
    const token = projectGuard.begin('binding-save');
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    const result = await tavernSaveProjectBinding({ scope: 'project', projectPath, binding });
    if (
      result.ok &&
      token.isSameScope() &&
      useAppStore.getState().projectOpenEpoch === openEpoch &&
      matchesCurrentProject(projectPath)
    ) {
      scopeTouchedForEpoch = openEpoch;
      set({
        boundProjectPath: projectPath,
        projectBinding: result.binding,
        hasProjectOverride: result.hasProjectOverride ?? true,
        editingScope: 'project',
        lastError: null,
      });
    } else if (!result.ok && token.isSameScope()) {
      set({ lastError: result.error });
    }
    return result;
  },

  resetProjectToGlobal: async (projectPath) => {
    const token = projectGuard.begin('binding-reset');
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    const result = await tavernSaveProjectBinding({
      scope: 'project',
      projectPath,
      resetToGlobal: true,
    });
    if (
      result.ok &&
      token.isSameScope() &&
      useAppStore.getState().projectOpenEpoch === openEpoch &&
      matchesCurrentProject(projectPath)
    ) {
      scopeTouchedForEpoch = openEpoch;
      set({
        boundProjectPath: projectPath,
        projectBinding: result.binding,
        hasProjectOverride: false,
        editingScope: 'global',
        lastError: null,
      });
      void get().loadGlobalBinding();
    } else if (!result.ok && token.isSameScope()) {
      set({ lastError: result.error });
    }
    return result;
  },

  setEditingScope: (scope) => {
    const hasProject = Boolean(useAppStore.getState().currentProject?.path);
    scopeTouchedForEpoch = useAppStore.getState().projectOpenEpoch;
    set({ editingScope: hasProject ? scope : 'global' });
  },
  setGlobalBindingLocal: (binding) => set({ globalBinding: binding }),
  loadRoutingMatrix: async (projectPath, presetId) => {
    if (!presetId) return null;
    const token = projectGuard.begin('matrix');
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    set({ matrixLoading: true, viewedPresetId: presetId });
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
    set((prev) => ({
      matrixLoading: true,
      lastError: null,
      viewedPresetId: req.presetId,
      compileProgress: prev.compileProgressByPresetId[req.presetId] ?? null,
    }));
    const result = await tavernCompileMatrix(req);
    if (!isScopeValid(token, openEpoch, req.projectPath)) {
      return { ok: false, code: 'COMPILE_FAILED', error: 'stale', stale: true };
    }
    const clearProgress = (prev: TavernCompatState) => {
      const nextByPreset = { ...prev.compileProgressByPresetId };
      delete nextByPreset[req.presetId];
      return {
        compileProgressByPresetId: nextByPreset,
        compileProgress: prev.viewedPresetId ? (nextByPreset[prev.viewedPresetId] ?? null) : null,
      };
    };
    if (result.ok) {
      set((prev) => ({
        activeMatrix: result.matrix,
        matrixLoading: false,
        ...clearProgress(prev),
      }));
      return result;
    }
    const isCancelled =
      Boolean((result as { cancelled?: boolean }).cancelled) ||
      result.error === 'tavern-matrix-compile-aborted';
    if (isCancelled) {
      set((prev) => ({ matrixLoading: false, ...clearProgress(prev) }));
      return { ok: false, code: 'COMPILE_FAILED', error: result.error, cancelled: true };
    }
    set((prev) => ({ matrixLoading: false, lastError: result.error, ...clearProgress(prev) }));
    return result;
  },

  setViewedPresetId: (presetId) =>
    set((prev) => ({
      viewedPresetId: presetId,
      compileProgress: presetId ? (prev.compileProgressByPresetId[presetId] ?? null) : null,
    })),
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
      state.pendingAllowlistQueue.some((i) => i.requestId === prompt.requestId)
        ? state
        : { pendingAllowlistQueue: [...state.pendingAllowlistQueue, prompt] },
    ),
  dequeueAllowlistRequest: (requestId) =>
    set((state) => ({
      pendingAllowlistQueue: state.pendingAllowlistQueue.filter((i) => i.requestId !== requestId),
    })),
  applyPushEvent: (event) => applyTavernPushEvent(event, get, set),
  resetProjectScopedState: () => {
    inFlightBinding = null;
    scopeTouchedForEpoch = -1;
    set({ ...EMPTY_PROJECT_SCOPED_STATE });
  },
}));
const projectGuard = createProjectEpochGuard({
  getProject: () => useAppStore.getState().currentProject,
  onReset: () => useTavernCompatStore.getState().resetProjectScopedState(),
});

/** Test helper: resets global + project-scoped tavernCompat state and invalidates in-flight reads. */
export function __resetTavernCompatStoreForTest(): void {
  globalOverviewSeq += 1;
  scopeTouchedForEpoch = -1;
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
    globalBinding: null,
    lastError: null,
    ...EMPTY_PROJECT_SCOPED_STATE,
  });
}
