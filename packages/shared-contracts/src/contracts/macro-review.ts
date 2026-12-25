import { z } from 'zod';
import { ratingScopeTagSchema } from './author-taste';
import {
  MACRO_ISSUE_CODES,
  MACRO_ISSUE_SEVERITIES,
  MACRO_MANDATE_APPROVAL_STATES,
  MACRO_MILESTONE_DEFAULT_CHAR_LIMIT,
  MACRO_MILESTONE_MAX_CHAPTERS,
  MACRO_MILESTONE_MIN_CHAPTERS,
  MACRO_REVIEW_CHUNK_KINDS,
  MACRO_REVIEW_CHUNK_STATUSES,
  MACRO_REVIEW_SCOPE_LEVELS,
  MACRO_REVIEW_STATUSES,
  type MacroMilestoneCandidateChapter,
  type MacroMilestoneSlicePlan,
} from './macro-review-constants';

export * from './macro-review-constants';

export const macroReviewScopeLevelSchema = z.enum(MACRO_REVIEW_SCOPE_LEVELS);
export const macroReviewStatusSchema = z.enum(MACRO_REVIEW_STATUSES);
export const macroReviewChunkKindSchema = z.enum(MACRO_REVIEW_CHUNK_KINDS);
export const macroReviewChunkStatusSchema = z.enum(MACRO_REVIEW_CHUNK_STATUSES);
export const macroIssueCodeSchema = z.enum(MACRO_ISSUE_CODES);
export const macroIssueSeveritySchema = z.enum(MACRO_ISSUE_SEVERITIES);
export const macroMandateApprovalStateSchema = z.enum(MACRO_MANDATE_APPROVAL_STATES);

const scalarParamSchema = z.union([z.string(), z.number().finite(), z.boolean()]);

export const macroIssueFindingSchema = z.object({
  id: z.string().min(1).max(120),
  issueCode: macroIssueCodeSchema,
  severity: macroIssueSeveritySchema,
  chapterIds: z.array(z.string().min(1)),
  entityIds: z.array(z.string().min(1)).optional(),
  params: z.record(z.string(), scalarParamSchema),
  evidenceExcerpts: z.array(z.string().max(400)).max(12).optional(),
  retconBridgeRecommended: z.boolean(),
});

export const macroAutoFactSchema = z.object({
  id: z.string().min(1).max(120),
  code: z.string().min(1).max(80),
  chapterIds: z.array(z.string().min(1)),
  params: z.record(z.string(), scalarParamSchema),
  summary: z.string().min(1).max(600),
});

export const macroProposedMandateSchema = z.object({
  id: z.string().min(1).max(120),
  targetScope: z.enum(['outline', 'episode', 'character', 'world', 'pacing', 'author_taste']),
  targetId: z.string().min(1).max(120).optional(),
  proposal: z.string().min(1).max(800),
  rationale: z.string().min(1).max(800),
  approvalState: macroMandateApprovalStateSchema.default('pending_author_approval'),
  relatedIssueCodes: z.array(macroIssueCodeSchema).optional(),
});

export const macroReviewHandoffPacketSchema = z.object({
  autoFacts: z.array(macroAutoFactSchema).default([]),
  proposedMandates: z.array(macroProposedMandateSchema).default([]),
});

export const macroChapterReadingPulseSchema = z.object({
  chapterId: z.string().min(1),
  order: z.number().int().nonnegative(),
  pullScore: z.number().min(1).max(5),
  note: z.string().max(240).optional(),
});

export const macroHighlightCandidateSchema = z.object({
  id: z.string().min(1).max(120),
  chapterId: z.string().min(1),
  excerpt: z.string().min(1).max(4200),
  reason: z.string().min(1).max(400),
  tasteItemIds: z.array(z.string().min(1).max(64)).max(16).optional(),
  ratingScope: ratingScopeTagSchema.default('general'),
});

export const macroLayer2RubricOutputSchema = z.object({
  readingPullSummary: z.string().min(1).max(2000),
  dropOffChapterId: z.string().min(1).optional(),
  pivotSuggestion: z.string().max(1500).optional(),
  chapterPulses: z.array(macroChapterReadingPulseSchema).default([]),
  coreTasteFulfillment: z.string().min(1).max(1500),
  livingHumanVsCraftAssessment: z.string().min(1).max(1500),
  dualEmotionFlowAssessment: z.string().min(1).max(1500),
  highlights: z.array(macroHighlightCandidateSchema).max(12).default([]),
  skipRiskRanges: z
    .array(
      z.object({
        startChapterId: z.string().min(1),
        endChapterId: z.string().min(1),
        reason: z.string().min(1).max(400),
      }),
    )
    .max(12)
    .default([]),
  refusalDegraded: z.boolean().optional(),
});

