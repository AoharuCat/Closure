/** 「拆书」页 slice——拆解会话清单/详情/进度/产物阅读的数据面（IPC 全经 shared/api/decon）。 */
import type { StateCreator } from 'zustand';
import type {
  DeconApproveReviewResult,
  DeconConfirmRerunResult,
  DeconCreateInput,
  DeconCreateResult,
  DeconDeleteResult,
  DeconExportStyleResult,
  DeconJob,
  DeconJobDetail,
  DeconProductRow,
  DeconProgressEvent,
  DeconReportKind,
  DeconReportMeta,
  DeconReportRow,
  DeconReviewCheckpoint,
  DeconStartResult,
  DeconBudgetInput,
  DeconTransitionResult,
} from '@closure/shared-contracts';
import {
  approveDeconReview as approveDeconReviewApi,
  confirmRerunDecon as confirmRerunDeconApi,
  createDecon as createDeconApi,
  deleteDecon as deleteDeconApi,
  exportDeconStyle as exportDeconStyleApi,
  fetchDeconProducts as fetchDeconProductsApi,
  fetchDeconReports as fetchDeconReportsApi,
  getDecon as getDeconApi,
  listDeconJobs,
  pauseDecon as pauseDeconApi,
  cancelDecon as cancelDeconApi,
  startDecon as startDeconApi,
  subscribeDeconProgress,
} from '../api/decon';
import { createProjectEpochGuard } from '../hooks/createProjectResource';

export type DeconOutputTab = 'reading' | 'chapters' | 'scenes' | 'style' | 'canon';
export type DeconMaterialIntent = {
  materialId: string;
  scope: 'project' | 'global';
  projectId: string | null;
};
export type DeconProductsFilter = {
  pass?: string;
  passStem?: string;
  limit?: number;
  offset?: number;
  metaOnly?: boolean;
};
export type DeconProductsPageMeta = { totalCount?: number; hasMore?: boolean };
export const DECON_EVENT_DEBOUNCE_MS = 150;
export const DECON_LIVE_REFRESH_MIN_MS = 3000;
export const DECON_LIVE_REFRESH_MIN_UNITS = 5;

export type DeconSlice = {
  deconWizardOpen: boolean;
  setDeconWizardOpen: (open: boolean) => void;
  deconMaterialIntent: DeconMaterialIntent | null;
  requestDeconMaterialPrefill: (intent: DeconMaterialIntent) => void;
  consumeDeconMaterialIntent: () => DeconMaterialIntent | null;
  clearDeconMaterialIntent: () => void;
  deconSelectedJobId: string | null;
  selectDeconJob: (jobId: string | null) => void;
  openDeconJob: (jobId: string) => void;
  deconOutputTab: DeconOutputTab;
  setDeconOutputTab: (tab: DeconOutputTab) => void;
  deconJobsLoaded: boolean;
  deconJobs: DeconJob[];
  deconJobsLoading: boolean;
  deconJobsError: string | null;
  deconDetail: DeconJobDetail | null;
  deconDetailLoading: boolean;
  deconDetailError: string | null;
  deconProgress: Record<string, DeconProgressEvent>;
  deconProducts: Record<string, DeconProductRow[]>;
  deconProductsMeta: Record<string, DeconProductsPageMeta>;
  deconProductsLoading: boolean;
  deconReportMetas: DeconReportMeta[];
  deconReportMetasLoadedFor: string | null;
  deconReportsLoading: boolean;
  deconReportCache: Record<string, DeconReportRow>;
  deconReportContent: DeconReportRow | null;
  deconReportContentKey: string | null;
  deconReportContentLoading: boolean;
  deconEventsSubscribed: boolean;
  deconPageVisible: boolean;
  loadDeconJobs: (force?: boolean) => Promise<void>;
  loadDeconJobDetail: (jobId: string, force?: boolean, view?: 'summary' | 'full') => Promise<void>;
  loadDeconSummary: (jobId: string) => Promise<void>;
  createDeconJob: (input: DeconCreateInput) => Promise<DeconCreateResult>;
  startDeconJob: (
    jobId: string,
    budget?: DeconBudgetInput,
    options?: {
      retrySkippedUnits?: Array<{ pass: string; unit: string }> | 'all';
      forceSkipUnit?: { pass: string; unit: string; note?: string };
    },
  ) => Promise<DeconStartResult>;
  retrySkippedDeconUnits: (
    jobId: string,
    units: Array<{ pass: string; unit: string }> | 'all',
  ) => Promise<DeconStartResult>;
  forceSkipDeconUnit: (
    jobId: string,
    unit: { pass: string; unit: string; note?: string },
  ) => Promise<DeconStartResult>;
  pauseDeconJob: (jobId: string) => Promise<DeconTransitionResult>;
  cancelDeconJob: (jobId: string) => Promise<DeconTransitionResult>;
  deleteDeconJob: (jobId: string) => Promise<DeconDeleteResult>;
  approveDeconReview: (
    jobId: string,
    checkpoint: DeconReviewCheckpoint,
  ) => Promise<
    DeconApproveReviewResult | { ok: false; error: 'operation-failed'; message: string }
  >;
  confirmRerunDecon: (jobId: string) => Promise<DeconConfirmRerunResult>;
  fetchDeconProducts: (jobId: string, filter?: DeconProductsFilter) => Promise<DeconProductRow[]>;
  loadDeconReportMetas: (jobId: string, force?: boolean) => Promise<void>;
  fetchDeconReport: (
    jobId: string,
    kind: DeconReportKind,
    unit: string,
    force?: boolean,
  ) => Promise<void>;
  clearDeconReportContent: () => void;
  exportDeconStyle: (jobId: string, projectId: string) => Promise<DeconExportStyleResult>;
  subscribeDeconEvents: () => void;
  handleDeconProgress: (event: DeconProgressEvent) => void;
  onDeconPageVisibility: (visible: boolean) => void;
};

