/**
 * Co-Creation Kernel Frontend API Adapter (`window.closureDesktop.{craft,workbench,agent,world,project}`).
 */
import type {
  AuthorOpinionReceiptPill,
  ClosureDesktopApi,
  DrawVariantsSessionDto,
  MacroHighlightCandidate,
  MacroIssueCode,
  MacroReviewReport,
  MacroReviewScopeLevel,
  MacroReviewStatus,
  RatingScopeTag,
  RunDrawVariantsIpcInput,
  SelectDrawVariantIpcInput as BaseSelectDrawVariantIpcInput,
  SelectDrawVariantIpcResult,
} from '@closure/shared-contracts';
import { getDesktopNamespace, hasDesktopMethod } from './callDesktop';

export type {
  AggregatedStyleProfileDto,
  AuditChapterPovIpcInput,
  AuditChapterPovIpcResult,
  AuthorOpinionReceiptPill,
  BuildVolumeRetrospectiveIpcInput,
  CocreationPermissionMode,
  DrawVariantsSessionDto,
  EntityRenameDiagnosticDto,
  EntityRenameFileChangeDto,
  EntityRenamePreviewDto,
  EntityRenameUndoPatchDto,
  ExecuteEntityRenameIpcInput,
  ExecuteEntityRenameIpcResult,
  ExecuteTurnReverseUndoIpcInput,
  ExecuteTurnReverseUndoIpcResult,
  FinalContextSnapshotDto,
  FinalContextSnapshotsClearInput,
  FinalContextSnapshotsClearResult,
  FinalContextSnapshotsListInput,
  FinalContextSnapshotsListResult,
  ForeshadowFooterReminderDto,
  ForeshadowFooterReminderIpcInput,
  ForeshadowGanttIpcInput,
  ForeshadowGanttProjectionDto,
  ForeshadowKindDto,
  ForeshadowStatusDto,
  ListTurnWriteJournalsIpcInput,
  ListTurnWriteJournalsIpcResult,
  NextBeatCardDto,
  NextVolumeOpeningContextDto,
  NextVolumeOpeningContextIpcInput,
  PreviewEntityRenameIpcInput,
  RenamableEntityKindDto,
  RunDrawVariantsIpcInput,
  SelectDrawVariantIpcResult,
  StyleDiffRecordInput,
  StyleDiffRecordResult,
  StylePairReviewStatusDto,
  StylePreferenceSignalsDto,
  StyleProfileGetInput,
  StyleProfileGetResult,
  StyleRevisionPairDto,
  StyleSampleReviewInput,
  StyleSampleReviewResult,
  StyleSamplesListInput,
  StyleSamplesListResult,
  TurnWriteEntryDto,
  UndoEntityRenameIpcInput,
  UndoEntityRenameIpcResult,
  UpsertForeshadowIpcInput,
  UpsertForeshadowIpcResult,
  VolumeRetrospectiveRecordDto,
  ZeroLlmRecallPreviewIpcInput,
  ZeroLlmRecallPreviewIpcResult,
} from '@closure/shared-contracts';

type CocreationNamespace = 'craft' | 'workbench' | 'agent' | 'world' | 'project';

export class CocreationKernelUnavailableError extends Error {
  readonly namespace: CocreationNamespace;
  readonly method: string;
  constructor(namespace: CocreationNamespace, method: string) {
    super(`closureDesktop.${namespace}.${method} is unavailable`);
    this.name = 'CocreationKernelUnavailableError';
    this.namespace = namespace;
    this.method = method;
  }
}

function bindKernel<NS extends CocreationNamespace, M extends keyof ClosureDesktopApi[NS]>(
  namespace: NS,
  method: M,
): ClosureDesktopApi[NS][M] {
  return (async (...args: unknown[]) => {
    const group = getDesktopNamespace(namespace) as Record<PropertyKey, unknown> | undefined;
    const fn = group?.[method];
    if (typeof fn !== 'function')
      throw new CocreationKernelUnavailableError(namespace, String(method));
    return (fn as (...callArgs: unknown[]) => unknown).apply(group, args);
  }) as unknown as ClosureDesktopApi[NS][M];
}

