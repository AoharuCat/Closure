/** Unified Visual Studio Renderer API Wrapper (`window.closureDesktop?.visualStudio`). */
import {
  BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG,
  BUILTIN_COVER_PLATFORM_SAFE_AREAS,
  BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS,
  COVER_OPUS_FREE_SPEC,
  OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META,
} from '@closure/shared-contracts/contracts/visual-studio-constants';
import type {
  CanonicalVisualIR,
  CommunityDictionaryInstallProgress,
  CommunityDictionaryInstallRequest,
  CommunityDictionaryPackDescriptor,
  CommunityDictionaryPackId,
  CompiledNaturalLanguagePayload,
  CompiledNovelAiPayload,
  CoverCompositionScheme,
  CoverLayoutSpec,
  CoverPlatformPreset,
  CoverPlatformSafeAreaSpec,
  ExportVisualPreflightReport,
  ManuscriptExportFormat,
  ManuscriptExportVisualBundle,
  ManuscriptExportVisualOptions,
  MediaUseTarget,
  OptionalLocalVisualToolDescriptor,
  OptionalLocalVisualToolId,
  OptionalLocalVisualToolRegistryMeta,
  OptionalLocalVisualToolStatus,
  PersonalCodexImportRequest,
  PersonalCodexSourceSummary,
  PickPublishToolPathInput,
  PickPublishToolPathResult,
  PromptCardCrossoverRequest,
  VisualArtistMixEntry,
  VisualAssetRecord,
  VisualCadencePreset,
  VisualContentRail,
  VisualDictionaryScopePreferences,
  VisualDirectorPolicy,
  VisualOperationProposal,
  VisualPipelineJob,
  VisualPosterExportSpec,
  VisualProductionPlan,
  VisualProviderEngine,
  VisualPublishArtifact,
  VisualPublishPipelineRequest,
  VisualStudioDesktopApi,
  VisualStudioDraftPatchedEvent,
  VisualStudioDraftPatchFields,
  VisualStudioDraftPatchPayload,
  VisualStudioLiveCharPoint,
  VisualStudioLiveCharPointPatch,
  VisualStudioLiveDraftSnapshot,
  VisualStudioLiveTabSummary,
  VisualStudioSyncLiveDraftResult,
  VisualStylePack,
  VisualTagCategory,
  VisualTagSuggestion,
  VisualTagTier,
} from '@closure/shared-contracts';
import {
  callDesktopResult,
  hasDesktopMethod,
  subscribeDesktopEvent,
  type DesktopSafeResult,
} from './callDesktop';

export type {
  VisualStudioDraftPatchedEvent,
  VisualStudioDraftPatchFields,
  VisualStudioDraftPatchPayload,
  VisualStudioLiveCharPoint,
  VisualStudioLiveCharPointPatch,
  VisualStudioLiveDraftSnapshot,
  VisualStudioLiveTabSummary,
  VisualStudioSyncLiveDraftResult,
};
export { formatRedactedExecutablePath } from './optionalVisualToolHelpers';

export type VisualStudioApiResult<T> = DesktopSafeResult<T>;

const BRIDGE_UNAVAILABLE = 'desktop visualStudio bridge unavailable';

type VisualMethod = keyof VisualStudioDesktopApi | 'pickPublishToolPath';
const invoke = <T>(method: VisualMethod, ...args: unknown[]): Promise<VisualStudioApiResult<T>> =>
  callDesktopResult(
    'visualStudio',
    method as never,
    `${BRIDGE_UNAVAILABLE}: ${String(method)}`,
    ...(args as never[]),
  ) as Promise<VisualStudioApiResult<T>>;

const bindInvoke =
  <I, O>(method: VisualMethod): ((input: I) => Promise<VisualStudioApiResult<O>>) =>
  (input) =>
    invoke<O>(method, input);
const bindInvokeOpt =
  <I, O>(method: VisualMethod): ((input?: I) => Promise<VisualStudioApiResult<O>>) =>
  (input) =>
    invoke<O>(method, input);
const bindInvokeNoArg =
  <O>(method: VisualMethod): (() => Promise<VisualStudioApiResult<O>>) =>
  () =>
    invoke<O>(method);
const bindEvent =
  <E>(method: VisualMethod): ((callback: (event: E) => void) => () => void) =>
  (callback) =>
    subscribeDesktopEvent(
      'visualStudio',
      method as never,
      ((payload: unknown) => callback(payload as E)) as never,
    );

export const hasVisualStudioBridge = (): boolean => hasDesktopMethod('visualStudio', 'assetsList');

// ── DTO Interfaces ──
export interface VisualDerivationEdge {
  readonly derivationId: string;
  readonly projectId: string;
  readonly parentAssetId: string;
  readonly childAssetId: string;
  readonly derivationKind: VisualAssetRecord['derivationKind'];
  readonly operationId: string | null;
  readonly paramsJson: string | null;
  readonly createdAt: string;
}
export interface VisualAssetUseRecord {
  readonly useId: string;
  readonly projectId: string;
  readonly assetId: string;
  readonly targetKind: MediaUseTarget['kind'];
  readonly subjectId: string;
  readonly slot: string;
  readonly stageId: string | null;
  readonly personaId: string | null;
  readonly passageAnchorHash: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}
