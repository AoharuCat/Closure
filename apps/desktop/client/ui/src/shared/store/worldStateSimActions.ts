import {
  applyStarterPack as applyWorldSimStarterPackApi,
  getDashboardState as fetchWorldSimDashboardState,
  overrideItem as overrideWorldSimItemApi,
  promoteCharacterToActiveActor as promoteWorldSimActorApi,
  rollbackLastTick as rollbackWorldSimLastTickApi,
  runManualTick as runWorldSimManualTickApi,
  setAutonomyMode as setWorldSimAutonomyModeApi,
} from '../api/worldSim';
import { normalizeProjectPathForCompare } from './projectRunBusy';
import { useAppStore } from './appStore';
import { worldErrorReason, type WorldStateStoreState } from './worldStateTypes';
import { hasDesktopMethod } from '../api/callDesktop';

export interface WorldSimEpochHandle {
  getEpoch: () => number;
  reset: () => void;
  createActions: (
    set: (
      partial:
        | Partial<WorldStateStoreState>
        | ((s: WorldStateStoreState) => Partial<WorldStateStoreState>),
    ) => void,
    get: () => WorldStateStoreState,
  ) => Pick<
    WorldStateStoreState,
    | 'clearWorldSimUnreadUpdates'
    | 'applyWorldSimDashboard'
    | 'loadWorldSimDashboard'
    | 'setAutonomyMode'
    | 'applyStarterPack'
    | 'runManualTick'
    | 'rollbackLastTick'
    | 'overrideUndercurrentItem'
    | 'promoteActorToActive'
  >;
}