const hasAll = <NS extends CocreationNamespace>(
  ns: NS,
  methods: readonly (keyof ClosureDesktopApi[NS])[],
) => methods.every((m) => hasDesktopMethod(ns, m as never));

export const hasStyleLearningBridge = () =>
  hasAll('craft', ['listStyleSamples', 'recordStyleDiff', 'reviewStyleSample', 'getStyleProfile']);
export const hasRecallPreviewBridge = () =>
  hasAll('workbench', [
    'previewZeroLlmRecall',
    'listFinalContextSnapshots',
    'clearFinalContextSnapshots',
  ]);
export const hasWorldContinuityBridge = () =>
  hasAll('world', [
    'getForeshadowFooterReminder',
    'getForeshadowGantt',
    'upsertForeshadowItem',
    'buildVolumeRetrospective',
    'getNextVolumeOpeningContext',
    'auditChapterPov',
  ]);
export const hasDrawModeBridge = () => hasAll('agent', ['runDrawVariants', 'selectDrawVariant']);
export const hasSafeRenameAndUndoBridge = () =>
  hasAll('project', ['previewEntityRename', 'executeEntityRename', 'undoEntityRename']) &&
  hasAll('agent', ['listTurnWriteJournals', 'executeTurnReverseUndo']);
export const isCocreationKernelAvailable = () =>
  hasStyleLearningBridge() &&
  hasRecallPreviewBridge() &&
  hasWorldContinuityBridge() &&
  hasDrawModeBridge() &&
  hasSafeRenameAndUndoBridge();
export const hasVolumeRetrospectiveReadBridge = () =>
  hasDesktopMethod('world', 'getVolumeRetrospective');
export const hasVolumeRetrospectiveNotesBridge = () =>
  hasDesktopMethod('world', 'updateVolumeRetrospectiveNotes');