export interface VisualDerivationTree {
  readonly rootAssetId: string;
  readonly targetAssetId: string;
  readonly ancestors: VisualAssetRecord[];
  readonly descendants: VisualAssetRecord[];
  readonly edges: VisualDerivationEdge[];
}
export interface LegacyVisualMigrationSummary {
  readonly projectId: string;
  readonly migratedAssets: number;
  readonly deduplicatedAssets: number;
  readonly migratedUses: number;
  readonly sourcesScanned: string[];
}
export interface VisualAssetsListInput {
  readonly projectId: string;
  readonly projectPath?: string;
  readonly migrateLegacy?: boolean;
  readonly includeUnregisteredDisk?: boolean;
  readonly allowedRail?: VisualContentRail;
  readonly projectAdultRailEnabled?: boolean;
  readonly originKind?: VisualAssetRecord['originKind'];
  readonly includeDeleted?: boolean;
  readonly limit?: number;
}
export interface VisualAssetsListResult {
  readonly assets: VisualAssetRecord[];
  readonly authoritativeAllowAdult?: boolean;
  readonly migration?: LegacyVisualMigrationSummary;
}
export interface VisualAssetDetailResult {
  readonly asset: VisualAssetRecord | null;
  readonly metadata?: Record<string, unknown> | null;
  readonly derivationTree: VisualDerivationTree | null;
  readonly backlinks: VisualAssetUseRecord[];
}
export interface VisualAssetImportInput {
  readonly assetId?: string;
  readonly projectId: string;
  readonly sha256: string;
  readonly relativePath: string;
  readonly mimeType: VisualAssetRecord['mimeType'];
  readonly byteLength: number;
  readonly width: number;
  readonly height: number;
  readonly originKind?: VisualAssetRecord['originKind'];
  readonly parentAssetId?: string | null;
  readonly derivationKind?: VisualAssetRecord['derivationKind'];
  readonly recipeId?: string | null;
  readonly stylePackId?: string | null;
  readonly sourceHash?: string | null;
  readonly promptFingerprint?: string | null;
  readonly ratingScope?: VisualContentRail;
  readonly blurOverride?: VisualAssetRecord['blurOverride'];
  readonly metadataSource?: VisualAssetRecord['metadataSource'];
  readonly seed?: number | null;
  readonly metadataJson?: string | null;
  readonly deduplicateBySha256?: boolean;
  readonly paramsSnapshot?: Record<string, unknown>;
  readonly bindUse?: { readonly target: MediaUseTarget; readonly revision?: number };
}
export interface VisualAssetImportResult {
  readonly asset: VisualAssetRecord;
  readonly deduplicated: boolean;
}
export interface VisualAssetExtractMetadataInput {
  readonly filePath?: string;
  readonly projectDir?: string;
  readonly bytesBase64?: string;
  readonly rgbaBase64?: string;
  readonly width?: number;
  readonly height?: number;
}
export interface VisualExtractedMetadataResult {
  readonly isPng: boolean;
  readonly width: number | null;
  readonly height: number | null;
  readonly chunks: ReadonlyArray<{ type: string; keyword?: string; text?: string }>;
  readonly fields: Record<string, string>;
  readonly normalized: Record<string, unknown> | null;
  readonly stealth: { found: boolean; [key: string]: unknown };
}
export interface VisualProposalCharCaptionInput {
  readonly charCaption: string;
  readonly negativeCaption?: string;
  readonly centers?: readonly { readonly x: number; readonly y: number }[];
}
export type ProposeVisualOperationInput = Omit<
  VisualOperationProposal,
  'proposalId' | 'opStatus' | 'authorActionId' | 'createdAt' | 'updatedAt'
> & {
  readonly proposalId?: string;
  readonly charCaptions?: readonly VisualProposalCharCaptionInput[];
  readonly useCoords?: boolean;
  readonly enginePromptOverride?: string;
  readonly naturalLanguagePrompt?: string;
};
export interface ApproveAndRunOperationInput {
  readonly proposalId: string;
  readonly authorActionId: string;
  readonly stopAnlas?: number;
  readonly initialAnlas?: number | null;
}
export type VisualPipelineControlInput =
  | { readonly action: 'pause' | 'stop' | 'cancel'; readonly jobId: string }
  | {
      readonly action: 'reconcile';
      readonly jobId: string;
      readonly resolution: 'completed' | 'failed' | 'cancelled';
      readonly recoveredAssetId?: string;
    };
export interface VisualOperationQueueSnapshot {
  readonly proposals: VisualOperationProposal[];
  readonly jobs: VisualPipelineJob[];
}
export interface PromptCardItem {
  readonly id: string;
  readonly category: string;
  readonly name: string;
  readonly prompt: string;
  readonly negativePrompt?: string;
  readonly weight?: number;
  readonly tags?: readonly string[];
  readonly imageBase64?: string;
  readonly imageMimeType?: string;
  readonly sourceMediaPath?: string;
}
export interface StylePackListResult {
  readonly projectPacks: VisualStylePack[];
  readonly globalPacks: VisualStylePack[];
  readonly allPacks: VisualStylePack[];
}
export interface StylePackSaveResult {
  readonly saved: boolean;
  readonly pack: VisualStylePack;
  readonly storePath: string;
}
export interface StylePackImportInput {
  readonly format?: 'auto' | 'vpack' | 'promptcard_json' | 'xlsx';
  readonly filePath?: string;
  readonly jsonText?: string;
  readonly bytesBase64?: string;
}
export type StylePackImportResult =
  | { readonly format: 'xlsx'; readonly cards: PromptCardItem[]; readonly count: number }
  | { readonly format: 'vpack'; readonly stylePack: VisualStylePack }
  | {
      readonly format: 'promptcard_json';
      readonly cardPack: { readonly packName: string; readonly cards: PromptCardItem[] };
    };
export type StylePackExportInput =
  | { readonly format?: 'vpack'; readonly pack: VisualStylePack }
  | {
      readonly format: 'promptcard_json';
      readonly packName?: string;
      readonly cards: readonly PromptCardItem[];
    }
  | { readonly format: 'xlsx'; readonly cards: readonly PromptCardItem[] };
