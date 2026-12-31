import type { DeepInquiryDetailResult } from '@closure/shared-contracts';
import { deepInquiryApi, hasDeepInquiryBridge } from '../api/deepInquiryApi';
import {
  removeOpenTabId,
  upsertOpenTabId,
  writePersistedOpenTabs,
} from './deepInquiryMultiOpenHelpers';
import { syncCachedDetailsWithRunList } from './deepInquiryStateHelpers';
import type { DeepInquiryStoreState } from './deepInquiryTypes';
import type { DeepInquirySetFn } from './deepInquiryPanoramaActions';

export interface LifecycleActionDeps {
  get: () => DeepInquiryStoreState;
  set: DeepInquirySetFn;
  resolveProjectPath: (explicit?: string) => string | null;
  getProjectEpoch: () => number;
  isCurrentProjectScope: (originEpoch: number, projectPath: string) => boolean;
  nextRunsReqSeq: () => number;
  getRunsReqSeq: () => number;
  nextRunDetailReqSeq: () => number;
  getRunDetailReqSeq: () => number;
  bumpGapTreeReqSeq: () => void;
  commitLoadedRunDetail: (
    projectPath: string,
    runId: string,
    detail: DeepInquiryDetailResult,
    syncCardBoard: boolean,
  ) => void;
  syncCount: () => void;
}

export function createDeepInquiryLifecycleActions(
  deps: LifecycleActionDeps,
): Pick<
  DeepInquiryStoreState,
  'diLoadRuns' | 'diOpenRun' | 'diCloseRun' | 'diCloseRunTab' | 'diRefreshCurrentRun'
