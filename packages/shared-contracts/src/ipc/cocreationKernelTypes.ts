/**
 * W3B Co-Creation Kernel IPC DTO Contracts (pure type-only zero-dep leaf).
 * Shared across `ClosureDesktopApi`, main-process handlers, and renderer consumers.
 */
import type { EffectiveRatingTrack, RatingScope } from '../contracts/effective-rating-track';
import type { StyleDiffTasteSuggestionDto } from '../contracts/author-taste-constants';

export type CocreationPermissionMode = 'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto';

// ── #1 Style Learning (craft.*) ──────────────────────────────────────────────
export type StylePairReviewStatusDto = 'pending' | 'approved' | 'rejected';

export interface StylePreferenceSignalsDto {
  readonly charDelta: number;
  readonly charRatio: number;
  readonly avgSentenceLengthDelta: number;
  readonly dialogueRatioDelta: number;
  readonly slopScoreReduction: number;
  readonly inferredTraits: readonly string[];
}

export interface StyleRevisionPairDto {
  readonly id: string;
  readonly sourceChapterId: string | null;
  readonly chapterTitle: string;
  readonly beforeText: string;
  readonly afterText: string;
  readonly authorNote?: string;
  readonly status: StylePairReviewStatusDto;
  readonly signals: StylePreferenceSignalsDto;
  readonly capturedAt: number;
}

export interface AggregatedStyleProfileDto {
  readonly approvedPairCount: number;
  readonly pendingPairCount: number;
  readonly avgCharRatio: number;
  readonly avgSentenceLengthDelta: number;
  readonly avgDialogueRatioDelta: number;
  readonly avgSlopScoreReduction: number;
  readonly topTraits: readonly string[];
}

export interface StyleSamplesListInput {
  readonly projectPath: string;
  readonly status?: StylePairReviewStatusDto;
  readonly targetChapterId?: string | null;
}

export interface StyleSamplesListResult {
  readonly pairs: readonly StyleRevisionPairDto[];
  readonly total: number;
}

export interface StyleDiffRecordInput {
  readonly projectPath: string;
  readonly sessionId?: string;
  readonly sourceChapterId?: string | null;
  readonly targetChapterId?: string | null;
  readonly ratingScope?: RatingScope;
  readonly chapterTitle: string;
  readonly beforeText: string;
  readonly afterText: string;
  readonly authorNote?: string;
  readonly status?: StylePairReviewStatusDto;
  readonly permissionMode?: CocreationPermissionMode;
}

export interface StyleDiffRecordResult {
  readonly recorded: boolean;
  readonly pair: StyleRevisionPairDto | null;
  readonly total: number;
  readonly tasteSuggestion?: StyleDiffTasteSuggestionDto;
}

export interface StyleSampleReviewInput {
  readonly projectPath: string;
  readonly sessionId?: string;
  readonly targetChapterId?: string | null;
  readonly id: string;
  readonly action: 'approve' | 'reject' | 'delete' | 'note';
  readonly authorNote?: string;
  readonly permissionMode?: CocreationPermissionMode;
}

export interface StyleSampleReviewResult {
  readonly ok: boolean;
  readonly pairs: readonly StyleRevisionPairDto[];
}

export interface StyleProfileGetInput {
  readonly projectPath: string;
  readonly targetChapterId?: string | null;
  readonly limit?: number;
  readonly includePending?: boolean;
}

export interface StyleProfileGetResult {
  readonly profile: AggregatedStyleProfileDto;
  readonly fewShotPrompt: string;
  readonly selectedPairIds: readonly string[];
}

// ── #2 Zero-LLM Recall Preview & 5-Slot FinalContextInspector (workbench.*) ──

export interface ZeroLlmRecallPreviewIpcInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly query: string;
  readonly chapterOrder?: readonly string[];
  readonly chapterTimeHorizon?: number;
  readonly tokenBudget?: number;
  readonly recentWindowChapters?: number;
  readonly topK?: number;
  readonly targetChapterId?: string | null;
  readonly targetEpisodeId?: string | null;
  readonly coreSkeleton?: {
    readonly premise: string;
    readonly genreDoctrine?: string;
    readonly inviolableRules?: string;
    readonly volumeRetrospectiveHandoff?: string | null;
  };
  readonly settingCards?: ReadonlyArray<{
    readonly cardId: string;
    readonly name: string;
    readonly category: string;
    readonly compactSummary: string;
    readonly fullContent: string;
    readonly pinned?: boolean;
    readonly priority?: number;
    readonly ratingScope?: RatingScope;
  }>;
  readonly recentChapters?: ReadonlyArray<{
    readonly chapterId: string;
    readonly chapterOrder: number;
    readonly title?: string;
    readonly content: string;
    readonly ratingScope?: RatingScope;
  }>;
  readonly extraCandidates?: ReadonlyArray<{
    readonly id: string;
    readonly entityId?: string | null;
    readonly chunkKey?: string | null;
    readonly chapterId?: string | null;
    readonly chapterOrder?: number | null;
    readonly text: string;
    readonly score: number;
    readonly channels?: readonly ('fts5' | 'vec_primary' | 'vec_residual' | 'story_graph')[];
    readonly ratingScope?: RatingScope;
  }>;
  readonly povBoundaryText?: string;
  readonly foreshadowReminderLine?: string;
  readonly preCoveredChapterIds?: readonly string[];
  readonly preCoveredChunkKeys?: readonly string[];
}

