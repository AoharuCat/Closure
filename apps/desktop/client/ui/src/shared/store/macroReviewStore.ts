import { create } from 'zustand';
import type {
  MacroHighlightCandidate,
  MacroReviewReport,
  MacroReviewScopeLevel,
} from '@closure/shared-contracts';
import {
  cancelMacroReview,
  hasMacroReviewBridge,
  listMacroReviews,
  readMacroReviewTelemetry,
  runMacroReviewLayer2,
  runMacroReviewPulse,
  updateMacroReviewDecisions,
  type MacroReviewBackfillProgressDto,
  type MacroReviewListItemDto,
  type ReadMacroReviewTelemetryIpcResult,
  type RunMacroReviewLayer2IpcInput,
  type RunMacroReviewPulseIpcInput,
  type RunMacroReviewPulseIpcResult,
  type UpdateMacroReviewDecisionsIpcResult,
} from '../api/cocreationKernel';
import { sameProjectPath } from './projectRunBusy';
import { registerDomainStoreReset } from './resetRegistry';

export type MacroReviewScopeFilter = 'all' | MacroReviewScopeLevel;

export interface MacroReviewDecisionsPatch {
  readonly reviewId: string;
  readonly authorHighlights?: readonly string[];
  readonly approvedMandates?: readonly string[];
  readonly mandateStates?: Readonly<
    Record<string, 'pending_author_approval' | 'approved' | 'rejected'>
  >;
  readonly conflictResolutions?: Readonly<
    Record<string, 'follow_layer1' | 'follow_layer2' | 'deferred'>
  >;
  readonly promoteHighlightsToExemplars?: readonly MacroHighlightCandidate[];
  readonly retainHighlightsToHindsight?: readonly MacroHighlightCandidate[];
}

export interface MacroReviewState {
  projectPath: string | null;
  items: MacroReviewListItemDto[];
  unreadCount: number;
  backfillProgress: MacroReviewBackfillProgressDto;
  selectedReviewId: string | null;
  scopeFilter: MacroReviewScopeFilter;
  pulsePreview: RunMacroReviewPulseIpcResult | null;
  activeLayer2ReviewId: string | null;
  loadingList: boolean;
  runningPulse: boolean;
  runningLayer2: boolean;
  savingDecisions: boolean;
  cancelling: boolean;
  telemetry: ReadMacroReviewTelemetryIpcResult | null;
  loadingTelemetry: boolean;
  error: string | null;
  loadList: (projectPath: string, projectId?: string) => Promise<void>;
  selectReview: (reviewId: string | null) => void;
  setScopeFilter: (filter: MacroReviewScopeFilter) => void;
  runPulse: (input: RunMacroReviewPulseIpcInput) => Promise<RunMacroReviewPulseIpcResult | null>;
  runLayer2: (input: RunMacroReviewLayer2IpcInput) => Promise<MacroReviewReport | null>;
  cancelActive: (projectPath: string, projectId?: string) => Promise<boolean>;
  updateDecisions: (
    projectPath: string,
    projectId: string | undefined,
    patch: MacroReviewDecisionsPatch,
  ) => Promise<UpdateMacroReviewDecisionsIpcResult | null>;
  loadTelemetry: (
    projectPath: string,
    reviewId?: string,
  ) => Promise<ReadMacroReviewTelemetryIpcResult | null>;
  clearError: () => void;
  reset: () => void;
}

const INITIAL_DATA = {
  projectPath: null as string | null,
  items: [] as MacroReviewListItemDto[],
  unreadCount: 0,
  backfillProgress: { done: 0, total: 0 } as MacroReviewBackfillProgressDto,
  selectedReviewId: null as string | null,
  scopeFilter: 'all' as MacroReviewScopeFilter,
  pulsePreview: null as RunMacroReviewPulseIpcResult | null,
  activeLayer2ReviewId: null as string | null,
  loadingList: false,
  runningPulse: false,
  runningLayer2: false,
  savingDecisions: false,
  cancelling: false,
  telemetry: null as ReadMacroReviewTelemetryIpcResult | null,
  loadingTelemetry: false,
  error: null as string | null,
};

