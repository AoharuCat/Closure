import type { DramaticBudget } from './screenwritingBlueprint';
import {
  type AuthorPulse,
  type DualClimaxDefaultStrategy,
  type DualClimaxInChapterMode,
  type EmotionPointAuthorialExtension,
  type FreeformExemptSource,
  type PlotSignificance,
  type WritingOrientation,
} from './author-taste-constants';
import { resolveEffectiveWritingOrientation } from './author-taste';
import {
  AUTHORIAL_QUOTA_CAP_RATIOS,
  BRIDGE_WORD_BUDGET_RATIO_RANGE,
  COLD_CRAFT_STREAK_WARNING_THRESHOLD,
  EXPAND_WORD_BUDGET_RATIO_RANGE,
  INDULGENT_NEW_BEAT_INTERVAL_CHARS,
  ROLLING_WINDOW_DEFAULT_MAX_CONSECUTIVE,
  ROLLING_WINDOW_DEFAULT_MAX_INDULGENT,
  ROLLING_WINDOW_EXPRESSIVE_MAX_CONSECUTIVE,
  ROLLING_WINDOW_EXPRESSIVE_MAX_INDULGENT,
  ROLLING_WINDOW_SIZE_CHAPTERS,
  STANDARD_WORD_BUDGET_RATIO_RANGE,
  type ChapterAuthorialGovernance,
  type ChapterWorkMode,
  type UnitAuthorialQuotaStatus,
} from './authorial-governance-constants';

export * from './authorial-governance-constants';

const DRAMATIC_TO_SIGNIFICANCE: Readonly<Record<DramaticBudget, PlotSignificance>> = Object.freeze({
  functional_summary: 'transition',
  standard: 'backbone',
  heavy_dramatize: 'turning_point',
});

const SIGNIFICANCE_TO_DRAMATIC: Readonly<Record<PlotSignificance, DramaticBudget>> = Object.freeze({
  transition: 'functional_summary',
  backbone: 'standard',
  turning_point: 'heavy_dramatize',
});

/** 1:1 projection from `episode.dramaticBudget` to structural `PlotSignificance`. */
export function mapDramaticBudgetToPlotSignificance(budget?: DramaticBudget): PlotSignificance {
  if (!budget) return 'backbone';
  return DRAMATIC_TO_SIGNIFICANCE[budget] ?? 'backbone';
}

/** Inverse 1:1 projection from `PlotSignificance` back to `DramaticBudget`. */
export function mapPlotSignificanceToDramaticBudget(
  significance: PlotSignificance,
): DramaticBudget {
  return SIGNIFICANCE_TO_DRAMATIC[significance];
}

export function isGoldenOpeningChapter(input: {
  globalChapterOrder?: number;
  volumeChapterOrder?: number;
}): boolean {
  const isBookOpening =
    typeof input.globalChapterOrder === 'number' &&
    Number.isFinite(input.globalChapterOrder) &&
    input.globalChapterOrder >= 1 &&
    input.globalChapterOrder <= 3;
  const isVolumeOpening =
    typeof input.volumeChapterOrder === 'number' &&
    Number.isFinite(input.volumeChapterOrder) &&
    input.volumeChapterOrder === 1;
  return isBookOpening || isVolumeOpening;
}

export interface EvaluateUnitAuthorialQuotaInput {
  orientation: WritingOrientation;
  /** Positive integer when evaluating inside an outlined StoryUnit; omit for rolling window. */
  unitTotalChapters?: number;
  /** Already-used pure indulgent / obsessed chapters inside the current outlined unit. */
  unitUsedIndulgentChapters?: number;
  /** Recent completed chapter work modes ordered oldest -> newest (for rolling window). */
  recentWorkModes?: readonly ChapterWorkMode[];
  /** Recent author pulses ordered oldest -> newest (for cold-craft streak radar). */
  recentAuthorPulses?: readonly AuthorPulse[];
  /** Pulse of the chapter currently being evaluated (defaults to `'craft'`). */
  currentAuthorPulse?: AuthorPulse;
  globalChapterOrder?: number;
  volumeChapterOrder?: number;
}

function countTrailingConsecutive<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  let count = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (!predicate(items[i]!)) break;
    count += 1;
  }
  return count;
}

