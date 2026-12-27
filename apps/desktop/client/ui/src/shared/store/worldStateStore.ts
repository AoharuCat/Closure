import { create } from 'zustand';
import type { WorldChangedEvent } from '@closure/shared-contracts';
import {
  fetchWorldOverview,
  fetchWorldSliceDetail,
  fetchWorldSubjectDetail,
} from '../api/worldState';
import { hasWorldSimV2Bridge } from '../api/worldSim';
import { registerDomainStoreReset } from './resetRegistry';
import { storage } from './storage';
import { useAppStore } from './appStore';
import {
  MAX_COLLAPSED_TYPES,
  WORLD_EVENT_DEBOUNCE_MS,
  coerceSavedWorldViewState,
  defaultWorldViewState,
  ownedByCurrentWorldProject,
  persistWorldViewState,
  worldErrorReason,
  worldEventAffectsSlice,
  worldEventAffectsSubject,
  worldViewStateStorageKey,
  type WorldStateStoreState,
  type WorldViewState,
} from './worldStateTypes';
import { createWorldSimActionGroup } from './worldStateSimActions';
import { createWorldCustomTableActionGroup } from './worldStateCustomTableActions';
import { getDesktopBridge, getDesktopNamespace } from '../api/callDesktop';

export {
  WORLD_AXES,
  WORLD_EVENT_DEBOUNCE_MS,
  worldEventAffectsSlice,
  worldEventAffectsSubject,
  type WorldAxisToggles,
  type WorldPanelTab,
  type WorldSegment,
  type WorldStateStoreState,
  type WorldView,
  type WorldViewState,
} from './worldStateTypes';

let projectEpoch = 0;
let loadedProjectPath: string | null = null;
let loadedProjectId: string | null = null;
let worldDataStale = true;
let overviewReqSeq = 0;
let overviewInFlight: { seq: number; projectId: string } | null = null;
let sliceReqSeq = 0;
let sliceInFlight: { seq: number; projectId: string; t: number } | null = null;
let subjectReqSeq = 0;
let subjectInFlight: { seq: number; projectId: string; subjectId: string } | null = null;
let burstEvents: WorldChangedEvent[] | null = null;
let burstTimer: ReturnType<typeof setTimeout> | null = null;

const isTableScope = (epoch: number, openEpoch: number, projectId: string) => {
  const app = useAppStore.getState();
  return (
    epoch === projectEpoch &&
    app.projectOpenEpoch === openEpoch &&
    app.currentProject?.projectId === projectId
  );
};

const simGroup = createWorldSimActionGroup(() => projectEpoch);
const customTableGroup = createWorldCustomTableActionGroup(() => projectEpoch, isTableScope);

const cancelBurst = () => {
  if (burstTimer !== null) {
    clearTimeout(burstTimer);
    burstTimer = null;
  }
  burstEvents = null;
};

const initialWorldDomainState = () => ({
  worldView: defaultWorldViewState(),
  worldViewHydratedPath: null,
  worldOverview: null,
  worldOverviewProjectId: null,
  worldOverviewLoading: false,
  worldOverviewError: null,
  worldSliceDetail: null,
  worldSliceDetailT: null,
  worldSliceDetailProjectId: null,
  worldSliceDetailLoading: false,
  worldSliceDetailError: null,
  worldSubjectDetail: null,
  worldSubjectDetailSubjectId: null,
  worldSubjectDetailProjectId: null,
  worldSubjectDetailLoading: false,
  worldSubjectDetailError: null,
  worldActiveTab: 'undercurrent' as const,
  worldCustomTables: [],
  worldCustomTablesRadar: null,
  worldCustomTablesProjectId: null,
  worldCustomTablesLoading: false,
  worldCustomTablesError: null,
  selectedCustomTableId: null,
  worldCustomTableDetail: null,
  worldCustomTableDetailTableId: null,
  worldCustomTableAsOfT: null,
  worldCustomTableDetailAsOfT: null,
  worldCustomTableDetailProjectId: null,
  worldCustomTableDetailLoading: false,
  worldCustomTableDetailError: null,
  worldCustomTableMutating: false,
  worldCustomTableDryRunResult: null,
  worldSimDashboard: null,
  worldSimDashboardProjectPath: null,
  worldSimDashboardLoading: false,
  worldSimDashboardError: null,
  worldSimTickRunning: false,
  worldSimMutating: false,
  worldSimLastBlockedLogs: [],
  worldSimHasUnreadUpdates: false,
  worldDataRevision: 0,
});

