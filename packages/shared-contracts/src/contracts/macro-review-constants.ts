/**
 * Browser-safe, zero-Zod constants and types for the unified 3-level
 * MacroReviewEngine (L2 unit full read, L3 volume sliding window + milestone).
 */

import type { RatingScopeTag } from './author-taste-constants';

export const MACRO_REVIEW_SCOPE_LEVELS = ['unit', 'volume'] as const;
export type MacroReviewScopeLevel = (typeof MACRO_REVIEW_SCOPE_LEVELS)[number];

export const MACRO_REVIEW_STATUSES = [
  'layer1_ready',
  'running_l2',
  'completed',
  'refused_degraded',
  'failed',
  'cancelled',
] as const;
export type MacroReviewStatus = (typeof MACRO_REVIEW_STATUSES)[number];

export const MACRO_REVIEW_CHUNK_KINDS = [
  'unit_full',
  'volume_window',
  'milestone_slice',
  'cliff_deep_dive',
] as const;
export type MacroReviewChunkKind = (typeof MACRO_REVIEW_CHUNK_KINDS)[number];

export const MACRO_REVIEW_CHUNK_STATUSES = [
  'pending',
  'completed',
  'refused_degraded',
  'failed',
] as const;
export type MacroReviewChunkStatus = (typeof MACRO_REVIEW_CHUNK_STATUSES)[number];

/** Language-neutral diagnostic codes covering the 8+1 macro pathologies and flow/ink checks. */
export const MACRO_ISSUE_CODES = [
  'homogenized_plot_solution',
  'power_cost_inflation',
  'resource_scarcity_evaporation',
  'character_growth_stagnation',
  'character_toolization',
  'character_voice_drift',
  'world_amnesia_zero_aftermath',
  'zombie_setting_asset',
  'suspense_shelf_life_expired',
  'epistemic_gap_stall',
  'timeline_density_distortion',
  'prose_style_drift',
  'cross_chapter_ai_cliche_ngram',
  'depiction_repetition_fatigue',
  'depiction_long_forget_gap',
  'volume_settlement_weak',
  'post_volume_sag_risk',
  'author_flow_cold_streak',
  'ink_allocation_inverted',
] as const;
export type MacroIssueCode = (typeof MACRO_ISSUE_CODES)[number];

export const MACRO_ISSUE_SEVERITIES = ['info', 'warning', 'blocker'] as const;
export type MacroIssueSeverity = (typeof MACRO_ISSUE_SEVERITIES)[number];

export const MACRO_MANDATE_APPROVAL_STATES = [
  'pending_author_approval',
  'approved',
  'rejected',
] as const;
export type MacroMandateApprovalState = (typeof MACRO_MANDATE_APPROVAL_STATES)[number];

export const MACRO_NO_OUTLINE_UNIT_CHAPTERS = 8 as const;
export const MACRO_NO_OUTLINE_VOLUME_CHAPTERS = 30 as const;
export const MACRO_NO_OUTLINE_MILESTONE_EVERY_CHAPTERS = 60 as const;
export const MACRO_VOLUME_MILESTONE_EVERY_VOLUMES = 2 as const;
export const MACRO_VOLUME_SLIDING_WINDOW_CHAPTERS = 10 as const;
export const MACRO_VOLUME_SLIDING_WINDOW_OVERLAP_CHAPTERS = 2 as const;
export const MACRO_MILESTONE_MIN_CHAPTERS = 8 as const;
export const MACRO_MILESTONE_MAX_CHAPTERS = 10 as const;
export const MACRO_MILESTONE_DEFAULT_CHAR_LIMIT = 100_000 as const;
export const MACRO_L2_MAX_CONCURRENCY = 2 as const;
export const MACRO_RETCON_MIN_FOLLOWING_CHAPTERS = 3 as const;