let fetchEpoch = 0;
const msgOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export const useMacroReviewStore = create<MacroReviewState>()((set, get) => ({
  ...INITIAL_DATA,

  loadList: async (projectPath, projectId) => {
    if (!projectPath || !hasMacroReviewBridge()) return;
    const seq = ++fetchEpoch;
    const switched = !sameProjectPath(get().projectPath, projectPath);
    set(
      switched
        ? { ...INITIAL_DATA, projectPath, loadingList: true }
        : { loadingList: true, error: null },
    );
    try {
      const res = await listMacroReviews({ projectPath, projectId });
      if (seq !== fetchEpoch || !sameProjectPath(get().projectPath, projectPath)) return;
      const cur = get().selectedReviewId;
      const nextSelected =
        cur && res.items.some((it) => it.reviewId === cur) ? cur : (res.items[0]?.reviewId ?? null);
      set({
        items: res.items,
        unreadCount: res.unreadCount,
        backfillProgress: res.backfillProgress,
        selectedReviewId: nextSelected,
        loadingList: false,
      });
    } catch (err) {
      if (seq !== fetchEpoch || !sameProjectPath(get().projectPath, projectPath)) return;
      set({ loadingList: false, error: msgOf(err) });
    }
  },

  selectReview: (selectedReviewId) => set({ selectedReviewId }),
  setScopeFilter: (scopeFilter) => set({ scopeFilter }),

  runPulse: async (input) => {
    if (!input.projectPath || !hasMacroReviewBridge()) return null;
    const seq = fetchEpoch;
    set({ projectPath: input.projectPath, runningPulse: true, error: null });
    try {
      const res = await runMacroReviewPulse(input);
      if (seq !== fetchEpoch || !sameProjectPath(get().projectPath, input.projectPath)) return null;
      set({
        pulsePreview: res,
        backfillProgress: res.backfillProgress,
        selectedReviewId: res.report.reviewId,
        runningPulse: false,
      });
      if (res.persisted) void get().loadList(input.projectPath, input.projectId);
      return res;
    } catch (err) {
      if (seq !== fetchEpoch || !sameProjectPath(get().projectPath, input.projectPath)) return null;
      set({ runningPulse: false, error: msgOf(err) });
      return null;
    }
  },

  runLayer2: async (input) => {
    if (!input.projectPath || !hasMacroReviewBridge()) return null;
    const seq = fetchEpoch;
    const activeLayer2ReviewId = get().pulsePreview?.report.reviewId ?? get().selectedReviewId;
    set({ projectPath: input.projectPath, runningLayer2: true, activeLayer2ReviewId, error: null });
    try {
      const res = await runMacroReviewLayer2(input);
      if (seq !== fetchEpoch || !sameProjectPath(get().projectPath, input.projectPath)) return null;
      set({
        runningLayer2: false,
        cancelling: false,
        activeLayer2ReviewId: null,
        selectedReviewId: res.report.reviewId,
        pulsePreview: null,
      });
      await get().loadList(input.projectPath, input.projectId);
      return res.report;
    } catch (err) {
      if (seq !== fetchEpoch || !sameProjectPath(get().projectPath, input.projectPath)) return null;
      set({
        runningLayer2: false,
        cancelling: false,
        activeLayer2ReviewId: null,
        error: msgOf(err),
      });
      return null;
    }
  },

  cancelActive: async (projectPath, projectId) => {
    const reviewId = get().activeLayer2ReviewId ?? get().selectedReviewId;
    if (!projectPath || !reviewId || !hasMacroReviewBridge()) return false;
    set({ cancelling: true, error: null });
    try {
      const res = await cancelMacroReview({ projectPath, projectId, reviewId });
      set({ cancelling: false, runningLayer2: false, activeLayer2ReviewId: null });
      await get().loadList(projectPath, projectId);
      return res.cancelled;
    } catch (err) {
      set({ cancelling: false, error: msgOf(err) });
      return false;
    }
  },

  updateDecisions: async (projectPath, projectId, patch) => {
    if (!projectPath || !hasMacroReviewBridge()) return null;
    const seq = fetchEpoch;
    set({ savingDecisions: true, error: null });
    try {
      const res = await updateMacroReviewDecisions({ projectPath, projectId, ...patch });
      if (seq !== fetchEpoch || !sameProjectPath(get().projectPath, projectPath)) return null;
      if (res) {
        set((s) => ({
          items: s.items.map((it) => (it.reviewId === res.item.reviewId ? res.item : it)),
          savingDecisions: false,
        }));
      } else {
        set({ savingDecisions: false });
      }
      return res;
    } catch (err) {
      if (seq !== fetchEpoch || !sameProjectPath(get().projectPath, projectPath)) return null;
      set({ savingDecisions: false, error: msgOf(err) });
      return null;
    }
  },

  loadTelemetry: async (projectPath, reviewId) => {
    if (!projectPath || !hasMacroReviewBridge()) return null;
    const seq = fetchEpoch;
    set({ loadingTelemetry: true, error: null });
    try {
      const res = await readMacroReviewTelemetry({ projectPath, reviewId, limit: 24 });
      if (seq !== fetchEpoch || !sameProjectPath(get().projectPath, projectPath)) return null;
      set({ telemetry: res, loadingTelemetry: false });
      return res;
    } catch (err) {
      if (seq !== fetchEpoch || !sameProjectPath(get().projectPath, projectPath)) return null;
      set({ loadingTelemetry: false, error: msgOf(err) });
      return null;
    }
  },

  clearError: () => set({ error: null }),
  reset: () => {
    fetchEpoch += 1;
    set({ ...INITIAL_DATA });
  },
}));

registerDomainStoreReset('macro-review', () => {
  useMacroReviewStore.getState().reset();
});
