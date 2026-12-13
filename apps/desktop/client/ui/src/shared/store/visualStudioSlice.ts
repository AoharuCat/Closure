import type { StateCreator, StoreApi } from 'zustand';
import type {
  CanonicalVisualIR,
  CommunityDictionaryInstallProgress,
  CommunityDictionaryInstallRequest,
  CommunityDictionaryPackDescriptor,
  CommunityDictionaryPackId,
  CoverLayoutSpec,
  CoverPlatformPreset,
  ExportVisualPreflightReport,
  OptionalLocalVisualToolDescriptor,
  OptionalLocalVisualToolId,
  PersonalCodexImportRequest,
  PersonalCodexSourceSummary,
  PickPublishToolPathInput,
  PickPublishToolPathResult,
  PromptCardCrossoverRequest,
  VisualAssetRecord,
  VisualCadencePreset,
  VisualDictionaryScopePreferences,
  VisualDirectorPolicy,
  VisualOperationProposal,
  VisualPipelineJob,
  VisualProductionPlan,
  VisualStylePack,
} from '@closure/shared-contracts';
import {
  visualStudioApi,
  type AutoMosaicsExternalHookConfig,
  type CoverCompositionProposal,
  type ExportVisualPreflightInput,
  type HybridCompileResult,
  type HybridCompilerOptionsInput,
  type OptionalLocalToolDownloadProgressEvent,
  type OptionalLocalVisualToolStatusWithMeta,
  type StyleExploreReviewInput,
  type StyleExploreRunResult,
  type VisualAssetDetailResult,
  type VisualAssetsChangedEvent,
  type VisualAssetsListInput,
  type VisualCreditRow,
  type VisualDictionaryStats,
  type VisualDirectorAssessmentInput,
  type VisualDirectorUpdatedEvent,
  type VisualJobProgressEvent,
  type VisualPipelineControlInput,
} from '../api/visualStudioApi';
import { mergeOptionalVisualToolStatus } from '../api/optionalVisualToolHelpers';
import { registerProjectReset } from './resetRegistry';
import { sameProjectPath } from './projectRunBusy';
import type { ProjectMeta } from './types';
import { isSandboxShowcaseMeta } from '../../features/tour/sandboxGuard';
import { resolveProjectAllowedRail } from '../../features/editor/visualAssets/studio/visualStudioWave6Helpers';
import {
  studioEvolutionBridge,
  type ProjectEvolutionGraphResult,
} from '../../features/editor/visualAssets/studio/studioEvolutionBridge';

const SHOWCASE_SANDBOX_PROJECT_ID = '00000';
export type VisualStudioWorkspaceTab =
  | 'director'
  | 'composer'
  | 'gallery'
  | 'cover'
  | 'style_explore'
  | 'codex'
  | 'publish';
const DEFAULT_SCOPE_PREFS: VisualDictionaryScopePreferences = {
  includeLocalAdultRail: false,
  linkSafeVisualBlurShield: false,
  enabledCommunityPackIds: [],
  enabledCodexSourceIds: [],
};
const DEFAULT_AUTO_MOSAICS_HOOK: AutoMosaicsExternalHookConfig = {
  bundled: false,
  enabled: false,
  executablePath: null,
  extraArgs: [],
};

function initialProjectScopedVisualState() {
  return {
    visualStudioProjectId: null as string | null,
    visualActiveStudioTab: 'composer' as VisualStudioWorkspaceTab,
    visualAssets: [] as VisualAssetRecord[],
    visualAuthoritativeAllowAdult: false,
    visualAssetsLoading: false,
    visualAssetsError: null as string | null,
    visualSelectedAssetId: null as string | null,
    visualSelectedAssetDetail: null as VisualAssetDetailResult | null,
    visualAssetDetailLoading: false,
    visualProposals: [] as VisualOperationProposal[],
    visualJobs: [] as VisualPipelineJob[],
    visualQueueLoading: false,
    visualQueueError: null as string | null,
    visualStylePacks: [] as VisualStylePack[],
    visualActiveStylePackId: null as string | null,
    visualExploreRound: null as StyleExploreRunResult | null,
    visualStyleBusy: false,
    visualStyleError: null as string | null,
    visualCompiledResult: null as HybridCompileResult | null,
    visualCompileBusy: false,
    visualCompileError: null as string | null,
    visualDirectorPolicy: 'auto_propose' as VisualDirectorPolicy,
    visualDirectorCadence: 'balanced_webnovel' as VisualCadencePreset,
    visualDirectorPlan: null as VisualProductionPlan | null,
    visualDirectorLoading: false,
    visualDirectorError: null as string | null,
    visualCoverSchemes: [] as CoverCompositionProposal[],
    visualExportPreflight: null as ExportVisualPreflightReport | null,
    visualExportPreflightLoading: false,
    visualExportPreflightError: null as string | null,
    visualEvolutionGraph: null as ProjectEvolutionGraphResult | null,
    visualActiveEvolutionNodeId: null as string | null,
    visualQueuePaused: false,
  };
}

