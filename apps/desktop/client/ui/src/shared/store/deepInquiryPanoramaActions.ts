import type { DeepInquiryDetailResult, DeepInquiryStreamEvent } from '@closure/shared-contracts';
import {
  deepInquiryApi,
  hasDeepInquiryBridge,
  hasWave18DeepInquiryBridge,
} from '../api/deepInquiryApi';
import { writePersistedProposalState, type ProposalUiState } from './deepInquiryMultiOpenHelpers';
import {
  deriveAwaitingBranchFocus,
  dropRecordKey,
  patchRunSummaryInState,
} from './deepInquiryStateHelpers';
import type { DeepInquiryAwaitingBranchFocus, DeepInquiryStoreState } from './deepInquiryTypes';

export type DeepInquirySetFn = (
  partial:
    | Partial<DeepInquiryStoreState>
    | ((state: DeepInquiryStoreState) => Partial<DeepInquiryStoreState>),
) => void;

export interface PanoramaActionDeps {
  get: () => DeepInquiryStoreState;
  set: DeepInquirySetFn;
  resolveProjectPath: (explicit?: string) => string | null;
  getProjectEpoch: () => number;
  isCurrentProjectScope: (originEpoch: number, projectPath: string) => boolean;
  nextGapTreeReqSeq: () => number;
  getGapTreeReqSeq: () => number;
  setRunError: (runId: string | null, errMsg: string) => void;
  applyRunDetailPatch: (
    state: DeepInquiryStoreState,
    runId: string,
    detail: DeepInquiryDetailResult,
    clearError: boolean,
  ) => Partial<DeepInquiryStoreState>;
  applyFocusUpdate: (
    state: DeepInquiryStoreState,
    runId: string,
    nextFocus: DeepInquiryAwaitingBranchFocus | null,
  ) => Pick<DeepInquiryStoreState, 'diAwaitingFocusByRunId' | 'diActiveAwaitingFocus'>;
  refreshRunGapTree: (runId: string) => void;
  setExpertProfilesReqSeq: () => number;
  getExpertProfilesReqSeq: () => number;
}

export function createDeepInquiryPanoramaActions(
  deps: PanoramaActionDeps,
): Pick<
  DeepInquiryStoreState,
  | 'diLoadLivingGapTree'
  | 'diUpdateLimits'
  | 'diPlanChange'
  | 'diSubmitBranchRuling'
  | 'diLoadExpertProfiles'
  | 'diDispatchCardBoard'
  | 'diUpsertCardBoardView'
  | 'diSetProposalState'
