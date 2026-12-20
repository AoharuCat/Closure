import type {
  AuditRescueGuardReport,
  AuditRescueRequest,
  AuditRescueResult,
  BookDistributionProfile,
  CloudSyncPushEvent,
  CloudSyncSettingsCommand,
  CloudSyncSettingsCommandResult,
  CloudSyncSettingsReadRequest,
  CloudSyncSettingsReadResult,
  EpisodeBatchFindingSeverity,
  EpisodeBatchReviewReport,
  ProjectCloudSyncCommand,
  ProjectCloudSyncCommandResult,
  ProjectCloudSyncReadRequest,
  ProjectCloudSyncReadResult,
  ProjectCloudSyncResolveConflictRequest,
  ProjectCloudSyncResolveConflictResult,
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
  WritingRulesConfig,
} from '../index';

export interface ElectronCreditNoticeItem {
  title: string;
  text: string;
}

export type ElectronCreditNoticeResponse =
  | { ok: true; id: string; notices: Array<{ title: string; text: string }> }
  | {
      ok: false;
      id: string;
      code: 'invalid-id' | 'source-unavailable' | 'entry-not-found' | 'parse-error';
    };

export interface PickedImportFile {
  grantId: string;
  filePath: string;
  name: string;
}

export interface ImportFileBufferEntry {
  name: string;
  bytes: Uint8Array;
  declaredSize?: number;
}

export interface ReadFileChunkInput {
  projectPath: string;
  filePath: string;
  offsetBytes?: number;
  maxBytes?: number;
}

export interface ReadFileChunkResult {
  chunk: string;
  totalBytes: number;
  nextOffset: number;
  eof: boolean;
  truncated: boolean;
}

export type SaveWritingRulesOutcome =
  | { ok: true; rules: WritingRulesConfig; modeSwitched: boolean; contentMode: 'all_ages' | 'r18' }
  | {
      ok: false;
      requiresConfirmation: true;
      code: 'CONTENT_MODE_SWITCH_CONFIRM_REQUIRED';
      fromMode: 'all_ages' | 'r18';
      toMode: 'all_ages' | 'r18';
      fromProfile: BookDistributionProfile;
      toProfile: BookDistributionProfile;
      existingChapterCount: number;
      impacts: string[];
      proposedRules: WritingRulesConfig;
    };

export type RunEpisodeBatchReviewOutcome =
  | {
      ok: true;
      report: EpisodeBatchReviewReport;
      badges: Record<string, EpisodeBatchFindingSeverity>;
    }
  | { ok: false; error: string };

export type RunAuditRescueOutcome =
  | {
      ok: true;
      result: AuditRescueResult;
      guardReport: AuditRescueGuardReport;
      rescuedPreviewText: string;
      appliedToDisk: boolean;
    }
  | {
      ok: false;
      code: 'INVALID_REQUEST' | 'CHAPTER_NOT_FOUND' | 'L1_GUARD_REJECTED';
      error: string;
      guardReport?: AuditRescueGuardReport;
    };

export type RunAuditRescueTwoArgPayload = (Partial<AuditRescueRequest> & { chapterId: string }) & {
  manuscriptText?: string;
  applyToChapter?: boolean;
  saveSnapshot?: boolean;
  selectedCandidateIds?: string[];
};

export type RunAuditRescueSinglePayload = (Partial<AuditRescueRequest> & {
  projectPath: string;
  chapterId: string;
}) & {
  manuscriptText?: string;
  applyToChapter?: boolean;
  saveSnapshot?: boolean;
  selectedCandidateIds?: string[];
};

export interface RunAuditRescueBridgeFn {
  (projectPath: string, request: RunAuditRescueTwoArgPayload): Promise<RunAuditRescueOutcome>;
  (payload: RunAuditRescueSinglePayload): Promise<AuditRescueResult>;
}