export interface ZeroLlmRecallPreviewIpcResult {
  readonly llmCalls: 0;
  readonly query: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly totalEstimatedTokens: number;
  readonly delimitersBalanced: boolean;
  readonly promptPreview: string;
  readonly coveredChapterIds: readonly string[];
  readonly skippedCoveredItemIds: readonly string[];
  readonly backfilledItemIds: readonly string[];
  readonly excludedByHorizonOrTrack: number;
  readonly tiers: Readonly<
    Record<
      'L0' | 'L1' | 'L2' | 'L3',
      {
        readonly estimatedTokens: number;
        readonly budgetTokens: number;
        readonly truncated: boolean;
      }
    >
  >;
  readonly retrievalHits: ReadonlyArray<{
    readonly id: string;
    readonly chunkKey: string;
    readonly chapterId: string | null;
    readonly chapterOrder: number | null;
    readonly ratingScope: RatingScope;
    readonly rrfScore: number;
    readonly channels: readonly string[];
    readonly snippet: string;
  }>;
  readonly diagnostics: {
    readonly ftsCount: number;
    readonly vecPrimaryCount: number;
    readonly vecResidualCount: number;
    readonly graphChunkCount: number;
    readonly graphFallbackTriggered: boolean;
    readonly recentWindowExcludedChapters: readonly string[];
  };
  readonly generatedAt: number;
}

export interface FinalContextSnapshotDto {
  readonly slotSeq: number;
  readonly sessionId: string;
  readonly turnId: string;
  readonly recordedAt: number;
  readonly compactionEpoch: number;
  readonly contextWindowTokens: number;
  readonly totalEstimatedTokens: number;
  readonly utilizationPercent: number;
  readonly tiers: ReadonlyArray<{
    readonly tier: string;
    readonly tokens: number;
    readonly sharePercent: number;
    readonly itemCount: number;
    readonly labels: readonly string[];
  }>;
  readonly prunedItems: ReadonlyArray<{
    readonly label: string;
    readonly reason: string;
    readonly savedTokens: number;
  }>;
  readonly payloadDigest: string;
  readonly payloadSha256: string;
  readonly redactionCount: number;
}

export interface FinalContextSnapshotsListInput {
  readonly sessionId: string;
  readonly projectPath: string;
}

export interface FinalContextSnapshotsListResult {
  readonly sessionId: string;
  readonly maxSlots: number;
  readonly slots: readonly FinalContextSnapshotDto[];
}

export interface FinalContextSnapshotsClearInput {
  readonly sessionId?: string;
  readonly clearAll?: boolean;
  readonly projectPath: string;
  readonly permissionMode?: CocreationPermissionMode;
}

export interface FinalContextSnapshotsClearResult {
  readonly ok: true;
  readonly clearedScope: 'session' | 'all';
}

// ── #3 RunSteering & ProposalOverlay (agent.*) ───────────────────────────────

export interface RunSteeringEntryDto {
  readonly id: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly text: string;
  readonly source: 'author' | 'system';
  readonly createdAt: number;
  readonly status: 'queued' | 'consumed' | 'cancelled';
  readonly consumedAt?: number;
  readonly consumedAtTurn?: string;
}

export interface EnqueueSteeringIpcInput {
  readonly sessionId: string;
  readonly projectPath: string;
  readonly text: string;
  readonly source?: 'author' | 'system';
  readonly permissionMode?: CocreationPermissionMode;
}

export interface ListPendingSteeringIpcInput {
  readonly sessionId: string;
  readonly projectPath: string;
  readonly includeHistory?: boolean;
}

