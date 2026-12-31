import { visualStudioApi } from '../api/visualStudioApi';
import { useAppStore } from './appStore';
import type { VisualStudioState } from './visualStudioTypes';

export function createVisualDirectorActionGroup(
  getProjectEpoch: () => number,
  isShowcaseSandbox: (studioProjectId: string | null) => boolean,
) {
  let directorReqSeq = 0;
  let preflightReqSeq = 0;

  return {
    reset: () => {
      directorReqSeq += 1;
      preflightReqSeq += 1;
    },
    createActions: (
      set: (
        partial:
          | Partial<VisualStudioState>
          | ((s: VisualStudioState) => Partial<VisualStudioState>),
      ) => void,
      get: () => VisualStudioState,
    ): Pick<
      VisualStudioState,
      | 'refreshVisualDirectorPlan'
      | 'runVisualDirectorAssessment'
      | 'updateVisualDirectorPolicy'
      | 'updateVisualDirectorCadence'
      | 'dismissVisualDirectorCandidate'
      | 'loadVisualCoverSchemes'
      | 'runVisualExportPreflight'
    > => ({
      refreshVisualDirectorPlan: async (projectId) => {
        const capturedEpoch = getProjectEpoch();
        const openEpoch = useAppStore.getState().projectOpenEpoch;
        const reqId = ++directorReqSeq;
        set({
          visualStudioProjectId: projectId,
          visualDirectorLoading: true,
          visualDirectorError: null,
        });
        const res = await visualStudioApi.directorGetPlan(projectId);
        if (
          capturedEpoch !== getProjectEpoch() ||
          useAppStore.getState().projectOpenEpoch !== openEpoch ||
          reqId !== directorReqSeq
        ) {
          return get().visualDirectorPlan;
        }
        if (!res.ok) {
          set({ visualDirectorLoading: false, visualDirectorError: res.error });
          return get().visualDirectorPlan;
        }
        set({
          visualDirectorPolicy: res.data.policy,
          visualDirectorCadence: res.data.cadencePreset,
          visualDirectorPlan: res.data.plan,
          visualDirectorLoading: false,
          visualDirectorError: null,
        });
        return res.data.plan;
      },

      runVisualDirectorAssessment: async (input) => {
        const capturedEpoch = getProjectEpoch();
        const openEpoch = useAppStore.getState().projectOpenEpoch;
        const reqId = ++directorReqSeq;
        set({
          visualStudioProjectId: input.projectId,
          visualDirectorLoading: true,
          visualDirectorError: null,
        });
        const res = await visualStudioApi.directorAssess(input);
        if (
          capturedEpoch !== getProjectEpoch() ||
          useAppStore.getState().projectOpenEpoch !== openEpoch ||
          reqId !== directorReqSeq
        ) {
          return get().visualDirectorPlan;
        }
        if (!res.ok) {
          set({ visualDirectorLoading: false, visualDirectorError: res.error });
          return null;
        }
        set({
          visualDirectorPolicy: res.data.policy,
          visualDirectorCadence: res.data.cadencePreset,
          visualDirectorPlan: res.data,
          visualDirectorLoading: false,
          visualDirectorError: null,
        });
        return res.data;
      },

      updateVisualDirectorPolicy: async (projectId, policy) => {
        const capturedEpoch = getProjectEpoch();
        const res = await visualStudioApi.directorSetPolicy({ projectId, policy });
        if (capturedEpoch !== getProjectEpoch()) return false;
        if (!res.ok) {
          set({ visualDirectorError: res.error });
          return false;
        }
        set({ visualDirectorPolicy: res.data.policy, visualDirectorError: null });
        return true;
      },

      updateVisualDirectorCadence: async (projectId, cadencePreset) => {
        const capturedEpoch = getProjectEpoch();
        const res = await visualStudioApi.directorSetCadence({ projectId, cadencePreset });
        if (capturedEpoch !== getProjectEpoch()) return false;
        if (!res.ok) {
          set({ visualDirectorError: res.error });
          return false;
        }
        set({ visualDirectorCadence: res.data.cadencePreset, visualDirectorError: null });
        return true;
      },

      dismissVisualDirectorCandidate: async (projectId, candidateId) => {
        const capturedEpoch = getProjectEpoch();
        const res = await visualStudioApi.directorDismissCandidate({ projectId, candidateId });
        if (capturedEpoch !== getProjectEpoch()) return false;
        if (!res.ok) {
          set({ visualDirectorError: res.error });
          return false;
        }
        set((state) => {
          if (!state.visualDirectorPlan) return {};
          return {
            visualDirectorPlan: {
              ...state.visualDirectorPlan,
              candidates: state.visualDirectorPlan.candidates.filter(
                (c) => c.candidateId !== candidateId,
              ),
              executionOrder: state.visualDirectorPlan.executionOrder.filter(
                (id) => id !== candidateId,
              ),
            },
          };
        });
        return true;
      },

      loadVisualCoverSchemes: async (input) => {
        if (isShowcaseSandbox(get().visualStudioProjectId)) {
          return get().visualCoverSchemes;
        }
        const capturedEpoch = getProjectEpoch();
        const res = await visualStudioApi.coverProposeSchemes(
          (input ?? {}) as Parameters<typeof visualStudioApi.coverProposeSchemes>[0],
        );
        if (capturedEpoch !== getProjectEpoch()) return get().visualCoverSchemes;
        if (!res.ok) {
          set({ visualDirectorError: res.error });
          return get().visualCoverSchemes;
        }
        set({ visualCoverSchemes: res.data });
        return res.data;
      },

      runVisualExportPreflight: async (input) => {
        const capturedEpoch = getProjectEpoch();
        const reqId = ++preflightReqSeq;
        set({ visualExportPreflightLoading: true, visualExportPreflightError: null });
        const res = await visualStudioApi.exportVisualPreflight(input);
        if (capturedEpoch !== getProjectEpoch() || reqId !== preflightReqSeq) {
          return get().visualExportPreflight;
        }
        if (!res.ok) {
          set({ visualExportPreflightLoading: false, visualExportPreflightError: res.error });
          return null;
        }
        set({
          visualExportPreflight: res.data,
          visualExportPreflightLoading: false,
          visualExportPreflightError: null,
        });
        return res.data;
      },
    }),
  };
}
