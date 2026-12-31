import {
  TAVERN_SMART_ADAPT_SCHEMA_VERSION,
  type TavernMatrixCell,
  type TavernPresetAsset,
  type TavernPromptSmartAnnotation,
  type TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import {
  createMatrixAbortError,
  decodeUnifiedDecisionResult,
  extractSafeDecisionErrorCode,
  runUnifiedEntryDecision,
  type TavernDecisionRunner,
} from './decisionBlockBatcher';
import { compileRoleRoutingMatrix, isCancellationAbortError } from './decisionMatrixCompiler';
import { classifyBlockHeuristically, prescreenPromptBlock } from './heuristicClassifier';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
  buildBaseMatrix,
  buildSkippedCells,
  buildStNativeSlotCells,
  computeMatrixCacheKey,
  resolveEffectivePromptEnabledMap,
} from './matrixGuardrails';
import { annotatePresetSmartHeuristically } from './smartPromptHeuristics';

export interface CompileSinglePromptEntryOptions {
  readonly preset: TavernPresetAsset;
  readonly targetPromptId: string;
  readonly writingRulesSha256: string;
  readonly writingRulesSummary?: string;
  readonly closurePromptVersion: string;
  readonly rubricVersion?: string;
  readonly existingMatrix?: TavernRoleRoutingMatrix | null;
  readonly decisionRunner?: TavernDecisionRunner;
  readonly preferHeuristicOnly?: boolean;
  readonly signal?: AbortSignal;
}

export interface CompileSinglePromptEntryOutput {
  readonly baseMatrix: TavernRoleRoutingMatrix;
  readonly annotation: TavernPromptSmartAnnotation;
  readonly usedDecisionModel: boolean;
  readonly errorCode?: string;
}

/**
 * On-demand single-entry Layer 3 evaluation (`targetPromptId`):
 * evaluates ONLY the requested prompt (even when disabled in `prompt_order`), merges its
 * cells + `smartAnnotations[targetPromptId]` into `existingMatrix` (or fresh Layer 1+2 baseline)
 * without wiping any other entry's cells or annotations.
 */
