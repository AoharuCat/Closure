/**
 * Browser-safe, zero-Zod constants and types for single-source chapter
 * authorial governance (5 work modes, dual-mode quotas, and flow radar).
 */

import type {
  AuthorPulse,
  DualClimaxInChapterMode,
  FreeformExemptSource,
  PlotSignificance,
  WritingOrientation,
} from './author-taste-constants';

export const CHAPTER_WORK_MODES = [
  'compressed_bridge',
  'craft_backbone',
  'craft_with_seam',
  'indulgent_essay',
  'dual_climax',
] as const;
export type ChapterWorkMode = (typeof CHAPTER_WORK_MODES)[number];

export const CHAPTER_QUOTA_MODES = ['unit_outline', 'rolling_window'] as const;
export type ChapterQuotaMode = (typeof CHAPTER_QUOTA_MODES)[number];

export const AUTHORIAL_QUOTA_CAP_RATIOS: Readonly<Record<WritingOrientation, number>> =
  Object.freeze({
    commercial: 0.15,
    living_human_default: 0.25,
    expressive: 0.45,
  });

export const ROLLING_WINDOW_SIZE_CHAPTERS = 8 as const;
export const ROLLING_WINDOW_DEFAULT_MAX_INDULGENT = 2 as const;
export const ROLLING_WINDOW_EXPRESSIVE_MAX_INDULGENT = 3 as const;
export const ROLLING_WINDOW_DEFAULT_MAX_CONSECUTIVE = 1 as const;
export const ROLLING_WINDOW_EXPRESSIVE_MAX_CONSECUTIVE = 2 as const;
export const COLD_CRAFT_STREAK_WARNING_THRESHOLD = 6 as const;
export const INDULGENT_NEW_BEAT_INTERVAL_CHARS = 200 as const;

export const STANDARD_WORD_BUDGET_RATIO_RANGE = Object.freeze({ min: 1, max: 1 });
export const BRIDGE_WORD_BUDGET_RATIO_RANGE = Object.freeze({ min: 0.4, max: 0.5 });
export const EXPAND_WORD_BUDGET_RATIO_RANGE = Object.freeze({ min: 1.4, max: 1.6 });

export interface WordBudgetRatioRange {
  readonly min: number;
  readonly max: number;
}

export interface UnitAuthorialQuotaStatus {
  mode: ChapterQuotaMode;
  orientation: WritingOrientation;
  capRatio: number;
  windowChapters: number;
  maxIndulgentChapters: number;
  usedIndulgentChapters: number;
  remainingIndulgentChapters: number;
  consecutiveIndulgentChapters: number;
  maxConsecutiveIndulgentChapters: number;
  isQuotaExhausted: boolean;
  openingLockActive: boolean;
  coldCraftStreak: number;
  authorFlowWarning: boolean;
  reasonCodes: string[];
}

export interface ChapterAuthorialGovernance {
  workMode: ChapterWorkMode;
  plotSignificance: PlotSignificance;
  authorPulse: AuthorPulse;
  effectiveOrientation: WritingOrientation;
  openingLockActive: boolean;
  quotaStatus: UnitAuthorialQuotaStatus;
  freeformExemptSource?: FreeformExemptSource;
  dualClimaxInChapterMode?: DualClimaxInChapterMode;
  expandWordBudget: boolean;
  wordBudgetRatioRange: WordBudgetRatioRange;
  compressLocationEnvironment: boolean;
  allowSingleTransitionBeat: boolean;
  exemptDramaQuality: boolean;
  exemptPacing: boolean;
  naAuditSignals: Array<'goalAndObstacleHonor' | 'polarityTurnDelivered'>;
  relaxedAuditDimensions: string[];
  requireNonEfficiencyAnchor: boolean;
  newBeatIntervalChars?: number;
  checkInkAllocationInverted: boolean;
  preserveUnifiedNarrativeVoice: true;
  requirePhysicalBreathSeam: boolean;
  coldCraftStreakWarning: boolean;
  quotaOverriddenByExplicitFlag: boolean;
  downgradedFromIndulgentByQuotaOrLock: boolean;
  reasonCodes: string[];
}