export interface MacroReviewCostEstimateDto {
  readonly estimatedChunks: number;
  readonly estimatedInputTokens: number;
  readonly estimatedOutputTokens: number;
  readonly estimatedTotalTokens: number;
  readonly estimatedUsdLow: number;
  readonly estimatedUsdHigh: number;
  readonly acpMode: boolean;
}
export interface MacroReviewChunkDto {
  readonly reviewId: string;
  readonly chunkIndex: number;
  readonly chunkKind: 'unit_full' | 'volume_window' | 'milestone_slice' | 'cliff_deep_dive';
  readonly chapterIds: string[];
  readonly chunkSha256: string;
  readonly status: 'pending' | 'completed' | 'refused_degraded' | 'failed';
  readonly refusalRescued: boolean;
  readonly resultJson: string | null;
  readonly errorCode: string | null;
  readonly updatedAtMs: number;
}
export interface MacroReviewBackfillProgressDto {
  readonly done: number;
  readonly total: number;
}
export interface MacroReviewListItemDto {
  readonly reviewId: string;
  readonly projectId: string;
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly targetId: string;
  readonly milestoneIncluded: boolean;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  readonly ratingScope: RatingScopeTag;
  readonly status: MacroReviewStatus;
  readonly stale: boolean;
  readonly staleReason: string | null;
  readonly report: MacroReviewReport;
  readonly authorHighlights: string[];
  readonly approvedMandates: string[];
  readonly costEstimate: MacroReviewCostEstimateDto | null;
  readonly actualUsage: { readonly inputTokens: number; readonly outputTokens: number } | null;
  readonly chunks: MacroReviewChunkDto[];
  readonly unread: boolean;
}
export interface MacroReviewListIpcInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly scopeLevel?: MacroReviewScopeLevel;
}
export interface MacroReviewListIpcResult {
  readonly items: MacroReviewListItemDto[];
  readonly unreadCount: number;
  readonly backfillProgress: MacroReviewBackfillProgressDto;
}
export interface RunMacroReviewPulseIpcInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly targetId: string;
  readonly targetTitle?: string;
  readonly volumeIndex?: number;
  readonly milestoneIncluded?: boolean;
  readonly chapterIds?: readonly string[];
  readonly ratingScope?: RatingScopeTag;
  readonly povKind?: 'author' | 'reader' | 'character';
  readonly horizonMaxOrdinal?: number;
  readonly modelId?: string;
  readonly contextWindowTokens?: number;
  readonly acpEnabled?: boolean;
  readonly forceRefresh?: boolean;
}
export interface RunMacroReviewLayer2IpcInput extends RunMacroReviewPulseIpcInput {
  readonly explicitTrigger?: boolean;
  readonly managedAutoRun?: boolean;
  readonly maxTokenBudget?: number;
  readonly maxConcurrency?: number;
  readonly localOnlyPolicy?: boolean;
}
export interface RunMacroReviewPulseIpcResult {
  readonly report: MacroReviewReport;
  readonly costEstimate: MacroReviewCostEstimateDto;
  readonly volumeRetrospectiveHandoffMarkdown: string;
  readonly fromCache: boolean;
  readonly persisted: boolean;
  readonly sandboxReadonly: boolean;
  readonly requiresPatchApproval: boolean;
  readonly backfillProgress: MacroReviewBackfillProgressDto;
}
export interface RunMacroReviewLayer2IpcResult
  extends Omit<RunMacroReviewPulseIpcResult, 'backfillProgress'> {
  readonly chunks: MacroReviewChunkDto[];
  readonly reusedChunkCount: number;
  readonly refusedChunkCount: number;
  readonly rescuedChunkCount: number;
  readonly failedChunkCount: number;
  readonly cancelled: boolean;
  readonly actualUsage: { readonly inputTokens: number; readonly outputTokens: number };
}
export interface CancelMacroReviewIpcInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly reviewId: string;
}
export interface CancelMacroReviewIpcResult {
  readonly cancelled: boolean;
  readonly reviewId: string;
}
export interface UpdateMacroReviewDecisionsIpcInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly reviewId: string;
  readonly authorHighlights?: readonly string[];
  readonly approvedMandates?: readonly string[];
  readonly mandateStates?: Readonly<
    Record<string, 'pending_author_approval' | 'approved' | 'rejected'>
  >;
  readonly conflictResolutions?: Readonly<
    Record<string, 'follow_layer1' | 'follow_layer2' | 'deferred'>
  >;
  readonly promoteHighlightsToExemplars?: readonly MacroHighlightCandidate[];
  readonly retainHighlightsToHindsight?: readonly MacroHighlightCandidate[];
}
export interface UpdateMacroReviewDecisionsIpcResult {
  readonly item: MacroReviewListItemDto;
  readonly promotedExemplarCount: number;
  readonly retainedHindsightCount: number;
}
export interface MacroUpstreamTelemetryEntryDto {
  readonly issueCode: MacroIssueCode;
  readonly upstreamModule: string;
  readonly severity: 'info' | 'warning' | 'blocker';
  readonly chapterIds: string[];
  readonly retconBridgeRecommended: boolean;
}
export interface MacroUpstreamTelemetryRecordDto {
  readonly runId: string;
  readonly reviewId: string;
  readonly projectId: string;
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly targetId: string;
  readonly timestampIso: string;
  readonly refusalDegraded: boolean;
  readonly entries: MacroUpstreamTelemetryEntryDto[];
}
export interface ReadMacroReviewTelemetryIpcInput {
  readonly projectPath: string;
  readonly runId?: string;
  readonly reviewId?: string;
  readonly limit?: number;
}
export interface ReadMacroReviewTelemetryIpcResult {
  readonly filePath: string;
  readonly entries: MacroUpstreamTelemetryRecordDto[];
  readonly totalLines: number;
}

const bindWorldMacroMethod =
  <TInput, TOutput>(method: string) =>
  async (input: TInput): Promise<TOutput> => {
    const group = getDesktopNamespace('world') as Record<string, unknown> | undefined;
    const fn = group?.[method];
    if (typeof fn !== 'function') throw new CocreationKernelUnavailableError('world', method);
    return (fn as (arg: TInput) => Promise<TOutput>).call(group, input);
  };

export const hasMacroReviewBridge = () =>
  (
    [
      'listMacroReviews',
      'runMacroReviewPulse',
      'runMacroReviewLayer2',
      'cancelMacroReview',
      'updateMacroReviewDecisions',
      'readMacroReviewTelemetry',
    ] as const
  ).every((m) => hasDesktopMethod('world', m as never));