export interface VisualStudioDesktopApi {
  assetsList: (input: unknown) => Promise<unknown>;
  assetDetail: (input: unknown) => Promise<unknown>;
  assetImport: (input: unknown) => Promise<unknown>;
  assetExtractMetadata: (input: unknown) => Promise<unknown>;
  assetDelete: (input: unknown) => Promise<unknown>;
  assetFavorite: (input: unknown) => Promise<unknown>;
  assetSaveSpoiler: (input: unknown) => Promise<unknown>;
  operationPropose: (input: unknown) => Promise<unknown>;
  operationApproveAndRun: (input: unknown) => Promise<unknown>;
  operationControl: (input: unknown) => Promise<unknown>;
  operationResume: (input: unknown) => Promise<unknown>;
  operationQueue: (input?: unknown) => Promise<unknown>;
  stylePackList: (input?: unknown) => Promise<unknown>;
  stylePackSave: (input: unknown) => Promise<unknown>;
  stylePackImportVpack: (input: unknown) => Promise<unknown>;
  stylePackExportVpack: (input: unknown) => Promise<unknown>;
  styleExploreRun: (input: unknown) => Promise<unknown>;
  styleExploreReview: (input: unknown) => Promise<unknown>;
  styleExploreBranch: (input: unknown) => Promise<unknown>;
  compilePrompt: (input: unknown) => Promise<unknown>;
  autopilotDraft: (input: unknown) => Promise<unknown>;
  reverseExtractDna: (input: unknown) => Promise<unknown>;
  criticReview: (input: unknown) => Promise<unknown>;
  dictionarySearch: (input: unknown) => Promise<unknown>;
  dictionaryLookup: (input: unknown) => Promise<unknown>;
  dictionaryGroups: (input?: unknown) => Promise<unknown>;
  dictionaryStats: (input?: unknown) => Promise<unknown>;
  listCommunityPacks: (input?: unknown) => Promise<unknown>;
  pickCommunityPackArchive: () => Promise<unknown>;
  installCommunityPack: (input: unknown) => Promise<unknown>;
  removeCommunityPack: (input: unknown) => Promise<unknown>;
  getScopePrefs: (input?: unknown) => Promise<unknown>;
  setScopePrefs: (input: unknown) => Promise<unknown>;
  codexList: (input?: unknown) => Promise<unknown>;
  codexSearch: (input: unknown) => Promise<unknown>;
  codexPickLocalFiles: () => Promise<unknown>;
  codexImportLocal: (input: unknown) => Promise<unknown>;
  codexListSources: (input?: unknown) => Promise<unknown>;
  codexToggleSource: (input: unknown) => Promise<unknown>;
  codexRemoveSource: (input: unknown) => Promise<unknown>;
  codexDelete: (input: unknown) => Promise<unknown>;
  creditsList: (input?: unknown) => Promise<unknown>;
  directorAssess: (input: unknown) => Promise<unknown>;
  directorGetPlan: (input: unknown) => Promise<unknown>;
  directorSetPolicy: (input: unknown) => Promise<unknown>;
  directorSetCadence: (input: unknown) => Promise<unknown>;
  directorDismissCandidate: (input: unknown) => Promise<unknown>;
  coverProposeSchemes: (input: unknown) => Promise<unknown>;
  coverRenderComposite: (input: unknown) => Promise<unknown>;
  coverSafeAreaPresets: () => Promise<unknown>;
  publishRun: (input: unknown) => Promise<unknown>;
  publishExportPoster: (input: unknown) => Promise<unknown>;
  publishToolsStatus: () => Promise<unknown>;
  publishToolDownload: (input: unknown) => Promise<unknown>;
  publishToolCancel: (input: unknown) => Promise<unknown>;
  exportVisualPreflight: (input: unknown) => Promise<unknown>;
  exportVisualBundle: (input: unknown) => Promise<unknown>;
  onAssetsChanged: (callback: (event: unknown) => void) => () => void;
  onJobProgress: (callback: (event: unknown) => void) => () => void;
  onDirectorUpdated: (callback: (event: unknown) => void) => () => void;
  onToolDownloadProgress: (callback: (event: unknown) => void) => () => void;
  onCommunityDictInstallProgress: (callback: (event: unknown) => void) => () => void;
  evolutionGraph: (input: unknown) => Promise<unknown>;
  evolutionFork: (input: unknown) => Promise<unknown>;
  evolutionBranchMutate: (input: unknown) => Promise<unknown>;
  evolutionDiff: (input: unknown) => Promise<unknown>;
  directorToolRun: (input: unknown) => Promise<unknown>;
  imageOpRun: (input: unknown) => Promise<unknown>;
  queueEnqueuePaused: (input: unknown) => Promise<unknown>;
  queueBatchControl: (input: unknown) => Promise<unknown>;
  promptPresetsList: (input?: unknown) => Promise<unknown>;
  promptPresetsMutate: (input: unknown) => Promise<unknown>;
  syncLiveDraft: (input: unknown) => Promise<unknown>;
  onDraftPatched: (callback: (event: unknown) => void) => () => void;
}

export interface ExternalMcpConfigSource {
  sourceId: string;
  label: string;
  configPath: string;
  exists: boolean;
  serverCount: number;
  serverNames: string[];
  servers?: Array<{
    name: string;
    transport: 'stdio' | 'sse' | 'streamable-http' | 'unknown';
    command?: string;
    url?: string;
  }>;
  error?: string;
}

export type LocalRuntimeKind = 'ollama' | 'lm-studio' | 'mlx-lm' | 'llama-cpp' | 'vllm' | 'custom';

export interface LocalRuntimeProbeItem {
  kind: LocalRuntimeKind;
  label: string;
  baseUrl: string;
  reachable: boolean;
  latencyMs?: number;
  models: string[];
  version?: string;
  error?: string;
}

export interface SystemFontEntry {
  family: string;
  displayName?: string;
  styles?: string[];
  monospace?: boolean;
  cjk?: boolean;
}

export interface ExternalOpenPayload {
  kind: 'project-directory' | 'project-file' | 'deep-link';
  path?: string;
  url?: string;
  receivedAt: number;
}

export type PowerMonitorEventType =
  | 'suspend'
  | 'resume'
  | 'lock-screen'
  | 'unlock-screen'
  | 'on-ac'
  | 'on-battery'
  | 'shutdown'
  | 'thermal-state-change';

export interface CloudSyncSettingsDesktopApi {
  cloudSyncRead(input: CloudSyncSettingsReadRequest): Promise<CloudSyncSettingsReadResult>;
  cloudSyncCommand(input: CloudSyncSettingsCommand): Promise<CloudSyncSettingsCommandResult>;
  onCloudSyncEvent(callback: (event: CloudSyncPushEvent) => void): () => void;
}

export interface CloudSyncProjectDesktopApi {
  cloudSyncRead(input: ProjectCloudSyncReadRequest): Promise<ProjectCloudSyncReadResult>;
  cloudSyncCommand(input: ProjectCloudSyncCommand): Promise<ProjectCloudSyncCommandResult>;
  cloudSyncResolveConflict(
    input: ProjectCloudSyncResolveConflictRequest,
  ): Promise<ProjectCloudSyncResolveConflictResult>;
}

export interface TavernSettingsDesktopApi {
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
}