/** Dual-mode pre-write quota evaluator (outlined unit cap vs 8-chapter rolling window) + flow radar. */
export function evaluateUnitAuthorialQuota(
  input: EvaluateUnitAuthorialQuotaInput,
): UnitAuthorialQuotaStatus {
  const orientation = input.orientation;
  const capRatio = AUTHORIAL_QUOTA_CAP_RATIOS[orientation];
  const openingLockActive = isGoldenOpeningChapter({
    globalChapterOrder: input.globalChapterOrder,
    volumeChapterOrder: input.volumeChapterOrder,
  });
  const reasonCodes: string[] = [];
  if (openingLockActive) {
    reasonCodes.push('golden_opening_lock_active');
  }

  const recentModes = input.recentWorkModes ?? [];
  const recentPulses = input.recentAuthorPulses ?? [];
  const currentPulse = input.currentAuthorPulse ?? 'craft';
  const combinedPulses: readonly AuthorPulse[] =
    recentPulses.length > 0 || input.currentAuthorPulse !== undefined
      ? [...recentPulses, currentPulse]
      : [];

  const coldCraftStreak =
    combinedPulses.length > 0
      ? countTrailingConsecutive(combinedPulses, (p) => p === 'craft')
      : countTrailingConsecutive(
          [...recentModes, ...(currentPulse === 'craft' ? (['craft_backbone'] as const) : [])],
          (m) => m === 'craft_backbone',
        );

  const authorFlowWarning =
    orientation === 'living_human_default' &&
    coldCraftStreak >= COLD_CRAFT_STREAK_WARNING_THRESHOLD;
  if (authorFlowWarning) {
    reasonCodes.push('author_flow_cold_streak_warning');
  }

  const consecutiveIndulgentChapters = countTrailingConsecutive(
    recentModes,
    (m) => m === 'indulgent_essay',
  );

  const hasUnitOutline =
    typeof input.unitTotalChapters === 'number' &&
    Number.isFinite(input.unitTotalChapters) &&
    input.unitTotalChapters > 0;

  if (hasUnitOutline) {
    const unitChapters = Math.floor(input.unitTotalChapters!);
    // Floor guard: even a 3-chapter small unit keeps 1 non-opening slot instead of locking to 0.
    const maxIndulgentChapters = Math.max(1, Math.floor(unitChapters * capRatio));
    const usedIndulgentChapters = Math.max(
      0,
      Math.floor(
        input.unitUsedIndulgentChapters ??
          recentModes.slice(-unitChapters).filter((m) => m === 'indulgent_essay').length,
      ),
    );
    const remainingIndulgentChapters = Math.max(0, maxIndulgentChapters - usedIndulgentChapters);
    const isQuotaExhausted = usedIndulgentChapters >= maxIndulgentChapters;
    if (isQuotaExhausted) {
      reasonCodes.push('unit_quota_exhausted');
    }
    return {
      mode: 'unit_outline',
      orientation,
      capRatio,
      windowChapters: unitChapters,
      maxIndulgentChapters,
      usedIndulgentChapters,
      remainingIndulgentChapters,
      consecutiveIndulgentChapters,
      maxConsecutiveIndulgentChapters:
        orientation === 'expressive'
          ? ROLLING_WINDOW_EXPRESSIVE_MAX_CONSECUTIVE
          : ROLLING_WINDOW_DEFAULT_MAX_CONSECUTIVE,
      isQuotaExhausted,
      openingLockActive,
      coldCraftStreak,
      authorFlowWarning,
      reasonCodes,
    };
  }

  const windowSlice = recentModes.slice(-ROLLING_WINDOW_SIZE_CHAPTERS);
  const maxIndulgentChapters =
    orientation === 'expressive'
      ? ROLLING_WINDOW_EXPRESSIVE_MAX_INDULGENT
      : ROLLING_WINDOW_DEFAULT_MAX_INDULGENT;
  const maxConsecutiveIndulgentChapters =
    orientation === 'expressive'
      ? ROLLING_WINDOW_EXPRESSIVE_MAX_CONSECUTIVE
      : ROLLING_WINDOW_DEFAULT_MAX_CONSECUTIVE;
  const usedIndulgentChapters = windowSlice.filter((m) => m === 'indulgent_essay').length;
  const remainingIndulgentChapters = Math.max(0, maxIndulgentChapters - usedIndulgentChapters);
  const exceedsConsecutive = consecutiveIndulgentChapters >= maxConsecutiveIndulgentChapters;
  const isQuotaExhausted = usedIndulgentChapters >= maxIndulgentChapters || exceedsConsecutive;

  if (usedIndulgentChapters >= maxIndulgentChapters) {
    reasonCodes.push('rolling_window_quota_exhausted');
  }
  if (exceedsConsecutive) {
    reasonCodes.push('rolling_window_consecutive_limit');
  }

  return {
    mode: 'rolling_window',
    orientation,
    capRatio,
    windowChapters: ROLLING_WINDOW_SIZE_CHAPTERS,
    maxIndulgentChapters,
    usedIndulgentChapters,
    remainingIndulgentChapters,
    consecutiveIndulgentChapters,
    maxConsecutiveIndulgentChapters,
    isQuotaExhausted,
    openingLockActive,
    coldCraftStreak,
    authorFlowWarning,
    reasonCodes,
  };
}