export interface MacroIssueFinding {
  id: string;
  issueCode: MacroIssueCode;
  severity: MacroIssueSeverity;
  chapterIds: string[];
  entityIds?: string[];
  params: Record<string, string | number | boolean>;
  evidenceExcerpts?: string[];
  retconBridgeRecommended: boolean;
}

export interface MacroAutoFact {
  id: string;
  code: string;
  chapterIds: string[];
  params: Record<string, string | number | boolean>;
  summary: string;
}

export interface MacroProposedMandate {
  id: string;
  targetScope: 'outline' | 'episode' | 'character' | 'world' | 'pacing' | 'author_taste';
  targetId?: string;
  proposal: string;
  rationale: string;
  approvalState: MacroMandateApprovalState;
  relatedIssueCodes?: MacroIssueCode[];
}

export interface MacroReviewHandoffPacket {
  autoFacts: MacroAutoFact[];
  proposedMandates: MacroProposedMandate[];
}

export interface MacroChapterReadingPulse {
  chapterId: string;
  order: number;
  pullScore: number;
  note?: string;
}

export interface MacroHighlightCandidate {
  id: string;
  chapterId: string;
  excerpt: string;
  reason: string;
  tasteItemIds?: string[];
  ratingScope: RatingScopeTag;
}

export interface MacroLayer2RubricOutput {
  /** Dim 1: Reading pull & drop-off turning point + bold plot pivot suggestion. */
  readingPullSummary: string;
  dropOffChapterId?: string;
  pivotSuggestion?: string;
  chapterPulses: MacroChapterReadingPulse[];
  /** Dim 2: Core obsession / favoritism fulfillment. */
  coreTasteFulfillment: string;
  /** Dim 3: Living human feel vs industrial craft fatigue. */
  livingHumanVsCraftAssessment: string;
  /** Dim 4: Dual emotional flow balance (tension/release/breath/indulgence). */
  dualEmotionFlowAssessment: string;
  /** Dim 5: Positive highlight candidates & skimmable fatigue ranges. */
  highlights: MacroHighlightCandidate[];
  skipRiskRanges: Array<{
    startChapterId: string;
    endChapterId: string;
    reason: string;
  }>;
  refusalDegraded?: boolean;
}

export interface MacroConflictItem {
  id: string;
  topic: string;
  layer1Position: string;
  layer2Position: string;
  relatedIssueCodes?: MacroIssueCode[];
  resolution?: 'follow_layer1' | 'follow_layer2' | 'deferred';
}

export interface MacroReviewLayer1Summary {
  chapterCount: number;
  craftRatio: number;
  indulgentRatio: number;
  coldCraftStreak: number;
  findings: MacroIssueFinding[];
  metrics: Record<string, number | string | boolean>;
}

export interface MacroReviewReport {
  reviewId: string;
  projectId: string;
  scopeLevel: MacroReviewScopeLevel;
  targetId: string;
  milestoneIncluded: boolean;
  startChapterOrder: number;
  endChapterOrder: number;
  chapterSetSha256: string;
  ratingScope: RatingScopeTag;
  status: MacroReviewStatus;
  stale: boolean;
  staleReason?: string;
  layer1: MacroReviewLayer1Summary;
  layer2?: MacroLayer2RubricOutput;
  conflicts: MacroConflictItem[];
  handoff: MacroReviewHandoffPacket;
  runId?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface MacroMilestoneCandidateChapter {
  chapterId: string;
  order: number;
  charCount: number;
  volumeId?: string;
  volumeIndex?: number;
  isVolumeClimax?: boolean;
  isVolumeEnd?: boolean;
}

export interface MacroMilestoneSlicePlan {
  selectedChapterIds: string[];
  selectedChapters: MacroMilestoneCandidateChapter[];
  trimmedChapterIds: string[];
  totalCharCount: number;
  charLimit: number;
  minChapters: number;
  maxChapters: number;
  wasTrimmed: boolean;
  budgetExceeded: boolean;
}
