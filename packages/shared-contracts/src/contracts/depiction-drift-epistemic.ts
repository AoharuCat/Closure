import { z } from 'zod';
import { epistemicAcquisitionTierSchema, type EpistemicAcquisitionTier } from './epistemic-gating';

export const listDepictionExposureInputSchema = z.object({
  projectPath: z.string().trim().min(1),
  entityId: z.string().trim().min(1).optional(),
  chapterId: z.string().trim().min(1).optional(),
  facetKind: z.string().trim().min(1).optional(),
});
export type ListDepictionExposureInput = z.infer<typeof listDepictionExposureInputSchema>;

export interface DepictionExposureItemDto {
  readonly key: string;
  readonly entityId: string;
  readonly entityName: string;
  readonly facetId: string;
  readonly facetKind: string;
  readonly exposureCount: number;
  readonly cooledDown: boolean;
  readonly freshnessState: 'fresh' | 'fading';
  readonly narrativeDistance: number;
  readonly lastChapterId: string;
  readonly lastChapterIndex: number | null;
  readonly chapterIndices: readonly number[];
  readonly chapterIds: readonly string[];
  readonly lastExcerpt: string;
  readonly povTrack: string;
  readonly inStoryTimeAnchor: string;
  readonly ratingScope: 'general' | 'adult_only';
  readonly updatedAtMs: number;
}

export interface ListDepictionExposureResult {
  readonly projectId: string;
  readonly allowAdult: boolean;
  readonly totalChapters: number;
  readonly indexedChapters: number;
  readonly cooldownChapters: number;
  readonly totalItems: number;
  readonly cooledDownCount: number;
  readonly items: readonly DepictionExposureItemDto[];
}

export const resetDepictionExposureInputSchema = z
  .object({
    projectPath: z.string().trim().min(1),
    clearAll: z.boolean().optional(),
    key: z.string().trim().min(1).optional(),
    entityId: z.string().trim().min(1).optional(),
    facetId: z.string().trim().min(1).optional(),
    chapterId: z.string().trim().min(1).optional(),
  })
  .refine(
    (d) => d.clearAll === true || Boolean(d.key) || Boolean(d.entityId) || Boolean(d.chapterId),
    { message: 'clearAll, key, entityId, or chapterId must be provided' },
  );
export type ResetDepictionExposureInput = z.infer<typeof resetDepictionExposureInputSchema>;

export interface ResetDepictionExposureResult {
  readonly ok: boolean;
  readonly deletedCount: number;
  readonly state: ListDepictionExposureResult;
}

export const getDriftLedgerInputSchema = z.object({
  projectPath: z.string().trim().min(1),
  windowSize: z.number().int().min(1).max(20).optional(),
});
export type GetDriftLedgerInput = z.infer<typeof getDriftLedgerInputSchema>;

export interface DriftLedgerEntryDto {
  readonly chapterId: string;
  readonly chapterIndex: number | null;
  readonly chapterTitle?: string;
  readonly recordedAt: string;
  readonly visibleChars: number;
  readonly clauseMeanLength: number;
  readonly clauseMedianLength: number;
  readonly paragraphMeanLength: number;
  readonly singleSentenceRatio: number;
  readonly dialogueLineRatio: number;
  readonly punctuationPerKilo: {
    readonly exclamation: number;
    readonly question: number;
    readonly ellipsis: number;
    readonly dash: number;
  };
  readonly burstinessCv: number;
  readonly mtld: number;
  readonly purpleProseRiskScore: number;
  readonly summaryTailRatio: number;
}

export interface StyleDriftBaselineDto {
  readonly source: 'style_card_section_2' | 'style_stats_object';
  readonly clauseMeanLength: number;
  readonly clauseMedianLength: number;
  readonly paragraphMeanLength: number;
  readonly singleSentenceRatio: number;
  readonly dialogueLineRatio: number;
  readonly punctuationPerKilo: {
    readonly exclamation: number;
    readonly question: number;
    readonly ellipsis: number;
    readonly dash: number;
  };
}

export interface StyleDriftDeltasDto {
  readonly clauseMeanLengthDeltaRatio: number;
  readonly paragraphMeanLengthDeltaRatio: number;
  readonly dialogueLineRatioDelta: number;
  readonly singleSentenceRatioDelta: number;
  readonly exclamationPerKiloDelta: number;
  readonly questionPerKiloDelta: number;
  readonly ellipsisPerKiloDelta: number;
  readonly dashPerKiloDelta: number;
}

export interface GetDriftLedgerResult {
  readonly allowAdult: boolean;
  readonly updatedAt: string;
  readonly windowSize: number;
  readonly totalEntries: number;
  readonly recentEntries: readonly DriftLedgerEntryDto[];
  readonly hasStyleCardBaseline: boolean;
  readonly driftScore: number;
  readonly status: 'aligned' | 'mild_drift' | 'significant_drift' | 'no_baseline';
  readonly baseline: StyleDriftBaselineDto | null;
  readonly windowAverages: {
    readonly clauseMeanLength: number;
    readonly paragraphMeanLength: number;
    readonly dialogueLineRatio: number;
    readonly singleSentenceRatio: number;
    readonly burstinessCv: number;
    readonly mtld: number;
    readonly purpleProseRiskScore: number;
  } | null;
  readonly deltas: StyleDriftDeltasDto | null;
  readonly warnings: readonly string[];
}