export type StylePackExportResult =
  | { readonly format: 'vpack'; readonly jsonText: string; readonly stylePack: VisualStylePack }
  | { readonly format: 'promptcard_json'; readonly jsonText: string }
  | { readonly format: 'xlsx'; readonly bytesBase64: string; readonly byteLength: number };
export interface WeightChangeRecord {
  readonly artistId: string;
  readonly op: 'weight' | 'replace' | 'add' | 'remove' | 'backcross_inherit';
  readonly beforeWeight?: number;
  readonly afterWeight?: number;
  readonly replacedArtistId?: string;
}
export interface EvolvedStyleCandidate {
  readonly candidateIndex: number;
  readonly artistWeights: VisualArtistMixEntry[];
  readonly formattedPrompt: string;
  readonly parentIds: string[];
  readonly backcrossApplied: boolean;
  readonly ancestorParentId?: string;
  readonly evolvedParentId?: string;
  readonly weightChanges: WeightChangeRecord[];
}
export interface StyleExploreRunResult {
  readonly roundId: string;
  readonly generationIndex: number;
  readonly requestId: string;
  readonly mode: PromptCardCrossoverRequest['mode'];
  readonly familyId?: string;
  readonly rootParentSetId?: string;
  readonly seed: number;
  readonly candidates: EvolvedStyleCandidate[];
  readonly backcross?: boolean;
}
export interface StyleExploreReviewInput {
  readonly roundId: string;
  readonly candidateId: string;
  readonly decision: 'keep' | 'discard' | 'favorite';
  readonly rating?: number;
  readonly note?: string;
}
export interface StyleExploreReviewResult {
  readonly ok: boolean;
  readonly roundId?: string;
  readonly candidateId?: string;
  readonly review?: {
    readonly decision: 'keep' | 'discard' | 'favorite';
    readonly rating?: number;
    readonly note?: string;
  };
  readonly error?: string;
}
export interface GroundedTagToken {
  readonly original: string;
  readonly normalized: string;
  readonly tier: VisualTagTier;
  readonly weight?: number;
  readonly replacementHint?: string;
  readonly verifiedInDictionary: boolean;
}
export interface CompilerDiagnostic {
  readonly code: string;
  readonly severity: 'info' | 'warning';
  readonly message: string;
  readonly detail?: Record<string, unknown>;
}
export interface OpusCostEvaluation {
  readonly opusZeroAnlas: boolean;
  readonly totalPixels: number;
  readonly estimatedAnlas: number;
  readonly reasons: string[];
}
export interface HybridCompilerOptionsInput {
  readonly engine?: VisualProviderEngine;
  readonly effort?: 'High' | 'Medium';
  readonly width?: number;
  readonly height?: number;
  readonly steps?: number;
  readonly scale?: number;
  readonly cfgRescale?: number;
  readonly sampler?: string;
  readonly noiseSchedule?: string;
  readonly seed?: number;
  readonly decrisper?: boolean;
  readonly antiSplitMode?: 'anti_split' | 'blend';
  readonly allowMultiViewSheet?: boolean;
  readonly hasCref?: boolean;
  readonly uncachedVibeCount?: number;
  readonly sampleCount?: number;
  readonly referenceAssetIds?: readonly string[];
  readonly ruleOfOneChangeDirective?: string;
  readonly naturalLanguageStyleGuide?: {
    readonly medium?: string;
    readonly lighting?: string;
    readonly palette?: string;
    readonly brushworkAndTexture?: string;
    readonly cameraLanguage?: string;
    readonly avoidances?: readonly string[];
  };
}
export interface HybridCompileResult {
  readonly engine: VisualProviderEngine;
  readonly novelAi: CompiledNovelAiPayload;
  readonly novelAiWireParameters: Record<string, unknown>;
  readonly openaiGptImage15: CompiledNaturalLanguagePayload;
  readonly googleGeminiImagen4: CompiledNaturalLanguagePayload;
  readonly groundedTokens: GroundedTagToken[];
  readonly droppedSlop: Array<{ token: string; replacementHint: string }>;
  readonly diagnostics: CompilerDiagnostic[];
  readonly opusCost: OpusCostEvaluation;
  readonly effortMediumLocked: boolean;
  readonly crefRecommendation?: {
    readonly strength: number;
    readonly fidelity: number;
    readonly note?: string;
  } | null;
}
export interface AutopilotDraftResult {
  readonly compiled: HybridCompileResult;
  readonly matchedRecipes: VisualRecipeRecord[];
  readonly matchedCodex: PersonalCodexSearchRecord[];
  readonly llmTokensConsumed: 0;
}
export interface ReverseExtractDnaResult {
  readonly metadata: VisualExtractedMetadataResult;
  readonly rawPrompt: string;
  readonly negativePrompt: string;
  readonly groundedTokens: GroundedTagToken[];
  readonly suggestedPermanentDnaTags: string[];
}
export interface VisualCompilerCriticResult {
  readonly ok: boolean;
  readonly diagnostics: CompilerDiagnostic[];
  readonly droppedSlop: Array<{ token: string; replacementHint: string }>;
  readonly opusCost: OpusCostEvaluation;
  readonly crefRecommendation: HybridCompileResult['crefRecommendation'];
  readonly effortMediumLocked: boolean;
  readonly llmTokensConsumed: 0;
}
export interface VisualDictionaryQueryScope {
  readonly requestedRail?: VisualContentRail;
  readonly projectAdultRailEnabled?: boolean;
  readonly strictScopeCheck?: boolean;
}
export interface VisualTagSearchItem extends VisualTagSuggestion {
  readonly tagNorm: string;
  readonly tagSpace: string;
  readonly preserveParens: boolean;
  readonly source: 'builtin' | 'community_pack';
  readonly sourcePack: string;
}
export interface VisualRecipeRecord {
  readonly id: number;
  readonly recipeKey: string;
  readonly title: string;
  readonly recipeKind: string;
  readonly domain: string;
  readonly naVersion: string;
  readonly promptPositive: string;
  readonly promptNegative: string;
  readonly charCaptions: unknown[];
  readonly nluNotes: string;
  readonly params: Record<string, unknown>;
  readonly tags: string[];
  readonly sourceDoc: string;
  readonly sourceSection: string;
  readonly rail: VisualContentRail;
  readonly source: 'builtin' | 'personal_codex';
}
export interface VisualGuideRecord {
  readonly id: number;
  readonly guideKey: string;
  readonly title: string;
  readonly topic: string;
  readonly naVersion: string;
  readonly summary: string;
  readonly rules: string[];
  readonly examples: string[];
  readonly sourceDoc: string;
  readonly rail: VisualContentRail;
}
export interface VisualCreditRow {
  readonly id: number;
  readonly packId: string;
  readonly name: string;
  readonly authors: string;
  readonly sourceUrl: string;
  readonly licenseSpdx: string;
  readonly licenseNotice: string;
  readonly scopeSummary: string;
  readonly rail: VisualContentRail;
  readonly sortOrder: number;
}
export interface PersonalCodexSearchRecord {
  readonly entryId: string;
  readonly sourceId: string;
  readonly sourceLabel: string;
  readonly title: string;
  readonly sectionPath: string[];
  readonly kind: string;
  readonly targetGeneration: string;
  readonly rail: VisualContentRail;
  readonly positivePrompt: string;
  readonly negativePrompt: string;
  readonly tags: string[];
  readonly notesZh: string;
  readonly sourceFile: string;
  readonly sourceFormat: string;
}
export interface VisualDictionaryStats {
  readonly builtinDbPath: string | null;
  readonly builtinConnected: boolean;
  readonly tagsGeneral: number;
  readonly recipesGeneral: number;
  readonly guidesGeneral: number;
  readonly creditsTotal: number;
  readonly localProfileConnected: boolean;
  readonly includeLocalAdultRail: boolean;
  readonly personalCodexGeneral: number;
  readonly personalCodexAdultOnly: number;
  readonly communityDictGeneral: number;
  readonly communityDictAdultOnly: number;
}
export interface VisualDictionarySearchInput {
  readonly query: string;
  readonly category?: string;
  readonly limit?: number;
  readonly scope?: VisualDictionaryQueryScope;
  readonly includeCommunityPacks?: boolean;
  readonly includeRecipes?: boolean;
  readonly domain?: string;
  readonly recipeLimit?: number;
  readonly includeGuides?: boolean;
  readonly topic?: string;
  readonly guideLimit?: number;
}
export interface VisualDictionarySearchResult {
  readonly tags: VisualTagSearchItem[];
  readonly recipes?: VisualRecipeRecord[];
  readonly guides?: VisualGuideRecord[];
}
export interface VisualTagCategoryCount {
  readonly category: VisualTagCategory;
  readonly count: number;
}
export interface CommunityDictionaryInstallResult {
  readonly pack: CommunityDictionaryPackDescriptor;
  readonly actualSha256: string;
  readonly localArchivePath: string;
  readonly indexedEntries: number;
  readonly generalCount: number;
  readonly adultOnlyCount: number;
}
export interface RemovePackOrSourceResult {
  readonly removed: boolean;
  readonly removedEntries: number;
}
export interface PersonalCodexImportResult {
  readonly source: PersonalCodexSourceSummary;
  readonly importedFiles: string[];
  readonly skippedFiles: Array<{ path: string; reason: string }>;
  readonly totalEntries: number;
  readonly generalEntryCount: number;
  readonly adultOnlyEntryCount: number;
}
export interface PickedLocalVisualFile {
  readonly grantId: string;
  readonly filePath: string;
  readonly name: string;
}
export interface VisualDirectorAssessmentInput {
  readonly projectId: string;
  readonly policy?: VisualDirectorPolicy;
  readonly cadencePreset?: VisualCadencePreset;
  readonly bookStyleKitLocked: boolean;
  readonly bookMeta?: Record<string, unknown>;
  readonly volumes?: readonly Record<string, unknown>[];
  readonly characters?: readonly Record<string, unknown>[];
  readonly locations?: readonly Record<string, unknown>[];
  readonly chapters?: readonly Record<string, unknown>[];
  readonly existingEventCgOrdinals?: readonly number[];
  readonly dismissedCandidateIds?: readonly string[];
  readonly nowIso?: string;
}
export interface VisualDirectorPlanSnapshot {
  readonly projectId: string;
  readonly policy: VisualDirectorPolicy;
  readonly cadencePreset: VisualCadencePreset;
  readonly plan: VisualProductionPlan | null;
}
export interface CoverCompositionProposal {
  readonly scheme: CoverCompositionScheme;
  readonly titleZh: string;
  readonly rationaleZh: string;
  readonly promptCompositionTags: readonly string[];
  readonly coverSpec: CoverLayoutSpec;
}
export interface CoverDualOutputItem {
  readonly outputPath: string;
  readonly relativePath?: string;
  readonly assetId?: string;
  readonly byteLength: number;
}
export interface CoverRenderCompositeInput {
  readonly projectId?: string;
  readonly projectPath?: string;
  readonly outputPath?: string;
  readonly milestone?: CoverLayoutSpec['milestone'];
  readonly preferredPlatform?: CoverPlatformPreset;
  readonly titleRenderMode?: CoverLayoutSpec['titleRenderMode'];
  readonly compositionScheme?: CoverCompositionScheme;
  readonly titleText?: string;
  readonly authorText?: string;
  readonly subtitleText?: string;
  readonly backgroundAssetId?: string | null;
  readonly fontPreset?: string;
  readonly layout?: Record<string, unknown>;
  readonly compiledPrompt?: string;
  readonly negativePrompt?: string;
  readonly estimatedAnlas?: number;
  readonly setAsProjectCover?: boolean;
}
export interface CoverRenderCompositeResult {
  readonly ok?: boolean;
  readonly coverSpec?: CoverLayoutSpec;
  readonly error?: string;
  readonly titleText: string;
  readonly authorText: string;
  readonly subtitleText: string;
  readonly backgroundAssetId: string | null;
  readonly renderedAt: string;
  readonly outputPath?: string;
  readonly assetId?: string;
  readonly relativePath?: string;
  readonly coverImageRelPath?: string;
  readonly projectCoverUpdated?: boolean;
  readonly byteLength?: number;
  readonly width?: number;
  readonly height?: number;
  readonly cleanBaseOutputPath?: string;
  readonly cleanBaseRelativePath?: string;
  readonly cleanBaseAssetId?: string;
  readonly titledOutputPath?: string;
  readonly titledRelativePath?: string;
  readonly titledAssetId?: string;
  readonly dualOutputs?: {
    readonly cleanBase: CoverDualOutputItem;
    readonly titled: CoverDualOutputItem;
  };
}
export interface CoverSafeAreaPresetsResult {
  readonly opusFreeSpec: typeof COVER_OPUS_FREE_SPEC;
  readonly platforms: readonly CoverPlatformSafeAreaSpec[];
}
export interface VisualPublishRunInput {
  readonly projectPath: string;
  readonly request: VisualPublishPipelineRequest;
  readonly bookTitle?: string;
  readonly volumeIndex?: number | string;
  readonly subjectNameByAssetId?: Readonly<Record<string, string>>;
}
export interface VisualPublishPipelineResult {
  readonly jobId: string;
  readonly projectId: string;
  readonly artifacts: VisualPublishArtifact[];
  readonly detachedCount: number;
  readonly hardlinkedCount: number;
}
export interface PosterPackAvatarSlot {
  readonly subjectId: string;
  readonly label: string;
  readonly assetId: string | null;
  readonly relativePath: string | null;
  readonly sha256: string | null;
  readonly avatarMode: 'authored' | 'history_stage' | 'belief_disguise' | 'text_only';
  readonly stageId?: string;
  readonly personaId?: string;
  readonly maskedForPov?: boolean;
  readonly isAuthorOnlySecret?: boolean;
}
export interface VisualPosterExportInput {
  readonly projectId: string;
  readonly projectPath?: string;
  readonly bookTitle: string;
  readonly spec: VisualPosterExportSpec;
  readonly slots?: readonly PosterPackAvatarSlot[];
  readonly nodes?: readonly Record<string, unknown>[];
  readonly context?: Record<string, unknown>;
  readonly resolutions?: readonly Record<string, unknown>[];
  readonly povCharacterId?: string | null;
  readonly outputPath?: string;
  readonly exportScope?: 'public_only' | 'full_archive';
}
export interface VisualPosterPackMetadata {
  readonly packId: string;
  readonly projectId: string;
  readonly bookTitle: string;
  readonly spec: VisualPosterExportSpec;
  readonly avatarSlots: readonly PosterPackAvatarSlot[];
  readonly redactedSecretCount: number;
  readonly generatedAt: string;
  readonly ok?: boolean;
  readonly outputPath?: string;
  readonly relativePath?: string;
}
export interface OptionalLocalVisualToolStatusWithMeta extends OptionalLocalVisualToolStatus {
  readonly meta: OptionalLocalVisualToolRegistryMeta;
}
export interface AutoMosaicsExternalHookConfig {
  readonly bundled: false;
  readonly enabled: boolean;
  readonly executablePath: string | null;
  readonly extraArgs: readonly string[];
}
export interface PublishToolsStatusResult {
  readonly tools: OptionalLocalVisualToolStatusWithMeta[];
  readonly autoMosaicsHook: AutoMosaicsExternalHookConfig;
}
export interface PublishToolDownloadInput {
  readonly descriptor: OptionalLocalVisualToolDescriptor;
  readonly explicitUserConfirmed: true;
}
export interface ExportVisualPreflightInput {
  readonly projectPath: string;
  readonly visualOptions?: Partial<ManuscriptExportVisualOptions>;
  readonly bindings?: Record<string, unknown>;
  readonly chapters?: ReadonlyArray<{
    id: string;
    title: string;
    body: string;
    displayNumber?: string;
    chapterKind?: 'mainline' | 'interlude_bonus' | 'side_story';
    volumeTitle?: string;
  }>;
  readonly checkedAtMs?: number;
  readonly exportScope?: 'public_only' | 'full_archive';
  readonly bookDistributionProfile?: string;
}
export interface ExportVisualBundleInput extends ExportVisualPreflightInput {
  readonly title: string;
  readonly author?: string;
  readonly locale?: string;
  readonly format: ManuscriptExportFormat;
  readonly chapters: NonNullable<ExportVisualPreflightInput['chapters']>;
}
export interface ExportVisualBundleResult {
  readonly ok: true;
  readonly format: ManuscriptExportFormat;
  readonly mimeType: string;
  readonly suggestedFileName: string;
  readonly preflight: ExportVisualPreflightReport;
  readonly visualBundle: ManuscriptExportVisualBundle;
  readonly embeddedAssetCount: number;
  readonly text?: string;
  readonly html?: string;
  readonly markdownAssets?: ReadonlyArray<{
    readonly relativePath: string;
    readonly mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
    readonly byteLength: number;
  }>;
}
export interface VisualAssetsChangedEvent {
  readonly projectId: string;
  readonly assetId: string;
  readonly deduplicated?: boolean;
  readonly coverImageRelPath?: string;
}
export type VisualJobProgressEvent =
  | { readonly kind: 'proposal_created'; readonly proposal: VisualOperationProposal }
  | { readonly kind: 'job_progress' | 'job_controlled'; readonly job: VisualPipelineJob };
