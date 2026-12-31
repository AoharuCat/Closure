import {
  MACRO_NO_OUTLINE_MILESTONE_EVERY_CHAPTERS,
  MACRO_NO_OUTLINE_UNIT_CHAPTERS,
  MACRO_NO_OUTLINE_VOLUME_CHAPTERS,
  MACRO_VOLUME_MILESTONE_EVERY_VOLUMES,
  type MacroReviewHandoffPacket,
  type MacroReviewReport,
  type MacroReviewScopeLevel,
} from '@closure/shared-contracts';
import type { MacroReviewRecord } from '@closure/storage-engine';
import type { MacroChapterInput } from './evidencePacker';
import { buildLayer2ChunkPlan, resolveJudgePayloadBudget } from './proseReaderJudge';

export interface DetectMacroBoundaryInput {
  readonly hasOutline: boolean;
  readonly chapterOrder: number;
  readonly isUnitEnd?: boolean;
  readonly isVolumeEnd?: boolean;
  readonly unitId?: string;
  readonly volumeId?: string;
  readonly volumeIndex?: number;
  readonly arcClosedUnitId?: string;
  readonly manualScope?: 'unit' | 'volume' | 'milestone';
}
export interface MacroBoundaryDecision {
  readonly shouldTrigger: boolean;
  readonly scopeLevel?: MacroReviewScopeLevel;
  readonly targetId?: string;
  readonly milestoneIncluded: boolean;
  readonly absorbedUnitId?: string;
  readonly triggerSource?:
    | 'outline_volume_end'
    | 'outline_unit_end'
    | 'arc_emergence_close'
    | 'no_outline_volume_interval'
    | 'no_outline_unit_interval'
    | 'manual';
}
export interface MacroLayer2CostEstimate {
  readonly estimatedChunks: number;
  readonly estimatedInputTokens: number;
  readonly estimatedOutputTokens: number;
  readonly estimatedTotalTokens: number;
  readonly estimatedUsdLow: number;
  readonly estimatedUsdHigh: number;
  readonly acpMode: boolean;
}

export class MacroReviewPolicyError extends Error {
  readonly code:
    | 'sandbox_zero_billing'
    | 'readonly_l2_denied'
    | 'discussion_l2_denied'
    | 'concurrent_job_active'
    | 'explicit_trigger_or_budget_required'
    | 'token_budget_exceeded';
  constructor(code: MacroReviewPolicyError['code'], message: string) {
    super(message);
    this.name = 'MacroReviewPolicyError';
    this.code = code;
  }
}

/** Boundary-absorbing trigger detector: volume L3 absorbs trailing unit L2; even volumes enable milestone. */
export function detectMacroReviewBoundary(input: DetectMacroBoundaryInput): MacroBoundaryDecision {
  if (input.manualScope) {
    const isVol = input.manualScope === 'volume' || input.manualScope === 'milestone';
    return {
      shouldTrigger: true,
      scopeLevel: isVol ? 'volume' : 'unit',
      targetId:
        (isVol ? input.volumeId : input.unitId) ?? `${input.manualScope}:${input.chapterOrder}`,
      milestoneIncluded: input.manualScope === 'milestone',
      triggerSource: 'manual',
    };
  }
  if (input.hasOutline) {
    if (input.isVolumeEnd) {
      const volIdx = Math.max(1, input.volumeIndex ?? 1);
      return {
        shouldTrigger: true,
        scopeLevel: 'volume',
        targetId: input.volumeId ?? `volume_${volIdx}`,
        milestoneIncluded: volIdx % MACRO_VOLUME_MILESTONE_EVERY_VOLUMES === 0,
        ...(input.isUnitEnd || input.unitId
          ? { absorbedUnitId: input.unitId ?? 'trailing_unit' }
          : {}),
        triggerSource: 'outline_volume_end',
      };
    }
    if (input.isUnitEnd)
      return {
        shouldTrigger: true,
        scopeLevel: 'unit',
        targetId: input.unitId ?? `unit_at_${input.chapterOrder}`,
        milestoneIncluded: false,
        triggerSource: 'outline_unit_end',
      };
    if (input.arcClosedUnitId)
      return {
        shouldTrigger: true,
        scopeLevel: 'unit',
        targetId: input.arcClosedUnitId,
        milestoneIncluded: false,
        triggerSource: 'arc_emergence_close',
      };
    return { shouldTrigger: false, milestoneIncluded: false };
  }
  const ord = Math.floor(input.chapterOrder);
  if (ord <= 0) return { shouldTrigger: false, milestoneIncluded: false };
  if (ord % MACRO_NO_OUTLINE_VOLUME_CHAPTERS === 0) {
    const start = Math.max(1, ord - MACRO_NO_OUTLINE_VOLUME_CHAPTERS + 1);
    const unitStart = Math.max(1, ord - MACRO_NO_OUTLINE_UNIT_CHAPTERS + 1);
    return {
      shouldTrigger: true,
      scopeLevel: 'volume',
      targetId: `window:${start}-${ord}`,
      milestoneIncluded: ord % MACRO_NO_OUTLINE_MILESTONE_EVERY_CHAPTERS === 0,
      absorbedUnitId: `window:${unitStart}-${ord}`,
      triggerSource: 'no_outline_volume_interval',
    };
  }
  if (ord % MACRO_NO_OUTLINE_UNIT_CHAPTERS === 0) {
    return {
      shouldTrigger: true,
      scopeLevel: 'unit',
      targetId: `window:${Math.max(1, ord - MACRO_NO_OUTLINE_UNIT_CHAPTERS + 1)}-${ord}`,
      milestoneIncluded: false,
      triggerSource: 'no_outline_unit_interval',
    };
  }
  return { shouldTrigger: false, milestoneIncluded: false };
}

