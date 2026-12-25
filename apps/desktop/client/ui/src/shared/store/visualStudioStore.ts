import { create } from 'zustand';
import { visualStudioApi } from '../api/visualStudioApi';
import { registerDomainStoreReset } from './resetRegistry';
import { useAppStore } from './appStore';
import { isSandboxShowcaseMeta } from '../../features/tour/sandboxGuard';
import { resolveProjectAllowedRail } from '../../features/editor/visualAssets/studio/visualStudioWave6Helpers';
import { studioEvolutionBridge } from '../../features/editor/visualAssets/studio/studioEvolutionBridge';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  initialProfileScopedVisualState,
  initialProjectScopedVisualState,
  type VisualStudioState,
  type VisualStudioWorkspaceTab,
} from './visualStudioTypes';
import {
  bumpVisualProfileReqSeq,
  createVisualProfileActionGroup,
  ensureVisualStudioEventSubscription,
} from './visualStudioProfileActions';
import { createVisualDirectorActionGroup } from './visualStudioDirectorActions';

export {
  ensureVisualStudioEventSubscription,
  type VisualStudioState,
  type VisualStudioWorkspaceTab,
};

let projectEpoch = 0;
let assetsReqSeq = 0;
let detailReqSeq = 0;

function isShowcaseSandboxVisualHost(studioProjectId: string | null): boolean {
  const project = useAppStore.getState().currentProject as
    | ({ projectId?: string; id?: string; isSandboxShowcase?: boolean } | null)
    | undefined;
  if (isSandboxShowcaseMeta(project)) return true;
  if (
    project?.projectId === SHOWCASE_SANDBOX_PROJECT_ID ||
    project?.id === SHOWCASE_SANDBOX_PROJECT_ID
  )
    return true;
  return studioProjectId === SHOWCASE_SANDBOX_PROJECT_ID;
}

const directorGroup = createVisualDirectorActionGroup(
  () => projectEpoch,
  isShowcaseSandboxVisualHost,
);
const profileActions = createVisualProfileActionGroup(() => projectEpoch);

const resetProjectState = () => {
  projectEpoch += 1;
  assetsReqSeq += 1;
  detailReqSeq += 1;
  directorGroup.reset();
  bumpVisualProfileReqSeq();
  useVisualStudioStore.setState({
    ...initialProjectScopedVisualState(),
    visualDictionaryStats: null,
    visualCommunityPacks: [],
    visualCodexSources: [],
    visualProfileLoading: false,
    visualProfileError: null,
  });
};

