import type {
  DeconApproveReviewResult,
  DeconBudgetInput,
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
  DeconTransitionResult,
} from '@closure/shared-contracts';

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

export type DeconState = {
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

export const DECON_CLEARED_JOB_VIEW = {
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

export function deconErrorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function refreshDeconAfterJobMutation(
  set: (partial: Partial<DeconState>) => void,
  get: () => DeconState,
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