/** Deterministic 0-LLM cost & token pre-estimator for the Layer 2 confirmation card. */
export function estimateLayer2Cost(input: {
  readonly scopeLevel: MacroReviewScopeLevel;
  readonly milestoneIncluded: boolean;
  readonly visibleChapters: readonly MacroChapterInput[];
  readonly allVisibleBookChapters?: readonly MacroChapterInput[];
  readonly acpEnabled?: boolean;
  readonly modelId?: string;
  readonly contextWindowTokens?: number;
}): MacroLayer2CostEstimate {
  const budget = resolveJudgePayloadBudget({
    acpEnabled: input.acpEnabled,
    modelId: input.modelId,
    contextWindowTokens: input.contextWindowTokens,
  });
  const plan = buildLayer2ChunkPlan({
    scopeLevel: input.scopeLevel,
    milestoneIncluded: input.milestoneIncluded,
    visibleChapters: input.visibleChapters,
    allVisibleBookChapters: input.allVisibleBookChapters,
    maxCharsPerChunk: budget.maxChars,
  });
  let estimatedInputTokens = 0;
  for (const ch of plan) {
    const chars = ch.chapters.reduce((s, c) => s + c.text.length, 0);
    estimatedInputTokens +=
      Math.min(Math.ceil(budget.maxChars * 0.75), Math.ceil(chars * 0.75)) + 900;
  }
  const estimatedOutputTokens = Math.max(1, plan.length) * 1400;
  return {
    estimatedChunks: plan.length,
    estimatedInputTokens,
    estimatedOutputTokens,
    estimatedTotalTokens: estimatedInputTokens + estimatedOutputTokens,
    estimatedUsdLow: Number(
      ((estimatedInputTokens * 0.0005 + estimatedOutputTokens * 0.0015) / 1000).toFixed(4),
    ),
    estimatedUsdHigh: Number(
      ((estimatedInputTokens * 0.003 + estimatedOutputTokens * 0.012) / 1000).toFixed(4),
    ),
    acpMode: budget.acpMode,
  };
}

export function hydrateReportFromRecord(rec: MacroReviewRecord): MacroReviewReport {
  const safeParse = <T>(raw: string | null, fallback: T): T => {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  };
  return {
    reviewId: rec.reviewId,
    projectId: rec.projectId,
    scopeLevel: rec.scopeLevel,
    targetId: rec.targetId,
    milestoneIncluded: rec.milestoneIncluded,
    startChapterOrder: rec.startChapterOrder,
    endChapterOrder: rec.endChapterOrder,
    chapterSetSha256: rec.chapterSetSha256,
    ratingScope: rec.ratingScope,
    status: rec.status,
    stale: rec.stale,
    ...(rec.staleReason ? { staleReason: rec.staleReason } : {}),
    layer1: safeParse(rec.layer1Json, {
      chapterCount: 0,
      craftRatio: 0,
      indulgentRatio: 0,
      coldCraftStreak: 0,
      findings: [],
      metrics: {},
    }),
    ...(rec.layer2Json ? { layer2: safeParse(rec.layer2Json, undefined) } : {}),
    conflicts: safeParse(rec.conflictItemsJson, []),
    handoff: {
      autoFacts: safeParse(rec.handoffReadonlyFactsJson, []),
      proposedMandates: safeParse(rec.handoffPendingMandatesJson, []),
    },
    createdAtMs: rec.createdAtMs,
    updatedAtMs: rec.updatedAtMs,
  };
}

export function attachVolumeRetrospectiveHandoff(
  scopeLevel: MacroReviewScopeLevel,
  targetId: string,
  volumeIndex: number | undefined,
  rawHandoff: MacroReviewHandoffPacket,
  markdown: string,
): MacroReviewHandoffPacket {
  if (scopeLevel !== 'volume' || !markdown.trim()) return rawHandoff;
  return {
    ...rawHandoff,
    autoFacts: [
      {
        id: 'volume_retrospective_handoff',
        code: 'volume_retrospective_handoff',
        chapterIds: [],
        params: { volumeId: targetId, volumeIndex: volumeIndex ?? 1 },
        summary: markdown,
      },
      ...rawHandoff.autoFacts.filter((f) => f.code !== 'volume_retrospective_handoff'),
    ],
  };
}
