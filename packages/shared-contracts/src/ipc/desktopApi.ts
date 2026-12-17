import type { GatewayClaimsDesktopApi } from '../contracts/piDialoguePorts';
import type { CreateAgentSessionInput } from './agentSessionTypes';
type DesktopSessionPermMode = 'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto';
import type {
  AgentBehaviorMode,
  AgentSkillInfo,
  AgyBridgeConsentResult,
  AgyBridgeConsentValue,
  AgyBridgeRevokeResult,
  AgyBridgeStatusView,
  AgyTextAgentDisableResult,
  AgyTextAgentEnableResult,
  AgyTextAgentStatusView,
  ApplyAuthorProfileNoteInput,
  ApplyAuthorProfileNoteResult,
  ApplyCardPresetIpcInput,
  ApplyCardPresetIpcResult,
  AssetRecord,
  AssetUpsertInput,
  AtlasEcosystemApi,
  AtlasWorkspaceApi,
  AuditRescueGuardReport,
  AuditRescueRequest,
  AuditRescueResult,
  AuthorApplyInput,
  AuthorApplyResult,
  AuthorDecideInput,
  AuthorDecideResult,
  AuthorDetailResult,
  AuthorRepairIndexInput,
  AuthorRepairIndexResult,
  AuthorReviseChoicesInput,
  AuthorSessionPendingResult,
  AuthorStageInput,
  AuthorStageResult,
  BalancedAskCategory,
  BinaryFilePayload,
  BookDistributionProfile,
  ChapterDerivationStatusResult,
  ChapterSwipesDesktopApi,
  CharacterGraphGetDualTrackSnapshotInput,
  CharacterGraphGetDualTrackSnapshotResult,
  ChatGPTDesktopApi,
  CheckPreWriteReadinessInput,
  CliBridgeConsentValue,
  CliBridgeConsentView,
  CliDiscoveryInput,
  CliDiscoveryResult,
  CliProtocol,
  CodexLoginOperationInput,
  CodexLoginStartInput,
  CodexLoginView,
  CommitSceneGraphStructureInput,
  CommitSceneGraphStructureResult,
  CompileRevisionIntentInput,
  CompileRevisionIntentResult,
  CraftCard,
  CraftCardDeleteInput,
  CraftCardDeleteResult,
  CraftCardListInput,
  CraftCardPatchInput,
  CraftCardPatchResult,
  CraftCardReviewInput,
  CraftCardReviewResult,
  CraftCardSummary,
  CraftDistillLedger,
  CraftDistillProgressEvent,
  CraftDistillRunInput,
  CraftDistillRunResult,
  CraftDistillStatusInput,
  CraftKbDesktopApi,
  CraftMergeReview,
  CraftMergeReviewListInput,
  CraftMergeReviewResolveInput,
  CraftMergeReviewResolveResult,
  CraftRebuildResult,
  CraftTerm,
  CraftTermApproveResult,
  CraftTermListInput,
  CraftTermMergeInput,
  CraftTermMergeResult,
  DeconApproveReviewInput,
  DeconApproveReviewResult,
  DeconConfirmRerunInput,
  DeconConfirmRerunResult,
  DeconCreateInput,
  DeconCreateResult,
  DeconDeleteResult,
  DeconExportPlotRulerInput,
  DeconExportPlotRulerResult,
  DeconExportStyleInput,
  DeconExportStyleResult,
  DeconJob,
  DeconJobDetail,
  DeconJobIdInput,
  DeconListInput,
  DeconListPlotRulerSourcesInput,
  DeconListPlotRulerSourcesResult,
  DeconProductsInput,
  DeconProductsResult,
  DeconProgressEvent,
  DeconReportsInput,
  DeconReportsResult,
  DeconStartInput,
  DeconStartResult,
  DeconTransitionResult,
  DeepInquiryDesktopApi,
  DeleteAgentSessionResult,
  DeleteDeepInquiryRunResult,
  DeleteDeepReadingSessionResult,
  DeleteImpactReport,
  DocParserProbeResult,
  DocumentParseAction,
  DocumentParseAssetView,
  DocumentParseState,
  DocumentParseTarget,
  EmbeddingSettingsDesktopApi,
  EnhancedGenerationRuntimeApi,
  EpisodeBatchFindingSeverity,
  EpisodeBatchReviewReport,
  EpisodeBatchReviewRequest,
  ExecuteChapterRollbackInput,
  ExecuteChapterRollbackResult,
  ExecuteSafeDeleteInput,
  ExecuteSafeDeleteResult,
  FileTreeEntry,
  FocusedStateRepairDesktopApi,
  GenerateTextPayload,
  GetCardSchemaIpcInput,
  GetCardSchemaIpcResult,
  GitBranchListResult,
  GitBranchSwitchInput,
  GitBranchSwitchResult,
  GitCommitEntry,
  GitFileAtCommitDetail,
  GitFileDiff,
  GitFileDiffAtCommitInput,
  GitRestoreResult,
  GlobalMaterialLibraryInitializationInput,
  GlobalMaterialLibraryInitializationResult,
  GlobalMaterialLibraryStatus,
  GoogleCredentialSelection,
  GoogleCredentialView,
  ImportFilesResult,
  ImportedFont,
  IndexStatus,
  LeaderPersonaConfig,
  LintApplyFixResult,
  LintClassifyResult,
  LintFixPatch,
  LintModelProbeResult,
  LintScanFullResult,
  ListInterruptedWorkInput,
  ListInterruptedWorkResult,
  ListRemoteModelsRequest,
  ListTrashEntriesInput,
  LocalLlamaResourcesDesktopApi,
  ManuscriptExportRequest,
  ManuscriptExportSnapshot,
  MaterialChangedEvent,
  MaterialDeleteResult,
  MaterialDetail,
  MaterialProvenancePatchInput,
  MaterialProvenancePatchResult,
  MaterialReingestResult,
  MaterialSummary,
  MaterialUpdateNameInput,
  MaterialUpdateNameResult,
  MaterialsImportInput,
  MaterialsImportOnlineInput,
  MaterialsImportOnlineResult,
  MaterialsImportResult,
  MaterialsListInput,
  MaterialsSearchOnlineInput,
  McpEntryServerView,
  MethodologyRecommendationPayload,
  MineruResourcesDesktopApi,
  ModelConfig,
  ModelRef,
  ObservabilityDesktopApi,
  OnlineSourceHit,
  OpenRouterDesktopApi,
  ParseInboxDocInput,
  ParseInboxDocResult,
  ParticipationGear,
  PreWriteReadinessIpcResult,
  PresetHubDesktopApi,
  PreviewDeleteImpactInput,
  ProduceReportCandidatesInput,
  ProduceReportCandidatesResult,
  ProjectHydrationProgressEvent,
  ProjectLeaderPersonaOverride,
  ProjectLifecycleResult,
  ProjectMutationResult,
  ProjectSearchResult,
  ProjectShellSnapshot,
  ReExtractChapterResult,
  ReadScenePlanDocumentInput,
  ReadScenePlanDocumentResult,
  ReconcileChaptersMetaResult,
  RecoverInterruptedWorkInput,
  RecoverInterruptedWorkResult,
  RegisteredProject,
  RemoteModel,
  RerankPayload,
  RerankResponse,
  RerankerResourcesDesktopApi,
  ResearchCandidateBodyInput,
  ResearchCandidateBodyResult,
  ResearchConfigSave,
  ResearchConfigView,
  ResearchContextQueryInput,
  ResearchContextQueryResult,
  ResearchManagedToolActionInput,
  ResearchManagedToolsSnapshot,
  ResearchProxyTestInput,
  ResearchProxyTestResult,
  ResolveInboxAttachmentInput,
  ResolveInboxAttachmentResult,
  ResolveQuestionAnswer,
  RestoreTrashEntryInput,
  RestoreTrashEntryResult,
  ResumeBgTaskInput,
  ResumeBgTaskResult,
  ResumeChapterChainInput,
  ResumeTurnInput,
  RunChapterChainInput,
  RunChapterChainSummary,
  SaveBase64ImageInput,
  SaveCardSchemaIpcInput,
  SaveCardSchemaIpcResult,
  SavedImageFile,
  ScenePlanChangeInput,
  ScenePlanChangeResult,
  SdkNwmSettingsDesktopApi,
  SkillPackageInfo,
  SourceLifecycleDesktopApi,
  SourceUpdateDesktopApi,
  StaleChapterNoticeItem,
  StoreAttachmentDescriptionInput,
  StoreAttachmentDescriptionResult,
  StoryRebuildResult,
  StreamAgentMessageResult,
  TaskPresetMutationResult,
  TaskPresetSummary,
  TaskRecord,
  TaskUpsertInput,
  TavernCompatPushEvent,
  TavernCompileMatrixRequest,
  TavernCompileMatrixResult,
  TavernMutateAssetRequest,
  TavernMutateAssetResult,
  TavernQueryRequest,
  TavernQueryResult,
  TavernResolveAllowlistRequest,
  TavernResolveAllowlistResult,
  TavernSandboxPanelRequest,
  TavernSandboxPanelResult,
  TavernSaveBindingRequest,
  TavernSaveBindingResult,
  TavernTriggerButtonRequest,
  TavernTriggerButtonResult,
  TextGenerationResponse,
  TrashManifest,
  UpdateCheckResult,
  UpdateEvent,
  UsageClearResult,
  UsageOverview,
  UserPreferencesConfig,
  VisionCanaryResult,
  WindowMaterialState,
  WorkbenchChildRoundTarget,
  WorkbenchDesktopApi,
  WorldChangedEvent,
  WorldCustomTableDeleteRequest,
  WorldCustomTableDeleteResponse,
  WorldCustomTableDetailRequest,
  WorldCustomTableDetailResponse,
  WorldCustomTableMutateRequest,
  WorldCustomTableMutateResponse,
  WorldCustomTableUpsertRequest,
  WorldCustomTableUpsertResponse,
  WorldCustomTablesListRequest,
  WorldCustomTablesListResponse,
  WorldOverview,
  WorldOverviewRequest,
  WorldSimV2DesktopApi,
  WorldSliceDetail,
  WorldSliceDetailRequest,
  WorldSubjectDetail,
  WorldSubjectDetailRequest,
  WritingPreset,
  WritingRulesConfig,
} from '../index';
import type { WindowTrayDesktopApi } from '../contracts/windowTray';
import type {
  CraftCrystallizeLearnedSkillInput,
  CraftCrystallizeLearnedSkillResult,
  DeepInquiryBranchRulingInput,
  DeepInquiryBranchRulingResult,
  DeepInquiryGetLivingGapTreeInput,
  DeepInquiryGetLivingGapTreeResult,
  DeepInquiryListExpertProfilesInput,
  DeepInquiryListExpertProfilesResult,
  DeepInquiryPlanChangeInput,
  DeepInquiryPlanChangeResult,
  DeepInquiryReadingDagActionInput,
  DeepInquiryReadingDagActionResult,
  DeepInquiryUpdateLimitsInput,
  DeepInquiryUpdateLimitsResult,
  ExportManuscriptPdfPayload,
  ExportManuscriptPdfResult,
  RenameAgentSessionResult,
  SessionDeletePreviewResult,
} from '../ipc';
import type {
  BrowserResearchControlRequest,
  BrowserResearchControlResult,
  BrowserResearchListRequest,
  BrowserResearchListResult,
} from '../contracts/browser-research-ui';
import type {
  CardRelationsElectronAPI,
  CharacterGraphElectronAPI,
} from '../contracts/character-graph-bridge';
import type { GitRestoreInput } from '../contracts/git-restore';
import type { ImageStudioApi } from '../contracts/image-studio';
import type { PromiseWorkspaceDesktopApi } from '../contracts/promise-author-workspace';
import type { PickPublishToolPathInput, PickPublishToolPathResult } from '../contracts/publish';
import type {
  WorkbenchLocalSessionInput,
  WorkbenchLocalSessionResult,
  WorkbenchRecallBasis,
  WorkbenchRecallEvidenceInput,
  WorkbenchRecallEvidenceResult,
  WorkbenchRecallQueryInput,
  WorkbenchRecallQueryResult,
  WorkbenchRecallReadResult,
} from '../contracts/workbench-recall';
import type {
  AuditChapterPovIpcInput,
  AuditChapterPovIpcResult,
  BuildVolumeRetrospectiveIpcInput,
  DrawVariantsSessionDto,
  EntityRenamePreviewDto,
  ExecuteEntityRenameIpcInput,
  ExecuteEntityRenameIpcResult,
  ExecuteTurnReverseUndoIpcInput,
  ExecuteTurnReverseUndoIpcResult,
  FinalContextSnapshotsClearInput,
  FinalContextSnapshotsClearResult,
  FinalContextSnapshotsListInput,
  FinalContextSnapshotsListResult,
  ForeshadowFooterReminderDto,
  ForeshadowFooterReminderIpcInput,
  ForeshadowGanttIpcInput,
  ForeshadowGanttProjectionDto,
  ListTurnWriteJournalsIpcInput,
  ListTurnWriteJournalsIpcResult,
  NextVolumeOpeningContextDto,
  NextVolumeOpeningContextIpcInput,
  PreviewEntityRenameIpcInput,
  RunDrawVariantsIpcInput,
  SelectDrawVariantIpcInput,
  SelectDrawVariantIpcResult,
  StyleDiffRecordInput,
  StyleDiffRecordResult,
  StyleProfileGetInput,
  StyleProfileGetResult,
  StyleSampleReviewInput,
  StyleSampleReviewResult,
  StyleSamplesListInput,
  StyleSamplesListResult,
  UndoEntityRenameIpcInput,
  UndoEntityRenameIpcResult,
  UpsertForeshadowIpcInput,
  UpsertForeshadowIpcResult,
  VolumeRetrospectiveRecordDto,
  ZeroLlmRecallPreviewIpcInput,
  ZeroLlmRecallPreviewIpcResult,
} from './cocreationKernelTypes';
import type {
  CompiledAuthorOpinionsBlock,
  HindsightDirective,
  HindsightDomain,
  HindsightMemoryStatus,
  HindsightMemoryUnit,
  HindsightMentalModel,
  HindsightMentalModelKey,
  HindsightPromoteScopeResult,
  HindsightRatingScope,
  HindsightReflectResult,
  HindsightRetainResult,
  HindsightRetractResult,
  HindsightScope,
} from '../contracts/hindsightMemory';
import type { BranchDryRunMergeReport, BranchMergeSelection } from '../contracts/deepInquiryBranch';
export type * from './cocreationKernelTypes';
import type {
  ElectronCreditNoticeResponse,
  ExternalMcpConfigSource,
  ExternalOpenPayload,
  ImportFileBufferEntry,
  LocalRuntimeProbeItem,
  PickedImportFile,
  PowerMonitorEventType,
  ReadFileChunkInput,
  ReadFileChunkResult,
  RunAuditRescueBridgeFn,
  RunEpisodeBatchReviewOutcome,
  SaveWritingRulesOutcome,
  SystemFontEntry,
  VisualStudioDesktopApi,
} from './desktopApiSharedTypes';
export type {
  ElectronCreditNoticeItem,
  ElectronCreditNoticeResponse,
  ExternalMcpConfigSource,
  ExternalOpenPayload,
  ImportFileBufferEntry,
  LocalRuntimeKind,
  LocalRuntimeProbeItem,
  PickedImportFile,
  PowerMonitorEventType,
  ReadFileChunkInput,
  ReadFileChunkResult,
  RunAuditRescueBridgeFn,
  RunAuditRescueOutcome,
  RunAuditRescueSinglePayload,
  RunAuditRescueTwoArgPayload,
  RunEpisodeBatchReviewOutcome,
  SaveWritingRulesOutcome,
  SystemFontEntry,
  VisualStudioDesktopApi,
} from './desktopApiSharedTypes';
type ChapterRuntimeApi = EnhancedGenerationRuntimeApi &
  FocusedStateRepairDesktopApi &
  ChapterSwipesDesktopApi;