export interface VisualDirectorUpdatedEvent {
  readonly projectId: string;
  readonly planId: string;
  readonly candidateCount: number;
  readonly scheduledCount: number;
}
export interface OptionalLocalToolDownloadProgressEvent {
  readonly toolId: OptionalLocalVisualToolId;
  readonly state: OptionalLocalVisualToolStatus['state'];
  readonly progressRatio: number;
  readonly errorMessage?: string | null;
}

// ── Bound API Functions (Backed by callDesktop) ──
export const listVisualAssets = bindInvoke<VisualAssetsListInput, VisualAssetsListResult>(
  'assetsList',
);
export const getVisualAssetDetail = bindInvoke<
  { projectId: string; assetId: string },
  VisualAssetDetailResult
>('assetDetail');
export const importVisualAsset = bindInvoke<VisualAssetImportInput, VisualAssetImportResult>(
  'assetImport',
);
export const extractVisualAssetMetadata = bindInvoke<
  VisualAssetExtractMetadataInput,
  VisualExtractedMetadataResult
>('assetExtractMetadata');
export const proposeVisualOperation = bindInvoke<
  ProposeVisualOperationInput,
  VisualOperationProposal
>('operationPropose');
export const approveAndRunVisualOperation = bindInvoke<
  ApproveAndRunOperationInput,
  VisualPipelineJob