export interface ListPendingSteeringIpcResult {
  readonly sessionId: string;
  readonly safeBoundary: boolean;
  readonly pending: readonly RunSteeringEntryDto[];
  readonly history?: readonly RunSteeringEntryDto[];
}

export interface GetProposalOverlayIpcInput {
  readonly turnKey: string;
  readonly projectPath: string;
}

export interface OverlayPreviewSummaryDto {
  readonly turnKey: string;
  readonly totalCount: number;
  readonly selectedCount: number;
  readonly pendingCount: number;
  readonly conflicts: ReadonlyArray<{
    readonly kind: 'same-target-overlap' | 'cas-hash-drift';
    readonly targetPath: string;
    readonly proposalIds: readonly string[];
    readonly message: string;
  }>;
  readonly hasBlockingConflicts: boolean;
  readonly items: ReadonlyArray<{
    readonly proposalId: string;
    readonly seq: number;
    readonly toolId: string;
    readonly targetPath: string;
    readonly targetKind: string;
    readonly summary: string;
    readonly selected: boolean;
    readonly status: string;
    readonly addedChars: number;
    readonly removedChars: number;
    readonly beforeHash: string;
    readonly afterHash: string;
  }>;
}

export interface DecideProposalOverlayIpcInput {
  readonly turnKey: string;
  readonly projectPath: string;
  readonly sessionId?: string;
  readonly action: 'toggle' | 'accept_all' | 'reject_all' | 'commit';
  readonly proposalId?: string;
  readonly selected?: boolean;
  readonly permissionMode?: CocreationPermissionMode;
}

export interface DecideProposalOverlayIpcResult {
  readonly ok: boolean;
  readonly action: DecideProposalOverlayIpcInput['action'];
  readonly preview: OverlayPreviewSummaryDto;
  readonly appliedIds?: readonly string[];
  readonly rejectedIds?: readonly string[];
  readonly rolledBackIds?: readonly string[];
  readonly error?: string;
}

// ── #4 Foreshadow Footer/Gantt, Volume Retrospective & POV Audit (world.*) ──

export type ForeshadowKindDto = 'foreshadow' | 'promise' | 'info_gap' | 'mystery';
export type ForeshadowStatusDto = 'planted' | 'echoed' | 'overdue' | 'resolved' | 'abandoned';

export interface ForeshadowFooterReminderIpcInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly currentChapterOrder: number;
  readonly lookaheadChapters?: number;
  readonly targetChapterId?: string | null;
}

export interface ForeshadowFooterReminderDto {
  readonly line: string;
  readonly overdueCount: number;
  readonly dueSoonCount: number;
  readonly activeInfoGapCount: number;
  readonly topItemId: string | null;
  readonly topItemTitle: string | null;
  readonly topItemKind: ForeshadowKindDto | null;
}

export interface ForeshadowGanttIpcInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly currentChapterOrder: number;
  readonly totalChapters?: number;
  readonly chapterTimeHorizon?: number;
  readonly targetChapterId?: string | null;
}

export interface ForeshadowGanttProjectionDto {
  readonly minChapter: number;
  readonly maxChapter: number;
  readonly currentChapterOrder: number;
  readonly totalTracks: number;
  readonly rows: ReadonlyArray<{
    readonly itemId: string;
    readonly title: string;
    readonly kind: ForeshadowKindDto;
    readonly status: ForeshadowStatusDto;
    readonly startChapter: number;
    readonly endChapter: number;
    readonly deadlineChapter: number | null;
    readonly holderCharacter: string | null;
    readonly isOverdue: boolean;
    readonly spanChapters: number;
    readonly startPercent: number;
    readonly widthPercent: number;
    readonly trackSlot: number;
  }>;
}

export interface UpsertForeshadowIpcInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly itemId?: string;
  readonly kind: ForeshadowKindDto;
  readonly title: string;
  readonly summary?: string;
  readonly plantedChapter?: string | null;
  readonly plantedChapterOrder: number;
  readonly resolvedChapter?: string | null;
  readonly resolvedChapterOrder?: number | null;
  readonly deadlineChapterOrder?: number | null;
  readonly holderCharacter?: string | null;
  readonly secretFromCharacters?: readonly string[];
  readonly status?: ForeshadowStatusDto;
  readonly importance?: number;
  readonly volumeId?: string | null;
  readonly lockedFields?: readonly string[];
  readonly ratingScope?: RatingScope;
  readonly actor?: 'author' | 'ai' | 'system';
  readonly targetChapterId?: string | null;
  readonly permissionMode?: CocreationPermissionMode;
}

export interface UpsertForeshadowIpcResult {
  readonly record: Record<string, unknown>;
  readonly blockedLockedFields: readonly string[];
}

export interface BuildVolumeRetrospectiveIpcInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly sessionId?: string;
  readonly volumeId: string;
  readonly volumeIndex: number;
  readonly volumeTitle?: string;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  readonly chapterOrder: readonly string[];
  readonly authorHighlights?: readonly string[];
  readonly nextVolumeMandates?: readonly string[];
  readonly ratingScope?: RatingScope;
  readonly targetChapterId?: string | null;
  readonly permissionMode?: CocreationPermissionMode;
}

export interface VolumeRetrospectiveRecordDto {
  readonly retroId: string;
  readonly projectId: string;
  readonly volumeId: string;
  readonly volumeIndex: number;
  readonly startChapterOrder: number;
  readonly endChapterOrder: number;
  readonly ratingScope: RatingScope;
  readonly payload: Record<string, unknown>;
  readonly handoffPrompt: string;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface NextVolumeOpeningContextIpcInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly nextVolumeIndex: number;
  readonly targetChapterId?: string | null;
}

export interface NextVolumeOpeningContextDto {
  readonly sourceVolumeId: string;
  readonly sourceVolumeIndex: number;
  readonly targetVolumeIndex: number;
  readonly ratingScope: RatingScope;
  readonly carryOverForeshadowIds: readonly string[];
  readonly carryOverInfoGapIds: readonly string[];
  readonly handoffPrompt: string;
  readonly payload: Record<string, unknown>;
}

export interface AuditChapterPovIpcInput {
  readonly projectPath: string;
  readonly projectId?: string;
  readonly chapterOrder: readonly string[];
  readonly atChapterId?: string;
  readonly chapterTimeHorizon?: number;
  readonly includeHorizonChapter?: boolean;
  readonly characterId?: string;
  readonly chapterText: string;
  readonly claims: ReadonlyArray<{
    readonly characterId: string;
    readonly characterName: string;
    readonly knowledgeKey: string;
    readonly quote: string;
  }>;
  readonly targetChapterId?: string | null;
}

export interface AuditChapterPovIpcResult {
  readonly ok: boolean;
  readonly findings: ReadonlyArray<{
    readonly severity: 'hard';
    readonly category: 'pov-cognition-boundary';
    readonly characterId: string;
    readonly characterName: string;
    readonly knowledgeKey: string;
    readonly quote: string;
    readonly leakType: 'unacquired-knowledge' | 'mistaken-belief-violation';
    readonly reason: string;
    readonly suggestion: string;
    readonly evidenceEventIds: readonly string[];
  }>;
  readonly checkedClaims: number;
  readonly skippedUnverifiedQuotes: number;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly boundaryContext: string;
}

export type * from './cocreationDrawVariantTypes';

// ── #7 Safe Entity Rename & Turn Reverse Undo (project.* / agent.*) ──────────

/** Single-source 8 canonical asset card types (aligned with `assetCardTypeSchema.options`). */
export const ASSET_CARD_TYPE_VALUES = [
  'character',
  'location',
  'prop',
  'organization',
  'rule',
  'visual_motif',
  'lore',
  'golden_finger',
] as const;

export type AssetCardTypeDto = (typeof ASSET_CARD_TYPE_VALUES)[number];

/** All 8 asset card types plus `codex` for cross-book transactional entity renaming. */
export const RENAMABLE_ENTITY_KIND_VALUES = [...ASSET_CARD_TYPE_VALUES, 'codex'] as const;

export type RenamableEntityKindDto = (typeof RENAMABLE_ENTITY_KIND_VALUES)[number];

export interface PreviewEntityRenameIpcInput {
  readonly projectPath: string;
  readonly entityId: string;
  readonly kind?: RenamableEntityKindDto;
  readonly requestedName: string;
  readonly actor?: 'agent_tool' | 'author_ui';
}

export interface EntityRenameFileChangeDto {
  readonly filePath: string;
  readonly targetKind: 'project_yaml' | 'chapter_md' | 'setting_md';
  readonly beforeHash: string;
  readonly afterHash: string;
  readonly beforeContent: string;
  readonly afterContent: string;
  readonly replacementCount: number;
}

export interface EntityRenameDiagnosticDto {
  readonly code: string;
  readonly params?: Readonly<Record<string, string | number>>;
}