export interface KeyEncryptionDiagnostics {
  available: boolean;
  platform: string;
  backend: string | null;
  reason: 'ok' | 'safe-storage-unavailable' | 'weak-linux-backend' | 'unknown';
  remediationCode:
    | 'none'
    | 'linux-keyring-unlock-required'
    | 'linux-headless-session-only'
    | 'os-encryption-unavailable';
  guidance?: string;
}
/** Single-source Desktop Preload API surface (25 domain namespaces, strictly <= 25 top-level keys). */
export interface ClosureDesktopApi {
  project: {
    pickProjectDirectory(): Promise<string | null>;
    pickProjectParent(): Promise<string | null>;
    createProjectDirectory(parentDir: string, name: string): Promise<string>;
    pickCoverImage(): Promise<string | null>;
    copyCoverImage(src: string, projectDir: string): Promise<string>;
    saveProjectMeta(
      projectDir: string,
      meta: Record<string, unknown>,
    ): Promise<ProjectMutationResult>;
    ensureProjectDocument(
      projectDir: string,
      meta: Record<string, unknown>,
    ): Promise<ProjectMutationResult>;
    syncChaptersMeta(
      projectDir: string,
      chapters: Array<{
        id: string;
        title: string;
        sort_order: number;
        status: string;
        word_count?: number;
        summary?: string;
        summary_source?: string;
        sections?: Array<{
          id: string;
          title?: string;
          sort_order: number;
          content_file: string;
          word_count?: number;
        }>;
        [key: string]: unknown;
      }>,
      baseChapterIds?: string[],
    ): Promise<ProjectMutationResult & { mergedChapterIds?: string[] }>;
    loadProjectMeta(projectDir: string): Promise<Record<string, unknown> | null>;
    loadProjectDocument(projectDir: string): Promise<Record<string, unknown> | null>;
    openProjectShell(projectPath: string): Promise<ProjectShellSnapshot | null>;
    reconcileChaptersMeta(
      projectPath: string,
      openEpoch?: number,
    ): Promise<ReconcileChaptersMetaResult | null>;
    onProjectHydrationProgress(cb: (evt: ProjectHydrationProgressEvent) => void): () => void;
    watchProject(projectDir: string): Promise<void>;
    unwatchProject(): Promise<void>;
    ensureProjectRegistration(input: {
      projectId?: string;
      name: string;
      type: 'novel' | 'script';
      localFingerprint: string;
      path?: string;
      coverImage?: string;
    }): Promise<{ projectId: string; name: string; type: string }>;
    listRegisteredProjects(): Promise<RegisteredProject[]>;
    touchProjectRegistration(input: {
      localFingerprint: string;
      coverImage?: string;
    }): Promise<void>;
    duplicateProject(projectPath: string, name: string): Promise<ProjectLifecycleResult>;
    renameProject(projectPath: string, name: string): Promise<ProjectLifecycleResult>;
    deleteProject(projectPath: string): Promise<ProjectLifecycleResult>;
    previewEntityRename(input: PreviewEntityRenameIpcInput): Promise<EntityRenamePreviewDto>;
    executeEntityRename(input: ExecuteEntityRenameIpcInput): Promise<ExecuteEntityRenameIpcResult>;
    undoEntityRename(input: UndoEntityRenameIpcInput): Promise<UndoEntityRenameIpcResult>;
  };
  fs: {
    importDocx(projectDir: string): Promise<string | null>;
    docxToHtml(fullPath: string): Promise<string | null>;
    docxToMarkdown(fullPath: string, projectDir: string): Promise<string | null>;
    readDirectory(projectDir: string, maxDepth?: number): Promise<FileTreeEntry[]>;
    deleteEntry(fullPath: string): Promise<boolean>;
    renameEntry(oldPath: string, newPath: string): Promise<boolean>;
    createEntry(fullPath: string, isDir: boolean): Promise<boolean>;
    readFile(fullPath: string): Promise<string | null>;
    readFileChunk(input: ReadFileChunkInput): Promise<ReadFileChunkResult | null>;
    searchProject(
      projectDir: string,
      query: string,
      maxResults?: number,
    ): Promise<ProjectSearchResult[]>;
    readFileBinary(fullPath: string): Promise<BinaryFilePayload | null>;
    writeFile(
      fullPath: string,
      content: string,
      expectedSavedContent?: string | null,
    ): Promise<boolean>;
    captureManuscriptExportSnapshot(
      input: ManuscriptExportRequest,
    ): Promise<ManuscriptExportSnapshot>;
    assertManuscriptExportSnapshotCurrent(snapshot: ManuscriptExportSnapshot): Promise<void>;
    exportManuscriptPdf(payload: ExportManuscriptPdfPayload): Promise<ExportManuscriptPdfResult>;
    wordCount(projectDir: string): Promise<number>;
    pathExists(fullPath: string): Promise<boolean>;
    saveBase64Image(projectDir: string, input: SaveBase64ImageInput): Promise<SavedImageFile>;
    moveProjectFile(
      projectDir: string,
      fromRelativePath: string,
      toRelativePath: string,
    ): Promise<string>;
    deleteProjectFile(projectDir: string, relativePath: string): Promise<boolean>;
    importFiles(
      projectDir: string,
      targetRelDir: string,
      sourcePaths: string[],
      allowedExtensions?: string[],
    ): Promise<string[] | ImportFilesResult>;
    pickImportFiles(options?: {
      allowedExtensions?: string[];
      multiSelections?: boolean;
    }): Promise<PickedImportFile[]>;
    importFileBuffers(
      projectDir: string,
      targetRelDir: string,
      files: ImportFileBufferEntry[],
      allowedExtensions?: string[],
    ): Promise<string[] | ImportFilesResult>;
    pathForFile(file: File): string;
    parseInboxDoc(input: ParseInboxDocInput): Promise<ParseInboxDocResult>;
    resolveInboxAttachment(
      input: ResolveInboxAttachmentInput,
    ): Promise<ResolveInboxAttachmentResult>;
    storeAttachmentDescription(
      input: StoreAttachmentDescriptionInput,
    ): Promise<StoreAttachmentDescriptionResult>;
    previewDeleteImpact(input: PreviewDeleteImpactInput): Promise<DeleteImpactReport>;
    executeSafeDelete(input: ExecuteSafeDeleteInput): Promise<ExecuteSafeDeleteResult>;
    rollbackLatestChapter(
      input: ExecuteChapterRollbackInput,
    ): Promise<ExecuteChapterRollbackResult>;
    listDeleteTrash(input: ListTrashEntriesInput): Promise<{ entries: TrashManifest[] }>;
    restoreDeleteTrash(input: RestoreTrashEntryInput): Promise<RestoreTrashEntryResult>;
  };
  chapter: ChapterRuntimeApi & {
    getIndexStatus(input: { projectId?: string }): Promise<IndexStatus>;
    rebuildStoryIndex(input: { projectId: string }): Promise<StoryRebuildResult>;
    runChapterChain(input: RunChapterChainInput): Promise<RunChapterChainSummary>;
    checkPreWriteReadiness(input: CheckPreWriteReadinessInput): Promise<PreWriteReadinessIpcResult>;
    resumeChapterChain(input: ResumeChapterChainInput): Promise<RunChapterChainSummary>;
    chapterDerivationStatus(input: {
      projectPath: string;
      chapterId?: string;
    }): Promise<ChapterDerivationStatusResult>;
    listStaleChapters(projectPath: string): Promise<StaleChapterNoticeItem[]>;
    reExtractChapter(input: {
      projectPath: string;
      chapterId: string;
      autonomy?: 'readonly' | 'suggest' | 'auto';
    }): Promise<ReExtractChapterResult>;
    compileRevisionIntent(input: CompileRevisionIntentInput): Promise<CompileRevisionIntentResult>;
  };
  setting: {
    getCardSchema(input: GetCardSchemaIpcInput): Promise<GetCardSchemaIpcResult>;
    saveCardSchema(input: SaveCardSchemaIpcInput): Promise<SaveCardSchemaIpcResult>;
    applyCardPreset(input: ApplyCardPresetIpcInput): Promise<ApplyCardPresetIpcResult>;
    applyAuthorProfileNote(
      input: ApplyAuthorProfileNoteInput,
    ): Promise<ApplyAuthorProfileNoteResult>;
    readScenePlanDocument(input: ReadScenePlanDocumentInput): Promise<ReadScenePlanDocumentResult>;
    previewScenePlanChange(input: ScenePlanChangeInput): Promise<ScenePlanChangeResult>;
    commitScenePlanChange(input: ScenePlanChangeInput): Promise<ScenePlanChangeResult>;
    commitSceneGraphStructure(
      input: CommitSceneGraphStructureInput,
    ): Promise<CommitSceneGraphStructureResult>;
    syncField(
      projectPath: string,
      field: 'asset_cards',
      data: unknown,
    ): Promise<
      | { status: 'written'; document: Record<string, unknown>; sourceRevision: string }
      | { status: 'written-read-failed'; reason: string }
    >;
    syncField(projectPath: string, field: string, data: unknown): Promise<void>;
    applyAgentFieldPatch(projectPath: string, fieldPatch: unknown): Promise<unknown>;
    toggleFieldLock(projectPath: string, field: string): Promise<void>;
    readPromiseWorkspace: PromiseWorkspaceDesktopApi['read'];
    commitPromiseWorkspace: PromiseWorkspaceDesktopApi['commit'];
    openPromiseSource: PromiseWorkspaceDesktopApi['openSource'];
    loadWritingRules(projectPath: string): Promise<WritingRulesConfig>;
    saveWritingRules(
      projectPath: string,
      rules: Partial<WritingRulesConfig> | Record<string, unknown>,
      options?: { confirmedByUser?: boolean },
    ): Promise<SaveWritingRulesOutcome>;
    initProjectContentMode(
      projectPath: string,
      mode: 'all_ages' | 'r18',
    ): Promise<{ ok: true; rules: WritingRulesConfig }>;
    listWritingPresets(
      scope?: string | { projectDir?: string; projectPath?: string; allowAdult?: boolean },
    ): Promise<WritingPreset[]>;
    loadWritingPreset(
      presetId: string,
      scope?: string | { projectDir?: string; projectPath?: string; allowAdult?: boolean },
    ): Promise<WritingPreset | null>;
    saveWritingPreset(
      preset: Partial<WritingPreset> & { presetId: string; name: string },
      scope?: string | { projectDir?: string; projectPath?: string; allowAdult?: boolean },
    ): Promise<WritingPreset>;
    deleteWritingPreset(
      presetId: string,
      scope?: string | { projectDir?: string; projectPath?: string; allowAdult?: boolean },
    ): Promise<{ deleted: boolean }>;
    loadGlobalLeaderPersona(): Promise<LeaderPersonaConfig>;
    saveGlobalLeaderPersona(
      config: Partial<LeaderPersonaConfig> | Record<string, unknown>,
    ): Promise<LeaderPersonaConfig>;
    loadProjectLeaderPersona(projectPath: string): Promise<ProjectLeaderPersonaOverride>;
    saveProjectLeaderPersona(
      projectPath: string,
      override: Partial<ProjectLeaderPersonaOverride> | Record<string, unknown>,
    ): Promise<ProjectLeaderPersonaOverride>;
    resolveEffectiveLeaderPersona(projectPath?: string): Promise<LeaderPersonaConfig>;
    runEpisodeBatchReview(
      projectPath: string,
      request?: Partial<EpisodeBatchReviewRequest> | Record<string, unknown>,
    ): Promise<RunEpisodeBatchReviewOutcome>;
    runAuditRescue: RunAuditRescueBridgeFn;
  };
  atlas: AtlasWorkspaceApi &
    AtlasEcosystemApi & {
      listSyncConflicts(input: {
        projectPath: string;
        requestId: string;
        status?: 'open' | 'resolved' | 'dismissed' | 'all';
      }): Promise<unknown>;
      resolveSyncConflict(input: {
        projectPath: string;
        requestId: string;
        conflictId: string;
        resolution: 'resolved' | 'dismissed';
        note?: string;
      }): Promise<unknown>;
      clearSyncConflicts(input: {
        projectPath: string;
        requestId: string;
        onlyClosed?: boolean;
      }): Promise<unknown>;
    };
  characterGraph: CharacterGraphElectronAPI &
    CardRelationsElectronAPI & {
      saveCharacterGraphExport(contents: string): Promise<'saved' | 'cancelled'>;
      getDualTrackSnapshot(
        input: CharacterGraphGetDualTrackSnapshotInput,
      ): Promise<CharacterGraphGetDualTrackSnapshotResult>;
    };
  world: {
    worldOverview(input: WorldOverviewRequest): Promise<WorldOverview>;
    worldSliceDetail(input: WorldSliceDetailRequest): Promise<WorldSliceDetail>;
    worldSubjectDetail(input: WorldSubjectDetailRequest): Promise<WorldSubjectDetail>;
    onWorldChanged(callback: (event: WorldChangedEvent) => void): () => void;
    worldCustomTablesList(
      input: WorldCustomTablesListRequest,
    ): Promise<WorldCustomTablesListResponse>;
    worldCustomTableDetail(
      input: WorldCustomTableDetailRequest,
    ): Promise<WorldCustomTableDetailResponse>;
    worldCustomTableUpsert(
      input: WorldCustomTableUpsertRequest,
    ): Promise<WorldCustomTableUpsertResponse>;
    worldCustomTableMutate(
      input: WorldCustomTableMutateRequest,
    ): Promise<WorldCustomTableMutateResponse>;
    worldCustomTableDelete(
      input: WorldCustomTableDeleteRequest,
    ): Promise<WorldCustomTableDeleteResponse>;
    getForeshadowFooterReminder(
      input: ForeshadowFooterReminderIpcInput,
    ): Promise<ForeshadowFooterReminderDto>;
    getForeshadowGantt(input: ForeshadowGanttIpcInput): Promise<ForeshadowGanttProjectionDto>;
    upsertForeshadowItem(input: UpsertForeshadowIpcInput): Promise<UpsertForeshadowIpcResult>;
    buildVolumeRetrospective(
      input: BuildVolumeRetrospectiveIpcInput,
    ): Promise<VolumeRetrospectiveRecordDto>;
    getVolumeRetrospective(input: {
      projectPath: string;
      projectId?: string;
      volumeId: string;
      targetChapterId?: string | null;
    }): Promise<VolumeRetrospectiveRecordDto | null>;
    updateVolumeRetrospectiveNotes(input: {
      projectPath: string;
      projectId?: string;
      sessionId?: string;
      volumeId: string;
      authorHighlights?: readonly string[];
      nextVolumeMandates?: readonly string[];
      ratingScope?: 'general' | 'adult_only';
      targetChapterId?: string | null;
      permissionMode?: 'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto';
    }): Promise<VolumeRetrospectiveRecordDto | null>;
    getNextVolumeOpeningContext(
      input: NextVolumeOpeningContextIpcInput,
    ): Promise<NextVolumeOpeningContextDto | null>;
    auditChapterPov(input: AuditChapterPovIpcInput): Promise<AuditChapterPovIpcResult>;
  };
  worldSimV2: WorldSimV2DesktopApi;
  agent: GatewayClaimsDesktopApi & {
    onToolEvent(callback: (data: { type: string; [key: string]: unknown }) => void): () => void;
    readWorkbenchRecall(input: WorkbenchRecallBasis): Promise<WorkbenchRecallReadResult>;
    queryWorkbenchRecall(input: WorkbenchRecallQueryInput): Promise<WorkbenchRecallQueryResult>;
    cancelWorkbenchRecall(input: {
      basis: WorkbenchRecallBasis;
      requestId: string;
    }): Promise<{ cancelled: boolean }>;
    readWorkbenchRecallEvidence(
      input: WorkbenchRecallEvidenceInput,
    ): Promise<WorkbenchRecallEvidenceResult>;
    ensureWorkbenchLocalSession(
      input: WorkbenchLocalSessionInput,
    ): Promise<WorkbenchLocalSessionResult>;
    createAgentSession(input: CreateAgentSessionInput): Promise<unknown>;
    getAgentSession(id: string, projectPath?: string): Promise<unknown>;
    setAgentSessionMode(
      sessionId: string,
      projectPath: string | undefined,
      mode: DesktopSessionPermMode,
    ): Promise<{ ok: boolean; mode?: DesktopSessionPermMode }>;
    setAgentSessionBehaviorMode(
      sessionId: string,
      projectPath: string | undefined,
      behaviorMode: AgentBehaviorMode,
    ): Promise<{ ok: boolean }>;
    setAgentSessionCreationMode(
      sessionId: string,
      projectPath: string | undefined,
      creationMode: boolean,
    ): Promise<{ ok: boolean }>;
    setAgentSessionParticipationGear(
      sessionId: string,
      projectPath: string | undefined,
      gear: ParticipationGear,
      options?: { balancedAskCategories?: BalancedAskCategory[]; trustAdjudication?: boolean },
    ): Promise<{ ok: boolean }>;
    listAgentSessions(projectPath?: string, opts?: { includeAllRoles?: boolean }): Promise<unknown>;
    listAgentBgTasks(projectPath: string): Promise<unknown>;
    resumeAgentBgTask(input: ResumeBgTaskInput): Promise<ResumeBgTaskResult>;
    listInterruptedWork(input?: ListInterruptedWorkInput): Promise<ListInterruptedWorkResult>;
    recoverInterruptedWork(
      input: RecoverInterruptedWorkInput,
    ): Promise<RecoverInterruptedWorkResult>;
    getSessionDeletePreview(
      id: string,
      projectPath?: string,
      opts?: { cascade?: boolean },
    ): Promise<SessionDeletePreviewResult>;
    deleteAgentSession(
      id: string,
      projectPath?: string,
      opts?: { cascade?: boolean; deleteDrafts?: boolean },
    ): Promise<DeleteAgentSessionResult>;
    renameAgentSession(
      id: string,
      title: string,
      projectPath?: string,
    ): Promise<RenameAgentSessionResult>;
    truncateAgentSession(
      sessionId: string,
      messageId: string,
    ): Promise<
      | { ok: true; removed: number }
      | { ok: false; reason: 'not-found' | 'running' | 'tool-activity' }
    >;
    streamAgentMessage(input: {
      sessionId: string;
      content: string;
      attachments?: unknown[];
      childRoundTarget?: WorkbenchChildRoundTarget;
      childRoundActionId?: string;
      resumeTurn?: ResumeTurnInput;
    }): Promise<StreamAgentMessageResult>;
    onAgentStreamEvent(callback: (event: { type: string; data: unknown }) => void): () => void;
    onImageRelayProgress(
      callback: (progress: { current: number; total: number }) => void,
    ): () => void;
    resolveAgentConfirmation(
      sessionId: string,
      callId: string,
      approved: boolean,
    ): Promise<unknown>;
    resolveAgentQuestion(
      sessionId: string,
      questionId: string,
      answer: ResolveQuestionAnswer,
      projectPath?: string,
    ): Promise<unknown>;
    listAgentPendingQuestions(sessionId: string, projectPath?: string): Promise<unknown>;
    listAgentSkills(projectPath: string): Promise<AgentSkillInfo[]>;
    getMethodologyRecommendation(
      projectPath: string,
      sessionId?: string,
    ): Promise<MethodologyRecommendationPayload | null>;
    executeAgentSkill(sessionId: string, skillName: string, request?: unknown): Promise<unknown>;
    readAgentNativeHistory(
      sessionId: string,
      options?: { cursor?: string; limit?: number },
    ): Promise<unknown>;
    forkAgentSession(sessionId: string, nativeEntryId: string): Promise<unknown>;
    listAgentContinuations(sessionId: string): Promise<unknown>;
    restoreAgentContinuation(sessionId: string, continuationId: string): Promise<unknown>;
    abortAgentRun(sessionId: string): Promise<boolean>;
    compactAgentSession(sessionId: string): Promise<boolean>;
    listSkillPackages(projectPath?: string): Promise<SkillPackageInfo[]>;
    setPackageEnabled(packageName: string, enabled: boolean): Promise<{ ok: boolean }>;
    setSkillEnabled(
      packageName: string,
      skillName: string,
      enabled: boolean,
    ): Promise<{ ok: boolean }>;
    runDrawVariants(input: RunDrawVariantsIpcInput): Promise<DrawVariantsSessionDto>;
    selectDrawVariant(input: SelectDrawVariantIpcInput): Promise<SelectDrawVariantIpcResult>;
    listTurnWriteJournals(
      input: ListTurnWriteJournalsIpcInput,
    ): Promise<ListTurnWriteJournalsIpcResult>;
    executeTurnReverseUndo(
      input: ExecuteTurnReverseUndoIpcInput,
    ): Promise<ExecuteTurnReverseUndoIpcResult>;
  };
  workbench: WorkbenchDesktopApi & {
    setNativeWorkbenchMode(input: {
      projectPath: string;
      sessionId: string;
      state: 'discussion' | 'execution';
    }): Promise<import('../contracts/workbench').WorkbenchAuthority>;
    cancelMessage(
      input: import('../contracts/workbench').WorkbenchCancelMessageInput,
    ): Promise<import('../contracts/workbench').WorkbenchCancelMessageResult>;
    previewZeroLlmRecall(
      input: ZeroLlmRecallPreviewIpcInput,
    ): Promise<ZeroLlmRecallPreviewIpcResult>;
    listFinalContextSnapshots(
      input: FinalContextSnapshotsListInput,
    ): Promise<FinalContextSnapshotsListResult>;
    clearFinalContextSnapshots(
      input: FinalContextSnapshotsClearInput,
    ): Promise<FinalContextSnapshotsClearResult>;
  };
  mcp: {
    listServers(projectPath: string): Promise<McpEntryServerView[]>;
    discoverExternalConfigs?(): Promise<ExternalMcpConfigSource[]>;
  };
  models: {
    canaryProbeVision(ref: ModelRef): Promise<VisionCanaryResult>;
    generateText(payload: GenerateTextPayload): Promise<TextGenerationResponse>;
    rerank(payload: RerankPayload): Promise<RerankResponse>;
    listRemoteModels(request: ListRemoteModelsRequest): Promise<RemoteModel[]>;
    discoverCliProvider(input: CliDiscoveryInput): Promise<CliDiscoveryResult>;
    probeLocalRuntimes?(): Promise<LocalRuntimeProbeItem[]>;
    discoverCodexImageModels(input: { providerId: string }): Promise<CliDiscoveryResult>;
    startCodexImageLogin(input: CodexLoginStartInput): Promise<CodexLoginView>;
    getCodexImageLoginStatus(input: CodexLoginOperationInput): Promise<CodexLoginView>;
    cancelCodexImageLogin(input: CodexLoginOperationInput): Promise<CodexLoginView>;
    getChatGPTSnapshot: ChatGPTDesktopApi['getChatGPTSnapshot'];
    startChatGPTLogin: ChatGPTDesktopApi['startChatGPTLogin'];
    cancelChatGPTLogin: ChatGPTDesktopApi['cancelChatGPTLogin'];
    selectChatGPTConnection: ChatGPTDesktopApi['selectChatGPTConnection'];
    disconnectChatGPTConnection: ChatGPTDesktopApi['disconnectChatGPTConnection'];
    deleteChatGPTConnection: ChatGPTDesktopApi['deleteChatGPTConnection'];
    refreshChatGPTModels: ChatGPTDesktopApi['refreshChatGPTModels'];
    openChatGPTUsage: ChatGPTDesktopApi['openChatGPTUsage'];
    acknowledgeChatGPTPlanNotice: ChatGPTDesktopApi['acknowledgeChatGPTPlanNotice'];
    openrouterGetSnapshot: OpenRouterDesktopApi['getSnapshot'];
    openrouterSignIn: OpenRouterDesktopApi['signIn'];
    openrouterCancelSignIn: OpenRouterDesktopApi['cancelSignIn'];
    openrouterSignOut: OpenRouterDesktopApi['signOut'];
    openrouterListDecisionModels: OpenRouterDesktopApi['listDecisionModels'];
    openrouterSyncConnection: OpenRouterDesktopApi['syncConnection'];
    getCliBridgeConsent(protocol: CliProtocol): Promise<CliBridgeConsentView>;
    setCliBridgeConsent(
      protocol: CliProtocol,
      value: CliBridgeConsentValue,
    ): Promise<CliBridgeConsentView>;
    agyBridgeStatus(): Promise<AgyBridgeStatusView>;
    agyBridgeSetConsent(input: { consent: AgyBridgeConsentValue }): Promise<AgyBridgeConsentResult>;
    agyBridgeRevoke(): Promise<AgyBridgeRevokeResult>;
    agyTextAgentStatus(): Promise<AgyTextAgentStatusView>;
    agyTextAgentEnable(): Promise<AgyTextAgentEnableResult>;
    agyTextAgentDisable(): Promise<AgyTextAgentDisableResult>;
    usageOverview(): Promise<UsageOverview>;
    usageClear(): Promise<UsageClearResult>;
  };
  localMl: {
    embeddingRead: EmbeddingSettingsDesktopApi['read'];
    embeddingCommand: EmbeddingSettingsDesktopApi['command'];
    embeddingReadGlobalBudget: EmbeddingSettingsDesktopApi['readGlobalBudget'];
    embeddingUpdateGlobalBudget: EmbeddingSettingsDesktopApi['updateGlobalBudget'];
    embeddingOnChanged: EmbeddingSettingsDesktopApi['onChanged'];
    sdkNwmRead: SdkNwmSettingsDesktopApi['read'];
    sdkNwmCommand: SdkNwmSettingsDesktopApi['command'];
    sdkNwmBuildIndex: SdkNwmSettingsDesktopApi['buildIndex'];
    sdkNwmCancelIndex: SdkNwmSettingsDesktopApi['cancelIndex'];
    sdkNwmOnChanged: SdkNwmSettingsDesktopApi['onChanged'];
    rerankerRead: RerankerResourcesDesktopApi['read'];
    rerankerCommand: RerankerResourcesDesktopApi['command'];
    rerankerOnChanged: RerankerResourcesDesktopApi['onChanged'];
    llamaGetStatus: LocalLlamaResourcesDesktopApi['getStatus'];
    llamaDownload: LocalLlamaResourcesDesktopApi['download'];
    llamaDownloadRuntime: LocalLlamaResourcesDesktopApi['downloadRuntime'];
    llamaCancelDownload: LocalLlamaResourcesDesktopApi['cancelDownload'];
    llamaLoad: LocalLlamaResourcesDesktopApi['load'];
    llamaUnload: LocalLlamaResourcesDesktopApi['unload'];
    llamaBindDefault: LocalLlamaResourcesDesktopApi['bindDefault'];
    llamaOnProgress: LocalLlamaResourcesDesktopApi['onProgress'];
  };
  research: MineruResourcesDesktopApi & {
    getDocumentParseState(target: DocumentParseTarget): Promise<DocumentParseState>;
    runDocumentParseAction(input: DocumentParseAction): Promise<DocumentParseState>;
    getDocumentParseAsset(
      target: DocumentParseTarget,
      jobId: string,
      assetToken: string,
    ): Promise<DocumentParseAssetView>;
    probeResearchDocParser(): Promise<DocParserProbeResult>;
    testResearchProxy(input: ResearchProxyTestInput): Promise<ResearchProxyTestResult>;
    browserResearchList(input: BrowserResearchListRequest): Promise<BrowserResearchListResult>;
    browserResearchControl(
      input: BrowserResearchControlRequest,
    ): Promise<BrowserResearchControlResult>;
    getResearchManagedToolsStatus(): Promise<ResearchManagedToolsSnapshot>;
    runResearchManagedToolAction(
      input: ResearchManagedToolActionInput,
    ): Promise<ResearchManagedToolsSnapshot>;
    onResearchManagedToolsProgress(
      cb: (snapshot: ResearchManagedToolsSnapshot) => void,
    ): () => void;
    authorSessionPending(
      projectPath: string,
      sessionId: string,
    ): Promise<AuthorSessionPendingResult>;
    authorReviseChoices(input: AuthorReviseChoicesInput): Promise<AuthorStageResult>;
    authorDetail(projectPath: string, proposalId: string): Promise<AuthorDetailResult | undefined>;
    authorStage(input: AuthorStageInput): Promise<AuthorStageResult>;
    authorDecide(input: AuthorDecideInput): Promise<AuthorDecideResult>;
    authorApply(input: AuthorApplyInput): Promise<AuthorApplyResult>;
    authorRepairIndex(input: AuthorRepairIndexInput): Promise<AuthorRepairIndexResult>;
    authorListProducerProposals(
      projectPath: string,
      activityId: string,
    ): Promise<
      readonly { proposalId: string; version: number; manifestHash: string; payloadJson: string }[]
    >;
  };
  deepInquiry: DeepInquiryDesktopApi & {
    deleteDeepInquiryRun(input: {
      projectPath: string;
      runId: string;
    }): Promise<DeleteDeepInquiryRunResult>;
    deleteDeepReadingSession(input: {
      projectPath: string;
      sessionId: string;
    }): Promise<DeleteDeepReadingSessionResult>;
    getLivingGapTree(
      input: DeepInquiryGetLivingGapTreeInput,
    ): Promise<DeepInquiryGetLivingGapTreeResult>;
    updateLimits(input: DeepInquiryUpdateLimitsInput): Promise<DeepInquiryUpdateLimitsResult>;
    planChange(input: DeepInquiryPlanChangeInput): Promise<DeepInquiryPlanChangeResult>;
    branchRuling(input: DeepInquiryBranchRulingInput): Promise<DeepInquiryBranchRulingResult>;
    readingDagAction(
      input: DeepInquiryReadingDagActionInput,
    ): Promise<DeepInquiryReadingDagActionResult>;
    listExpertProfiles(
      input?: DeepInquiryListExpertProfilesInput,
    ): Promise<DeepInquiryListExpertProfilesResult>;
    branchDryRun(input: {
      projectPath: string;
      runId: string;
      selection?: BranchMergeSelection;
    }): Promise<{ ok: boolean; report?: BranchDryRunMergeReport; error?: string }>;
    branchMerge(input: {
      projectPath: string;
      runId: string;
      selection?: BranchMergeSelection;
      requireCleanDirectMerge?: boolean;
      commitMessage?: string;
      deleteBranchAfter?: boolean;
    }): Promise<{
      ok: boolean;
      reason?: string;
      report?: BranchDryRunMergeReport;
      mergeCommitOid?: string;
      preMergeSnapshotOid?: string;
      writtenPaths?: string[];
      deletedPaths?: string[];
      globalProposalsToSurface?: Array<{
        opId: string;
        summary: string;
        content: string;
        domain?: string;
        createdAt: string;
        payload: Record<string, unknown>;
      }>;
      error?: string;
    }>;
    branchDiscard(input: {
      projectPath: string;
      runId: string;
    }): Promise<{ ok: boolean; branchName?: string; refDeleted?: boolean; error?: string }>;
  };
  craft: CraftKbDesktopApi & {
    rebuildCraftKb(): Promise<CraftRebuildResult>;
    craftDistillRun(input: CraftDistillRunInput): Promise<CraftDistillRunResult>;
    craftDistillStatus(input: CraftDistillStatusInput): Promise<CraftDistillLedger[]>;
    craftCardList(input: CraftCardListInput): Promise<CraftCardSummary[]>;
    craftCardGet(input: { cardId: string }): Promise<CraftCard | null>;
    craftCardPatch(input: CraftCardPatchInput): Promise<CraftCardPatchResult>;
    craftCardDelete(input: CraftCardDeleteInput): Promise<CraftCardDeleteResult>;
    craftCardReview(input: CraftCardReviewInput): Promise<CraftCardReviewResult>;
    craftMergeReviewList(input: CraftMergeReviewListInput): Promise<CraftMergeReview[]>;
    craftMergeReviewResolve(
      input: CraftMergeReviewResolveInput,
    ): Promise<CraftMergeReviewResolveResult>;
    craftTermList(input: CraftTermListInput): Promise<CraftTerm[]>;
    craftTermApprove(input: { termId: string }): Promise<CraftTermApproveResult>;
    craftTermMerge(input: CraftTermMergeInput): Promise<CraftTermMergeResult>;
    onCraftDistillProgress(callback: (event: CraftDistillProgressEvent) => void): () => void;
    listStyleSamples(input: StyleSamplesListInput): Promise<StyleSamplesListResult>;
    recordStyleDiff(input: StyleDiffRecordInput): Promise<StyleDiffRecordResult>;
    reviewStyleSample(input: StyleSampleReviewInput): Promise<StyleSampleReviewResult>;
    getStyleProfile(input: StyleProfileGetInput): Promise<StyleProfileGetResult>;
    crystallizeLearnedSkill(
      input: CraftCrystallizeLearnedSkillInput,
    ): Promise<CraftCrystallizeLearnedSkillResult>;
    hindsightList(input: {
      projectPath: string;
      chapterId?: string | null;
      domain?: HindsightDomain;
      status?: HindsightMemoryStatus | 'all';
      includeGlobal?: boolean;
    }): Promise<{
      sandboxShortCircuited: boolean;
      effectiveAllowAdult: boolean;
      directives: HindsightDirective[];
      activeUnits: HindsightMemoryUnit[];
      supersededUnits: HindsightMemoryUnit[];
      mentalModels: HindsightMentalModel[];
      selfEvolutionLedger: HindsightMemoryUnit[];
      timeline: Array<{
        unitId: string;
        supersededBy: string | null;
        canonicalKey: string;
        domain: HindsightDomain;
        scope: HindsightScope;
        ratingScope: HindsightRatingScope;
        status: HindsightMemoryStatus;
        content: string;
        proofCount: number;
        locked: boolean;
        updatedAtMs: number;
      }>;
    }>;
    hindsightRetain(input: {
      projectPath: string;
      content: string;
      positiveReplacement?: string | null;
      domain?: HindsightDomain;
      scope?: HindsightScope;
      ratingScope?: HindsightRatingScope;
      chapterId?: string | null;
      entityRefs?: string[];
      canonicalKey?: string;
      locked?: boolean;
      asDirective?: boolean;
      allowOverwriteLocked?: boolean;
    }): Promise<{
      ok: true;
      result: HindsightRetainResult;
      rebuiltModels: HindsightMentalModelKey[];
    }>;
    hindsightRetract(input: {
      projectPath: string;
      unitId?: string;
      directiveId?: string;
      reason?: string;
      recordAntiRelearnTombstone?: boolean;
      restoreSupersededId?: string;
    }): Promise<{ ok: true; result: HindsightRetractResult }>;
    hindsightPromoteScope(input: {
      projectPath: string;
      unitId: string;
      targetScope: HindsightScope;
      chapterId?: string | null;
    }): Promise<{ ok: true; result: HindsightPromoteScopeResult }>;
    hindsightToggleLock(input: {
      projectPath: string;
      unitId?: string;
      directiveId?: string;
      locked: boolean;
    }): Promise<{
      ok: true;
      unit: HindsightMemoryUnit | null;
      directive: HindsightDirective | null;
      locked: boolean;
      rebuiltModels: HindsightMentalModelKey[];
    }>;
    hindsightRestoreSuperseded(input: {
      projectPath: string;
      unitId: string;
      allowOverwriteLocked?: boolean;
    }): Promise<{
      ok: true;
      result: {
        restoredUnit: HindsightMemoryUnit;
        restoredDirective: HindsightDirective | null;
        displacedUnitIds: string[];
        displacedDirectiveIds: string[];
        rebuiltMentalModels: HindsightMentalModelKey[];
      };
    }>;
    hindsightReflectNow(input: {
      projectPath: string;
      modelKeys?: HindsightMentalModelKey[];
      forceRebuild?: boolean;
      includeGlobal?: boolean;
    }): Promise<{ ok: true; result: HindsightReflectResult }>;
    hindsightEffectiveBlock(input: {
      projectPath: string;
      query?: string;
      chapterId?: string | null;
      presentEntityIds?: string[];
      domains?: HindsightDomain[];
      maxChars?: number;
      includeGlobal?: boolean;
    }): Promise<CompiledAuthorOpinionsBlock>;
  };
  decon: {
    deconCreate(input: DeconCreateInput): Promise<DeconCreateResult>;
    deconStart(input: DeconStartInput): Promise<DeconStartResult>;
    deconPause(input: DeconJobIdInput): Promise<DeconTransitionResult>;
    deconCancel(input: DeconJobIdInput): Promise<DeconTransitionResult>;
    deconDelete(input: DeconJobIdInput): Promise<DeconDeleteResult>;
    deconGet(
      input: DeconJobIdInput & {
        projectId?: string;
        projectDir?: string;
        projectPath?: string;
        allowAdult?: boolean;
      },
    ): Promise<DeconJobDetail | null>;
    deconList(
      input: DeconListInput & {
        projectId?: string;
        projectDir?: string;
        projectPath?: string;
        allowAdult?: boolean;
      },
    ): Promise<DeconJob[]>;
    deconApproveReview(input: DeconApproveReviewInput): Promise<DeconApproveReviewResult>;
    deconProducts(
      input: DeconProductsInput & {
        projectId?: string;
        projectDir?: string;
        projectPath?: string;
        allowAdult?: boolean;
      },
    ): Promise<DeconProductsResult>;
    deconReports(
      input: DeconReportsInput & {
        projectId?: string;
        projectDir?: string;
        projectPath?: string;
        allowAdult?: boolean;
      },
    ): Promise<DeconReportsResult>;
    deconExportStyle(
      input: DeconExportStyleInput & { projectDir?: string; projectPath?: string },
    ): Promise<DeconExportStyleResult>;
    deconConfirmRerun(input: DeconConfirmRerunInput): Promise<DeconConfirmRerunResult>;
    deconListPlotRulerSources(
      input?: DeconListPlotRulerSourcesInput & { projectDir?: string; allowAdult?: boolean },
    ): Promise<DeconListPlotRulerSourcesResult>;
    deconExportPlotRuler(
      input: DeconExportPlotRulerInput & { projectDir?: string; allowAdult?: boolean },
    ): Promise<DeconExportPlotRulerResult>;
    onDeconProgress(callback: (event: DeconProgressEvent) => void): () => void;
  };
  assets: {
    listTasks(projectId: string, limit?: number): Promise<TaskRecord[]>;
    upsertTask(input: TaskUpsertInput): Promise<void>;
    updateTaskStatus(taskId: string, status: string, errorMessage?: string): Promise<void>;
    deleteTask(taskId: string): Promise<void>;
    listAssets(projectId: string): Promise<AssetRecord[]>;
    upsertAsset(input: AssetUpsertInput): Promise<void>;
    updateAsset(
      projectId: string,
      assetId: string,
      fields: Partial<Pick<AssetRecord, 'assetName' | 'assetGroup' | 'summary' | 'assetStatus'>>,
    ): Promise<void>;
    deleteAsset(projectId: string, assetId: string): Promise<void>;
    importAssets(projectDir: string, projectId: string): Promise<string[]>;
    getGlobalMaterialLibraryStatus(): Promise<GlobalMaterialLibraryStatus>;
    initializeGlobalMaterialLibrary(
      input: GlobalMaterialLibraryInitializationInput,
    ): Promise<GlobalMaterialLibraryInitializationResult>;
    listMaterials(
      input: MaterialsListInput & {
        projectDir?: string;
        projectPath?: string;
        allowAdult?: boolean;
      },
    ): Promise<import('../ipc').MaterialSummary[]>;
    getMaterial(input: {
      materialId: string;
      projectId?: string;
      projectDir?: string;
      projectPath?: string;
      allowAdult?: boolean;
    }): Promise<MaterialDetail | null>;
    deleteMaterial(input: {
      materialId: string;
      projectId?: string;
      projectDir?: string;
      projectPath?: string;
    }): Promise<MaterialDeleteResult>;
    reingestMaterial(input: {
      materialId: string;
      projectId?: string;
      projectDir?: string;
      projectPath?: string;
    }): Promise<MaterialReingestResult>;
    importMaterials(
      input: Omit<MaterialsImportInput, 'absolutePaths'> & {
        absolutePaths?: string[];
        buffers?: ImportFileBufferEntry[];
        ratingScope?: 'general' | 'adult_only';
        projectDir?: string;
        projectPath?: string;
      },
    ): Promise<MaterialsImportResult>;
    updateMaterialProvenance(
      input: MaterialProvenancePatchInput & {
        projectId?: string;
        projectDir?: string;
        projectPath?: string;
      },
    ): Promise<MaterialProvenancePatchResult>;
    updateMaterialName(
      input: MaterialUpdateNameInput & {
        projectId?: string;
        projectDir?: string;
        projectPath?: string;
      },
    ): Promise<MaterialUpdateNameResult>;
    importOnlineMaterial(input: MaterialsImportOnlineInput): Promise<MaterialsImportOnlineResult>;
    searchOnlineSources(input: MaterialsSearchOnlineInput): Promise<OnlineSourceHit[]>;
    onMaterialChanged(callback: (event: MaterialChangedEvent) => void): () => void;
  };
  imageStudio: ImageStudioApi & {
    clearUnknown(input: {
      projectDir?: string;
      connectionId: string;
      reconcileToken?: string;
      reason?: string;
    }): Promise<{
      ok: boolean;
      cleared: boolean;
      connectionId: string;
      previousUnknown: boolean;
      error?: string;
    }>;
  };
  visualStudio: VisualStudioDesktopApi & {
    unbindBacklink(input: {
      projectId: string;
      useId: string;
    }): Promise<{ ok: boolean; unbound: boolean; useId: string; error?: string }>;
    pickPublishToolPath(input: PickPublishToolPathInput): Promise<PickPublishToolPathResult>;
  };
  git: {
    gitIsRepo(dir: string): Promise<boolean>;
    gitInit(dir: string): Promise<{ initialized: boolean }>;
    gitLog(dir: string, depth?: number): Promise<GitCommitEntry[]>;
    gitCommitDiff(dir: string, oid: string): Promise<GitFileDiff[]>;
    gitFileAtCommit(dir: string, oid: string, filepath: string): Promise<string | null>;
    gitFileDiffAtCommit(input: GitFileDiffAtCommitInput): Promise<GitFileAtCommitDetail | null>;
    gitCreateNode(dir: string, message: string, tag?: string): Promise<{ oid: string }>;
    gitListBranches(dir: string): Promise<string[]>;
    gitListBranches(dir: string, options: { detailed: true }): Promise<GitBranchListResult>;
    gitCurrentBranch(dir: string): Promise<string>;
    gitCreateBranch(dir: string, name: string, fromOid?: string): Promise<void>;
    gitCheckoutBranch(dir: string, name: string): Promise<void>;
    gitSwitchBranch(input: GitBranchSwitchInput): Promise<GitBranchSwitchResult>;
    gitRestoreVersion(input: GitRestoreInput): Promise<GitRestoreResult>;
    gitStatusCount(dir: string): Promise<number>;
  };
  lint: {
    lintScanFull(input: { projectPath: string }): Promise<LintScanFullResult>;
    lintClassify(input: { projectPath: string }): Promise<LintClassifyResult>;
    lintApplyFix(input: {
      projectPath: string;
      patches: LintFixPatch[];
    }): Promise<LintApplyFixResult>;
    lintModelProbe(): Promise<LintModelProbeResult>;
  };
  settings: PresetHubDesktopApi & {
    loadModelConfig(): Promise<ModelConfig>;
    selectGoogleCredential(
      selection: GoogleCredentialSelection,
    ): Promise<GoogleCredentialView | null>;
    saveModelConfig(config: ModelConfig): Promise<void>;
    listTaskPresets(): Promise<TaskPresetSummary[]>;
    saveTaskPreset(input: { name: string; local?: boolean }): Promise<TaskPresetMutationResult>;
    applyTaskPreset(input: { name: string }): Promise<TaskPresetMutationResult>;
    deleteTaskPreset(input: { name: string }): Promise<TaskPresetMutationResult>;
    setTaskPresetLocal(input: { name: string; local: boolean }): Promise<TaskPresetMutationResult>;
    isKeyEncryptionAvailable(): Promise<boolean>;
    getKeyEncryptionDiagnostics(): Promise<KeyEncryptionDiagnostics>;
    loadResearchConfig(): Promise<ResearchConfigView>;
    saveResearchConfig(config: ResearchConfigSave): Promise<void>;
    loadUserPreferences(): Promise<UserPreferencesConfig>;
    saveUserPreferences(config: UserPreferencesConfig): Promise<void>;
    listImportedFonts(): Promise<ImportedFont[]>;
    listSystemFonts?(): Promise<SystemFontEntry[]>;
    importFonts(): Promise<ImportedFont[]>;
    importWallpaper(): Promise<{ url: string } | null>;
    clearWallpaper(): Promise<void>;
    readElectronCreditNotice(id: string): Promise<ElectronCreditNoticeResponse>;
    tavernQuery(input: TavernQueryRequest): Promise<TavernQueryResult>;
    tavernMutateAsset(input: TavernMutateAssetRequest): Promise<TavernMutateAssetResult>;
    tavernSaveProjectBinding(input: TavernSaveBindingRequest): Promise<TavernSaveBindingResult>;
    tavernCompileMatrix(input: TavernCompileMatrixRequest): Promise<TavernCompileMatrixResult>;
    tavernSandboxPanel(input: TavernSandboxPanelRequest): Promise<TavernSandboxPanelResult>;
    tavernTriggerButton(input: TavernTriggerButtonRequest): Promise<TavernTriggerButtonResult>;
    tavernResolveAllowlist(
      input: TavernResolveAllowlistRequest,
    ): Promise<TavernResolveAllowlistResult>;
    onTavernEvent(callback: (event: TavernCompatPushEvent) => void): () => void;
  };
  observability: ObservabilityDesktopApi & {
    openLogsDir(): Promise<string>;
    writeLog(payload: {
      level: 'debug' | 'info' | 'warn' | 'error' | 'fatal';
      message: string;
      meta?: Record<string, unknown>;
    }): Promise<void>;
  };
  system: SourceUpdateDesktopApi &
    WindowTrayDesktopApi & {
      getLocale(): string;
      minimize(): void;
      maximize(): void;
      close(): void;
      isMaximized(): Promise<boolean>;
      onMaximizedChanged(cb: (maximized: boolean) => void): () => void;
      isFullScreen?(): Promise<boolean>;
      onFullScreenChanged?(callback: (isFullScreen: boolean) => void): () => void;
      onMenuAction?(
        cb: (action: 'open-settings' | 'open-help' | 'undo' | 'redo') => void,
      ): () => void;
      onExternalOpen?(cb: (payload: ExternalOpenPayload) => void): () => void;
      onPowerEvent?(cb: (event: PowerMonitorEventType) => void): () => void;
      platform: string;
      getWindowMaterialState(): Promise<WindowMaterialState>;
      onWindowMaterialChanged(cb: (state: WindowMaterialState) => void): () => void;
      showItemInFolder(fullPath: string): void;
      openPath(fullPath: string): void;
      openExternal(url: string): void;
      onBeforeClose(cb: () => void): () => void;
      ackBeforeClose?(): void;
      cancelClose?(): void;
      confirmClose(): void;
      getAppVersion(): Promise<string>;
      checkForUpdate(): Promise<UpdateCheckResult>;
      downloadUpdate(): Promise<void>;
      installUpdate(): Promise<void>;
      onUpdateEvent(cb: (event: UpdateEvent) => void): () => void;
      openShowcaseSandbox(): Promise<unknown>;
      resetShowcaseSandbox(): Promise<unknown>;
      closeShowcaseSandbox(): Promise<{ ok: true }>;
      readSourceLifecycleDetails: SourceLifecycleDesktopApi['readDetails'];
      readSourceLifecycleRecovery: SourceLifecycleDesktopApi['readRecovery'];
    };
}
