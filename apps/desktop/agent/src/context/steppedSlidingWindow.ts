export const STEPPED_WINDOW_DEFAULT_K = 4;
export const STEPPED_WINDOW_DEFAULT_HYSTERESIS_RATIO = 0.85;

export interface SteppedFoldCandidate {
  /** Zero-based index of the item/message in the ordered conversation history. */
  readonly index: number;
  /** Positive token count reclaimed if this candidate is folded. */
  readonly reducibleTokens: number;
}

export interface SteppedFoldPrefixInput {
  readonly totalItems: number;
  readonly currentTokens: number;
  readonly maxTokens: number;
  readonly candidates: readonly SteppedFoldCandidate[];
  /** Step quantization size K (default: 4). */
  readonly stepSize?: number;
  /** Hysteresis target ratio of maxTokens once overflow triggers (default: 0.85). */
  readonly hysteresisRatio?: number;
  /** Optional number of newest items at the tail never eligible for folding (default: 0). */
  readonly preserveTailItems?: number;
}

export interface SteppedFoldPrefixPlan {
  readonly triggered: boolean;
  readonly targetTokens: number;
  readonly foldEndExclusive: number;
  readonly selectedIndices: readonly number[];
  readonly projectedTokens: number;
}

function normalizeStepSize(stepSize?: number): number {
  if (typeof stepSize !== 'number' || !Number.isFinite(stepSize)) {
    return STEPPED_WINDOW_DEFAULT_K;
  }
  return Math.max(1, Math.floor(stepSize));
}

/**
 * Computes a stepped (quantized) cutoff index so pruning jumps in increments of `K` items
 * instead of drifting by 1 item every turn (which would invalidate upstream KV-Cache every turn).
 */
export function computeSteppedCutoff(
  totalCount: number,
  preserveRecent: number,
  stepSize: number = STEPPED_WINDOW_DEFAULT_K,
): number {
  const safeTotal = Number.isFinite(totalCount) ? Math.max(0, Math.floor(totalCount)) : 0;
  const safePreserve = Number.isFinite(preserveRecent)
    ? Math.max(0, Math.floor(preserveRecent))
    : 0;
  const rawCutoff = Math.max(0, safeTotal - safePreserve);
  if (rawCutoff === 0) return 0;
  const k = normalizeStepSize(stepSize);
  return Math.floor(rawCutoff / k) * k;
}

/**
 * Computes the hysteresis post-fold target budget (default 85% of `maxTokens`), leaving 15%
 * headroom so subsequent turns stay below `maxTokens` without mutating the cached history prefix.
 */
export function computeHysteresisTargetTokens(
  maxTokens: number,
  ratio: number = STEPPED_WINDOW_DEFAULT_HYSTERESIS_RATIO,
): number {
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) return 0;
  const clampedRatio =
    typeof ratio === 'number' && Number.isFinite(ratio)
      ? Math.min(1, Math.max(0.1, ratio))
      : STEPPED_WINDOW_DEFAULT_HYSTERESIS_RATIO;
  return Math.max(1, Math.floor(maxTokens * clampedRatio));
}

/**
 * Selects an oldest-first, step-quantized prefix of foldable candidates once `currentTokens`
 * exceeds `maxTokens`.
 *
 * - Below or at `maxTokens`: no-op (`triggered: false`) so short/in-budget prefixes never shift.
 * - Above `maxTokens`: folds oldest eligible candidates until `projectedTokens <= targetTokens`,
 *   then snaps the fold boundary upward to the next multiple of `stepSize` (within eligible range)
 *   so the next `K - 1` turns can reuse the exact same byte-identical history prefix in KV-Cache.
 */
export function selectSteppedFoldPrefix(input: SteppedFoldPrefixInput): SteppedFoldPrefixPlan {
  const safeTotalItems = Number.isFinite(input.totalItems)
    ? Math.max(0, Math.floor(input.totalItems))
    : 0;
  const safeMaxTokens = Number.isFinite(input.maxTokens) ? Math.max(0, input.maxTokens) : 0;
  const targetTokens = computeHysteresisTargetTokens(safeMaxTokens, input.hysteresisRatio);

  if (input.currentTokens <= safeMaxTokens) {
    return {
      triggered: false,
      targetTokens,
      foldEndExclusive: 0,
      selectedIndices: [],
      projectedTokens: input.currentTokens,
    };
  }

  const stepSize = normalizeStepSize(input.stepSize);
  const preserveTail =
    typeof input.preserveTailItems === 'number' && Number.isFinite(input.preserveTailItems)
      ? Math.max(0, Math.floor(input.preserveTailItems))
      : 0;
  const eligibleLimit = Math.max(0, safeTotalItems - preserveTail);

  const eligible = input.candidates
    .filter(
      (c) =>
        Number.isInteger(c.index) &&
        c.index >= 0 &&
        c.index < eligibleLimit &&
        Number.isFinite(c.reducibleTokens) &&
        c.reducibleTokens > 0,
    )
    .sort((a, b) => a.index - b.index);

  if (eligible.length === 0) {
    return {
      triggered: true,
      targetTokens,
      foldEndExclusive: 0,
      selectedIndices: [],
      projectedTokens: input.currentTokens,
    };
  }

  let projected = input.currentTokens;
  let reachIndex = -1;
  for (const cand of eligible) {
    projected -= cand.reducibleTokens;
    reachIndex = cand.index;
    if (projected <= targetTokens) break;
  }

  const foldEndExclusive =
    projected <= targetTokens && reachIndex >= 0
      ? Math.min(eligibleLimit, Math.ceil((reachIndex + 1) / stepSize) * stepSize)
      : eligibleLimit;

  const selectedIndices: number[] = [];
  let finalProjected = input.currentTokens;
  for (const cand of eligible) {
    if (cand.index >= foldEndExclusive) break;
    selectedIndices.push(cand.index);
    finalProjected -= cand.reducibleTokens;
  }

  return {
    triggered: true,
    targetTokens,
    foldEndExclusive,
    selectedIndices,
    projectedTokens: finalProjected,
  };
}
