import { create } from 'zustand';
import type {
  DeconApproveReviewResult,
  DeconProductRow,
  DeconReportRow,
} from '@closure/shared-contracts';
import {
  approveDeconReview as approveDeconReviewApi,
  cancelDecon as cancelDeconApi,
  confirmRerunDecon as confirmDeconRerunApi,
  createDecon as createDeconApi,
  deleteDecon as deleteDeconApi,
  exportDeconStyle as exportDeconStyleApi,
  getDecon as getDeconApi,
  listDeconJobs,
  pauseDecon as pauseDeconApi,
  startDecon as startDeconApi,
  subscribeDeconProgress,
} from '../api/decon';
import { createProjectEpochGuard } from '../hooks/createProjectResource';
import { setHasActiveDeconJob } from './domainActiveRunRegistry';
import { useAppStore } from './appStore';
import {
  DECON_CLEARED_JOB_VIEW,
  DECON_EVENT_DEBOUNCE_MS,
  DECON_LIVE_REFRESH_MIN_MS,
  DECON_LIVE_REFRESH_MIN_UNITS,
  deconErrorReason,
  refreshDeconAfterJobMutation,
  type DeconState,
} from './deconStoreTypes';
import { createDeconReportActions } from './deconReportActions';

export {
  DECON_EVENT_DEBOUNCE_MS,
  DECON_LIVE_REFRESH_MIN_MS,
  DECON_LIVE_REFRESH_MIN_UNITS,
  type DeconMaterialIntent,
  type DeconOutputTab,
  type DeconProductsFilter,
  type DeconProductsPageMeta,
  type DeconState,
} from './deconStoreTypes';

function syncDeconActiveFlag(state: Pick<DeconState, 'deconJobs' | 'deconProgress'>): void {
  const active =
    state.deconJobs.some((j) => j.status === 'running') ||
    Object.values(state.deconProgress).some((e) => e.status === 'running');
  setHasActiveDeconJob(active);
}

const isDeconVisible = () => {
  const s = useAppStore.getState();
  return (s.currentProject ? s.activePage : (s.homeSection ?? s.activePage)) === 'decon';
};

let burstTimer: ReturnType<typeof setTimeout> | null = null;
let burstTerminal = false;
let burstEpoch = 0;
let liveJobId: string | null = null;
let liveLastPass: string | null = null;
let liveLastDone = 0;
let liveLastRefreshAt = 0;

const resetLiveThrottle = (jobId: string | null = null) => {
  liveJobId = jobId;
  liveLastPass = null;
  liveLastDone = 0;
  liveLastRefreshAt = 0;
};

const cancelBurst = () => {
  if (burstTimer !== null) clearTimeout(burstTimer);
  burstTimer = null;
  burstTerminal = false;
};

const guard = createProjectEpochGuard({
  domainId: 'decon',
  getProject: () => useAppStore.getState().currentProject,
  onReset: () => {
    cancelBurst();
    resetLiveThrottle();
    useDeconStore.setState({
      deconWizardOpen: false,
      deconMaterialIntent: null,
      deconSelectedJobId: null,
      deconJobsLoaded: false,
      deconJobs: [],
      deconJobsLoading: false,
      deconJobsError: null,
      deconProgress: {},
      deconProducts: {},
      deconProductsMeta: {},
      deconProductsLoading: false,
      deconReportCache: {},
      ...DECON_CLEARED_JOB_VIEW,
    });
    setHasActiveDeconJob(false);
  },
});