> {
  const {
    get,
    set,
    resolveProjectPath,
    getProjectEpoch,
    isCurrentProjectScope,
    nextGapTreeReqSeq,
    getGapTreeReqSeq,
    setRunError,
    applyRunDetailPatch,
    applyFocusUpdate,
    refreshRunGapTree,
    setExpertProfilesReqSeq,
    getExpertProfilesReqSeq,
  } = deps;

  return {
    diLoadLivingGapTree: async (explicitRunId, opts) => {
      const targetRunId = explicitRunId ?? get().diCurrentRunId;
      const projectPath = resolveProjectPath();
      if (!projectPath || !targetRunId || !hasDeepInquiryBridge()) return null;
      const focusOnly = opts?.focusOnly === true;
      const seq = focusOnly ? getGapTreeReqSeq() : nextGapTreeReqSeq();
      const originEpoch = getProjectEpoch();
      if (!focusOnly) set({ diLivingGapTreeLoading: true });
      try {
        const res = await deepInquiryApi.getLivingGapTree({
          projectPath,
          runId: targetRunId,
          includeCoverageAudit: opts?.includeCoverageAudit ?? true,
        });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        if (!focusOnly && (seq !== getGapTreeReqSeq() || get().diCurrentRunId !== targetRunId)) {
          return res.livingGapTree ?? null;
        }
        if (res.ok && res.livingGapTree) {
          const nextTree = res.livingGapTree;
          const nextFocus = deriveAwaitingBranchFocus(nextTree);
          set((state) => ({
            diLivingGapTreeByRunId: { ...state.diLivingGapTreeByRunId, [targetRunId]: nextTree },
            ...(res.coverageAudit
              ? {
                  diCoverageAuditByRunId: {
                    ...state.diCoverageAuditByRunId,
                    [targetRunId]: res.coverageAudit,
                  },
                }
              : {}),
            ...(focusOnly
              ? {}
              : {
                  diLivingGapTree: nextTree,
                  diLivingGapTreeLoading: false,
                  ...(res.coverageAudit ? { diCoverageAudit: res.coverageAudit } : {}),
                }),
            ...applyFocusUpdate(state, targetRunId, nextFocus),
          }));
          return nextTree;
        }
        if (!focusOnly) set({ diLivingGapTreeLoading: false });
        return null;
      } catch {
        if (
          !focusOnly &&
          seq === getGapTreeReqSeq() &&
          isCurrentProjectScope(originEpoch, projectPath)
        ) {
          set({ diLivingGapTreeLoading: false });
        }
        return null;
      }
    },

    diUpdateLimits: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        const res = await deepInquiryApi.updateLimits({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok) {
          if (res.run) {
            const updatedRun = res.run;
            set((state) => patchRunSummaryInState(state, updatedRun));
          }
          refreshRunGapTree(input.runId);
        } else if (res.error) setRunError(input.runId, res.error);
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diPlanChange: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        const res = await deepInquiryApi.planChange({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok) {
          set((state) => {
            const patch: Partial<DeepInquiryStoreState> = {};
            if (res.detail) {
              Object.assign(patch, applyRunDetailPatch(state, input.runId, res.detail, false));
            } else if (res.consultation) {
              const target =
                state.diDetailByRunId[input.runId] ??
                (state.diCurrentRunId === input.runId ? state.diCurrentDetail : null);
              if (target) {
                const nextDetail = {
                  ...target,
                  consultations: [...target.consultations, res.consultation],
                };
                patch.diDetailByRunId = { ...state.diDetailByRunId, [input.runId]: nextDetail };
                if (state.diCurrentRunId === input.runId) patch.diCurrentDetail = nextDetail;
              }
            }
            if (res.livingGapTree) {
              patch.diLivingGapTreeByRunId = {
                ...state.diLivingGapTreeByRunId,
                [input.runId]: res.livingGapTree,
              };
              if (state.diCurrentRunId === input.runId) patch.diLivingGapTree = res.livingGapTree;
              Object.assign(
                patch,
                applyFocusUpdate(state, input.runId, deriveAwaitingBranchFocus(res.livingGapTree)),
              );
            }
            return patch;
          });
          const isActive = get().diCurrentRunId === input.runId;
          if (!res.livingGapTree) refreshRunGapTree(input.runId);
          if (!res.detail && isActive) void get().diRefreshCurrentRun();
        } else if (res.error) setRunError(input.runId, res.error);
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diSubmitBranchRuling: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        const res = await deepInquiryApi.branchRuling({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return res;
        if (res.ok) {
          if (res.detail) {
            const nextDetail = res.detail;
            const nextTree = nextDetail.livingGapTree ?? null;
            const nextAudit = nextDetail.coverageAudit ?? null;
            set((state) => ({
              ...applyRunDetailPatch(state, input.runId, nextDetail, true),
              ...(nextTree
                ? {
                    diLivingGapTreeByRunId: {
                      ...state.diLivingGapTreeByRunId,
                      [input.runId]: nextTree,
                    },
                    ...(state.diCurrentRunId === input.runId ? { diLivingGapTree: nextTree } : {}),
                    ...applyFocusUpdate(state, input.runId, deriveAwaitingBranchFocus(nextTree)),
                  }
                : {}),
              ...(nextAudit
                ? {
                    diCoverageAuditByRunId: {
                      ...state.diCoverageAuditByRunId,
                      [input.runId]: nextAudit,
                    },
                    ...(state.diCurrentRunId === input.runId ? { diCoverageAudit: nextAudit } : {}),
                  }
                : {}),
            }));
          }
          if (hasWave18DeepInquiryBridge()) {
            void get().diLoadLivingGapTree(input.runId, {
              includeCoverageAudit: true,
              focusOnly: get().diCurrentRunId !== input.runId,
            });
          }
          void get().diLoadRuns();
        } else if (res.error) setRunError(input.runId, res.error);
        return res;
      } catch (err) {
        if (!isCurrentProjectScope(originEpoch, projectPath)) return null;
        setRunError(input.runId, err instanceof Error ? err.message : String(err));
        return null;
      }
    },

    diLoadExpertProfiles: async (input) => {
      const projectPath = resolveProjectPath(input?.projectPath);
      const seq = setExpertProfilesReqSeq();
      const originEpoch = getProjectEpoch();
      set({ diExpertProfilesLoading: true, diExpertProfilesError: null });
      try {
        const res = await deepInquiryApi.listExpertProfiles({
          ...(projectPath ? { projectPath } : {}),
          ...(input?.preset ? { preset: input.preset } : {}),
          includeBlocked: input?.includeBlocked ?? true,
        });
        if (
          seq !== getExpertProfilesReqSeq() ||
          (projectPath && !isCurrentProjectScope(originEpoch, projectPath))
        ) {
          return res;
        }
        if (res.ok) {
          set({
            diExpertProfiles: Array.isArray(res.profiles) ? res.profiles : [],
            diExpertProfilesLoading: false,
            diExpertProfilesError: null,
          });
        } else {
          set({ diExpertProfilesLoading: false, diExpertProfilesError: res.error ?? null });
        }
        return res;
      } catch (err) {
        if (seq === getExpertProfilesReqSeq()) {
          set({
            diExpertProfilesLoading: false,
            diExpertProfilesError: err instanceof Error ? err.message : String(err),
          });
        }
        return null;
      }
    },

    diDispatchCardBoard: async (input) => {
      const projectPath = resolveProjectPath(input.projectPath);
      if (!projectPath || !hasDeepInquiryBridge()) return null;
      const originEpoch = getProjectEpoch();
      try {
        const view = await deepInquiryApi.dispatchCardBoard({ ...input, projectPath });
        if (!isCurrentProjectScope(originEpoch, projectPath)) return view;
        if (view.ok && view.runId) {
          set((state) => ({
            diCardBoardsByRunId: { ...state.diCardBoardsByRunId, [view.runId]: view },
          }));
        }
        return view;
      } catch {
        return null;
      }
    },

    diUpsertCardBoardView: (board) => {
      if (!board?.runId) return;
      set((state) => ({
        diCardBoardsByRunId: { ...state.diCardBoardsByRunId, [board.runId]: board },
      }));
    },

    diSetProposalState: (proposalId, patch) => {
      let nextState: ProposalUiState | null = null;
      set((state) => {
        const prev = state.diProposalsById[proposalId] ?? { status: 'idle' };
        const merged: ProposalUiState = { ...prev, ...patch };
        if (merged.status === 'dismissed' || merged.status === 'started') {
          const { error: _ignored, ...clean } = merged;
          nextState = clean;
        } else {
          nextState = merged;
        }
        return { diProposalsById: { ...state.diProposalsById, [proposalId]: nextState } };
      });
      if (
        nextState &&
        ((nextState as ProposalUiState).status === 'dismissed' ||
          (nextState as ProposalUiState).status === 'started')
      ) {
        writePersistedProposalState(proposalId, nextState);
      }
    },
  };
}