export function createWorldSimActionGroup(getEpoch: () => number): WorldSimEpochHandle {
  let simDashReqSeq = 0;
  let simDashInFlight: { seq: number; projectPath: string } | null = null;
  let autonomyModeSeq = 0;
  let starterPackSeq = 0;
  let manualTickSeq = 0;
  let rollbackTickSeq = 0;
  let overrideItemSeq = 0;
  let promoteActorSeq = 0;
  let simMutatingInFlight = 0;

  const isSimScope = (epoch: number, openEpoch: number, normalizedPath: string) => {
    if (epoch !== getEpoch()) return false;
    const app = useAppStore.getState();
    if (app.projectOpenEpoch !== openEpoch) return false;
    const curPath = app.currentProject?.path;
    return Boolean(curPath && normalizeProjectPathForCompare(curPath) === normalizedPath);
  };

  return {
    getEpoch,
    reset: () => {
      simDashReqSeq += 1;
      simDashInFlight = null;
      autonomyModeSeq += 1;
      starterPackSeq += 1;
      manualTickSeq += 1;
      rollbackTickSeq += 1;
      overrideItemSeq += 1;
      promoteActorSeq += 1;
      simMutatingInFlight = 0;
    },
    createActions: (set, get) => {
      const releaseSimMutatingBusy = (epoch: number, openEpoch: number, normalizedPath: string) => {
        if (epoch !== getEpoch()) return;
        simMutatingInFlight = Math.max(0, simMutatingInFlight - 1);
        if (simMutatingInFlight === 0 && isSimScope(epoch, openEpoch, normalizedPath)) {
          set({ worldSimMutating: false });
        }
      };

      return {
        clearWorldSimUnreadUpdates: () => {
          if (get().worldSimHasUnreadUpdates) set({ worldSimHasUnreadUpdates: false });
        },

        applyWorldSimDashboard: (dashboard, projectPathOverride) => {
          const activePath = useAppStore.getState().currentProject?.path;
          const targetPath = projectPathOverride ?? activePath ?? null;
          if (
            activePath &&
            targetPath &&
            normalizeProjectPathForCompare(activePath) !==
              normalizeProjectPathForCompare(targetPath)
          ) {
            return;
          }
          set((s) => ({
            worldSimDashboard: dashboard,
            worldSimDashboardProjectPath: targetPath,
            worldSimDashboardError: null,
            worldSimHasUnreadUpdates: s.worldActiveTab !== 'undercurrent',
          }));
        },

        async loadWorldSimDashboard(force = false) {
          const app = useAppStore.getState();
          const projectPath = app.currentProject?.path;
          if (!projectPath) return null;
          const openEpoch = app.projectOpenEpoch;
          const normalizedPath = normalizeProjectPathForCompare(projectPath);
          const s = get();
          if (
            !force &&
            s.worldSimDashboard !== null &&
            s.worldSimDashboardProjectPath !== null &&
            normalizeProjectPathForCompare(s.worldSimDashboardProjectPath) === normalizedPath
          ) {
            return s.worldSimDashboard;
          }
          if (
            !force &&
            simDashInFlight !== null &&
            normalizeProjectPathForCompare(simDashInFlight.projectPath) === normalizedPath
          ) {
            return s.worldSimDashboard;
          }
          const capturedEpoch = getEpoch();
          const seq = ++simDashReqSeq;
          simDashInFlight = { seq, projectPath };
          set({ worldSimDashboardLoading: true, worldSimDashboardError: null });
          try {
            const res = await fetchWorldSimDashboardState({ projectPath });
            if (seq !== simDashReqSeq || !isSimScope(capturedEpoch, openEpoch, normalizedPath))
              return null;
            if (res.ok && res.state) {
              set({
                worldSimDashboard: res.state,
                worldSimDashboardProjectPath: projectPath,
                worldSimDashboardLoading: false,
                worldSimDashboardError: null,
              });
              return res.state;
            }
            set({
              worldSimDashboardLoading: false,
              worldSimDashboardError: res.error ?? 'failed to load world simulation dashboard',
            });
            return null;
          } catch (err) {
            if (seq !== simDashReqSeq || !isSimScope(capturedEpoch, openEpoch, normalizedPath))
              return null;
            set({ worldSimDashboardLoading: false, worldSimDashboardError: worldErrorReason(err) });
            return null;
          } finally {
            if (simDashInFlight?.seq === seq) simDashInFlight = null;
          }
        },

        async setAutonomyMode(mode) {
          const app = useAppStore.getState();
          const projectPath = app.currentProject?.path;
          if (!projectPath) return { ok: false, error: 'no active project' };
          const normalizedPath = normalizeProjectPathForCompare(projectPath);
          const capturedEpoch = getEpoch();
          const openEpoch = app.projectOpenEpoch;
          const seq = ++autonomyModeSeq;
          simMutatingInFlight += 1;
          set({ worldSimMutating: true, worldSimDashboardError: null });
          try {
            const res = await setWorldSimAutonomyModeApi({ projectPath, mode });
            if (!isSimScope(capturedEpoch, openEpoch, normalizedPath) || seq !== autonomyModeSeq)
              return res;
            if (res.ok) {
              const prev = get().worldSimDashboard;
              if (prev) {
                set({
                  worldSimDashboard: {
                    ...prev,
                    configuredAutonomyMode: res.configuredMode ?? mode,
                    effectiveAutonomyMode: res.effectiveMode ?? mode,
                    isLegacySilentFallback: false,
                  },
                });
              }
              void get().loadWorldSimDashboard(true);
            } else set({ worldSimDashboardError: res.error ?? null });
            return res;
          } finally {
            releaseSimMutatingBusy(capturedEpoch, openEpoch, normalizedPath);
          }
        },

        async applyStarterPack(packId, autonomyMode) {
          const app = useAppStore.getState();
          const projectPath = app.currentProject?.path;
          if (!projectPath) return { ok: false, error: 'no active project' };
          const normalizedPath = normalizeProjectPathForCompare(projectPath);
          const capturedEpoch = getEpoch();
          const openEpoch = app.projectOpenEpoch;
          const seq = ++starterPackSeq;
          simMutatingInFlight += 1;
          set({ worldSimMutating: true, worldSimDashboardError: null });
          try {
            const res = await applyWorldSimStarterPackApi({
              projectPath,
              packId,
              ...(autonomyMode ? { autonomyMode } : {}),
            });
            if (!isSimScope(capturedEpoch, openEpoch, normalizedPath) || seq !== starterPackSeq)
              return res;
            if (res.ok) {
              if (res.dashboard) {
                set({
                  worldSimDashboard: res.dashboard,
                  worldSimDashboardProjectPath: projectPath,
                  worldSimDashboardError: null,
                });
              } else await get().loadWorldSimDashboard(true);
            } else set({ worldSimDashboardError: res.error ?? null });
            return res;
          } finally {
            releaseSimMutatingBusy(capturedEpoch, openEpoch, normalizedPath);
          }
        },

        async runManualTick(options) {
          const app = useAppStore.getState();
          const projectPath = app.currentProject?.path;
          if (!projectPath) return { ok: false, error: 'no active project' };
          if (get().worldSimTickRunning)
            return { ok: false, error: 'simulation tick already running' };
          const normalizedPath = normalizeProjectPathForCompare(projectPath);
          const capturedEpoch = getEpoch();
          const openEpoch = app.projectOpenEpoch;
          const seq = ++manualTickSeq;
          set({ worldSimTickRunning: true, worldSimDashboardError: null });
          try {
            const res = await runWorldSimManualTickApi({ projectPath, ...(options ?? {}) });
            if (!isSimScope(capturedEpoch, openEpoch, normalizedPath) || seq !== manualTickSeq)
              return res;
            if (res.ok) {
              set((s) => ({
                ...(res.dashboard
                  ? { worldSimDashboard: res.dashboard, worldSimDashboardProjectPath: projectPath }
                  : {}),
                worldSimLastBlockedLogs: res.blockedAuditLogs ?? [],
                worldSimHasUnreadUpdates: s.worldActiveTab !== 'undercurrent',
              }));
              if (!res.dashboard) {
                await get().loadWorldSimDashboard(true);
                if (!isSimScope(capturedEpoch, openEpoch, normalizedPath) || seq !== manualTickSeq)
                  return res;
              }
              if (hasDesktopMethod('world', 'worldCustomTablesList')) {
                void get().loadWorldCustomTables(true);
              }
            } else {
              set({
                worldSimLastBlockedLogs: res.blockedAuditLogs ?? [],
                worldSimDashboardError: res.error ?? null,
              });
            }
            return res;
          } finally {
            if (isSimScope(capturedEpoch, openEpoch, normalizedPath) && seq === manualTickSeq) {
              set({ worldSimTickRunning: false });
            }
          }
        },

        async rollbackLastTick(simTickId) {
          const app = useAppStore.getState();
          const projectPath = app.currentProject?.path;
          if (!projectPath) return { ok: false, error: 'no active project' };
          const normalizedPath = normalizeProjectPathForCompare(projectPath);
          const capturedEpoch = getEpoch();
          const openEpoch = app.projectOpenEpoch;
          const seq = ++rollbackTickSeq;
          simMutatingInFlight += 1;
          set({ worldSimMutating: true, worldSimDashboardError: null });
          try {
            const res = await rollbackWorldSimLastTickApi({
              projectPath,
              ...(simTickId ? { simTickId } : {}),
            });
            if (!isSimScope(capturedEpoch, openEpoch, normalizedPath) || seq !== rollbackTickSeq)
              return res;
            if (res.ok) {
              set({
                ...(res.dashboard
                  ? { worldSimDashboard: res.dashboard, worldSimDashboardProjectPath: projectPath }
                  : {}),
                worldSimLastBlockedLogs: [],
              });
              if (!res.dashboard) {
                await get().loadWorldSimDashboard(true);
                if (
                  !isSimScope(capturedEpoch, openEpoch, normalizedPath) ||
                  seq !== rollbackTickSeq
                )
                  return res;
              }
              if (hasDesktopMethod('world', 'worldCustomTablesList')) {
                void get().loadWorldCustomTables(true);
              }
            } else set({ worldSimDashboardError: res.error ?? null });
            return res;
          } finally {
            releaseSimMutatingBusy(capturedEpoch, openEpoch, normalizedPath);
          }
        },

        async overrideUndercurrentItem(input) {
          const app = useAppStore.getState();
          const projectPath = app.currentProject?.path;
          if (!projectPath) return { ok: false, error: 'no active project' };
          const normalizedPath = normalizeProjectPathForCompare(projectPath);
          const capturedEpoch = getEpoch();
          const openEpoch = app.projectOpenEpoch;
          const seq = ++overrideItemSeq;
          simMutatingInFlight += 1;
          set({ worldSimMutating: true, worldSimDashboardError: null });
          try {
            const res = await overrideWorldSimItemApi({ ...input, projectPath });
            if (!isSimScope(capturedEpoch, openEpoch, normalizedPath) || seq !== overrideItemSeq)
              return res;
            if (res.ok) {
              if (res.dashboard) {
                set({
                  worldSimDashboard: res.dashboard,
                  worldSimDashboardProjectPath: projectPath,
                });
              } else await get().loadWorldSimDashboard(true);
            } else set({ worldSimDashboardError: res.error ?? null });
            return res;
          } finally {
            releaseSimMutatingBusy(capturedEpoch, openEpoch, normalizedPath);
          }
        },

        async promoteActorToActive(input) {
          const app = useAppStore.getState();
          const projectPath = app.currentProject?.path;
          if (!projectPath) return { ok: false, error: 'no active project' };
          const normalizedPath = normalizeProjectPathForCompare(projectPath);
          const capturedEpoch = getEpoch();
          const openEpoch = app.projectOpenEpoch;
          const seq = ++promoteActorSeq;
          simMutatingInFlight += 1;
          set({ worldSimMutating: true, worldSimDashboardError: null });
          try {
            const res = await promoteWorldSimActorApi({ ...input, projectPath });
            if (!isSimScope(capturedEpoch, openEpoch, normalizedPath) || seq !== promoteActorSeq)
              return res;
            if (res.ok) await get().loadWorldSimDashboard(true);
            else if (!res.blockedByLock) set({ worldSimDashboardError: res.error ?? null });
            return res;
          } finally {
            releaseSimMutatingBusy(capturedEpoch, openEpoch, normalizedPath);
          }
        },
      };
    },
  };
}