export const useDeconStore = create<DeconState>()((set, get) => {
  const fireBurst = () => {
    burstTimer = null;
    if (!burstTerminal) return;
    burstTerminal = false;
    if (burstEpoch !== guard.epoch || !isDeconVisible()) return;
    refreshDeconAfterJobMutation(set, get);
  };

  return {
    deconWizardOpen: false,
    deconMaterialIntent: null,
    deconSelectedJobId: null,
    deconOutputTab: 'reading',
    deconJobsLoaded: false,
    deconJobs: [],
    deconJobsLoading: false,
    deconJobsError: null,
    deconDetail: null,
    deconDetailLoading: false,
    deconDetailError: null,
    deconProgress: {},
    deconProducts: {},
    deconProductsMeta: {},
    deconProductsLoading: false,
    deconReportMetas: [],
    deconReportMetasLoadedFor: null,
    deconReportsLoading: false,
    deconReportCache: {},
    deconReportContent: null,
    deconReportContentKey: null,
    deconReportContentLoading: false,
    deconEventsSubscribed: false,
    deconPageVisible: false,

    setDeconWizardOpen: (open) => set({ deconWizardOpen: open, deconMaterialIntent: null }),
    requestDeconMaterialPrefill: (intent) =>
      set({ deconWizardOpen: true, deconMaterialIntent: intent }),
    consumeDeconMaterialIntent: () => {
      const intent = get().deconMaterialIntent;
      if (intent !== null) set({ deconMaterialIntent: null });
      return intent;
    },
    clearDeconMaterialIntent: () => {
      if (get().deconMaterialIntent !== null) set({ deconMaterialIntent: null });
    },

    selectDeconJob: (jobId) => {
      if (jobId === null) {
        guard.cancelChannel('detail');
        guard.cancelChannel('metas');
        resetLiveThrottle();
        set({ deconSelectedJobId: null, ...DECON_CLEARED_JOB_VIEW });
        return;
      }
      const s = get();
      if (jobId === s.deconSelectedJobId && s.deconDetail?.job.jobId === jobId) {
        if (s.deconReportMetasLoadedFor !== jobId && !s.deconReportsLoading) {
          void get().loadDeconReportMetas(jobId, false);
        }
        return;
      }
      guard.cancelChannel('detail');
      guard.cancelChannel('metas');
      resetLiveThrottle(jobId);
      set({ deconSelectedJobId: jobId, ...DECON_CLEARED_JOB_VIEW });
      void get().loadDeconJobDetail(jobId, false);
      void get().loadDeconReportMetas(jobId, false);
    },

    openDeconJob: (jobId) => {
      const app = useAppStore.getState();
      if (app.currentProject || !app.setHomeSection) app.setActivePage?.('decon');
      else app.setHomeSection('decon');
      get().selectDeconJob(jobId);
    },

    setDeconOutputTab: (tab) => set({ deconOutputTab: tab }),

    loadDeconJobs: async (force = false) => {
      if (!force && (get().deconJobsLoaded || get().deconJobsLoading)) return;
      const openEpoch = useAppStore.getState().projectOpenEpoch;
      const req = guard.begin('jobs');
      set({ deconJobsLoading: true, deconJobsError: null });
      try {
        const rows = await listDeconJobs({});
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        set({ deconJobs: rows, deconJobsLoading: false, deconJobsLoaded: true });
        syncDeconActiveFlag({ deconJobs: rows, deconProgress: get().deconProgress });
      } catch (err) {
        if (!req.isCurrent() || useAppStore.getState().projectOpenEpoch !== openEpoch) return;
        set({ deconJobsLoading: false, deconJobsError: deconErrorReason(err) });
      }
    },

    loadDeconJobDetail: async (jobId, force = false, view) => {
      const s = get();
      const sameView = view === undefined || s.deconDetail?.view === view;
      if (!force && s.deconDetail?.job.jobId === jobId && sameView) return;
      if (s.deconSelectedJobId !== null && s.deconSelectedJobId !== jobId) return;
      const idle = s.deconSelectedJobId === null;
      const openEpoch = useAppStore.getState().projectOpenEpoch;
      const req = guard.begin('detail');
      set({ deconDetailLoading: true, deconDetailError: null });
      const active = () => {
        const cur = get().deconSelectedJobId;
        return (
          req.isCurrent() &&
          useAppStore.getState().projectOpenEpoch === openEpoch &&
          (cur === jobId || (idle && cur === null))
        );
      };
      try {
        const detail = await getDeconApi(jobId, view);
        const full = detail && view !== 'summary' && detail.view !== 'summary';
        if (active()) {
          set({
            deconDetail: full ? { ...detail, summary: undefined } : detail,
            deconDetailLoading: false,
          });
        }
      } catch (err) {
        if (active()) {
          set({
            deconDetail: null,
            deconDetailLoading: false,
            deconDetailError: deconErrorReason(err),
          });
        }
      }
    },

    loadDeconSummary: async (jobId) => {
      const s = get();
      if (s.deconSelectedJobId !== null && s.deconSelectedJobId !== jobId) return;
      const openEpoch = useAppStore.getState().projectOpenEpoch;
      const req = guard.begin('summary');
      try {
        const next = await getDeconApi(jobId, 'summary');
        if (
          !req.isCurrent() ||
          useAppStore.getState().projectOpenEpoch !== openEpoch ||
          next === null ||
          get().deconSelectedJobId !== jobId
        )
          return;
        const prev = get().deconDetail;
        if (prev?.job.jobId === jobId) {
          set({
            deconDetail: {
              ...prev,
              view: next.view ?? 'summary',
              job: next.job,
              reviews: next.reviews,
              reportCounts: next.reportCounts,
              summary: next.summary ?? prev.summary,
              ...(next.passStates.length > 0 ? { passStates: next.passStates } : {}),
            },
          });
        } else set({ deconDetail: next, deconDetailLoading: false, deconDetailError: null });
      } catch {}
    },

    createDeconJob: async (input) => {
      const originEpoch = guard.epoch;
      const result = await createDeconApi(input);
      if (result.ok && originEpoch === guard.epoch) {
        guard.cancelChannel('detail');
        guard.cancelChannel('metas');
        set({ deconSelectedJobId: result.job.jobId, ...DECON_CLEARED_JOB_VIEW });
        void get().loadDeconJobs(true);
        void get().loadDeconJobDetail(result.job.jobId, true);
      }
      return result;
    },

    startDeconJob: async (jobId, budget, options) => {
      const originEpoch = guard.epoch;
      const result = await startDeconApi({
        jobId,
        ...(budget !== undefined ? { budget } : {}),
        ...(options?.retrySkippedUnits !== undefined
          ? { retrySkippedUnits: options.retrySkippedUnits }
          : {}),
        ...(options?.forceSkipUnit !== undefined ? { forceSkipUnit: options.forceSkipUnit } : {}),
      });
      if (result.ok && originEpoch === guard.epoch) refreshDeconAfterJobMutation(set, get);
      return result;
    },

    retrySkippedDeconUnits: (jobId, units) =>
      get().startDeconJob(jobId, undefined, { retrySkippedUnits: units }),
    forceSkipDeconUnit: (jobId, unit) =>
      get().startDeconJob(jobId, undefined, { forceSkipUnit: unit }),

    pauseDeconJob: async (jobId) => {
      const originEpoch = guard.epoch;
      const result = await pauseDeconApi(jobId);
      if (result.ok && originEpoch === guard.epoch) refreshDeconAfterJobMutation(set, get);
      return result;
    },

    cancelDeconJob: async (jobId) => {
      const originEpoch = guard.epoch;
      const result = await cancelDeconApi(jobId);
      if (result.ok && originEpoch === guard.epoch) refreshDeconAfterJobMutation(set, get);
      return result;
    },

    deleteDeconJob: async (jobId) => {
      const originEpoch = guard.epoch;
      const result = await deleteDeconApi(jobId);
      if (result.ok && originEpoch === guard.epoch) {
        const prefix = `${jobId}:`;
        const nextProducts: Record<string, DeconProductRow[]> = {};
        for (const [k, v] of Object.entries(get().deconProducts ?? {})) {
          if (!k.startsWith(prefix)) nextProducts[k] = v;
        }
        const nextReportCache: Record<string, DeconReportRow> = {};
        for (const [k, v] of Object.entries(get().deconReportCache ?? {})) {
          if (!k.startsWith(prefix)) nextReportCache[k] = v;
        }
        set({ deconProducts: nextProducts, deconReportCache: nextReportCache });
        if (get().deconSelectedJobId === jobId) get().selectDeconJob(null);
        void get().loadDeconJobs(true);
      }
      return result;
    },

    approveDeconReview: async (jobId, checkpoint) => {
      const originEpoch = guard.epoch;
      let approve: DeconApproveReviewResult;
      try {
        approve = await approveDeconReviewApi({ jobId, checkpoint });
      } catch (err) {
        return { ok: false, error: 'operation-failed', message: deconErrorReason(err) };
      }
      if (approve.ok && originEpoch === guard.epoch) {
        const nextProgress = { ...get().deconProgress };
        delete nextProgress[jobId];
        set({ deconProgress: nextProgress });
        syncDeconActiveFlag({ deconJobs: get().deconJobs, deconProgress: nextProgress });
        refreshDeconAfterJobMutation(set, get);
      }
      return approve;
    },

    confirmRerunDecon: async (jobId) => {
      const originEpoch = guard.epoch;
      const result = await confirmDeconRerunApi({ jobId });
      if (result.ok && originEpoch === guard.epoch) refreshDeconAfterJobMutation(set, get);
      return result;
    },

    ...createDeconReportActions(guard, set, get),

    exportDeconStyle: async (jobId, projectId) => exportDeconStyleApi({ jobId, projectId }),

    subscribeDeconEvents: () => {
      if (get().deconEventsSubscribed) return;
      const unsubscribe = subscribeDeconProgress((event) => get().handleDeconProgress(event));
      if (unsubscribe === null) return;
      set({ deconEventsSubscribed: true });
    },

    handleDeconProgress: (event) => {
      const pageVisible = isDeconVisible();
      if (event.status === 'running') {
        const nextProgress = { ...get().deconProgress, [event.jobId]: event };
        syncDeconActiveFlag({ deconJobs: get().deconJobs, deconProgress: nextProgress });
        if (!pageVisible) return;
        set({ deconProgress: nextProgress });
        if (event.jobId === get().deconSelectedJobId) {
          const now = Date.now();
          if (liveJobId !== event.jobId) resetLiveThrottle(event.jobId);
          const passChanged = event.pass !== liveLastPass;
          const doneNow = typeof event.passDone === 'number' ? event.passDone : liveLastDone;
          const enoughProgress =
            now - liveLastRefreshAt >= DECON_LIVE_REFRESH_MIN_MS &&
            doneNow - liveLastDone >= DECON_LIVE_REFRESH_MIN_UNITS;
          if (passChanged || enoughProgress) {
            liveLastPass = event.pass;
            liveLastDone = doneNow;
            liveLastRefreshAt = now;
            void get().loadDeconSummary(event.jobId);
            void get().loadDeconReportMetas(event.jobId, true);
          }
        }
        return;
      }
      const next = { ...get().deconProgress };
      if (event.note !== undefined && event.note !== '') next[event.jobId] = event;
      else delete next[event.jobId];
      const nextJobs = get().deconJobs.map((j) =>
        j.jobId === event.jobId && j.status !== event.status ? { ...j, status: event.status } : j,
      );
      set({ deconProgress: next, deconJobs: nextJobs });
      syncDeconActiveFlag({ deconJobs: nextJobs, deconProgress: next });
      if (!pageVisible) return;
      burstTerminal = true;
      burstEpoch = guard.epoch;
      if (burstTimer === null) burstTimer = setTimeout(fireBurst, DECON_EVENT_DEBOUNCE_MS);
    },

    onDeconPageVisibility: (visible) => {
      if (visible === get().deconPageVisible) return;
      set({ deconPageVisible: visible });
      if (!visible) return;
      void get().loadDeconJobs(true);
      const id = get().deconSelectedJobId;
      if (id !== null) {
        void get().loadDeconJobDetail(id, true);
        void get().loadDeconReportMetas(id, true);
      }
    },
  };
});
