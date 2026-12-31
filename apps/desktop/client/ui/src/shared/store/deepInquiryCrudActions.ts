import type { DeepInquiryDetailResult, DeepInquiryWorkspaceMode } from '@closure/shared-contracts';
import {
  deepInquiryApi,
  hasDeepInquiryBridge,
  hasWave18DeepInquiryBridge,
} from '../api/deepInquiryApi';
import { isShowcaseSandboxProjectLike } from './deepInquiryRunActions';
import { upsertOpenTabId, writePersistedOpenTabs } from './deepInquiryMultiOpenHelpers';
import { dropRecordKey, patchRunSummaryInState } from './deepInquiryStateHelpers';
import { useAppStore } from './appStore';
import { sisterStreamKey, type DeepInquiryStoreState } from './deepInquiryTypes';
import type { DeepInquirySetFn } from './deepInquiryPanoramaActions';

export interface CrudActionDeps {
  get: () => DeepInquiryStoreState;
  set: DeepInquirySetFn;
  resolveProjectPath: (explicit?: string) => string | null;
  getProjectEpoch: () => number;
  isCurrentProjectScope: (originEpoch: number, projectPath: string) => boolean;
  setRunError: (runId: string | null, errMsg: string) => void;
  applyRunDetailPatch: (
    state: DeepInquiryStoreState,
    runId: string,
    detail: DeepInquiryDetailResult,
    clearError: boolean,
  ) => Partial<DeepInquiryStoreState>;
  refreshRunGapTree: (runId: string) => void;
  syncCount: () => void;
}

export function createDeepInquiryCrudActions(
  deps: CrudActionDeps,
): Pick<
  DeepInquiryStoreState,
  | 'diCreateRun'
  | 'diControlRun'
  | 'diSendSteer'
  | 'diMarkRunSeen'
  | 'diSubmitDecision'
  | 'diConsultCard'
  | 'diPromoteConsultation'
  | 'diStageApplyPlan'
> {
  const {
    get,
    set,
    resolveProjectPath,
    getProjectEpoch,
    isCurrentProjectScope,
    setRunError,
    applyRunDetailPatch,
    refreshRunGapTree,
    syncCount,
  } = deps;

  return {
    diCreateRun: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      const effectiveWorkspaceMode: DeepInquiryWorkspaceMode =
        isShowcaseSandboxProjectLike(
          useAppStore.getState().currentProject as {
            path: string;
            projectId?: string;
            isSandboxShowcase?: boolean;
          } | null,
        ) || input.scenarioId === 'world-sandbox'
          ? 'readonly_research'
          : (input.workspaceMode ?? 'branch_workspace');
      try {
        const res = await deepInquiryApi.createRun({
          ...input,
          projectPath,
          workspaceMode: effectiveWorkspaceMode,
        });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok && res.run) {
          const created = res.run;
          set((state) => {
            const nextOpenRunIds = upsertOpenTabId(state.diOpenRunIds, created.runId);
            writePersistedOpenTabs(projectPath, {
              runIds: nextOpenRunIds,
              readingIds: state.diOpenReadingIds,
            });
            return {
              diOpenRunIds: nextOpenRunIds,
              diRuns: [created, ...state.diRuns.filter((r) => r.runId !== created.runId)],
            };
          });
          syncCount();
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        set({ diRunsError: err instanceof Error ? err.message : String(err) });
        return null;
      }
    },

    diControlRun: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      const retryKey =
        input.action === 'retry-card' ? sisterStreamKey(input.runId, input.cardId ?? '*') : null;
      if (retryKey) {
        const busy = get().diRetryingCardKeys;
        if (busy[retryKey] || busy[sisterStreamKey(input.runId, '*')]) return null;
        set((s) => ({ diRetryingCardKeys: { ...s.diRetryingCardKeys, [retryKey]: true } }));
      }
      try {
        const res = await deepInquiryApi.controlRun({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok && res.run) {
          set((state) => patchRunSummaryInState(state, res.run!));
          syncCount();
        }
        if (res.ok && retryKey && get().diCurrentRunId === input.runId) {
          void get().diRefreshCurrentRun();
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        const msg = err instanceof Error ? err.message : String(err);
        if (retryKey) return { ok: false, error: msg };
        setRunError(input.runId, msg);
        return null;
      } finally {
        if (retryKey && originEpoch === getProjectEpoch()) {
          set((s) => ({ diRetryingCardKeys: dropRecordKey(s.diRetryingCardKeys, retryKey) }));
        }
      }
    },

    diSendSteer: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        const res = await deepInquiryApi.sendSteerMessage({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok && res.receipt) {
          const receipt = res.receipt;
          set((state) => {
            const target =
              state.diDetailByRunId[input.runId] ??
              (state.diCurrentRunId === input.runId ? state.diCurrentDetail : null);
            if (!target) return {};
            const existing = target.steerReceipts;
            const nextReceipts = existing.some((r) => r.steerId === receipt.steerId)
              ? existing.map((r) => (r.steerId === receipt.steerId ? receipt : r))
              : [...existing, receipt];
            const nextDetail = { ...target, steerReceipts: nextReceipts };
            return {
              diDetailByRunId: { ...state.diDetailByRunId, [input.runId]: nextDetail },
              ...(state.diCurrentRunId === input.runId ? { diCurrentDetail: nextDetail } : {}),
            };
          });
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diMarkRunSeen: async (runId) => {
      const projectPath = resolveProjectPath();
      if (!projectPath || !hasDeepInquiryBridge()) return false;
      const originEpoch = getProjectEpoch();
      try {
        const res = await deepInquiryApi.markSeen({ projectPath, runId });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return Boolean(res.ok);
        if (res.ok) {
          set((state) => {
            const run = state.diRuns.find((r) => r.runId === runId);
            return run ? patchRunSummaryInState(state, { ...run, unreadResults: 0 }) : {};
          });
        }
        return Boolean(res.ok);
      } catch {
        return false;
      }
    },

    diSubmitDecision: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        const res = await deepInquiryApi.submitDecision({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok) {
          if (res.detail?.ok) {
            const nextDetail = res.detail;
            set((state) => applyRunDetailPatch(state, input.runId, nextDetail, true));
          }
          if (hasWave18DeepInquiryBridge()) refreshRunGapTree(input.runId);
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    diConsultCard: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        const res = await deepInquiryApi.consultCard({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok && res.consultation) {
          const consultation = res.consultation;
          set((state) => {
            const target =
              state.diDetailByRunId[input.runId] ??
              (state.diCurrentRunId === input.runId ? state.diCurrentDetail : null);
            if (!target) return {};
            const nextDetail = {
              ...target,
              consultations: [...target.consultations, consultation],
            };
            return {
              diDetailByRunId: { ...state.diDetailByRunId, [input.runId]: nextDetail },
              ...(state.diCurrentRunId === input.runId ? { diCurrentDetail: nextDetail } : {}),
            };
          });
        }
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diPromoteConsultation: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        const detail = await deepInquiryApi.promoteConsultation({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return detail;
        if (detail.ok) set((state) => applyRunDetailPatch(state, input.runId, detail, false));
        return detail;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diStageApplyPlan: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        return await deepInquiryApi.stageApplyPlan({ ...input, projectPath });
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },
  };
}