function initialProfileScopedVisualState() {
  return {
    visualDictionaryStats: null as VisualDictionaryStats | null,
    visualDictionaryScopePrefs: { ...DEFAULT_SCOPE_PREFS } as VisualDictionaryScopePreferences,
    visualCommunityPacks: [] as CommunityDictionaryPackDescriptor[],
    visualCommunityPackProgress: {} as Partial<
      Record<CommunityDictionaryPackId, CommunityDictionaryInstallProgress>
    >,
    visualCodexSources: [] as PersonalCodexSourceSummary[],
    visualCredits: [] as VisualCreditRow[],
    visualOptionalTools: [] as OptionalLocalVisualToolStatusWithMeta[],
    visualOptionalToolsProgress: {} as Partial<
      Record<OptionalLocalVisualToolId, OptionalLocalToolDownloadProgressEvent>
    >,
    visualAutoMosaicsHook: { ...DEFAULT_AUTO_MOSAICS_HOOK } as AutoMosaicsExternalHookConfig,
    visualProfileLoading: false,
    visualProfileError: null as string | null,
    visualSafeBlurShieldEnabled: false,
  };
}

export interface VisualStudioSlice {
  visualStudioProjectId: string | null;
  visualActiveStudioTab: VisualStudioWorkspaceTab;
  visualAssets: VisualAssetRecord[];
  visualAuthoritativeAllowAdult: boolean;
  visualAssetsLoading: boolean;
  visualAssetsError: string | null;
  visualSelectedAssetId: string | null;
  visualSelectedAssetDetail: VisualAssetDetailResult | null;
  visualAssetDetailLoading: boolean;
  visualProposals: VisualOperationProposal[];
  visualJobs: VisualPipelineJob[];
  visualQueueLoading: boolean;
  visualQueueError: string | null;
  visualStylePacks: VisualStylePack[];
  visualActiveStylePackId: string | null;
  visualExploreRound: StyleExploreRunResult | null;
  visualStyleBusy: boolean;
  visualStyleError: string | null;
  visualCompiledResult: HybridCompileResult | null;
  visualCompileBusy: boolean;
  visualCompileError: string | null;
  visualDirectorPolicy: VisualDirectorPolicy;
  visualDirectorCadence: VisualCadencePreset;
  visualDirectorPlan: VisualProductionPlan | null;
  visualDirectorLoading: boolean;
  visualDirectorError: string | null;
  visualCoverSchemes: CoverCompositionProposal[];
  visualExportPreflight: ExportVisualPreflightReport | null;
  visualExportPreflightLoading: boolean;
  visualExportPreflightError: string | null;
  visualEvolutionGraph: ProjectEvolutionGraphResult | null;
  visualActiveEvolutionNodeId: string | null;
  visualQueuePaused: boolean;

  visualDictionaryStats: VisualDictionaryStats | null;
  visualDictionaryScopePrefs: VisualDictionaryScopePreferences;
  visualCommunityPacks: CommunityDictionaryPackDescriptor[];
  visualCommunityPackProgress: Partial<
    Record<CommunityDictionaryPackId, CommunityDictionaryInstallProgress>
  >;
  visualCodexSources: PersonalCodexSourceSummary[];
  visualCredits: VisualCreditRow[];
  visualOptionalTools: OptionalLocalVisualToolStatusWithMeta[];
  visualOptionalToolsProgress: Partial<
    Record<OptionalLocalVisualToolId, OptionalLocalToolDownloadProgressEvent>
  >;
  visualAutoMosaicsHook: AutoMosaicsExternalHookConfig;
  visualProfileLoading: boolean;
  visualProfileError: string | null;
  visualSafeBlurShieldEnabled: boolean;