type Deps = DeconSlice & {
  currentProject?: { path: string } | null;
  activePage: string;
  homeSection?: string;
  setActivePage?: (page: 'decon') => void;
  setHomeSection?: (section: 'decon') => void;
};

function errorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const CLEARED_JOB_VIEW = {
  deconDetail: null,
  deconDetailLoading: false,
  deconDetailError: null,
  deconReportMetas: [] as DeconReportMeta[],
  deconReportMetasLoadedFor: null,
  deconReportsLoading: false,
  deconReportContent: null,
  deconReportContentKey: null,
  deconReportContentLoading: false,
};
const clearView = (
  set: (partial: Partial<DeconSlice>) => void,
  deconSelectedJobId: string | null,
) => set({ deconSelectedJobId, ...CLEARED_JOB_VIEW });
function refreshAfterJobMutation(
  set: (partial: Partial<DeconSlice>) => void,
  get: () => DeconSlice,
): void {
  const id = get().deconSelectedJobId;
  const activeKey = get().deconReportContentKey;
  const activeReport = get().deconReportContent;
  set({ deconProducts: {}, deconProductsMeta: {}, deconReportCache: {} });
  void get().loadDeconJobs(true);
  if (id === null) return;
  void get().loadDeconJobDetail(id, true);
  void get().loadDeconReportMetas(id, true);
  if (
    activeKey &&
    activeReport?.jobId === id &&
    `${activeReport.kind}:${activeReport.unit}` === activeKey
  ) {
    void get()
      .fetchDeconReport(id, activeReport.kind, activeReport.unit, true)
      .catch(() => {});
  }
}