>('operationApproveAndRun');
export const controlVisualOperation = bindInvoke<VisualPipelineControlInput, VisualPipelineJob>(
  'operationControl',
);
export const getVisualOperationQueue = bindInvokeOpt<
  { projectId?: string },
  VisualOperationQueueSnapshot
>('operationQueue');
export const listStylePacks = bindInvokeOpt<{ projectDir?: string }, StylePackListResult>(
  'stylePackList',
);
export const saveStylePack = bindInvoke<
  { pack: VisualStylePack; projectDir?: string },
  StylePackSaveResult
>('stylePackSave');
export const importStylePackVpack = bindInvoke<StylePackImportInput, StylePackImportResult>(
  'stylePackImportVpack',
);
export const exportStylePackVpack = bindInvoke<StylePackExportInput, StylePackExportResult>(
  'stylePackExportVpack',
);
export const runStyleExplore = bindInvoke<
  PromptCardCrossoverRequest & { generationIndex?: number },
  StyleExploreRunResult
>('styleExploreRun');
export const reviewStyleExploreCandidate = bindInvoke<
  StyleExploreReviewInput,
  StyleExploreReviewResult
>('styleExploreReview');
export const branchStyleExplore = bindInvoke<
  PromptCardCrossoverRequest & { generationIndex?: number },
  StyleExploreRunResult
