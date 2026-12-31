import {
  TAVERN_ROLE_ARCHETYPES,
  TAVERN_SMART_ADAPT_SCHEMA_VERSION,
  type TavernCompatPushEvent,
  type TavernMatrixCell,
  type TavernMatrixUserOverride,
  type TavernPresetAsset,
  type TavernPresetPromptEntry,
  type TavernPromptSmartAnnotation,
  type TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import {
  buildBlockDecisionRequest,
  countMatrixCompileWorkItems,
  createMatrixAbortError,
  decodeUnifiedDecisionResult,
  extractSafeDecisionErrorCode,
  resolveDecisionRunnerConcurrency,
  runUnifiedEntryDecision,
  type TavernDecisionRunner,
} from './decisionBlockBatcher';
import {
  classifyBlockHeuristically,
  prescreenPromptBlock,
  type Stage0PrescreenResult,
} from './heuristicClassifier';
import {
  ALL_REPLACEABLE_NEGOTIABLE_SLOTS,
  MATRIX_COMPILER_ADAPTER_VERSION,
  MATRIX_COMPILER_RUBRIC_VERSION,
  SCENE_CONDITION_TAGS,
  type MatrixCacheKeyInput,
  type SceneConditionTag,
  applyMatrixUserOverrides,
  arbitrateMatrixCell,
  buildBaseMatrix,
  buildSkippedCells,
  buildStNativeSlotCells,
  computeMatrixCacheKey,
  resolveEffectivePromptEnabledMap,
} from './matrixGuardrails';
import { annotatePresetSmartHeuristically } from './smartPromptHeuristics';

export {
  ALL_REPLACEABLE_NEGOTIABLE_SLOTS,
  MATRIX_COMPILER_ADAPTER_VERSION,
  MATRIX_COMPILER_RUBRIC_VERSION,
  SCENE_CONDITION_TAGS,
  applyMatrixUserOverrides,
  arbitrateMatrixCell,
  buildBlockDecisionRequest,
  computeMatrixCacheKey,
  countMatrixCompileWorkItems,
  extractSafeDecisionErrorCode,
  resolveDecisionRunnerConcurrency,
  resolveEffectivePromptEnabledMap,
  type MatrixCacheKeyInput,
  type SceneConditionTag,
  type TavernDecisionRunner,
};

const MAX_WARN_LOG_SAMPLES = 3;

export type MatrixCompileProgressEvent = Extract<
  TavernCompatPushEvent,
  { type: 'matrix_compile_progress' }
>;

export interface UnifiedEntryCompletedInfo {
  readonly entryId: string;
  readonly annotation: TavernPromptSmartAnnotation;
  readonly completed: number;
  readonly total: number;
  readonly usedDecisionModel: boolean;
  readonly workingBaseMatrix: TavernRoleRoutingMatrix;
}

export interface CompileRoleRoutingMatrixOptions {
  readonly preset: TavernPresetAsset;
  readonly writingRulesSha256: string;
  readonly writingRulesSummary?: string;
  readonly closurePromptVersion: string;
  readonly rubricVersion?: string;
  readonly decisionRunner?: TavernDecisionRunner;
  readonly preferHeuristicOnly?: boolean;
  readonly previousMatrix?: TavernRoleRoutingMatrix | null;
  readonly forceRecompile?: boolean;
  readonly matrixUserOverrides?: readonly TavernMatrixUserOverride[];
  readonly concurrency?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: MatrixCompileProgressEvent) => void;
  readonly onEntryCompleted?: (info: UnifiedEntryCompletedInfo) => void;
}

export interface CompileRoleRoutingMatrixOutput {
  /** Effective project matrix (`baseMatrix` overlaid with `matrixUserOverrides` in memory). */
  readonly matrix: TavernRoleRoutingMatrix;
  /** Clean baseline matrix WITHOUT project-specific `matrixUserOverrides` (safe for global routing-cache). */
  readonly baseMatrix: TavernRoleRoutingMatrix;
  readonly cached: boolean;
  readonly recompiledCount: number;
  readonly decisionEntryCount: number;
  readonly fallbackBlockCount: number;
  readonly lastCompileErrorCode?: string;
  readonly prescreenSummary: {
    readonly total: number;
    readonly markers: number;
    readonly skippedInactive: number;
    readonly skippedMeta: number;
    readonly classified: number;
  };
}

export function isCancellationAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return (
    error instanceof Error &&
    error.name === 'AbortError' &&
    error.message !== 'local-decision-timeout'
  );
}