> {
  const {
    get,
    set,
    resolveProjectPath,
    getProjectEpoch,
    isCurrentProjectScope,
    nextRunsReqSeq,
    getRunsReqSeq,
    nextRunDetailReqSeq,
    getRunDetailReqSeq,
    bumpGapTreeReqSeq,
    commitLoadedRunDetail,
    syncCount,
  } = deps;

  return {
    diLoadRuns: async () => {
      const seq = nextRunsReqSeq();
      const originEpoch = getProjectEpoch();
      const projectPath = resolveProjectPath();
      if (!projectPath || !hasDeepInquiryBridge()) {
        set({ diRuns: [], diShadowSlotUsage: null, diRunsLoading: false, diRunsError: null });
        syncCount();
        return;
      }
      set({ diRunsLoading: true, diRunsError: null });
      try {
        const res = await deepInquiryApi.listRuns({ projectPath });
        if (seq !== getRunsReqSeq() || !isCurrentProjectScope(originEpoch, projectPath)) return;
        const freshRuns = Array.isArray(res?.runs) ? res.runs : [];
        set((state) => ({
          diRuns: freshRuns,
          diShadowSlotUsage: res?.shadowSlotUsage ?? null,
          ...syncCachedDetailsWithRunList(state, freshRuns),
          diRunsLoading: false,
          diRunsError: null,
        }));
        syncCount();
      } catch (err) {
        if (seq !== getRunsReqSeq() || !isCurrentProjectScope(originEpoch, projectPath)) return;
        set({
          diRunsLoading: false,
          diRunsError: err instanceof Error ? err.message : String(err),
        });
      }
    },

    diOpenRun: async (runId) => {
      const seq = nextRunDetailReqSeq();
      const originEpoch = getProjectEpoch();
      const projectPath = resolveProjectPath();
      bumpGapTreeReqSeq();
      set((state) => {
        const cachedDetail = state.diDetailByRunId[runId] ?? null;
        const nextOpenRunIds = upsertOpenTabId(state.diOpenRunIds, runId);
        writePersistedOpenTabs(projectPath, {
          runIds: nextOpenRunIds,
          readingIds: state.diOpenReadingIds,
        });
        return {
          diWorkbenchMode: 'inquiry' as const,
          diCurrentRunId: runId,
          diOpenRunIds: nextOpenRunIds,
          diCurrentDetail: cachedDetail,
          diDetailLoading: true,
          diDetailError: state.diDetailErrorByRunId[runId] ?? null,
          diLivingGapTree:
            state.diLivingGapTreeByRunId[runId] ?? cachedDetail?.livingGapTree ?? null,
          diCoverageAudit:
            state.diCoverageAuditByRunId[runId] ?? cachedDetail?.coverageAudit ?? null,
        };
      });
      if (!projectPath || !hasDeepInquiryBridge()) {
        set({ diDetailLoading: false });
        return;
      }
      try {
        const detail = await deepInquiryApi.getRunDetail({
          projectPath,
          runId,
          includeApplyPlanCandidates: true,
        });
        if (
          seq !== getRunDetailReqSeq() ||
          !isCurrentProjectScope(originEpoch, projectPath) ||
          get().diCurrentRunId !== runId
        )
          return;
        if (!detail.ok) {
          const errMsg = detail.error ?? 'Failed to load run detail';
          set((state) => ({
            diDetailLoading: false,
            diDetailError: errMsg,
            diDetailErrorByRunId: { ...state.diDetailErrorByRunId, [runId]: errMsg },
          }));
          return;
        }
        commitLoadedRunDetail(projectPath, runId, detail, false);
        syncCount();
      } catch (err) {
        if (
          seq !== getRunDetailReqSeq() ||
          !isCurrentProjectScope(originEpoch, projectPath) ||
          get().diCurrentRunId !== runId
        )
          return;
        const errMsg = err instanceof Error ? err.message : String(err);
        set((state) => ({
          diDetailLoading: false,
          diDetailError: errMsg,
          diDetailErrorByRunId: { ...state.diDetailErrorByRunId, [runId]: errMsg },
        }));
      }
    },

    diCloseRun: () => {
      nextRunDetailReqSeq();
      bumpGapTreeReqSeq();
      set({
        diCurrentRunId: null,
        diCurrentDetail: null,
        diDetailError: null,
        diDetailLoading: false,
        diLivingGapTree: null,
        diLivingGapTreeLoading: false,
        diCoverageAudit: null,
      });
    },

    diCloseRunTab: (runId) => {
      const projectPath = resolveProjectPath();
      let nextRunToOpen: string | null = null;
      let nextReadingToOpen: string | null = null;
      set((state) => {
        const idx = state.diOpenRunIds.indexOf(runId);
        const nextOpenRunIds = removeOpenTabId(state.diOpenRunIds, runId);
        writePersistedOpenTabs(projectPath, {
          runIds: nextOpenRunIds,
          readingIds: state.diOpenReadingIds,
        });
        if (state.diCurrentRunId !== runId) return { diOpenRunIds: nextOpenRunIds };
        nextRunDetailReqSeq();
        bumpGapTreeReqSeq();
        if (nextOpenRunIds.length > 0) {
          nextRunToOpen =
            nextOpenRunIds[Math.min(Math.max(0, idx), nextOpenRunIds.length - 1)] ?? null;
        } else if (state.diOpenReadingIds.length > 0) {
          nextReadingToOpen = state.diOpenReadingIds[state.diOpenReadingIds.length - 1] ?? null;
        }
        return {
          diOpenRunIds: nextOpenRunIds,
          diCurrentRunId: nextRunToOpen,
          diCurrentDetail: nextRunToOpen ? (state.diDetailByRunId[nextRunToOpen] ?? null) : null,
          diDetailError: nextRunToOpen ? (state.diDetailErrorByRunId[nextRunToOpen] ?? null) : null,
          diLivingGapTree: nextRunToOpen
            ? (state.diLivingGapTreeByRunId[nextRunToOpen] ?? null)
            : null,
          diCoverageAudit: nextRunToOpen
            ? (state.diCoverageAuditByRunId[nextRunToOpen] ?? null)
            : null,
          diDetailLoading: false,
          diLivingGapTreeLoading: false,
        };
      });
      if (nextRunToOpen) void get().diOpenRun(nextRunToOpen);
      else if (nextReadingToOpen) void get().diOpenReadingSession(nextReadingToOpen);
    },

    diRefreshCurrentRun: async () => {
      const { diCurrentRunId } = get();
      const projectPath = resolveProjectPath();
      if (!projectPath || !diCurrentRunId || !hasDeepInquiryBridge()) return;
      const seq = nextRunDetailReqSeq();
      const originEpoch = getProjectEpoch();
      try {
        const detail = await deepInquiryApi.getRunDetail({
          projectPath,
          runId: diCurrentRunId,
          includeApplyPlanCandidates: true,
        });
        if (
          seq !== getRunDetailReqSeq() ||
          !isCurrentProjectScope(originEpoch, projectPath) ||
          get().diCurrentRunId !== diCurrentRunId
        )
          return;
        if (detail.ok) {
          commitLoadedRunDetail(projectPath, diCurrentRunId, detail, true);
          syncCount();
        } else if (get().diDetailLoading) set({ diDetailLoading: false });
      } catch {
        if (
          seq === getRunDetailReqSeq() &&
          isCurrentProjectScope(originEpoch, projectPath) &&
          get().diCurrentRunId === diCurrentRunId &&
          get().diDetailLoading
        ) {
          set({ diDetailLoading: false });
        }
      }
    },
  };
}