export const useVisualStudioStore = create<VisualStudioState>()((set, get) => ({
  ...initialProjectScopedVisualState(),
  ...initialProfileScopedVisualState(),

  setVisualActiveStudioTab: (tab) => set({ visualActiveStudioTab: tab }),
  setVisualSafeBlurShieldEnabled: (enabled) => set({ visualSafeBlurShieldEnabled: enabled }),
  setVisualActiveEvolutionNodeId: (nodeId) => set({ visualActiveEvolutionNodeId: nodeId }),

  refreshVisualEvolutionGraph: async (input) => {
    const capturedEpoch = projectEpoch;
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    const res = await studioEvolutionBridge.evolutionGraph({
      projectId: input.projectId,
      ...(input.projectPath ? { projectPath: input.projectPath } : {}),
      activeNodeId: get().visualActiveEvolutionNodeId,
    });
    if (
      capturedEpoch !== projectEpoch ||
      useAppStore.getState().projectOpenEpoch !== openEpoch ||
      !res.ok
    ) {
      return get().visualEvolutionGraph;
    }
    set((state) => ({
      visualEvolutionGraph: res.data,
      visualActiveEvolutionNodeId:
        state.visualActiveEvolutionNodeId &&
        res.data.nodes.some((n) => n.id === state.visualActiveEvolutionNodeId)
          ? state.visualActiveEvolutionNodeId
          : (res.data.nodes[res.data.nodes.length - 1]?.id ?? null),
    }));
    return res.data;
  },

  refreshVisualQueueBatchStatus: async (projectId, projectPath) => {
    const capturedEpoch = projectEpoch;
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    const res = await studioEvolutionBridge.queueBatchControl({
      action: 'status',
      projectId,
      ...(projectPath ? { projectPath } : {}),
    });
    const paused = res.ok
      ? typeof res.data.paused === 'boolean'
        ? res.data.paused
        : res.data.queuePaused
      : undefined;
    if (
      capturedEpoch === projectEpoch &&
      useAppStore.getState().projectOpenEpoch === openEpoch &&
      typeof paused === 'boolean'
    ) {
      set({ visualQueuePaused: paused });
    }
  },

  clearVisualStudioProjectState: resetProjectState,

  refreshVisualAssets: async (input) => {
    const app = useAppStore.getState();
    const capturedEpoch = projectEpoch;
    const openEpoch = app.projectOpenEpoch;
    const reqId = ++assetsReqSeq;
    const effectivePath = input.projectPath ?? app.currentProject?.path;
    const effectiveAllowedRail =
      input.allowedRail ??
      resolveProjectAllowedRail(
        app.projectWritingRulesByPath,
        effectivePath,
        get().visualAuthoritativeAllowAdult,
      );
    set({
      visualStudioProjectId: input.projectId,
      visualAssetsLoading: true,
      visualAssetsError: null,
    });
    const res = await visualStudioApi.assetsList({
      ...input,
      ...(effectivePath ? { projectPath: effectivePath } : {}),
      allowedRail: effectiveAllowedRail,
    });
    if (
      capturedEpoch !== projectEpoch ||
      useAppStore.getState().projectOpenEpoch !== openEpoch ||
      reqId !== assetsReqSeq
    ) {
      return get().visualAssets;
    }
    if (!res.ok) {
      set({ visualAssetsLoading: false, visualAssetsError: res.error });
      return get().visualAssets;
    }
    set((prev) => ({
      visualAssets: res.data.assets,
      visualAuthoritativeAllowAdult:
        typeof res.data.authoritativeAllowAdult === 'boolean'
          ? res.data.authoritativeAllowAdult
          : prev.visualAuthoritativeAllowAdult,
      visualAssetsLoading: false,
      visualAssetsError: null,
    }));
    return res.data.assets;
  },

  selectVisualAsset: async (projectId, assetId) => {
    const capturedEpoch = projectEpoch;
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    const reqId = ++detailReqSeq;
    if (!assetId) {
      set({
        visualSelectedAssetId: null,
        visualSelectedAssetDetail: null,
        visualAssetDetailLoading: false,
      });
      return null;
    }
    set({ visualSelectedAssetId: assetId, visualAssetDetailLoading: true });
    const res = await visualStudioApi.assetDetail({ projectId, assetId });
    if (
      capturedEpoch !== projectEpoch ||
      useAppStore.getState().projectOpenEpoch !== openEpoch ||
      reqId !== detailReqSeq
    ) {
      return get().visualSelectedAssetDetail;
    }
    if (!res.ok) {
      set({ visualAssetDetailLoading: false, visualAssetsError: res.error });
      return null;
    }
    set({ visualSelectedAssetDetail: res.data, visualAssetDetailLoading: false });
    return res.data;
  },

  refreshVisualOperationQueue: async (projectId) => {
    const capturedEpoch = projectEpoch;
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    set({ visualQueueLoading: true, visualQueueError: null });
    const res = await visualStudioApi.operationQueue(projectId ? { projectId } : undefined);
    if (capturedEpoch !== projectEpoch || useAppStore.getState().projectOpenEpoch !== openEpoch)
      return;
    if (!res.ok) {
      set({ visualQueueLoading: false, visualQueueError: res.error });
      return;
    }
    set({
      visualProposals: res.data.proposals,
      visualJobs: res.data.jobs,
      visualQueueLoading: false,
      visualQueueError: null,
    });
  },

  controlVisualJob: async (input) => {
    const capturedEpoch = projectEpoch;
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    const res = await visualStudioApi.operationControl(input);
    if (capturedEpoch !== projectEpoch || useAppStore.getState().projectOpenEpoch !== openEpoch)
      return null;
    if (!res.ok) {
      set({ visualQueueError: res.error });
      return null;
    }
    const updated = res.data;
    set((state) => ({
      visualJobs: [updated, ...state.visualJobs.filter((item) => item.jobId !== updated.jobId)],
      visualQueueError: null,
    }));
    return updated;
  },

  refreshVisualStylePacks: async (projectDir) => {
    const capturedEpoch = projectEpoch;
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    set({ visualStyleBusy: true, visualStyleError: null });
    const res = await visualStudioApi.stylePackList(projectDir ? { projectDir } : undefined);
    if (capturedEpoch !== projectEpoch || useAppStore.getState().projectOpenEpoch !== openEpoch)
      return get().visualStylePacks;
    if (!res.ok) {
      set({ visualStyleBusy: false, visualStyleError: res.error });
      return get().visualStylePacks;
    }
    const locked = res.data.allPacks.find((p) => p.lockedForBook);
    set((state) => ({
      visualStylePacks: res.data.allPacks,
      visualActiveStylePackId:
        state.visualActiveStylePackId ?? locked?.packId ?? res.data.allPacks[0]?.packId ?? null,
      visualStyleBusy: false,
      visualStyleError: null,
    }));
    return res.data.allPacks;
  },

  saveVisualStylePack: async (pack, projectDir) => {
    const capturedEpoch = projectEpoch;
    const openEpoch = useAppStore.getState().projectOpenEpoch;
    set({ visualStyleBusy: true, visualStyleError: null });
    const res = await visualStudioApi.stylePackSave({ pack, projectDir });
    if (capturedEpoch !== projectEpoch || useAppStore.getState().projectOpenEpoch !== openEpoch)
      return false;
    if (!res.ok) {
      set({ visualStyleBusy: false, visualStyleError: res.error });
      return false;
    }
    set((state) => ({
      visualStylePacks: [
        res.data.pack,
        ...state.visualStylePacks.filter((item) => item.packId !== res.data.pack.packId),
      ],
      visualActiveStylePackId: res.data.pack.packId,
      visualStyleBusy: false,
      visualStyleError: null,
    }));
    return true;
  },

  runVisualStyleExplore: async (input) => {
    const capturedEpoch = projectEpoch;
    set({ visualStyleBusy: true, visualStyleError: null });
    const res = await visualStudioApi.styleExploreRun(input);
    if (capturedEpoch !== projectEpoch) return null;
    if (!res.ok) {
      set({ visualStyleBusy: false, visualStyleError: res.error });
      return null;
    }
    set({ visualExploreRound: res.data, visualStyleBusy: false, visualStyleError: null });
    return res.data;
  },

  reviewVisualStyleCandidate: async (input) => {
    const capturedEpoch = projectEpoch;
    const res = await visualStudioApi.styleExploreReview(input);
    if (capturedEpoch !== projectEpoch) return false;
    if (!res.ok || !res.data.ok) {
      set({ visualStyleError: res.ok ? (res.data.error ?? 'review failed') : res.error });
      return false;
    }
    return true;
  },

  compileVisualStudioPrompt: async (ir, options) => {
    const capturedEpoch = projectEpoch;
    set({ visualCompileBusy: true, visualCompileError: null });
    const res = await visualStudioApi.compilePrompt({ ir, options });
    if (capturedEpoch !== projectEpoch) return null;
    if (!res.ok) {
      set({ visualCompileBusy: false, visualCompileError: res.error });
      return null;
    }
    set({ visualCompiledResult: res.data, visualCompileBusy: false, visualCompileError: null });
    return res.data;
  },

  ...directorGroup.createActions(set, get),
  ...profileActions(set, get),

  applyVisualAssetsChangedEvent: (event) => {
    const activeProjectId = get().visualStudioProjectId;
    if (!activeProjectId || event.projectId !== activeProjectId) return;
    const app = useAppStore.getState();
    const activePath = app.currentProject?.path;
    if (
      event.coverImageRelPath &&
      app.currentProject &&
      !isShowcaseSandboxVisualHost(activeProjectId) &&
      app.currentProject.coverImage !== event.coverImageRelPath
    ) {
      useAppStore.setState({
        currentProject: { ...app.currentProject, coverImage: event.coverImageRelPath },
      });
      if (activePath && app.recentProjects.some((p) => p.path === activePath)) {
        app.replaceRecentProjects(
          app.recentProjects.map((p) =>
            p.path === activePath ? { ...p, coverImage: event.coverImageRelPath } : p,
          ),
        );
      }
    }
    void get().refreshVisualAssets({
      projectId: activeProjectId,
      ...(activePath ? { projectPath: activePath } : {}),
    });
  },

  applyVisualJobProgressEvent: (event) => {
    const activeProjectId = get().visualStudioProjectId;
    if (event.kind === 'proposal_created') {
      if (!activeProjectId || event.proposal.projectId !== activeProjectId) return;
      set((state) => ({
        visualProposals: [
          event.proposal,
          ...state.visualProposals.filter((p) => p.proposalId !== event.proposal.proposalId),
        ],
      }));
      return;
    }
    if (!activeProjectId || event.job.projectId !== activeProjectId) return;
    set((state) => ({
      visualJobs: [event.job, ...state.visualJobs.filter((j) => j.jobId !== event.job.jobId)],
    }));
  },

  applyVisualDirectorUpdatedEvent: (event) => {
    const activeProjectId = get().visualStudioProjectId;
    if (!activeProjectId || event.projectId !== activeProjectId) return;
    void get().refreshVisualDirectorPlan(activeProjectId);
  },

  applyVisualToolDownloadProgressEvent: (event) => {
    set((state) => ({
      visualOptionalToolsProgress: { ...state.visualOptionalToolsProgress, [event.toolId]: event },
      visualOptionalTools: state.visualOptionalTools.map((tool) =>
        tool.toolId === event.toolId
          ? {
              ...tool,
              state: event.state,
              progressRatio: event.progressRatio,
              errorMessage: event.errorMessage ?? null,
            }
          : tool,
      ),
    }));
  },

  applyVisualCommunityDictInstallProgressEvent: (event) => {
    set((state) => ({
      visualCommunityPackProgress: { ...state.visualCommunityPackProgress, [event.packId]: event },
    }));
  },
}));

registerDomainStoreReset('visual-studio', resetProjectState);
ensureVisualStudioEventSubscription(useVisualStudioStore);