/**
 * Unified single-pass compiler producing 7-role routing cells AND `smartAnnotations` (v3):
 * - Layer 1 (ST-native structure) + Layer 2 (minimal engineering guardrails) run first in 0ms.
 * - Layer 3 runs ONLY for enabled entries whose Layer 1+2 effectiveness is `pending_analysis`,
 *   sending ONE 4-question request per entry and emitting per-entry incremental snapshots.
 */
export async function compileRoleRoutingMatrix(
  options: CompileRoleRoutingMatrixOptions,
): Promise<CompileRoleRoutingMatrixOutput> {
  const {
    preset,
    writingRulesSha256,
    writingRulesSummary,
    closurePromptVersion,
    rubricVersion = MATRIX_COMPILER_RUBRIC_VERSION,
    decisionRunner,
    preferHeuristicOnly = false,
    previousMatrix,
    forceRecompile = false,
    matrixUserOverrides,
    signal,
    onProgress,
    onEntryCompleted,
  } = options;
  if (signal?.aborted) throw createMatrixAbortError();

  const cacheKey = computeMatrixCacheKey({
    presetSha256: preset.sha256,
    writingRulesSha256,
    closurePromptVersion,
    rubricVersion,
  });
  const enabledMap = resolveEffectivePromptEnabledMap(preset);
  const baselineAnnotations = annotatePresetSmartHeuristically(preset);

  const entryRecords = preset.prompts.map((entry) => {
    const orderEnabled = enabledMap.has(entry.identifier)
      ? Boolean(enabledMap.get(entry.identifier))
      : entry.enabled !== false;
    const baselineAnn = baselineAnnotations[entry.identifier]!;
    const prescreen = prescreenPromptBlock(entry, orderEnabled);
    const isPendingActive = orderEnabled && baselineAnn.effectiveness === 'pending_analysis';
    return { entry, orderEnabled, baselineAnn, prescreen, isPendingActive };
  });

  const prescreenSummary = {
    total: entryRecords.length,
    markers: entryRecords.filter((r) => r.baselineAnn.functionalCategory === 'st_marker').length,
    skippedInactive: entryRecords.filter(
      (r) =>
        r.baselineAnn.functionalCategory !== 'st_marker' &&
        (!r.orderEnabled ||
          r.baselineAnn.effectiveness === 'detached' ||
          r.baselineAnn.effectiveness === 'inert_extension'),
    ).length,
    skippedMeta: entryRecords.filter(
      (r) =>
        r.orderEnabled &&
        (r.baselineAnn.effectiveness === 'inert_shell' ||
          r.baselineAnn.effectiveness === 'st_native_slot'),
    ).length,
    classified: entryRecords.filter((r) => r.isPendingActive).length,
  };

  const previousHasBakedOverrides = Boolean(
    previousMatrix?.cells.some((c) => c.source === 'user_override'),
  );
  const previousSchemaCurrent =
    (previousMatrix?.smartAdaptSchemaVersion ?? 0) >= TAVERN_SMART_ADAPT_SCHEMA_VERSION &&
    Boolean(previousMatrix?.smartAnnotations);

  const previousHasUnattemptedWork =
    Boolean(decisionRunner) &&
    !preferHeuristicOnly &&
    previousMatrix?.compileStatus === 'decision_partial' &&
    countMatrixCompileWorkItems({
      preset,
      writingRulesSha256,
      closurePromptVersion,
      rubricVersion,
      previousMatrix,
      forceRecompile: false,
      useDecisionModel: true,
    }) > (previousMatrix.fallbackEntryCount ?? 0);

  if (
    !forceRecompile &&
    previousMatrix &&
    !previousHasBakedOverrides &&
    previousSchemaCurrent &&
    !previousHasUnattemptedWork &&
    previousMatrix.cacheKey === cacheKey &&
    (!decisionRunner || preferHeuristicOnly || previousMatrix.compilerBackend === 'decision_model')
  ) {
    return {
      baseMatrix: previousMatrix,
      matrix: applyMatrixUserOverrides(previousMatrix, matrixUserOverrides),
      cached: true,
      recompiledCount: 0,
      decisionEntryCount: previousMatrix.decisionEntryCount ?? 0,
      fallbackBlockCount: previousMatrix.fallbackEntryCount ?? 0,
      ...(previousMatrix.lastCompileErrorCode
        ? { lastCompileErrorCode: previousMatrix.lastCompileErrorCode }
        : {}),
      prescreenSummary,
    };
  }

  const canReuseIncremental =
    !forceRecompile &&
    Boolean(previousMatrix) &&
    previousSchemaCurrent &&
    previousMatrix!.writingRulesSha256 === writingRulesSha256 &&
    previousMatrix!.closurePromptVersion === closurePromptVersion &&
    previousMatrix!.rubricVersion === rubricVersion;

  const previousByPromptId = new Map<string, TavernMatrixCell[]>();
  if (canReuseIncremental && previousMatrix) {
    for (const cell of previousMatrix.cells) {
      const bucket = previousByPromptId.get(cell.promptId);
      if (bucket) bucket.push(cell);
      else previousByPromptId.set(cell.promptId, [cell]);
    }
  }

  const useDecisionModel = Boolean(decisionRunner) && !preferHeuristicOnly;
  const workItems: Array<{
    readonly index: number;
    readonly entry: TavernPresetPromptEntry;
    readonly orderEnabled: boolean;
    readonly prescreen: Stage0PrescreenResult;
  }> = [];
  const cellsByIndex: Array<TavernMatrixCell[] | undefined> = new Array(entryRecords.length);
  const workingAnnotations: Record<string, TavernPromptSmartAnnotation> = {
    ...baselineAnnotations,
  };
  const monolithPromptIds: string[] = [];

  for (let i = 0; i < entryRecords.length; i += 1) {
    const { entry, orderEnabled, baselineAnn, prescreen, isPendingActive } = entryRecords[i]!;
    if (baselineAnn.functionalCategory === 'st_marker') {
      cellsByIndex[i] = [];
      continue;
    }
    if (baselineAnn.functionalCategory === 'st_system_slot') {
      cellsByIndex[i] = buildStNativeSlotCells(entry, prescreen, orderEnabled);
      continue;
    }
    if (!orderEnabled || baselineAnn.effectiveness === 'detached') {
      const prevCells = previousByPromptId.get(entry.identifier);
      const prevAnn = canReuseIncremental
        ? previousMatrix?.smartAnnotations?.[entry.identifier]
        : undefined;
      if (
        !orderEnabled &&
        baselineAnn.effectiveness === 'pending_analysis' &&
        prevAnn?.source === 'decision_model' &&
        prevCells &&
        prevCells.length === TAVERN_ROLE_ARCHETYPES.length &&
        prevCells.every(
          (c) => c.promptContentHash === prescreen.contentHash && c.source !== 'user_override',
        )
      ) {
        cellsByIndex[i] = prevCells;
        workingAnnotations[entry.identifier] = prevAnn;
      } else {
        cellsByIndex[i] = buildSkippedCells(entry, prescreen);
      }
      continue;
    }
    if (
      baselineAnn.effectiveness === 'inert_shell' ||
      baselineAnn.effectiveness === 'inert_extension'
    ) {
      cellsByIndex[i] = buildSkippedCells(entry, prescreen);
      continue;
    }
    if (!isPendingActive) {
      cellsByIndex[i] = classifyBlockHeuristically(entry, prescreen);
      continue;
    }
    if (prescreen.isMonolithCandidate) monolithPromptIds.push(entry.identifier);

    const prevCells = previousByPromptId.get(entry.identifier);
    const prevAnn = canReuseIncremental
      ? previousMatrix?.smartAnnotations?.[entry.identifier]
      : undefined;
    const prevCleanAndMatches =
      prevCells !== undefined &&
      prevCells.length === TAVERN_ROLE_ARCHETYPES.length &&
      prevCells.every(
        (c) => c.promptContentHash === prescreen.contentHash && c.source !== 'user_override',
      ) &&
      (!useDecisionModel ||
        (prevCells.some((c) => c.source === 'decision_model') &&
          prevAnn?.source === 'decision_model'));
    if (prevCleanAndMatches) {
      cellsByIndex[i] = prevCells;
      if (prevAnn) workingAnnotations[entry.identifier] = prevAnn;
    } else {
      cellsByIndex[i] = classifyBlockHeuristically(entry, prescreen);
      workItems.push({ index: i, entry, orderEnabled, prescreen });
    }
  }

  let completed = 0;
  let recompiledCount = 0;
  let fallbackBlockCount = 0;
  let decisionSuccessCount = 0;
  let lastCompileErrorCode: string | undefined;
  let loggedErrorCount = 0;
  const totalToCompile = workItems.length;
  const concurrency = resolveDecisionRunnerConcurrency(
    useDecisionModel ? decisionRunner : undefined,
    options.concurrency,
    4,
    16,
  );

  const buildSnapshot = (inProgress: boolean): TavernRoleRoutingMatrix => {
    const flattenedCells = cellsByIndex.flatMap((bucket) => bucket ?? []);
    const reusedDecisionCount = cellsByIndex.filter(
      (bucket) => bucket && bucket.length > 0 && bucket.some((c) => c.source === 'decision_model'),
    ).length;
    const decisionEntryCount = Math.max(decisionSuccessCount, reusedDecisionCount);
    const effectiveFallbackCount = useDecisionModel ? fallbackBlockCount : totalToCompile;
    const nothingNeededDecision =
      useDecisionModel && totalToCompile === 0 && effectiveFallbackCount === 0;
    const compilerBackend: 'decision_model' | 'heuristic_fallback' =
      decisionEntryCount > 0 || nothingNeededDecision ? 'decision_model' : 'heuristic_fallback';
    const compileStatus: 'decision_full' | 'decision_partial' | 'heuristic_only' =
      compilerBackend === 'heuristic_fallback'
        ? 'heuristic_only'
        : inProgress || effectiveFallbackCount > 0
          ? 'decision_partial'
          : 'decision_full';

    return buildBaseMatrix({
      cacheKey,
      preset,
      writingRulesSha256,
      closurePromptVersion,
      rubricVersion,
      compilerBackend,
      decisionBackendName:
        compilerBackend === 'decision_model'
          ? (decisionRunner?.backend ?? previousMatrix?.decisionBackendName)
          : undefined,
      rawCells: flattenedCells,
      monolithPromptIds,
      smartAnnotations: { ...workingAnnotations },
      smartAdaptSchemaVersion: TAVERN_SMART_ADAPT_SCHEMA_VERSION,
      decisionEntryCount,
      fallbackEntryCount: effectiveFallbackCount,
      compileStatus,
      ...(lastCompileErrorCode ? { lastCompileErrorCode } : {}),
    });
  };

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (true) {
      if (signal?.aborted) throw createMatrixAbortError();
      const pos = cursor++;
      if (pos >= workItems.length) return;
      const { index, entry, orderEnabled, prescreen } = workItems[pos]!;
      let blockCells: TavernMatrixCell[];
      let annotation = workingAnnotations[entry.identifier]!;
      let usedBackend: 'decision_model' | 'heuristic_fallback' = 'heuristic_fallback';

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
          blockCells = decoded.cells;
          annotation = decoded.annotation;
          usedBackend = 'decision_model';
          decisionSuccessCount += 1;
        } catch (error) {
          if (isCancellationAbortError(error, signal)) throw createMatrixAbortError();
          const errorCode = extractSafeDecisionErrorCode(error);
          lastCompileErrorCode = errorCode;
          blockCells = classifyBlockHeuristically(entry, prescreen);
          fallbackBlockCount += 1;
          if (loggedErrorCount < MAX_WARN_LOG_SAMPLES) {
            loggedErrorCount += 1;
            getLogger().warn(
              {
                presetId: preset.id,
                promptId: entry.identifier,
                errorCode,
                fallbackBlockCount,
                totalToCompile,
              },
              'tavern matrix unified decision entry fallback to heuristic',
            );
          }
        }
      } else {
        blockCells = classifyBlockHeuristically(entry, prescreen);
      }

      if (blockCells.some((c) => c.category === 'mixed_monolith')) {
        monolithPromptIds.push(entry.identifier);
      }
      cellsByIndex[index] = blockCells;
      workingAnnotations[entry.identifier] = annotation;
      recompiledCount += 1;
      completed += 1;

      onEntryCompleted?.({
        entryId: entry.identifier,
        annotation,
        completed,
        total: totalToCompile,
        usedDecisionModel: usedBackend === 'decision_model',
        workingBaseMatrix: buildSnapshot(completed < totalToCompile),
      });
      onProgress?.({
        type: 'matrix_compile_progress',
        presetId: preset.id,
        completed,
        total: totalToCompile,
        ...(entry.name ? { currentPromptName: entry.name } : {}),
        backend: usedBackend,
      });
    }
  };

  if (workItems.length > 0) {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, workItems.length) }, () => worker()),
    );
  }
  if (fallbackBlockCount > MAX_WARN_LOG_SAMPLES) {
    getLogger().warn(
      {
        presetId: preset.id,
        fallbackBlockCount,
        decisionSuccessCount,
        totalToCompile,
        lastCompileErrorCode,
      },
      'tavern matrix unified compile completed with suppressed fallback warnings',
    );
  }
  const baseMatrix = buildSnapshot(false);
  return {
    baseMatrix,
    matrix: applyMatrixUserOverrides(baseMatrix, matrixUserOverrides),
    cached: false,
    recompiledCount,
    decisionEntryCount: baseMatrix.decisionEntryCount ?? 0,
    fallbackBlockCount,
    ...(lastCompileErrorCode ? { lastCompileErrorCode } : {}),
    prescreenSummary,
  };
}