export const listMacroReviews = bindWorldMacroMethod<
  MacroReviewListIpcInput,
  MacroReviewListIpcResult
>('listMacroReviews');
export const runMacroReviewPulse = bindWorldMacroMethod<
  RunMacroReviewPulseIpcInput,
  RunMacroReviewPulseIpcResult
>('runMacroReviewPulse');
export const runMacroReviewLayer2 = bindWorldMacroMethod<
  RunMacroReviewLayer2IpcInput,
  RunMacroReviewLayer2IpcResult
>('runMacroReviewLayer2');
export const cancelMacroReview = bindWorldMacroMethod<
  CancelMacroReviewIpcInput,
  CancelMacroReviewIpcResult
>('cancelMacroReview');
export const updateMacroReviewDecisions = bindWorldMacroMethod<
  UpdateMacroReviewDecisionsIpcInput,
  UpdateMacroReviewDecisionsIpcResult | null
>('updateMacroReviewDecisions');
export const readMacroReviewTelemetry = bindWorldMacroMethod<
  ReadMacroReviewTelemetryIpcInput,
  ReadMacroReviewTelemetryIpcResult
>('readMacroReviewTelemetry');

export type GetVolumeRetrospectiveIpcInput = Parameters<
  ClosureDesktopApi['world']['getVolumeRetrospective']
>[0];
export type UpdateVolumeRetrospectiveNotesIpcInput = Parameters<
  ClosureDesktopApi['world']['updateVolumeRetrospectiveNotes']
>[0];

export type DrawVariantMode = 'standard' | 'opening' | 'scenario_pivot' | 'next_beat_cards';

/** Default candidate count per draw mode without importing React panels into shared API adapters. */
export function defaultVariantCountForMode(mode: DrawVariantMode): number {
  return mode === 'opening' ? 5 : 3;
}
export type ScenarioDirectorConstraintId =
  'lower_volume_undercurrent' | 'zero_psych_pure_action' | 'foil_noise_buffer' | 'moving_stage';
export type DrawVariantCandidateDto = DrawVariantsSessionDto['variants'][number] & {
  readonly blindRank?: number;
  readonly bradleyTerryScore?: number;
  readonly signingScore?: number;
  readonly signingHighlights?: readonly string[];
};
export interface DrawVariantsArenaRankingSummaryDto {
  readonly method: 'llm_bradley_terry' | 'l1_deterministic_bradley_terry';
  readonly rankedVariantIds: readonly string[];
  readonly scores: ReadonlyArray<{
    readonly variantId: string;
    readonly rank: number;
    readonly bradleyTerryScore: number;
    readonly signingScore: number;
    readonly l1Penalty: number;
  }>;
}
export type DrawVariantsSessionExtendedDto = Omit<DrawVariantsSessionDto, 'variants'> & {
  readonly mode?: DrawVariantMode;
  readonly directorConstraints?: readonly ScenarioDirectorConstraintId[];
  readonly antiClicheBlacklist?: readonly string[];
  readonly groundedContextTokens?: number;
  readonly variants: readonly DrawVariantCandidateDto[];
  readonly arenaRanking?: DrawVariantsArenaRankingSummaryDto;
};
export type RunDrawVariantsArenaIpcInput = Omit<RunDrawVariantsIpcInput, 'directions'> & {
  readonly directions?: RunDrawVariantsIpcInput['directions'];
  readonly mode?: DrawVariantMode;
  readonly variantCount?: number;
  readonly directorConstraints?: readonly ScenarioDirectorConstraintId[];
  readonly antiClicheBlacklist?: readonly string[];
  readonly maxConcurrency?: number;
};
export type SelectDrawVariantAction = 'adopt' | 'hybrid_synthesize' | 'critique_and_regenerate';
export type SelectDrawVariantIpcInput = Omit<BaseSelectDrawVariantIpcInput, 'winnerVariantId'> & {
  readonly action?: SelectDrawVariantAction;
  readonly winnerVariantId?: string;
  readonly selectedVariantIds?: readonly string[];
  readonly beatInstructions?: string;
  readonly critique?: string;
  readonly positiveReplacement?: string;
  readonly autoCreateChapterIfMissing?: boolean;
  readonly targetChapterId?: string;
  readonly requireAdultTrack?: boolean;
};
export type SelectDrawVariantArenaIpcResult = SelectDrawVariantIpcResult & {
  readonly action?: SelectDrawVariantAction;
  readonly synthesizedText?: string;
  readonly opinionReceipt?: AuthorOpinionReceiptPill;
  readonly regeneratedSession?: DrawVariantsSessionExtendedDto;
  readonly chapterAutoCreated?: boolean;
  readonly episodeRefs?: readonly string[];
  readonly sceneSpanBindingsCount?: number;
};