export const useWorldStateStore = create<WorldStateStoreState>()((set, get) => {
  const refreshCustomTablesIfActive = (force: boolean) => {
    const s = get();
    if (s.worldActiveTab !== 'tables') return;
    if (!getDesktopNamespace('world')?.worldCustomTablesList) return;
    void get().loadWorldCustomTables(force);
    if (s.selectedCustomTableId !== null) {
      void get().loadWorldCustomTableDetail(
        s.selectedCustomTableId,
        s.worldCustomTableAsOfT,
        force,
      );
    }
  };

  const refreshUndercurrentIfAvailable = (force: boolean) => {
    if (!hasWorldSimV2Bridge()) return;
    const s = get();
    if (s.worldActiveTab === 'undercurrent' || (force && s.worldSimDashboard !== null)) {
      void get().loadWorldSimDashboard(force);
    }
  };

  const fireBurst = () => {
    burstTimer = null;
    const events = burstEvents;
    burstEvents = null;
    if (!events || events.length === 0) return;
    if (useAppStore.getState().activePage !== 'world_sandbox') {
      worldDataStale = true;
      set((st) => ({
        worldCustomTablesProjectId: null,
        worldCustomTableDetailTableId: null,
        worldDataRevision: st.worldDataRevision + 1,
      }));
      return;
    }
    const s = get();
    set((st) => ({
      ...(st.worldActiveTab !== 'tables'
        ? { worldCustomTablesProjectId: null, worldCustomTableDetailTableId: null }
        : {}),
      worldDataRevision: st.worldDataRevision + 1,
    }));
    void get().loadWorldOverview(true);
    const { view, viewT, selectedSubjectId } = s.worldView;
    if (view === 'slice' && viewT !== null && events.some((e) => worldEventAffectsSlice(e, viewT)))
      void get().loadWorldSliceDetail(viewT, true);
    if (
      view === 'subject' &&
      selectedSubjectId !== null &&
      events.some((e) => worldEventAffectsSubject(e, selectedSubjectId))
    ) {
      void get().loadWorldSubjectDetail(selectedSubjectId, true);
    }
    refreshCustomTablesIfActive(true);
    refreshUndercurrentIfAvailable(true);
  };

  const refreshForCurrentView = (force: boolean) => {
    void get().loadWorldOverview(force);
    const s = get();
    if (s.worldView.view === 'slice' && s.worldView.viewT !== null)
      void get().loadWorldSliceDetail(s.worldView.viewT, force);
    if (s.worldView.view === 'subject' && s.worldView.selectedSubjectId !== null)
      void get().loadWorldSubjectDetail(s.worldView.selectedSubjectId, force);
    refreshCustomTablesIfActive(force);
    refreshUndercurrentIfAvailable(force);
  };

  const applyView = (partial: Partial<WorldViewState>) => {
    const projectPath = useAppStore.getState().currentProject?.path;
    set((s) => {
      const worldView = { ...s.worldView, ...partial };
      persistWorldViewState(worldView, projectPath);
      return { worldView };
    });
  };

  return {
    ...initialWorldDomainState(),
    worldEventsSubscribed: false,
    worldPanelVisible: false,

    goWorldOverview: () => applyView({ view: 'overview' }),
    goWorldSlice: (t) => applyView({ view: 'slice', viewT: t, asOfT: null, pathFilter: null }),
    goWorldSubject: (subjectId) =>
      applyView({ view: 'subject', selectedSubjectId: subjectId, asOfT: null, pathFilter: null }),
    setWorldAsOf: (t) => applyView({ asOfT: t }),
    setWorldPathFilter: (path) => applyView({ pathFilter: path }),
    toggleWorldAxis: (axis) => {
      const cur = get().worldView.axisOn;
      applyView({ axisOn: { ...cur, [axis]: !cur[axis] } });
    },
    setWorldSegment: (segment) => applyView({ segment, view: 'overview' }),
    toggleWorldSubjectGroup: (type) => {
      const cur = get().worldView.collapsedSubjectTypes ?? [];
      const next = cur.includes(type)
        ? cur.filter((x) => x !== type)
        : [...cur, type].slice(-MAX_COLLAPSED_TYPES);
      applyView({ collapsedSubjectTypes: next });
    },
    setWorldActiveTab: (tab) =>
      set({
        worldActiveTab: tab,
        ...(tab === 'undercurrent' ? { worldSimHasUnreadUpdates: false } : {}),
      }),
    selectCustomWorldTable: (tableId) =>
      set({
        selectedCustomTableId: tableId,
        worldCustomTableAsOfT: null,
        worldCustomTableDryRunResult: null,
      }),
    setCustomWorldTableAsOf: (atStoryTime) =>
      set({
        worldCustomTableAsOfT:
          typeof atStoryTime === 'number' && Number.isInteger(atStoryTime) ? atStoryTime : null,
        worldCustomTableDryRunResult: null,
      }),
    clearCustomWorldTableDryRun: () => set({ worldCustomTableDryRunResult: null }),

    ...(() => {
      const ta = customTableGroup.createActions(set, get);
      const sa = simGroup.createActions(set, get);
      const bump = () => set((st) => ({ worldDataRevision: st.worldDataRevision + 1 }));
      return {
        ...ta,
        ...sa,
        async upsertWorldCustomTable(schema, rows) {
          const d = await ta.upsertWorldCustomTable(schema, rows);
          bump();
          return d;
        },
        async mutateWorldCustomTable(input) {
          const r = await ta.mutateWorldCustomTable(input);
          if (!input.dryRun && r.committed) bump();
          return r;
        },
        async deleteWorldCustomTable(id) {
          const d = await ta.deleteWorldCustomTable(id);
          if (d) bump();
          return d;
        },
        async runManualTick(opts) {
          const r = await sa.runManualTick(opts);
          if (r.ok) bump();
          return r;
        },
        async rollbackLastTick(id) {
          const r = await sa.rollbackLastTick(id);
          if (r.ok) bump();
          return r;
        },
        async overrideUndercurrentItem(input) {
          const r = await sa.overrideUndercurrentItem(input);
          if (r.ok) bump();
          return r;
        },
      };
    })(),

    hydrateWorldViewState: () => {
      const projectPath = useAppStore.getState().currentProject?.path;
      if (!projectPath || get().worldViewHydratedPath === projectPath) return;
      const saved = coerceSavedWorldViewState(
        storage.get<unknown>(worldViewStateStorageKey(projectPath), null),
      );
      set({ worldViewHydratedPath: projectPath, worldView: saved ?? defaultWorldViewState() });
    },

    loadWorldDataForView: () => {
      get().hydrateWorldViewState();
      refreshForCurrentView(false);
    },

    async loadWorldOverview(force = false) {
      const app = useAppStore.getState();
      const projectId = app.currentProject?.projectId;
      if (!projectId) return;
      const openEpoch = app.projectOpenEpoch;
      const s = get();
      if (
        !force &&
        s.worldOverview !== null &&
        ownedByCurrentWorldProject(s.worldOverviewProjectId, projectId)
      )
        return;
      if (!force && overviewInFlight !== null && overviewInFlight.projectId === projectId) return;
      const capturedEpoch = projectEpoch;
      const seq = ++overviewReqSeq;
      overviewInFlight = { seq, projectId };
      set({ worldOverviewLoading: true, worldOverviewError: null });
      try {
        const overview = await fetchWorldOverview(projectId);
        if (seq !== overviewReqSeq || !isTableScope(capturedEpoch, openEpoch, projectId)) return;
        loadedProjectPath = app.currentProject?.path ?? null;
        loadedProjectId = projectId;
        worldDataStale = false;
        set({
          worldOverview: overview,
          worldOverviewProjectId: projectId,
          worldOverviewLoading: false,
        });
      } catch (err) {
        if (seq !== overviewReqSeq || !isTableScope(capturedEpoch, openEpoch, projectId)) return;
        set({ worldOverviewLoading: false, worldOverviewError: worldErrorReason(err) });
      } finally {
        if (overviewInFlight?.seq === seq) overviewInFlight = null;
      }
    },

    async loadWorldSliceDetail(t, force = false) {
      const app = useAppStore.getState();
      const projectId = app.currentProject?.projectId;
      if (!projectId) return;
      const openEpoch = app.projectOpenEpoch;
      const s = get();
      if (
        !force &&
        s.worldSliceDetail !== null &&
        s.worldSliceDetailT === t &&
        ownedByCurrentWorldProject(s.worldSliceDetailProjectId, projectId)
      )
        return;
      if (
        !force &&
        sliceInFlight !== null &&
        sliceInFlight.projectId === projectId &&
        sliceInFlight.t === t
      )
        return;
      const capturedEpoch = projectEpoch;
      const seq = ++sliceReqSeq;
      sliceInFlight = { seq, projectId, t };
      set({ worldSliceDetailLoading: true, worldSliceDetailError: null });
      try {
        const detail = await fetchWorldSliceDetail(projectId, t);
        if (seq !== sliceReqSeq || !isTableScope(capturedEpoch, openEpoch, projectId)) return;
        set({
          worldSliceDetail: detail,
          worldSliceDetailT: t,
          worldSliceDetailProjectId: projectId,
          worldSliceDetailLoading: false,
        });
      } catch (err) {
        if (seq !== sliceReqSeq || !isTableScope(capturedEpoch, openEpoch, projectId)) return;
        set({ worldSliceDetailLoading: false, worldSliceDetailError: worldErrorReason(err) });
      } finally {
        if (sliceInFlight?.seq === seq) sliceInFlight = null;
      }
    },

    async loadWorldSubjectDetail(subjectId, force = false) {
      const app = useAppStore.getState();
      const projectId = app.currentProject?.projectId;
      if (!projectId) return;
      const openEpoch = app.projectOpenEpoch;
      const s = get();
      if (
        !force &&
        s.worldSubjectDetail !== null &&
        ownedByCurrentWorldProject(s.worldSubjectDetailProjectId, projectId) &&
        s.worldSubjectDetailSubjectId === subjectId
      )
        return;
      if (
        !force &&
        subjectInFlight !== null &&
        subjectInFlight.projectId === projectId &&
        subjectInFlight.subjectId === subjectId
      )
        return;
      const capturedEpoch = projectEpoch;
      const seq = ++subjectReqSeq;
      subjectInFlight = { seq, projectId, subjectId };
      set({ worldSubjectDetailLoading: true, worldSubjectDetailError: null });
      try {
        const detail = await fetchWorldSubjectDetail(projectId, subjectId);
        if (seq !== subjectReqSeq || !isTableScope(capturedEpoch, openEpoch, projectId)) return;
        set({
          worldSubjectDetail: detail,
          worldSubjectDetailSubjectId: subjectId,
          worldSubjectDetailProjectId: projectId,
          worldSubjectDetailLoading: false,
        });
      } catch (err) {
        if (seq !== subjectReqSeq || !isTableScope(capturedEpoch, openEpoch, projectId)) return;
        set({ worldSubjectDetailLoading: false, worldSubjectDetailError: worldErrorReason(err) });
      } finally {
        if (subjectInFlight?.seq === seq) subjectInFlight = null;
      }
    },

    subscribeWorldEvents: () => {
      if (get().worldEventsSubscribed) return;
      const bridge = getDesktopBridge();
      if (!bridge?.world?.onWorldChanged) return;
      try {
        bridge.world.onWorldChanged((event) => get().handleWorldChanged(event));
        set({ worldEventsSubscribed: true });
      } catch {
        // Swallow partial bridge error so manual refresh still works.
      }
    },

    handleWorldChanged: (event) => {
      const app = useAppStore.getState();
      const projectId = app.currentProject?.projectId;
      if (!projectId || event.projectId !== projectId) return;
      if (app.activePage !== 'world_sandbox') {
        worldDataStale = true;
        set((st) => ({
          worldCustomTablesProjectId: null,
          worldCustomTableDetailTableId: null,
          worldDataRevision: st.worldDataRevision + 1,
        }));
        return;
      }
      if (event.kind === 'backfill' || event.kind === 'reset') {
        cancelBurst();
        worldDataStale = false;
        set((st) => ({
          ...(st.worldActiveTab !== 'tables'
            ? { worldCustomTablesProjectId: null, worldCustomTableDetailTableId: null }
            : {}),
          worldDataRevision: st.worldDataRevision + 1,
        }));
        refreshForCurrentView(true);
        return;
      }
      (burstEvents ??= []).push(event);
      if (burstTimer === null) burstTimer = setTimeout(fireBurst, WORLD_EVENT_DEBOUNCE_MS);
    },

    onWorldPanelVisibility: (visible) => {
      if (visible === get().worldPanelVisible) return;
      set({ worldPanelVisible: visible });
      if (!visible) return;
      get().hydrateWorldViewState();
      const cur = useAppStore.getState().currentProject;
      const curPath = cur?.path ?? null;
      const curProjectId = cur?.projectId ?? null;
      const switched = curPath !== loadedProjectPath || curProjectId !== loadedProjectId;
      const shouldForce = worldDataStale || switched;
      if (shouldForce) {
        worldDataStale = false;
        loadedProjectPath = curPath;
        loadedProjectId = curProjectId;
      }
      refreshForCurrentView(shouldForce);
    },
  };
});

registerDomainStoreReset('world-state', () => {
  cancelBurst();
  projectEpoch += 1;
  loadedProjectPath = null;
  loadedProjectId = null;
  worldDataStale = true;
  overviewReqSeq += 1;
  overviewInFlight = null;
  sliceReqSeq += 1;
  sliceInFlight = null;
  subjectReqSeq += 1;
  subjectInFlight = null;
  customTableGroup.reset();
  simGroup.reset();
  useWorldStateStore.setState(initialWorldDomainState());
});