export const macroConflictItemSchema = z.object({
  id: z.string().min(1).max(120),
  topic: z.string().min(1).max(200),
  layer1Position: z.string().min(1).max(800),
  layer2Position: z.string().min(1).max(800),
  relatedIssueCodes: z.array(macroIssueCodeSchema).optional(),
  resolution: z.enum(['follow_layer1', 'follow_layer2', 'deferred']).optional(),
});

export const macroReviewLayer1SummarySchema = z.object({
  chapterCount: z.number().int().nonnegative(),
  craftRatio: z.number().min(0).max(1),
  indulgentRatio: z.number().min(0).max(1),
  coldCraftStreak: z.number().int().nonnegative(),
  findings: z.array(macroIssueFindingSchema).default([]),
  metrics: z.record(z.string(), scalarParamSchema).default({}),
});

export const macroReviewReportSchema = z.object({
  reviewId: z.string().min(1),
  projectId: z.string().min(1),
  scopeLevel: macroReviewScopeLevelSchema,
  targetId: z.string().min(1),
  milestoneIncluded: z.boolean().default(false),
  startChapterOrder: z.number().int().nonnegative(),
  endChapterOrder: z.number().int().nonnegative(),
  chapterSetSha256: z.string().min(1),
  ratingScope: ratingScopeTagSchema.default('general'),
  status: macroReviewStatusSchema,
  stale: z.boolean().default(false),
  staleReason: z.string().max(400).optional(),
  layer1: macroReviewLayer1SummarySchema,
  layer2: macroLayer2RubricOutputSchema.optional(),
  conflicts: z.array(macroConflictItemSchema).default([]),
  handoff: macroReviewHandoffPacketSchema.default({ autoFacts: [], proposedMandates: [] }),
  runId: z.string().min(1).optional(),
  createdAtMs: z.number().int().nonnegative(),
  updatedAtMs: z.number().int().nonnegative(),
});

export interface SelectMilestoneChaptersOptions {
  minChapters?: number;
  maxChapters?: number;
  maxTotalChars?: number;
}

type CandidatePriorityTier = 'pinned_boundary' | 'volume_climax' | 'volume_end' | 'filler';

function totalCharsOf(items: readonly MacroMilestoneCandidateChapter[]): number {
  let sum = 0;
  for (const item of items) {
    sum += Math.max(0, item.charCount);
  }
  return sum;
}

/**
 * Deterministic milestone chapter selector (default 8-10 chapters, <= 100k chars):
 * picks Ch1-3, each volume's climax/end anchor, and the latest 3 chapters.
 * When over count or char budget, trims middle-volume non-climax chapters first.
 */