export const listStyleSamples = bindKernel('craft', 'listStyleSamples');
export const recordStyleDiff = bindKernel('craft', 'recordStyleDiff');
export const reviewStyleSample = bindKernel('craft', 'reviewStyleSample');
export const getStyleProfile = bindKernel('craft', 'getStyleProfile');
export const previewZeroLlmRecall = bindKernel('workbench', 'previewZeroLlmRecall');
export const listFinalContextSnapshots = bindKernel('workbench', 'listFinalContextSnapshots');
export const clearFinalContextSnapshots = bindKernel('workbench', 'clearFinalContextSnapshots');
export const getForeshadowFooterReminder = bindKernel('world', 'getForeshadowFooterReminder');
export const getForeshadowGantt = bindKernel('world', 'getForeshadowGantt');
export const upsertForeshadowItem = bindKernel('world', 'upsertForeshadowItem');
export const buildVolumeRetrospective = bindKernel('world', 'buildVolumeRetrospective');
export const getVolumeRetrospective = bindKernel('world', 'getVolumeRetrospective');
export const updateVolumeRetrospectiveNotes = bindKernel('world', 'updateVolumeRetrospectiveNotes');
export const getNextVolumeOpeningContext = bindKernel('world', 'getNextVolumeOpeningContext');
export const auditChapterPov = bindKernel('world', 'auditChapterPov');
export const runDrawVariants = bindKernel('agent', 'runDrawVariants') as unknown as (
  input: RunDrawVariantsArenaIpcInput,
) => Promise<DrawVariantsSessionExtendedDto>;
export const selectDrawVariant = bindKernel('agent', 'selectDrawVariant') as unknown as (
  input: SelectDrawVariantIpcInput,
) => Promise<SelectDrawVariantArenaIpcResult>;
export const previewEntityRename = bindKernel('project', 'previewEntityRename');
export const executeEntityRename = bindKernel('project', 'executeEntityRename');
export const undoEntityRename = bindKernel('project', 'undoEntityRename');
export const listTurnWriteJournals = bindKernel('agent', 'listTurnWriteJournals');
export const executeTurnReverseUndo = bindKernel('agent', 'executeTurnReverseUndo');

export const cocreationKernelApi = {
  isAvailable: isCocreationKernelAvailable,
  craft: {
    isAvailable: hasStyleLearningBridge,
    listStyleSamples,
    recordStyleDiff,
    reviewStyleSample,
    getStyleProfile,
  },
  workbench: {
    isAvailable: hasRecallPreviewBridge,
    previewZeroLlmRecall,
    listFinalContextSnapshots,
    clearFinalContextSnapshots,
  },
  agent: {
    isDrawModeAvailable: hasDrawModeBridge,
    runDrawVariants,
    selectDrawVariant,
    listTurnWriteJournals,
    executeTurnReverseUndo,
  },
  world: {
    isAvailable: hasWorldContinuityBridge,
    getForeshadowFooterReminder,
    getForeshadowGantt,
    upsertForeshadowItem,
    buildVolumeRetrospective,
    getVolumeRetrospective,
    updateVolumeRetrospectiveNotes,
    getNextVolumeOpeningContext,
    auditChapterPov,
    hasMacroReviewBridge,
    listMacroReviews,
    runMacroReviewPulse,
    runMacroReviewLayer2,
    cancelMacroReview,
    updateMacroReviewDecisions,
    readMacroReviewTelemetry,
  },
  project: {
    isAvailable: hasSafeRenameAndUndoBridge,
    previewEntityRename,
    executeEntityRename,
    undoEntityRename,
  },
} as const;