export async function compileSinglePromptEntry(
  options: CompileSinglePromptEntryOptions,
): Promise<CompileSinglePromptEntryOutput> {
  const {
    preset,
    targetPromptId,
    writingRulesSha256,
    writingRulesSummary,
    closurePromptVersion,
    rubricVersion = MATRIX_COMPILER_RUBRIC_VERSION,
    existingMatrix,
    decisionRunner,
    preferHeuristicOnly = false,
    signal,
  } = options;
  if (signal?.aborted) throw createMatrixAbortError();

  const entry = preset.prompts.find((p) => p.identifier === targetPromptId);
  if (!entry) {
    throw new Error(`Prompt "${targetPromptId}" not found in preset "${preset.id}".`);
  }

  const cacheKey = computeMatrixCacheKey({
    presetSha256: preset.sha256,
    writingRulesSha256,
    closurePromptVersion,
    rubricVersion,
  });
  const enabledMap = resolveEffectivePromptEnabledMap(preset);
  const orderEnabled = enabledMap.has(entry.identifier)
    ? Boolean(enabledMap.get(entry.identifier))
    : entry.enabled !== false;

  const baselineAnnotations = annotatePresetSmartHeuristically(preset);
  const stNativeIds = new Set(
    Object.entries(baselineAnnotations)
      .filter(([id, ann]) => ann.source === 'st_native' && id !== targetPromptId)
      .map(([id]) => id),
  );
  const hasReusableBase =
    Boolean(existingMatrix) &&
    existingMatrix!.presetSha256 === preset.sha256 &&
    (existingMatrix!.smartAdaptSchemaVersion ?? 0) >= TAVERN_SMART_ADAPT_SCHEMA_VERSION;

  const rebuiltStNativeCells: TavernMatrixCell[] = [];
  if (hasReusableBase) {
    for (const p of preset.prompts) {
      if (!stNativeIds.has(p.identifier)) continue;
      const ann = baselineAnnotations[p.identifier]!;
      if (ann.functionalCategory === 'st_marker') continue;
      const pEnabled = enabledMap.has(p.identifier)
        ? Boolean(enabledMap.get(p.identifier))
        : p.enabled !== false;
      const pScreen = prescreenPromptBlock(p, pEnabled);
      rebuiltStNativeCells.push(
        ...(ann.functionalCategory === 'st_system_slot'
          ? buildStNativeSlotCells(p, pScreen, pEnabled)
          : buildSkippedCells(p, pScreen)),
      );
    }
  }

  const preservedCells = hasReusableBase
    ? [
        ...existingMatrix!.cells.filter(
          (c) =>
            c.promptId !== targetPromptId &&
            !stNativeIds.has(c.promptId) &&
            c.source !== 'user_override',
        ),
        ...rebuiltStNativeCells,
      ]
    : (
        await compileRoleRoutingMatrix({
          preset,
          writingRulesSha256,
          writingRulesSummary,
          closurePromptVersion,
          rubricVersion,
          preferHeuristicOnly: true,
        })
      ).baseMatrix.cells.filter((c) => c.promptId !== targetPromptId);

  const mergedAnnotations: Record<string, TavernPromptSmartAnnotation> = {
    ...baselineAnnotations,
    ...(hasReusableBase ? existingMatrix!.smartAnnotations : undefined),
  };
  for (const id of stNativeIds) {
    mergedAnnotations[id] = baselineAnnotations[id]!;
  }

  // Evaluate semantics as if active so disabled optional cards still receive full judgment.
  const prescreen = prescreenPromptBlock(entry, true);
  const useDecisionModel = Boolean(decisionRunner) && !preferHeuristicOnly;
  let nextCells: TavernMatrixCell[];
  let nextAnnotation = mergedAnnotations[targetPromptId] ?? baselineAnnotations[targetPromptId]!;
  let usedDecisionModel = false;
  let errorCode: string | undefined;

  if (useDecisionModel && decisionRunner) {
    try {
      const answers = await runUnifiedEntryDecision({
        entry,
        prescreen,
        runner: decisionRunner,
        rubricVersion,
        writingRulesSummary,
        signal,
      });
      const decoded = decodeUnifiedDecisionResult(entry, prescreen, orderEnabled, answers);
      nextCells = decoded.cells;
      nextAnnotation = decoded.annotation;
      usedDecisionModel = true;
    } catch (error) {
      if (isCancellationAbortError(error, signal)) throw createMatrixAbortError();
      errorCode = extractSafeDecisionErrorCode(error);
      nextCells = classifyBlockHeuristically(entry, prescreen);
    }
  } else {
    nextCells = classifyBlockHeuristically(entry, prescreen);
  }

  mergedAnnotations[targetPromptId] = nextAnnotation;
  const allCells = [...preservedCells, ...nextCells];
  const decisionIds = new Set(
    allCells.filter((c) => c.source === 'decision_model').map((c) => c.promptId),
  );
  const decisionEntryCount = decisionIds.size;
  const compilerBackend: 'decision_model' | 'heuristic_fallback' =
    decisionEntryCount > 0 ? 'decision_model' : 'heuristic_fallback';
  const prevAnn = hasReusableBase ? existingMatrix!.smartAnnotations?.[targetPromptId] : undefined;
  const prevFallback = hasReusableBase ? (existingMatrix!.fallbackEntryCount ?? 0) : 0;
  const wasPriorActiveFallback =
    orderEnabled &&
    baselineAnnotations[targetPromptId]?.effectiveness === 'pending_analysis' &&
    prevAnn?.source !== 'decision_model' &&
    prevFallback > 0;
  const fallbackEntryCount = errorCode
    ? orderEnabled && !wasPriorActiveFallback
      ? prevFallback + 1
      : prevFallback
    : usedDecisionModel && wasPriorActiveFallback
      ? prevFallback - 1
      : prevFallback;
  const hasUncompiledActive = preset.prompts.some((p) => {
    const enabled = enabledMap.has(p.identifier)
      ? Boolean(enabledMap.get(p.identifier))
      : p.enabled !== false;
    if (!enabled) return false;
    if (baselineAnnotations[p.identifier]?.effectiveness !== 'pending_analysis') return false;
    return mergedAnnotations[p.identifier]?.source !== 'decision_model';
  });
  const compileStatus: 'decision_full' | 'decision_partial' | 'heuristic_only' =
    compilerBackend === 'heuristic_fallback'
      ? 'heuristic_only'
      : fallbackEntryCount > 0 || hasUncompiledActive
        ? 'decision_partial'
        : 'decision_full';

  const baseMatrix = buildBaseMatrix({
    cacheKey,
    preset,
    writingRulesSha256,
    closurePromptVersion,
    rubricVersion,
    compilerBackend,
    decisionBackendName:
      compilerBackend === 'decision_model'
        ? (decisionRunner?.backend ?? existingMatrix?.decisionBackendName)
        : undefined,
    rawCells: allCells,
    monolithPromptIds: [
      ...(hasReusableBase ? existingMatrix!.monolithPromptIds : []),
      ...(nextCells.some((c) => c.category === 'mixed_monolith') ? [targetPromptId] : []),
    ],
    smartAnnotations: mergedAnnotations,
    smartAdaptSchemaVersion: TAVERN_SMART_ADAPT_SCHEMA_VERSION,
    decisionEntryCount,
    fallbackEntryCount,
    compileStatus,
    ...(errorCode ? { lastCompileErrorCode: errorCode } : {}),
  });

  return {
    baseMatrix,
    annotation: nextAnnotation,
    usedDecisionModel,
    ...(errorCode ? { errorCode } : {}),
  };
}