>('styleExploreBranch');
export const compileVisualPrompt = bindInvoke<
  { ir: CanonicalVisualIR; options?: HybridCompilerOptionsInput },
  HybridCompileResult
>('compilePrompt');
export const draftAutopilotPrompt = bindInvoke<
  {
    ir: CanonicalVisualIR;
    options?: HybridCompilerOptionsInput;
    query?: string;
    scope?: VisualDictionaryQueryScope;
  },
  AutopilotDraftResult
>('autopilotDraft');
export const reverseExtractVisualDna = bindInvoke<
  VisualAssetExtractMetadataInput,
  ReverseExtractDnaResult
>('reverseExtractDna');
export const runVisualCriticReview = bindInvoke<
  { ir: CanonicalVisualIR; options?: HybridCompilerOptionsInput },
  VisualCompilerCriticResult
>('criticReview');
export const searchVisualDictionary = bindInvoke<
  VisualDictionarySearchInput,
  VisualDictionarySearchResult
>('dictionarySearch');
export const lookupVisualTag = bindInvoke<
  { tag: string; scope?: VisualDictionaryQueryScope; includeCommunityPacks?: boolean },
  VisualTagSearchItem | null
>('dictionaryLookup');
export const getVisualDictionaryGroups =
  bindInvokeNoArg<VisualTagCategoryCount[]>('dictionaryGroups');
export const getVisualDictionaryStats = (input?: {
  projectPath?: string;
}): Promise<VisualStudioApiResult<VisualDictionaryStats>> =>
  input?.projectPath ? invoke('dictionaryStats', input) : invoke('dictionaryStats');
export const pickCommunityDictionaryPackArchive = bindInvokeNoArg<PickedLocalVisualFile | null>(
  'pickCommunityPackArchive',
);
export const installCommunityDictionaryPack = bindInvoke<
  CommunityDictionaryInstallRequest,
  CommunityDictionaryInstallResult
>('installCommunityPack');
export const removeCommunityDictionaryPack = (packId: CommunityDictionaryPackId) =>
  invoke<RemovePackOrSourceResult>('removeCommunityPack', { packId });
export const setVisualDictionaryScopePrefs = bindInvoke<
  Partial<VisualDictionaryScopePreferences>,
  VisualDictionaryScopePreferences