  setVisualActiveStudioTab: (tab: VisualStudioWorkspaceTab) => void;
  setVisualSafeBlurShieldEnabled: (enabled: boolean) => void;
  setVisualActiveEvolutionNodeId: (nodeId: string | null) => void;
  refreshVisualEvolutionGraph: (input: {
    projectId: string;
    projectPath?: string;
  }) => Promise<ProjectEvolutionGraphResult | null>;
  refreshVisualQueueBatchStatus: (projectId: string, projectPath?: string) => Promise<void>;
  clearVisualStudioProjectState: () => void;

  refreshVisualAssets: (input: VisualAssetsListInput) => Promise<VisualAssetRecord[]>;
  selectVisualAsset: (
    projectId: string,
    assetId: string | null,
  ) => Promise<VisualAssetDetailResult | null>;
  refreshVisualOperationQueue: (projectId?: string) => Promise<void>;
  controlVisualJob: (input: VisualPipelineControlInput) => Promise<VisualPipelineJob | null>;
  refreshVisualStylePacks: (projectDir?: string) => Promise<VisualStylePack[]>;
  saveVisualStylePack: (pack: VisualStylePack, projectDir?: string) => Promise<boolean>;
  runVisualStyleExplore: (
    input: PromptCardCrossoverRequest & { generationIndex?: number },
  ) => Promise<StyleExploreRunResult | null>;
  reviewVisualStyleCandidate: (input: StyleExploreReviewInput) => Promise<boolean>;
  compileVisualStudioPrompt: (
    ir: CanonicalVisualIR,
    options?: HybridCompilerOptionsInput,
  ) => Promise<HybridCompileResult | null>;
  refreshVisualDirectorPlan: (projectId: string) => Promise<VisualProductionPlan | null>;
  runVisualDirectorAssessment: (
    input: VisualDirectorAssessmentInput,
  ) => Promise<VisualProductionPlan | null>;
  updateVisualDirectorPolicy: (projectId: string, policy: VisualDirectorPolicy) => Promise<boolean>;
  updateVisualDirectorCadence: (
    projectId: string,
    cadencePreset: VisualCadencePreset,
  ) => Promise<boolean>;
  dismissVisualDirectorCandidate: (projectId: string, candidateId: string) => Promise<boolean>;
  loadVisualCoverSchemes: (input?: {
    milestone?: CoverLayoutSpec['milestone'];
    preferredPlatform?: CoverPlatformPreset;
    titleRenderMode?: CoverLayoutSpec['titleRenderMode'];
    titlePosition?: CoverLayoutSpec['titlePosition'];
    aspectRatio?: CoverLayoutSpec['aspectRatio'];
    width?: number;
    height?: number;
  }) => Promise<CoverCompositionProposal[]>;
  runVisualExportPreflight: (
    input: ExportVisualPreflightInput,
  ) => Promise<ExportVisualPreflightReport | null>;

  refreshVisualProfileResources: () => Promise<void>;
  updateVisualDictionaryScopePrefs: (
    patch: Partial<VisualDictionaryScopePreferences>,
  ) => Promise<VisualDictionaryScopePreferences | null>;
  installVisualCommunityPack: (input: CommunityDictionaryInstallRequest) => Promise<boolean>;
  removeVisualCommunityPack: (packId: CommunityDictionaryPackId) => Promise<boolean>;
  importVisualPersonalCodex: (input: PersonalCodexImportRequest) => Promise<boolean>;
  toggleVisualCodexSource: (sourceId: string, enabled: boolean) => Promise<boolean>;
  removeVisualCodexSource: (sourceId: string) => Promise<boolean>;
  downloadVisualOptionalTool: (descriptor: OptionalLocalVisualToolDescriptor) => Promise<boolean>;
  cancelVisualOptionalToolDownload: (toolId: OptionalLocalVisualToolId) => Promise<boolean>;
  pickVisualOptionalToolPath: (
    input: PickPublishToolPathInput,
  ) => Promise<PickPublishToolPathResult | null>;

  applyVisualAssetsChangedEvent: (event: VisualAssetsChangedEvent) => void;
  applyVisualJobProgressEvent: (event: VisualJobProgressEvent) => void;
  applyVisualDirectorUpdatedEvent: (event: VisualDirectorUpdatedEvent) => void;
  applyVisualToolDownloadProgressEvent: (event: OptionalLocalToolDownloadProgressEvent) => void;
  applyVisualCommunityDictInstallProgressEvent: (event: CommunityDictionaryInstallProgress) => void;
}