export function selectDeterministicMilestoneChapters(
  chapters: readonly MacroMilestoneCandidateChapter[],
  options: SelectMilestoneChaptersOptions = {},
): MacroMilestoneSlicePlan {
  const minChapters = Math.max(1, options.minChapters ?? MACRO_MILESTONE_MIN_CHAPTERS);
  const maxChapters = Math.max(minChapters, options.maxChapters ?? MACRO_MILESTONE_MAX_CHAPTERS);
  const charLimit = Math.max(0, options.maxTotalChars ?? MACRO_MILESTONE_DEFAULT_CHAR_LIMIT);

  const sorted = [...chapters].sort(
    (a, b) => a.order - b.order || a.chapterId.localeCompare(b.chapterId),
  );
  if (sorted.length === 0) {
    return {
      selectedChapterIds: [],
      selectedChapters: [],
      trimmedChapterIds: [],
      totalCharCount: 0,
      charLimit,
      minChapters,
      maxChapters,
      wasTrimmed: false,
      budgetExceeded: false,
    };
  }

  const priorityById = new Map<string, CandidatePriorityTier>();
  const selectedById = new Map<string, MacroMilestoneCandidateChapter>();
  const trimmedIds: string[] = [];

  const addCandidate = (
    chapter: MacroMilestoneCandidateChapter,
    tier: CandidatePriorityTier,
  ): void => {
    const existingTier = priorityById.get(chapter.chapterId);
    if (!existingTier) {
      priorityById.set(chapter.chapterId, tier);
      selectedById.set(chapter.chapterId, chapter);
      return;
    }
    const rank: Readonly<Record<CandidatePriorityTier, number>> = {
      pinned_boundary: 4,
      volume_climax: 3,
      volume_end: 2,
      filler: 1,
    };
    if (rank[tier] > rank[existingTier]) {
      priorityById.set(chapter.chapterId, tier);
    }
  };

  // 1. Anchor book opening (Ch1-3) and latest 3 chapters.
  for (const ch of sorted.slice(0, 3)) {
    addCandidate(ch, 'pinned_boundary');
  }
  for (const ch of sorted.slice(-3)) {
    addCandidate(ch, 'pinned_boundary');
  }

  // 2. Anchor each volume's climax (preferred) and volume end.
  const volumeGroups = new Map<string, MacroMilestoneCandidateChapter[]>();
  for (const ch of sorted) {
    if (!ch.volumeId) continue;
    const list = volumeGroups.get(ch.volumeId) ?? [];
    list.push(ch);
    volumeGroups.set(ch.volumeId, list);
  }
  const volumeEntries = [...volumeGroups.entries()].sort((a, b) => {
    const idxA = a[1][0]?.volumeIndex ?? a[1][0]?.order ?? 0;
    const idxB = b[1][0]?.volumeIndex ?? b[1][0]?.order ?? 0;
    return idxA - idxB || a[0].localeCompare(b[0]);
  });

  for (const [, volChapters] of volumeEntries) {
    const climax = volChapters.find((c) => c.isVolumeClimax);
    const volEnd = volChapters.find((c) => c.isVolumeEnd) ?? volChapters[volChapters.length - 1];
    if (climax) {
      addCandidate(climax, 'volume_climax');
      if (volEnd && volEnd.chapterId !== climax.chapterId) {
        addCandidate(volEnd, 'volume_end');
      }
    } else if (volEnd) {
      addCandidate(volEnd, 'volume_end');
    }
  }

  // 3. Fill evenly across remaining middle chapters when below minChapters.
  if (selectedById.size < minChapters && selectedById.size < sorted.length) {
    const remaining = sorted.filter((c) => !selectedById.has(c.chapterId));
    const needed = Math.min(minChapters - selectedById.size, remaining.length);
    for (let i = 0; i < needed; i += 1) {
      const idx =
        needed === 1
          ? Math.floor((remaining.length - 1) / 2)
          : Math.floor((i * (remaining.length - 1)) / (needed - 1));
      const pick = remaining[idx];
      if (pick) addCandidate(pick, 'filler');
    }
  }

  // Deterministic trim order: middle non-climax first (filler -> volume_end -> volume_climax).
  const midOrder = (sorted[0]!.order + sorted[sorted.length - 1]!.order) / 2;
  const trimPriorityRank: Readonly<Record<CandidatePriorityTier, number>> = {
    filler: 0,
    volume_end: 1,
    volume_climax: 2,
    pinned_boundary: 3,
  };

  const pickNextToTrim = (allowPinned: boolean): MacroMilestoneCandidateChapter | undefined => {
    const candidates = [...selectedById.values()].filter((ch) => {
      const tier = priorityById.get(ch.chapterId) ?? 'filler';
      if (tier === 'pinned_boundary') {
        if (!allowPinned) return false;
        // Keep absolute first and last chapters intact if possible.
        return (
          ch.chapterId !== sorted[0]!.chapterId &&
          ch.chapterId !== sorted[sorted.length - 1]!.chapterId
        );
      }
      return true;
    });
    if (candidates.length === 0) return undefined;
    candidates.sort((a, b) => {
      const tierA = trimPriorityRank[priorityById.get(a.chapterId) ?? 'filler'];
      const tierB = trimPriorityRank[priorityById.get(b.chapterId) ?? 'filler'];
      if (tierA !== tierB) return tierA - tierB;
      // Prefer trimming chapters closest to the middle of the book.
      const distA = Math.abs(a.order - midOrder);
      const distB = Math.abs(b.order - midOrder);
      if (distA !== distB) return distA - distB;
      return b.charCount - a.charCount || a.order - b.order;
    });
    return candidates[0];
  };

  // 4. Cap count at maxChapters by trimming middle non-climax chapters first.
  while (selectedById.size > maxChapters) {
    const victim = pickNextToTrim(false);
    if (!victim) break;
    selectedById.delete(victim.chapterId);
    trimmedIds.push(victim.chapterId);
  }

  // 5. Enforce total char budget by trimming middle non-climax, then middle climax chapters.
  let currentChars = totalCharsOf([...selectedById.values()]);
  while (currentChars > charLimit) {
    const victim = pickNextToTrim(false);
    if (!victim) break;
    selectedById.delete(victim.chapterId);
    trimmedIds.push(victim.chapterId);
    currentChars -= Math.max(0, victim.charCount);
  }

  const selectedChapters = [...selectedById.values()].sort(
    (a, b) => a.order - b.order || a.chapterId.localeCompare(b.chapterId),
  );
  const totalCharCount = totalCharsOf(selectedChapters);

  return {
    selectedChapterIds: selectedChapters.map((c) => c.chapterId),
    selectedChapters,
    trimmedChapterIds: trimmedIds,
    totalCharCount,
    charLimit,
    minChapters,
    maxChapters,
    wasTrimmed: trimmedIds.length > 0,
    budgetExceeded: totalCharCount > charLimit,
  };
}