>('setScopePrefs');
export const listPersonalCodexEntries = bindInvokeOpt<
  { limit?: number; scope?: VisualDictionaryQueryScope; sourceId?: string },
  PersonalCodexSearchRecord[]
>('codexList');
export const searchPersonalCodex = bindInvoke<
  { query: string; limit?: number; scope?: VisualDictionaryQueryScope; sourceId?: string },
  PersonalCodexSearchRecord[]
>('codexSearch');
export const pickPersonalCodexLocalFiles = (options?: {
  mode?: 'files' | 'directory';
}): Promise<VisualStudioApiResult<PickedLocalVisualFile[]>> =>
  options ? invoke('codexPickLocalFiles', options) : invoke('codexPickLocalFiles');
export const importPersonalCodexLocal = bindInvoke<
  PersonalCodexImportRequest,
  PersonalCodexImportResult
>('codexImportLocal');
export const listPersonalCodexSources =
  bindInvokeNoArg<PersonalCodexSourceSummary[]>('codexListSources');
export const togglePersonalCodexSource = bindInvoke<
  { sourceId: string; enabled: boolean },
  PersonalCodexSourceSummary | null
>('codexToggleSource');
export const removePersonalCodexSource = (sourceId: string) =>
  invoke<RemovePackOrSourceResult>('codexRemoveSource', { sourceId });
export const deletePersonalCodex = (sourceId: string) =>
  invoke<RemovePackOrSourceResult>('codexDelete', { sourceId });
export const assessVisualDirector = bindInvoke<VisualDirectorAssessmentInput, VisualProductionPlan>(
  'directorAssess',
);
export const getVisualDirectorPlan = (projectId: string) =>
  invoke<VisualDirectorPlanSnapshot>('directorGetPlan', { projectId });
export const setVisualDirectorPolicy = bindInvoke<
  { projectId: string; policy: VisualDirectorPolicy },
  { projectId: string; policy: VisualDirectorPolicy }
>('directorSetPolicy');
export const setVisualDirectorCadence = bindInvoke<
  { projectId: string; cadencePreset: VisualCadencePreset },
  { projectId: string; cadencePreset: VisualCadencePreset }
>('directorSetCadence');
export const dismissVisualDirectorCandidate = bindInvoke<
  { projectId: string; candidateId: string },
  { ok: boolean; projectId: string; candidateId: string }
>('directorDismissCandidate');
export const proposeCoverSchemes = bindInvoke<
  {
    milestone?: CoverLayoutSpec['milestone'];
    preferredPlatform?: CoverPlatformPreset;
    titleRenderMode?: CoverLayoutSpec['titleRenderMode'];
  },
  CoverCompositionProposal[]
>('coverProposeSchemes');
export const renderCoverComposite = bindInvoke<
  CoverRenderCompositeInput,
  CoverRenderCompositeResult
>('coverRenderComposite');
export const runVisualPublish = bindInvoke<VisualPublishRunInput, VisualPublishPipelineResult>(
  'publishRun',
);
export const exportVisualPoster = bindInvoke<VisualPosterExportInput, VisualPosterPackMetadata>(
  'publishExportPoster',
);
export const downloadOptionalLocalTool = bindInvoke<
  PublishToolDownloadInput,
  OptionalLocalVisualToolStatus
>('publishToolDownload');
export const cancelOptionalLocalToolDownload = (toolId: OptionalLocalVisualToolId) =>
  invoke<{ toolId: OptionalLocalVisualToolId; cancelled: boolean }>('publishToolCancel', {
    toolId,
  });
export const pickOptionalLocalToolPath = (input: PickPublishToolPathInput) =>
  invoke<PickPublishToolPathResult>(
    'pickPublishToolPath',
    input.clear === true ? { toolId: input.toolId, clear: true } : { toolId: input.toolId },
  );
export const runExportVisualPreflight = bindInvoke<
  ExportVisualPreflightInput,
  ExportVisualPreflightReport
>('exportVisualPreflight');
export const buildExportVisualBundle = bindInvoke<
  ExportVisualBundleInput,
  ExportVisualBundleResult
>('exportVisualBundle');
export const syncVisualStudioLiveDraft = bindInvoke<
  VisualStudioLiveDraftSnapshot,
  VisualStudioSyncLiveDraftResult
>('syncLiveDraft');

export async function listCommunityDictionaryPacks(): Promise<
  VisualStudioApiResult<CommunityDictionaryPackDescriptor[]>
> {
  const res = await invoke<CommunityDictionaryPackDescriptor[]>('listCommunityPacks');
  return !res.ok && res.unavailable
    ? { ok: true, data: BUILTIN_COMMUNITY_DICTIONARY_PACK_CATALOG.map((p) => ({ ...p })) }
    : res;
}
export async function getVisualDictionaryScopePrefs(): Promise<
  VisualStudioApiResult<VisualDictionaryScopePreferences>
> {
  const res = await invoke<VisualDictionaryScopePreferences>('getScopePrefs');
  return !res.ok && res.unavailable
    ? {
        ok: true,
        data: {
          includeLocalAdultRail: false,
          linkSafeVisualBlurShield: false,
          enabledCommunityPackIds: [],
          enabledCodexSourceIds: [],
        },
      }
    : res;
}
export async function listVisualCredits(): Promise<VisualStudioApiResult<VisualCreditRow[]>> {
  const res = await invoke<VisualCreditRow[]>('creditsList');
  if (!res.ok && res.unavailable) {
    return {
      ok: true,
      data: BUILTIN_VISUAL_CREDIT_ATTRIBUTIONS.map((c) => ({
        id: c.order,
        packId: c.creditId,
        name: c.name,
        authors: c.authors.join(' / '),
        sourceUrl: c.sourceUrl,
        licenseSpdx: c.license,
        licenseNotice: c.integrationMode,
        scopeSummary: c.distilledContentSummary,
        rail: 'general',
        sortOrder: c.order,
      })),
    };
  }
  return res;
}
export async function getCoverSafeAreaPresets(): Promise<
  VisualStudioApiResult<CoverSafeAreaPresetsResult>