type VisualSliceHost = VisualStudioSlice & {
  currentProject?: (ProjectMeta & { id?: string; isSandboxShowcase?: boolean }) | null;
  projectOpenEpoch?: number;
  recentProjects?: ProjectMeta[];
  replaceRecentProjects?: (projects: ProjectMeta[]) => void;
  projectWritingRulesByPath?: Record<
    string,
    { bookDistributionProfile?: import('@closure/shared-contracts').BookDistributionProfile }
  >;
};

let profileResourcesReqSeq = 0;

function isShowcaseSandboxVisualHost(host: VisualSliceHost): boolean {
  const project = host.currentProject;
  if (isSandboxShowcaseMeta(project)) return true;
  if (
    project?.projectId === SHOWCASE_SANDBOX_PROJECT_ID ||
    project?.id === SHOWCASE_SANDBOX_PROJECT_ID
  )
    return true;
  return host.visualStudioProjectId === SHOWCASE_SANDBOX_PROJECT_ID;
}

export const createVisualStudioSlice: StateCreator<VisualStudioSlice, [], [], VisualStudioSlice> = (
  set,
  get,
) => {
  let projectEpoch = 0;
  let assetsReqSeq = 0;
  let detailReqSeq = 0;
  let directorReqSeq = 0;
  let preflightReqSeq = 0;
  const toolPickSeq = new Map<OptionalLocalVisualToolId, number>();

  const getProjectOpenEpoch = (): number => {
    const raw = (get() as VisualSliceHost).projectOpenEpoch;
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : 0;
  };
  const resetProjectState = () => {
    projectEpoch += 1;
    assetsReqSeq += 1;
    detailReqSeq += 1;
    directorReqSeq += 1;
    preflightReqSeq += 1;
    profileResourcesReqSeq += 1;
    set({
      ...initialProjectScopedVisualState(),
      visualDictionaryStats: null,
      visualCommunityPacks: [],
      visualCodexSources: [],
      visualProfileLoading: false,
      visualProfileError: null,
    });
  };

  registerProjectReset(resetProjectState);

  return {
    ...initialProjectScopedVisualState(),
    ...initialProfileScopedVisualState(),

    setVisualActiveStudioTab: (tab) => set({ visualActiveStudioTab: tab }),
    setVisualSafeBlurShieldEnabled: (enabled) => set({ visualSafeBlurShieldEnabled: enabled }),
    setVisualActiveEvolutionNodeId: (nodeId) => set({ visualActiveEvolutionNodeId: nodeId }),
    refreshVisualEvolutionGraph: async (input) => {
      const capturedEpoch = projectEpoch;
      const res = await studioEvolutionBridge.evolutionGraph({
        projectId: input.projectId,
        ...(input.projectPath ? { projectPath: input.projectPath } : {}),
        activeNodeId: get().visualActiveEvolutionNodeId,
      });
      if (capturedEpoch !== projectEpoch || !res.ok) return get().visualEvolutionGraph;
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
      if (capturedEpoch === projectEpoch && typeof paused === 'boolean')
        set({ visualQueuePaused: paused });
    },
    clearVisualStudioProjectState: resetProjectState,

    refreshVisualAssets: async (input) => {
      const capturedEpoch = projectEpoch;
      const reqId = ++assetsReqSeq;
      const host = get() as VisualSliceHost;
      const effectivePath = input.projectPath ?? host.currentProject?.path;
      const effectiveAllowedRail =
        input.allowedRail ??
        resolveProjectAllowedRail(
          host.projectWritingRulesByPath,
          effectivePath,
          host.visualAuthoritativeAllowAdult,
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
      if (capturedEpoch !== projectEpoch || reqId !== assetsReqSeq) return get().visualAssets;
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
      if (capturedEpoch !== projectEpoch || reqId !== detailReqSeq) {
        return get().visualSelectedAssetDetail;
      }
      if (!res.ok) {
        set({ visualAssetDetailLoading: false, visualAssetsError: res.error });
        return null;
      }
      set({
        visualSelectedAssetDetail: res.data,
        visualAssetDetailLoading: false,
      });
      return res.data;
    },

    refreshVisualOperationQueue: async (projectId) => {
      const capturedEpoch = projectEpoch;
      set({ visualQueueLoading: true, visualQueueError: null });
      const res = await visualStudioApi.operationQueue(projectId ? { projectId } : undefined);
      if (capturedEpoch !== projectEpoch) return;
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
      const res = await visualStudioApi.operationControl(input);
      if (capturedEpoch !== projectEpoch) return null;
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
      set({ visualStyleBusy: true, visualStyleError: null });
      const res = await visualStudioApi.stylePackList(projectDir ? { projectDir } : undefined);
      if (capturedEpoch !== projectEpoch) return get().visualStylePacks;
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
      set({ visualStyleBusy: true, visualStyleError: null });
      const res = await visualStudioApi.stylePackSave({ pack, projectDir });
      if (capturedEpoch !== projectEpoch) return false;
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
      set({
        visualExploreRound: res.data,
        visualStyleBusy: false,
        visualStyleError: null,
      });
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
      set({
        visualCompiledResult: res.data,
        visualCompileBusy: false,
        visualCompileError: null,
      });
      return res.data;
    },

    refreshVisualDirectorPlan: async (projectId) => {
      const capturedEpoch = projectEpoch;
      const reqId = ++directorReqSeq;
      set({
        visualStudioProjectId: projectId,
        visualDirectorLoading: true,
        visualDirectorError: null,
      });
      const res = await visualStudioApi.directorGetPlan(projectId);
      if (capturedEpoch !== projectEpoch || reqId !== directorReqSeq) {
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
      const capturedEpoch = projectEpoch;
      const reqId = ++directorReqSeq;
      set({
        visualStudioProjectId: input.projectId,
        visualDirectorLoading: true,
        visualDirectorError: null,
      });
      const res = await visualStudioApi.directorAssess(input);
      if (capturedEpoch !== projectEpoch || reqId !== directorReqSeq) {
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
      const capturedEpoch = projectEpoch;
      const res = await visualStudioApi.directorSetPolicy({ projectId, policy });
      if (capturedEpoch !== projectEpoch) return false;
      if (!res.ok) {
        set({ visualDirectorError: res.error });
        return false;
      }
      set({ visualDirectorPolicy: res.data.policy, visualDirectorError: null });
      return true;
    },

    updateVisualDirectorCadence: async (projectId, cadencePreset) => {
      const capturedEpoch = projectEpoch;
      const res = await visualStudioApi.directorSetCadence({ projectId, cadencePreset });
      if (capturedEpoch !== projectEpoch) return false;
      if (!res.ok) {
        set({ visualDirectorError: res.error });
        return false;
      }
      set({ visualDirectorCadence: res.data.cadencePreset, visualDirectorError: null });
      return true;
    },

    dismissVisualDirectorCandidate: async (projectId, candidateId) => {
      const capturedEpoch = projectEpoch;
      const res = await visualStudioApi.directorDismissCandidate({ projectId, candidateId });
      if (capturedEpoch !== projectEpoch) return false;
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
      if (isShowcaseSandboxVisualHost(get() as VisualSliceHost)) {
        return get().visualCoverSchemes;
      }
      const capturedEpoch = projectEpoch;
      const res = await visualStudioApi.coverProposeSchemes(
        (input ?? {}) as Parameters<typeof visualStudioApi.coverProposeSchemes>[0],
      );
      if (capturedEpoch !== projectEpoch) return get().visualCoverSchemes;
      if (!res.ok) {
        set({ visualDirectorError: res.error });
        return get().visualCoverSchemes;
      }
      set({ visualCoverSchemes: res.data });
      return res.data;
    },

    runVisualExportPreflight: async (input) => {
      const capturedEpoch = projectEpoch;
      const reqId = ++preflightReqSeq;
      set({ visualExportPreflightLoading: true, visualExportPreflightError: null });
      const res = await visualStudioApi.exportVisualPreflight(input);
      if (capturedEpoch !== projectEpoch || reqId !== preflightReqSeq) {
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

    // ── Profile-Scoped Resources ──

    refreshVisualProfileResources: async () => {
      const capturedProjectEpoch = projectEpoch;
      const capturedOpenEpoch = getProjectOpenEpoch();
      const capturedProjectPath = (get() as VisualSliceHost).currentProject?.path ?? null;
      const reqSeq = ++profileResourcesReqSeq;
      set({ visualProfileLoading: true, visualProfileError: null });
      const statsInput = capturedProjectPath ? { projectPath: capturedProjectPath } : undefined;
      const [statsRes, scopeRes, packsRes, sourcesRes, creditsRes, toolsRes] = await Promise.all([
        visualStudioApi.dictionaryStats(statsInput),
        visualStudioApi.getScopePrefs(),
        visualStudioApi.listCommunityPacks(),
        visualStudioApi.codexListSources(),
        visualStudioApi.creditsList(),
        visualStudioApi.publishToolsStatus(),
      ]);

      const latestProjectPath = (get() as VisualSliceHost).currentProject?.path ?? null;
      if (
        capturedProjectEpoch !== projectEpoch ||
        getProjectOpenEpoch() !== capturedOpenEpoch ||
        reqSeq !== profileResourcesReqSeq ||
        !sameProjectPath(capturedProjectPath, latestProjectPath)
      ) {
        return;
      }

      const firstError =
        (!statsRes.ok && !statsRes.unavailable ? statsRes.error : null) ??
        (!scopeRes.ok && !scopeRes.unavailable ? scopeRes.error : null) ??
        (!packsRes.ok && !packsRes.unavailable ? packsRes.error : null) ??
        (!sourcesRes.ok && !sourcesRes.unavailable ? sourcesRes.error : null) ??
        (!creditsRes.ok && !creditsRes.unavailable ? creditsRes.error : null) ??
        (!toolsRes.ok && !toolsRes.unavailable ? toolsRes.error : null);

      set((state) => ({
        visualDictionaryStats: statsRes.ok ? statsRes.data : state.visualDictionaryStats,
        visualDictionaryScopePrefs: scopeRes.ok ? scopeRes.data : state.visualDictionaryScopePrefs,
        visualSafeBlurShieldEnabled: scopeRes.ok
          ? scopeRes.data.linkSafeVisualBlurShield
          : state.visualSafeBlurShieldEnabled,
        visualCommunityPacks: packsRes.ok ? packsRes.data : state.visualCommunityPacks,
        visualCodexSources: sourcesRes.ok ? sourcesRes.data : state.visualCodexSources,
        visualCredits: creditsRes.ok ? creditsRes.data : state.visualCredits,
        visualOptionalTools: toolsRes.ok ? toolsRes.data.tools : state.visualOptionalTools,
        visualAutoMosaicsHook: toolsRes.ok
          ? toolsRes.data.autoMosaicsHook
          : state.visualAutoMosaicsHook,
        visualProfileLoading: false,
        visualProfileError: firstError,
      }));
    },

    updateVisualDictionaryScopePrefs: async (patch) => {
      const res = await visualStudioApi.setScopePrefs(patch);
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return null;
      }
      set({
        visualDictionaryScopePrefs: res.data,
        visualSafeBlurShieldEnabled: res.data.linkSafeVisualBlurShield,
        visualProfileError: null,
      });
      return res.data;
    },

    installVisualCommunityPack: async (input) => {
      const res = await visualStudioApi.installCommunityPack(input);
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      await get().refreshVisualProfileResources();
      return true;
    },

    removeVisualCommunityPack: async (packId) => {
      const res = await visualStudioApi.removeCommunityPack(packId);
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      await get().refreshVisualProfileResources();
      return res.data.removed;
    },

    importVisualPersonalCodex: async (input) => {
      const res = await visualStudioApi.codexImportLocal(input);
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      await get().refreshVisualProfileResources();
      return true;
    },

    toggleVisualCodexSource: async (sourceId, enabled) => {
      const res = await visualStudioApi.codexToggleSource({ sourceId, enabled });
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      if (res.data) {
        set((state) => ({
          visualCodexSources: state.visualCodexSources.map((s) =>
            s.sourceId === sourceId ? res.data! : s,
          ),
        }));
      }
      return true;
    },

    removeVisualCodexSource: async (sourceId) => {
      const res = await visualStudioApi.codexRemoveSource(sourceId);
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      set((state) => ({
        visualCodexSources: state.visualCodexSources.filter((s) => s.sourceId !== sourceId),
      }));
      return res.data.removed;
    },

    downloadVisualOptionalTool: async (descriptor) => {
      const res = await visualStudioApi.publishToolDownload({
        descriptor,
        explicitUserConfirmed: true,
      });
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      const statusRes = await visualStudioApi.publishToolsStatus();
      if (statusRes.ok) {
        set({
          visualOptionalTools: statusRes.data.tools,
          visualAutoMosaicsHook: statusRes.data.autoMosaicsHook,
        });
      }
      return true;
    },

    cancelVisualOptionalToolDownload: async (toolId) => {
      const res = await visualStudioApi.publishToolCancel(toolId);
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return false;
      }
      return res.data.cancelled;
    },

    pickVisualOptionalToolPath: async (input) => {
      const seq = (toolPickSeq.get(input.toolId) ?? 0) + 1;
      toolPickSeq.set(input.toolId, seq);
      set({ visualProfileError: null });
      const res = await visualStudioApi.pickPublishToolPath(input);
      if (toolPickSeq.get(input.toolId) !== seq) return null;
      if (!res.ok) {
        set({ visualProfileError: res.error });
        return null;
      }
      const nextStatus = res.data.status;
      set((state) => ({
        visualOptionalTools: nextStatus
          ? mergeOptionalVisualToolStatus(state.visualOptionalTools, nextStatus)
          : state.visualOptionalTools,
        visualProfileError: null,
      }));
      return res.data;
    },

    // ── Push Event Appliers ──

    applyVisualAssetsChangedEvent: (event) => {
      const host = get() as VisualSliceHost;
      const activeProjectId = host.visualStudioProjectId;
      if (!activeProjectId || event.projectId !== activeProjectId) return;
      const activePath = host.currentProject?.path;
      if (
        event.coverImageRelPath &&
        host.currentProject &&
        !isShowcaseSandboxVisualHost(host) &&
        host.currentProject.coverImage !== event.coverImageRelPath
      ) {
        (set as (partial: Partial<VisualSliceHost>) => void)({
          currentProject: { ...host.currentProject, coverImage: event.coverImageRelPath },
        });
        if (
          activePath &&
          Array.isArray(host.recentProjects) &&
          host.recentProjects.some((p) => p.path === activePath)
        ) {
          host.replaceRecentProjects?.(
            host.recentProjects.map((p) =>
              p.path === activePath ? { ...p, coverImage: event.coverImageRelPath } : p,
            ),
          );
        }
      }
      void host.refreshVisualAssets({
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
        visualOptionalToolsProgress: {
          ...state.visualOptionalToolsProgress,
          [event.toolId]: event,
        },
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
        visualCommunityPackProgress: {
          ...state.visualCommunityPackProgress,
          [event.packId]: event,
        },
      }));
    },
  };
};

let activeVisualBridgeRef: unknown = null;
let activeVisualUnsubs: Array<() => void> = [];

/**
 * Idempotently subscribes the active `window.closureDesktop?.visualStudio` push
 * channels to the store. Safe to call at store creation time and inside React
 * effects (handles StrictMode double-mount, HMR, and per-test bridge stubs).
 */
export function ensureVisualStudioEventSubscription(
  store: Pick<StoreApi<VisualStudioSlice>, 'getState'>,
): void {
  const currentBridge =
    typeof window !== 'undefined'
      ? ((window.closureDesktop as { visualStudio?: unknown } | undefined)?.visualStudio ?? null)
      : null;

  if (currentBridge === activeVisualBridgeRef) return;

  for (const unsub of activeVisualUnsubs) {
    try {
      unsub();
    } catch {
      // Ignore teardown races
    }
  }
  activeVisualUnsubs = [];
  activeVisualBridgeRef = currentBridge;

  if (!currentBridge) return;

  activeVisualUnsubs = [
    visualStudioApi.onAssetsChanged((ev) => store.getState().applyVisualAssetsChangedEvent(ev)),
    visualStudioApi.onJobProgress((ev) => store.getState().applyVisualJobProgressEvent(ev)),
    visualStudioApi.onDirectorUpdated((ev) => store.getState().applyVisualDirectorUpdatedEvent(ev)),
    visualStudioApi.onToolDownloadProgress((ev) =>
      store.getState().applyVisualToolDownloadProgressEvent(ev),
    ),
    visualStudioApi.onCommunityDictInstallProgress((ev) =>
      store.getState().applyVisualCommunityDictInstallProgressEvent(ev),
    ),
  ];
}