export interface EntityRenamePreviewDto {
  readonly projectPath: string;
  readonly entity: {
    readonly entityId: string;
    readonly kind: string;
    readonly oldName: string;
    readonly locked: boolean;
  };
  readonly newName: string;
  readonly blockers: readonly string[];
  readonly warnings: readonly string[];
  readonly blockerDetails?: readonly EntityRenameDiagnosticDto[];
  readonly warningDetails?: readonly EntityRenameDiagnosticDto[];
  readonly chapterMatches: ReadonlyArray<{
    readonly filePath: string;
    readonly chapterId: string;
    readonly count: number;
    readonly locations: ReadonlyArray<{
      readonly filePath: string;
      readonly chapterId: string;
      readonly line: number;
      readonly column: number;
      readonly snippet: string;
    }>;
  }>;
  readonly chapterReplacementCount: number;
  readonly structuredCounts: ReadonlyArray<{ readonly label: string; readonly count: number }>;
  readonly manualReview: ReadonlyArray<{
    readonly source: string;
    readonly label: string;
    readonly detail: string;
  }>;
  readonly fileChanges: readonly EntityRenameFileChangeDto[];
  readonly baselineHash: string;
}

export interface EntityRenameUndoPatchDto {
  readonly patchId: string;
  readonly label: string;
  readonly snapshotId: string;
  readonly projectPath: string;
  readonly entityId: string;
  readonly oldName: string;
  readonly newName: string;
  readonly createdAt: number;
  readonly fileChanges: readonly EntityRenameFileChangeDto[];
}

export interface ExecuteEntityRenameIpcInput {
  readonly projectPath: string;
  readonly sessionId?: string;
  readonly entityId: string;
  readonly kind?: RenamableEntityKindDto;
  readonly newName: string;
  readonly expectedBaselineHash: string;
  readonly actor?: 'agent_tool' | 'author_ui';
  readonly permissionMode?: CocreationPermissionMode;
}

export interface ExecuteEntityRenameIpcResult {
  readonly ok: true;
  readonly snapshotId: string;
  readonly changedFiles: number;
  readonly chapterReplacements: number;
  readonly structuredReplacements: number;
  readonly undoPatch: EntityRenameUndoPatchDto;
}

export interface UndoEntityRenameIpcInput {
  readonly projectPath: string;
  readonly sessionId?: string;
  /** Strictly main-process issued patchId bound to `projectPath` (arbitrary renderer patch payloads forbidden). */
  readonly patchId: string;
  readonly permissionMode?: CocreationPermissionMode;
}

export interface UndoEntityRenameIpcResult {
  readonly ok: boolean;
  readonly restoredFiles: readonly string[];
  readonly skippedFiles: ReadonlyArray<{
    readonly filePath: string;
    readonly reason: 'modified-after-rename' | 'missing-file';
    readonly expectedAfterHash: string;
    readonly actualHash: string | null;
  }>;
  readonly failedFiles: ReadonlyArray<{ readonly filePath: string; readonly error: string }>;
}

export interface TurnWriteEntryDto {
  readonly entryId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly seq: number;
  readonly toolId: string;
  readonly targetPath: string;
  readonly targetKind: 'chapter' | 'project_yaml' | 'setting_md' | 'memory' | 'other';
  readonly existedBefore: boolean;
  readonly beforeHash: string | null;
  readonly afterHash: string;
  readonly recordedAt: number;
}

export interface ListTurnWriteJournalsIpcInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly projectPath: string;
}

export interface ListTurnWriteJournalsIpcResult {
  readonly sessionId: string;
  readonly turnId: string;
  readonly entries: readonly TurnWriteEntryDto[];
}

export interface ExecuteTurnReverseUndoIpcInput {
  readonly projectPath: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly permissionMode?: CocreationPermissionMode;
}

export interface ExecuteTurnReverseUndoIpcResult {
  readonly sessionId: string;
  readonly turnId: string;
  readonly status: 'all_restored' | 'partial_with_skips' | 'all_skipped' | 'noop' | 'failed';
  readonly processedOrder: readonly number[];
  readonly restored: ReadonlyArray<{
    readonly entryId: string;
    readonly seq: number;
    readonly targetPath: string;
    readonly action: 'restored-before-snapshot' | 'removed-created-file';
    readonly restoredHash: string | null;
  }>;
  readonly skipped: ReadonlyArray<{
    readonly entryId: string;
    readonly seq: number;
    readonly targetPath: string;
    readonly reason: 'user-modified-after-turn' | 'target-missing-on-disk';
    readonly expectedAfterHash: string;
    readonly actualCurrentHash: string | null;
    readonly message: string;
  }>;
  readonly failed: ReadonlyArray<{
    readonly entryId: string;
    readonly seq: number;
    readonly targetPath: string;
    readonly error: string;
  }>;
}