> {
  const res = await invoke<CoverSafeAreaPresetsResult>('coverSafeAreaPresets');
  return !res.ok && res.unavailable
    ? {
        ok: true,
        data: { opusFreeSpec: COVER_OPUS_FREE_SPEC, platforms: BUILTIN_COVER_PLATFORM_SAFE_AREAS },
      }
    : res;
}
export async function getOptionalLocalToolsStatus(): Promise<
  VisualStudioApiResult<PublishToolsStatusResult>
> {
  const res = await invoke<PublishToolsStatusResult>('publishToolsStatus');
  if (!res.ok && res.unavailable) {
    return {
      ok: true,
      data: {
        tools: OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META.map((meta) => ({
          toolId: meta.toolId,
          installed: false,
          verifiedSha256: null,
          installedVersion: null,
          installDir: null,
          state: 'not_installed',
          errorMessage: null,
          meta,
        })),
        autoMosaicsHook: { bundled: false, enabled: false, executablePath: null, extraArgs: [] },
      },
    };
  }
  return res;
}

export const onVisualAssetsChanged = bindEvent<VisualAssetsChangedEvent>('onAssetsChanged');
export const onVisualJobProgress = bindEvent<VisualJobProgressEvent>('onJobProgress');
export const onVisualDirectorUpdated = bindEvent<VisualDirectorUpdatedEvent>('onDirectorUpdated');
export const onOptionalToolDownloadProgress =
  bindEvent<OptionalLocalToolDownloadProgressEvent>('onToolDownloadProgress');
export const onCommunityDictInstallProgress = bindEvent<CommunityDictionaryInstallProgress>(
  'onCommunityDictInstallProgress',
);
export const onVisualStudioDraftPatched =
  bindEvent<VisualStudioDraftPatchedEvent>('onDraftPatched');

export const visualStudioApi = {
  hasBridge: hasVisualStudioBridge,
  assetsList: listVisualAssets,
  assetDetail: getVisualAssetDetail,
  assetImport: importVisualAsset,
  assetExtractMetadata: extractVisualAssetMetadata,
  operationPropose: proposeVisualOperation,
  operationApproveAndRun: approveAndRunVisualOperation,
  operationControl: controlVisualOperation,
  operationQueue: getVisualOperationQueue,
  stylePackList: listStylePacks,
  stylePackSave: saveStylePack,
  stylePackImportVpack: importStylePackVpack,
  stylePackExportVpack: exportStylePackVpack,
  styleExploreRun: runStyleExplore,
  styleExploreReview: reviewStyleExploreCandidate,
  styleExploreBranch: branchStyleExplore,
  compilePrompt: compileVisualPrompt,
  autopilotDraft: draftAutopilotPrompt,
  reverseExtractDna: reverseExtractVisualDna,
  criticReview: runVisualCriticReview,
  dictionarySearch: searchVisualDictionary,
  dictionaryLookup: lookupVisualTag,
  dictionaryGroups: getVisualDictionaryGroups,
  dictionaryStats: getVisualDictionaryStats,
  listCommunityPacks: listCommunityDictionaryPacks,
  pickCommunityPackArchive: pickCommunityDictionaryPackArchive,
  installCommunityPack: installCommunityDictionaryPack,
  removeCommunityPack: removeCommunityDictionaryPack,
  getScopePrefs: getVisualDictionaryScopePrefs,
  setScopePrefs: setVisualDictionaryScopePrefs,
  codexList: listPersonalCodexEntries,
  codexSearch: searchPersonalCodex,
  codexPickLocalFiles: pickPersonalCodexLocalFiles,
  codexImportLocal: importPersonalCodexLocal,
  codexListSources: listPersonalCodexSources,
  codexToggleSource: togglePersonalCodexSource,
  codexRemoveSource: removePersonalCodexSource,
  codexDelete: deletePersonalCodex,
  creditsList: listVisualCredits,
  directorAssess: assessVisualDirector,
  directorGetPlan: getVisualDirectorPlan,
  directorSetPolicy: setVisualDirectorPolicy,
  directorSetCadence: setVisualDirectorCadence,
  directorDismissCandidate: dismissVisualDirectorCandidate,
  coverProposeSchemes: proposeCoverSchemes,
  coverRenderComposite: renderCoverComposite,
  coverSafeAreaPresets: getCoverSafeAreaPresets,
  publishRun: runVisualPublish,
  publishExportPoster: exportVisualPoster,
  publishToolsStatus: getOptionalLocalToolsStatus,
  publishToolDownload: downloadOptionalLocalTool,
  publishToolCancel: cancelOptionalLocalToolDownload,
  pickPublishToolPath: pickOptionalLocalToolPath,
  exportVisualPreflight: runExportVisualPreflight,
  exportVisualBundle: buildExportVisualBundle,
  onAssetsChanged: onVisualAssetsChanged,
  onJobProgress: onVisualJobProgress,
  onDirectorUpdated: onVisualDirectorUpdated,
  onToolDownloadProgress: onOptionalToolDownloadProgress,
  onCommunityDictInstallProgress: onCommunityDictInstallProgress,
  syncLiveDraft: syncVisualStudioLiveDraft,
  onDraftPatched: onVisualStudioDraftPatched,
} as const;