export const createDeconSlice: StateCreator<Deps, [], [], DeconSlice> = (set, get) => {
  const isDeconVisible = () => {
    const s = get() as Deps;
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
    onReset: () => {
      cancelBurst();
      resetLiveThrottle();
      set({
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
        ...CLEARED_JOB_VIEW,
      });
    },
  });

  const fireBurst = () => {
    burstTimer = null;
    if (!burstTerminal) return;
    burstTerminal = false;
    if (burstEpoch !== guard.epoch) return;
    if (!isDeconVisible()) return;
    refreshAfterJobMutation(set, get);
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

    setDeconWizardOpen: (open) => {
      set({ deconWizardOpen: open, deconMaterialIntent: null });
    },
    requestDeconMaterialPrefill: (intent) => {
      set({ deconWizardOpen: true, deconMaterialIntent: intent });
    },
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
        clearView(set, null);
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
      set({ deconSelectedJobId: jobId, ...CLEARED_JOB_VIEW });
      void get().loadDeconJobDetail(jobId, false);
      void get().loadDeconReportMetas(jobId, false);
    },

    openDeconJob: (jobId) => {
      const s = get() as Deps;
      if (s.currentProject || !s.setHomeSection) s.setActivePage?.('decon');
      else s.setHomeSection('decon');
      get().selectDeconJob(jobId);
    },

    setDeconOutputTab: (tab) => {
      set({ deconOutputTab: tab });
    },
    loadDeconJobs: async (force = false) => {
      if (!force && (get().deconJobsLoaded || get().deconJobsLoading)) return;
      const req = guard.begin('jobs');
      set({ deconJobsLoading: true, deconJobsError: null });
      try {
        const rows = await listDeconJobs({});
        if (!req.isCurrent()) return;
        set({ deconJobs: rows, deconJobsLoading: false, deconJobsLoaded: true });
      } catch (err) {
        if (!req.isCurrent()) return;
        set({ deconJobsLoading: false, deconJobsError: errorReason(err) });
      }
    },

    loadDeconJobDetail: async (jobId, force = false, view) => {
      const s = get();
      const sameView = view === undefined || s.deconDetail?.view === view;
      if (!force && s.deconDetail?.job.jobId === jobId && sameView) return;
      if (s.deconSelectedJobId !== null && s.deconSelectedJobId !== jobId) return;
      const idle = s.deconSelectedJobId === null;
      const req = guard.begin('detail');
      set({ deconDetailLoading: true, deconDetailError: null });
      const active = () => {
        const cur = get().deconSelectedJobId;
        return req.isCurrent() && (cur === jobId || (idle && cur === null));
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
        if (active())
          set({ deconDetail: null, deconDetailLoading: false, deconDetailError: errorReason(err) });
      }
    },

    loadDeconSummary: async (jobId) => {
      const s = get();
      if (s.deconSelectedJobId !== null && s.deconSelectedJobId !== jobId) return;
      const req = guard.begin('summary');
      try {
        const next = await getDeconApi(jobId, 'summary');
        if (!req.isCurrent() || next === null || get().deconSelectedJobId !== jobId) return;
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
        set({ deconSelectedJobId: result.job.jobId, ...CLEARED_JOB_VIEW });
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
      if (result.ok && originEpoch === guard.epoch) refreshAfterJobMutation(set, get);
      return result;
    },

    retrySkippedDeconUnits: (jobId, units) =>
      get().startDeconJob(jobId, undefined, { retrySkippedUnits: units }),
    forceSkipDeconUnit: (jobId, unit) =>
      get().startDeconJob(jobId, undefined, { forceSkipUnit: unit }),
    pauseDeconJob: async (jobId) => {
      const originEpoch = guard.epoch;
      const result = await pauseDeconApi(jobId);
      if (result.ok && originEpoch === guard.epoch) refreshAfterJobMutation(set, get);
      return result;
    },

    cancelDeconJob: async (jobId) => {
      const originEpoch = guard.epoch;
      const result = await cancelDeconApi(jobId);
      if (result.ok && originEpoch === guard.epoch) refreshAfterJobMutation(set, get);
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
        return { ok: false, error: 'operation-failed', message: errorReason(err) };
      }
      if (approve.ok && originEpoch === guard.epoch) {
        const nextProgress = { ...get().deconProgress };
        delete nextProgress[jobId];
        set({ deconProgress: nextProgress });
        refreshAfterJobMutation(set, get);
      }
      return approve;
    },

    confirmRerunDecon: async (jobId) => {
      const originEpoch = guard.epoch;
      const result = await confirmRerunDeconApi({ jobId });
      if (result.ok && originEpoch === guard.epoch) refreshAfterJobMutation(set, get);
      return result;
    },

    fetchDeconProducts: async (jobId, filter) => {
      const key = `${jobId}:${filter?.pass ?? filter?.passStem ?? '*'}`;
      const overall = guard.begin('products');
      const keyed = guard.begin(`products:${key}`);
      set({ deconProductsLoading: true });
      try {
        const result = await fetchDeconProductsApi({
          jobId,
          ...(filter?.pass !== undefined ? { pass: filter.pass } : {}),
          ...(filter?.passStem !== undefined ? { passStem: filter.passStem } : {}),
          ...(filter?.limit !== undefined ? { limit: filter.limit } : {}),
          ...(filter?.offset !== undefined ? { offset: filter.offset } : {}),
          ...(filter?.metaOnly !== undefined ? { metaOnly: filter.metaOnly } : {}),
        });
        if (!overall.isSameScope()) return result.products;
        const isLatestForKey = keyed.isCurrent();
        const isLatestOverall = overall.isCurrent();
        if (isLatestForKey || isLatestOverall) {
          const prevRows = (filter?.offset ?? 0) > 0 ? (get().deconProducts[key] ?? []) : [];
          set({
            ...(isLatestOverall ? { deconProductsLoading: false } : {}),
            ...(isLatestForKey
              ? {
                  deconProducts: {
                    ...get().deconProducts,
                    [key]:
                      prevRows.length > 0 ? [...prevRows, ...result.products] : result.products,
                  },
                  deconProductsMeta: {
                    ...get().deconProductsMeta,
                    [key]: { totalCount: result.totalCount, hasMore: result.hasMore },
                  },
                }
              : {}),
          });
        }
        return result.products;
      } catch (err) {
        if (overall.isCurrent()) set({ deconProductsLoading: false });
        throw err;
      }
    },

    loadDeconReportMetas: async (jobId, force = false) => {
      const s = get();
      if (!force && s.deconReportMetasLoadedFor === jobId) return;
      if (s.deconSelectedJobId !== null && s.deconSelectedJobId !== jobId) return;
      const selectedAtStart = s.deconSelectedJobId;
      const req = guard.begin('metas');
      set({ deconReportsLoading: true });
      try {
        const result = await fetchDeconReportsApi({ jobId });
        const currentSelected = get().deconSelectedJobId;
        if (!req.isCurrent()) return;
        if (currentSelected !== jobId && !(selectedAtStart === null && currentSelected === null))
          return;
        set({
          deconReportMetas: result.list,
          deconReportMetasLoadedFor: jobId,
          deconReportsLoading: false,
        });
      } catch {
        const currentSelected = get().deconSelectedJobId;
        if (!req.isCurrent()) return;
        if (currentSelected !== jobId && !(selectedAtStart === null && currentSelected === null))
          return;
        set({ deconReportsLoading: false });
      }
    },

    fetchDeconReport: async (jobId, kind, unit, force = false) => {
      const key = `${kind}:${unit}`;
      const cacheKey = `${jobId}:${key}`;
      const selectedAtStart = get().deconSelectedJobId;
      const isActiveTarget = () => {
        const cur = get().deconSelectedJobId;
        return cur === jobId || (selectedAtStart === null && cur === null);
      };

      const existingCache = get().deconReportCache ?? {};
      const cached = existingCache[cacheKey];
      if (!force && cached !== undefined) {
        if (isActiveTarget()) {
          set({
            deconReportContent: cached,
            deconReportContentKey: key,
            deconReportContentLoading: false,
          });
        }
        return;
      }

      const keyed = guard.begin(`report:${cacheKey}`);
      if (isActiveTarget()) {
        set({ deconReportContentLoading: true, deconReportContentKey: key });
      }
      try {
        const result = await fetchDeconReportsApi({ jobId, kind, unit });
        if (!keyed.isSameScope()) return;
        const isLatestForKey = keyed.isCurrent();
        const prevCache = get().deconReportCache ?? {};
        const nextCache =
          isLatestForKey && result.report !== null
            ? { ...prevCache, [cacheKey]: result.report }
            : prevCache;
        if (!isActiveTarget() || get().deconReportContentKey !== key || !isLatestForKey) {
          if (isLatestForKey && result.report !== null) {
            set({ deconReportCache: nextCache });
          }
          return;
        }
        set({
          deconReportCache: nextCache,
          deconReportContent: result.report,
          deconReportContentLoading: false,
        });
      } catch (err) {
        if (keyed.isCurrent() && isActiveTarget() && get().deconReportContentKey === key) {
          set({ deconReportContent: null, deconReportContentLoading: false });
        }
        throw err;
      }
    },

    clearDeconReportContent: () =>
      set({
        deconReportContent: null,
        deconReportContentKey: null,
        deconReportContentLoading: false,
      }),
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
        if (!pageVisible) return;
        set({ deconProgress: { ...get().deconProgress, [event.jobId]: event } });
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
};