export interface ResolveChapterAuthorialGovernanceInput {
  dramaticBudget?: DramaticBudget;
  emotionPoint?: EmotionPointAuthorialExtension | null;
  authorTasteProfile?: {
    writingOrientation?: WritingOrientation | null;
    dualClimaxDefaultStrategy?: DualClimaxDefaultStrategy | null;
  } | null;
  structureStrictness?: 'commercial_tight' | 'balanced_organic' | 'literary_freeform' | null;
  openingMode?: 'newbie_contract' | 'commercial_general' | 'literary_freeform' | null;
  globalChapterOrder?: number;
  volumeChapterOrder?: number;
  unitTotalChapters?: number;
  unitUsedIndulgentChapters?: number;
  recentWorkModes?: readonly ChapterWorkMode[];
  recentAuthorPulses?: readonly AuthorPulse[];
  freeformOverride?: boolean;
}

function resolveSingleChapterDualMode(
  explicitMode: DualClimaxInChapterMode | undefined,
  defaultStrategy: DualClimaxDefaultStrategy | null | undefined,
  reasonCodes: string[],
): DualClimaxInChapterMode {
  if (explicitMode) return explicitMode;
  if (defaultStrategy === 'intertwined') return 'intertwined';
  // `two_chapter_relay` is an outline-level atomic split operation, never a single-chapter mode.
  if (defaultStrategy === 'two_chapter_relay') {
    reasonCodes.push('relay_strategy_handled_at_outline_layer');
  }
  return 'split_beats';
}

