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
import type {
  AutoMosaicsExternalHookConfig,
  CoverCompositionProposal,
  ExportVisualPreflightInput,
  HybridCompileResult,
  HybridCompilerOptionsInput,
  OptionalLocalToolDownloadProgressEvent,
  OptionalLocalVisualToolStatusWithMeta,
  StyleExploreReviewInput,
  StyleExploreRunResult,
  VisualAssetDetailResult,
  VisualAssetsChangedEvent,
  VisualAssetsListInput,
  VisualCreditRow,
  VisualDictionaryStats,
  VisualDirectorAssessmentInput,
  VisualDirectorUpdatedEvent,
  VisualJobProgressEvent,
  VisualPipelineControlInput,
} from '../api/visualStudioApi';
import type { ProjectEvolutionGraphResult } from '../../features/editor/visualAssets/studio/studioEvolutionBridge';

export const SHOWCASE_SANDBOX_PROJECT_ID = '00000';

export type VisualStudioWorkspaceTab =
  'director' | 'composer' | 'gallery' | 'cover' | 'style_explore' | 'codex' | 'publish';

export const DEFAULT_SCOPE_PREFS: VisualDictionaryScopePreferences = {
  includeLocalAdultRail: false,
  linkSafeVisualBlurShield: false,
  enabledCommunityPackIds: [],
  enabledCodexSourceIds: [],
};

export const DEFAULT_AUTO_MOSAICS_HOOK: AutoMosaicsExternalHookConfig = {
  bundled: false,
  enabled: false,
  executablePath: null,
  extraArgs: [],
};

export function initialProjectScopedVisualState() {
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

export function initialProfileScopedVisualState() {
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

export interface VisualStudioState {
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