export const resetDriftLedgerInputSchema = z.object({
  projectPath: z.string().trim().min(1),
  chapterId: z.string().trim().min(1).optional(),
});
export type ResetDriftLedgerInput = z.infer<typeof resetDriftLedgerInputSchema>;

export interface ResetDriftLedgerResult {
  readonly ok: boolean;
  readonly clearedCount: number;
  readonly state: GetDriftLedgerResult;
}

export const getEpistemicSummaryInputSchema = z.object({
  projectPath: z.string().trim().min(1),
  asOfStoryTime: z.number().int().optional(),
  targetChapterId: z.string().trim().min(1).optional(),
  targetEpisodeId: z.string().trim().min(1).optional(),
  characterId: z.string().trim().min(1).optional(),
});
export type GetEpistemicSummaryInput = z.infer<typeof getEpistemicSummaryInputSchema>;

export interface WorldEpistemicEntryDto {
  readonly characterId: string;
  readonly characterName: string;
  readonly factPath: string;
  readonly factKey: string;
  readonly valuePreview: string;
  readonly beliefStatus: 'believes_true' | 'suspects' | 'believes_false' | 'unaware';
  readonly acquisitionTier: EpistemicAcquisitionTier;
  readonly isDefaultTier?: boolean;
  readonly conflictRumorCount: number;
}

export interface WorldEpistemicConflictRumorDto {
  readonly rumorId: string;
  readonly characterId: string;
  readonly characterName: string;
  readonly factPath: string;
  readonly knownTruthSummary: string;
  readonly rumorClaimSummary: string;
  readonly claimedTier: EpistemicAcquisitionTier;
  readonly sourceSubjectId?: string;
  readonly sourceSubjectName?: string;
  readonly evidenceSceneId?: string;
  readonly storyTime: number;
}

export interface WorldEpistemicOutdatedAwarenessDto {
  readonly characterId: string;
  readonly characterName: string;
  readonly subjectKey: string;
  readonly predicate: string;
  readonly staleFactId: string;
  readonly staleBeliefValue: string;
  readonly currentFactId: string;
  readonly currentWorldValue: string;
  readonly supersededAtChapterId?: string;
  readonly chainDepth: number;
  readonly sourceKind: 'temporal_ledger' | 'world_patch_fallback';
}

export interface WorldEpistemicSummaryResult {
  readonly projectId: string;
  readonly allowAdult: boolean;
  readonly asOfStoryTime: number | null;
  readonly tierCounts: Readonly<Record<EpistemicAcquisitionTier, number>>;
  readonly entriesByTier: Readonly<
    Record<EpistemicAcquisitionTier, readonly WorldEpistemicEntryDto[]>
  >;
  readonly entries: readonly WorldEpistemicEntryDto[];
  readonly conflictRumors: readonly WorldEpistemicConflictRumorDto[];
  readonly outdatedNpcAwareness: readonly WorldEpistemicOutdatedAwarenessDto[];
}

export const transcribeMediaIpcInputSchema = z
  .object({
    projectPath: z.string().trim().min(1),
    materialId: z.string().trim().min(1).optional(),
    filePath: z.string().trim().min(1).optional(),
    range: z
      .object({
        startMs: z.number().int().min(0),
        endMs: z.number().int().positive(),
      })
      .refine((r) => r.endMs > r.startMs, { message: 'endMs must be greater than startMs' })
      .optional(),
    language: z.string().trim().min(1).max(32).optional(),
    mode: z.enum(['auto', 'api', 'local']).optional(),
    maxCues: z.number().int().min(1).max(1000).optional(),
    maxBytes: z.number().int().min(1024).max(256_000).optional(),
  })
  .refine((d) => Boolean(d.materialId || d.filePath), {
    message: 'materialId or filePath is required',
  });
export type TranscribeMediaIpcInput = z.infer<typeof transcribeMediaIpcInputSchema>;

export interface TranscribeMediaCueDto {
  readonly index: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export interface TranscribeMediaIpcResult {
  readonly ok: boolean;
  readonly materialId?: string;
  readonly modeUsed: 'api' | 'local';
  readonly providerLabel: string;
  readonly srtRelativePath: string;
  readonly cueCount: number;
  readonly cues: readonly TranscribeMediaCueDto[];
  readonly plainText: string;
  readonly truncated: boolean;
  readonly rangeTranscribed: { readonly startMs: number; readonly endMs?: number };
  readonly limitations: readonly string[];
}

export const worldEpistemicTierEnum = epistemicAcquisitionTierSchema;