/** Single-source pure resolver projecting plot significance × author pulse into the 5 work modes. */
export function resolveChapterAuthorialGovernance(
  input: ResolveChapterAuthorialGovernanceInput,
): ChapterAuthorialGovernance {
  const effectiveOrientation = resolveEffectiveWritingOrientation({
    authorTasteProfile: input.authorTasteProfile,
    structureStrictness: input.structureStrictness,
    openingMode: input.openingMode,
  });
  const plotSignificance =
    input.emotionPoint?.plotSignificance ??
    mapDramaticBudgetToPlotSignificance(input.dramaticBudget);
  const authorPulse: AuthorPulse = input.emotionPoint?.authorPulse ?? 'craft';
  const expandWordBudget = input.emotionPoint?.expandWordBudget === true;
  const hasExplicitOverride = input.freeformOverride === true;

  const quotaStatus = evaluateUnitAuthorialQuota({
    orientation: effectiveOrientation,
    unitTotalChapters: input.unitTotalChapters,
    unitUsedIndulgentChapters: input.unitUsedIndulgentChapters,
    recentWorkModes: input.recentWorkModes,
    recentAuthorPulses: input.recentAuthorPulses,
    currentAuthorPulse: authorPulse,
    globalChapterOrder: input.globalChapterOrder,
    volumeChapterOrder: input.volumeChapterOrder,
  });

  const reasonCodes = [...quotaStatus.reasonCodes];
  let workMode: ChapterWorkMode = 'craft_backbone';
  let dualClimaxInChapterMode: DualClimaxInChapterMode | undefined;
  let freeformExemptSource: FreeformExemptSource | undefined;
  let compressLocationEnvironment = false;
  let allowSingleTransitionBeat = false;
  let exemptDramaQuality = false;
  let exemptPacing = false;
  const naAuditSignals: Array<'goalAndObstacleHonor' | 'polarityTurnDelivered'> = [];
  const relaxedAuditDimensions: string[] = [];
  let requireNonEfficiencyAnchor = false;
  let newBeatIntervalChars: number | undefined;
  let checkInkAllocationInverted = false;
  let requirePhysicalBreathSeam = false;
  let quotaOverriddenByExplicitFlag = false;
  let downgradedFromIndulgentByQuotaOrLock = false;

  if (plotSignificance === 'transition' && authorPulse === 'skip') {
    workMode = 'compressed_bridge';
    compressLocationEnvironment = true;
    allowSingleTransitionBeat = true;
    exemptDramaQuality = true;
    exemptPacing = true;
    naAuditSignals.push('goalAndObstacleHonor', 'polarityTurnDelivered');
    relaxedAuditDimensions.push('drama-quality', 'pacing');
    reasonCodes.push('transition_skip_compressed_bridge');
  } else if (
    plotSignificance === 'transition' &&
    (authorPulse === 'fond' || authorPulse === 'obsessed')
  ) {
    const blockedByLockOrQuota = quotaStatus.openingLockActive || quotaStatus.isQuotaExhausted;
    if (blockedByLockOrQuota && !hasExplicitOverride) {
      workMode = 'craft_backbone';
      downgradedFromIndulgentByQuotaOrLock = true;
      reasonCodes.push(
        quotaStatus.openingLockActive
          ? 'indulgent_blocked_by_opening_lock'
          : 'indulgent_blocked_by_quota',
      );
    } else {
      workMode = 'indulgent_essay';
      if (blockedByLockOrQuota && hasExplicitOverride) {
        quotaOverriddenByExplicitFlag = true;
        reasonCodes.push('indulgent_quota_overridden_by_freeform');
      }
      freeformExemptSource =
        authorPulse === 'obsessed'
          ? 'author_taste'
          : hasExplicitOverride
            ? 'freeform_override'
            : undefined;
      exemptDramaQuality = true;
      exemptPacing = true;
      requireNonEfficiencyAnchor = true;
      newBeatIntervalChars = INDULGENT_NEW_BEAT_INTERVAL_CHARS;
      relaxedAuditDimensions.push(
        'redundancy',
        'pacing',
        'static_exposition_stall',
        'polarity_turn',
      );
      reasonCodes.push('transition_indulgent_essay');
    }
  } else if (plotSignificance === 'backbone' && authorPulse === 'fond') {
    workMode = 'craft_with_seam';
    requirePhysicalBreathSeam = true;
    requireNonEfficiencyAnchor = true;
    newBeatIntervalChars = INDULGENT_NEW_BEAT_INTERVAL_CHARS;
    relaxedAuditDimensions.push('seam_indulgence');
    reasonCodes.push('backbone_fond_craft_with_seam');
  } else if (plotSignificance === 'backbone' && authorPulse === 'obsessed') {
    workMode = 'craft_with_seam';
    freeformExemptSource = 'author_taste';
    requirePhysicalBreathSeam = true;
    requireNonEfficiencyAnchor = true;
    newBeatIntervalChars = INDULGENT_NEW_BEAT_INTERVAL_CHARS;
    checkInkAllocationInverted = true;
    relaxedAuditDimensions.push('seam_indulgence');
    reasonCodes.push('backbone_obsessed_seam_with_obsession_protection');
  } else if (
    plotSignificance === 'turning_point' &&
    (authorPulse === 'obsessed' || authorPulse === 'fond')
  ) {
    workMode = 'dual_climax';
    dualClimaxInChapterMode = resolveSingleChapterDualMode(
      input.emotionPoint?.dualClimaxInChapterMode,
      input.authorTasteProfile?.dualClimaxDefaultStrategy,
      reasonCodes,
    );
    if (authorPulse === 'obsessed') {
      freeformExemptSource = 'author_taste';
    }
    checkInkAllocationInverted = true;
    requirePhysicalBreathSeam = dualClimaxInChapterMode === 'split_beats';
    if (dualClimaxInChapterMode === 'intertwined') {
      relaxedAuditDimensions.push('efficiency', 'word_budget');
    } else {
      relaxedAuditDimensions.push('climax_beat_indulgence');
    }
    reasonCodes.push(`turning_point_dual_climax_${dualClimaxInChapterMode}`);
  } else {
    workMode = 'craft_backbone';
    if (authorPulse === 'skip') {
      reasonCodes.push(
        plotSignificance === 'turning_point'
          ? 'turning_point_skip_coerced_to_craft'
          : 'backbone_skip_coerced_to_craft',
      );
    } else {
      reasonCodes.push('craft_backbone_full_drama_theory');
    }
  }

  const wordBudgetRatioRange =
    workMode === 'compressed_bridge'
      ? BRIDGE_WORD_BUDGET_RATIO_RANGE
      : expandWordBudget
        ? EXPAND_WORD_BUDGET_RATIO_RANGE
        : STANDARD_WORD_BUDGET_RATIO_RANGE;

  return {
    workMode,
    plotSignificance,
    authorPulse,
    effectiveOrientation,
    openingLockActive: quotaStatus.openingLockActive,
    quotaStatus,
    ...(freeformExemptSource ? { freeformExemptSource } : {}),
    ...(dualClimaxInChapterMode ? { dualClimaxInChapterMode } : {}),
    expandWordBudget,
    wordBudgetRatioRange,
    compressLocationEnvironment,
    allowSingleTransitionBeat,
    exemptDramaQuality,
    exemptPacing,
    naAuditSignals,
    relaxedAuditDimensions,
    requireNonEfficiencyAnchor,
    ...(newBeatIntervalChars !== undefined ? { newBeatIntervalChars } : {}),
    checkInkAllocationInverted,
    preserveUnifiedNarrativeVoice: true,
    requirePhysicalBreathSeam,
    coldCraftStreakWarning: quotaStatus.authorFlowWarning,
    quotaOverriddenByExplicitFlag,
    downgradedFromIndulgentByQuotaOrLock,
    reasonCodes,
  };
}
