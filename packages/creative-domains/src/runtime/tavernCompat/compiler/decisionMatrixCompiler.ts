import {
  TAVERN_ROLE_ARCHETYPES,
  type TavernCompatPushEvent,
  type TavernMatrixCell,
  type TavernMatrixUserOverride,
  type TavernPresetAsset,
  type TavernPresetPromptEntry,
  type TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import { getLogger } from '@closure/shell-core/logger';
import {
  buildBlockDecisionRequest,
  countMatrixCompileWorkItems,
  createMatrixAbortError,
  decodeAnswersToCells,
  extractSafeDecisionErrorCode,
  resolveDecisionRunnerConcurrency,
  runBlockDecisionModel,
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
  computeMatrixCacheKey,
  resolveEffectivePromptEnabledMap,
} from './matrixGuardrails';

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

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (error instanceof Error && error.name === 'AbortError');
}

/**
 * Offline batch pre-compiler for `7 Role Archetypes × Prompt Block` conflict matrix.
 * Returns clean `baseMatrix` (zero `user_override` cells, safe for global cache) plus project-effective `matrix`.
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
  } = options;
  if (signal?.aborted) throw createMatrixAbortError();

  const cacheKey = computeMatrixCacheKey({
    presetSha256: preset.sha256,
    writingRulesSha256,
    closurePromptVersion,
    rubricVersion,
  });
  const enabledMap = resolveEffectivePromptEnabledMap(preset);
  const prescreens = preset.prompts.map((entry) => ({
    entry,
    prescreen: prescreenPromptBlock(
      entry,
      enabledMap.has(entry.identifier)
        ? Boolean(enabledMap.get(entry.identifier))
        : entry.enabled !== false,
    ),
  }));
  const prescreenSummary = {
    total: prescreens.length,
    markers: prescreens.filter((p) => p.prescreen.status === 'marker_anchor').length,
    skippedInactive: prescreens.filter((p) => p.prescreen.status === 'skip_inactive').length,
    skippedMeta: prescreens.filter((p) => p.prescreen.status === 'skip_meta').length,
    classified: prescreens.filter((p) => p.prescreen.status === 'classify').length,
  };

  const previousHasBakedOverrides = Boolean(
    previousMatrix?.cells.some((c) => c.source === 'user_override'),
  );
  if (
    !forceRecompile &&
    previousMatrix &&
    !previousHasBakedOverrides &&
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
    index: number;
    entry: TavernPresetPromptEntry;
    prescreen: Stage0PrescreenResult;
  }> = [];
  const cellsByIndex: Array<TavernMatrixCell[] | undefined> = new Array(prescreens.length);
  const monolithPromptIds: string[] = [];

  for (let i = 0; i < prescreens.length; i++) {
    const { entry, prescreen } = prescreens[i]!;
    if (prescreen.status === 'marker_anchor') {
      cellsByIndex[i] = [];
      continue;
    }
    if (prescreen.status === 'skip_inactive' || prescreen.status === 'skip_meta') {
      cellsByIndex[i] = buildSkippedCells(entry, prescreen);
      continue;
    }
    if (prescreen.isMonolithCandidate) monolithPromptIds.push(entry.identifier);
    const prevCells = previousByPromptId.get(entry.identifier);
    const prevCleanAndMatches =
      prevCells !== undefined &&
      prevCells.length === TAVERN_ROLE_ARCHETYPES.length &&
      prevCells.every(
        (c) => c.promptContentHash === prescreen.contentHash && c.source !== 'user_override',
      ) &&
      (!useDecisionModel || prevCells.some((c) => c.source === 'decision_model'));
    if (prevCleanAndMatches) cellsByIndex[i] = prevCells;
    else workItems.push({ index: i, entry, prescreen });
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
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      if (signal?.aborted) throw createMatrixAbortError();
      const pos = cursor++;
      if (pos >= workItems.length) return;
      const { index, entry, prescreen } = workItems[pos]!;
      let blockCells: TavernMatrixCell[];
      let usedBackend: 'decision_model' | 'heuristic_fallback' = 'heuristic_fallback';

      if (useDecisionModel && decisionRunner) {
        try {
          const answers = await runBlockDecisionModel({
            entry,
            prescreen,
            runner: decisionRunner,
            rubricVersion,
            writingRulesSummary,
            signal,
          });
          blockCells = decodeAnswersToCells(entry, prescreen, answers);
          usedBackend = 'decision_model';
          decisionSuccessCount += 1;
        } catch (error) {
          if (isAbortError(error, signal)) throw createMatrixAbortError();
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
              'tavern matrix decision block fallback to heuristic',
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
      recompiledCount += 1;
      completed += 1;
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
      'tavern matrix decision compile completed with suppressed fallback warnings',
    );
  }

  const flattenedCells = cellsByIndex.flatMap((bucket) => bucket ?? []);
  const reusedDecisionBlockCount = cellsByIndex.filter(
    (bucket) => bucket && bucket.length > 0 && bucket.some((c) => c.source === 'decision_model'),
  ).length;
  const decisionEntryCount = Math.max(decisionSuccessCount, reusedDecisionBlockCount);
  const effectiveFallbackCount = useDecisionModel ? fallbackBlockCount : totalToCompile;
  const compilerBackend: 'decision_model' | 'heuristic_fallback' =
    decisionEntryCount > 0 ? 'decision_model' : 'heuristic_fallback';
  const compileStatus: 'decision_full' | 'decision_partial' | 'heuristic_only' =
    decisionEntryCount === 0
      ? 'heuristic_only'
      : effectiveFallbackCount > 0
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
        ? (decisionRunner?.backend ?? previousMatrix?.decisionBackendName)
        : undefined,
    rawCells: flattenedCells,
    monolithPromptIds,
    decisionEntryCount,
    fallbackEntryCount: effectiveFallbackCount,
    compileStatus,
    ...(lastCompileErrorCode ? { lastCompileErrorCode } : {}),
  });

  return {
    baseMatrix,
    matrix: applyMatrixUserOverrides(baseMatrix, matrixUserOverrides),
    cached: false,
    recompiledCount,
    decisionEntryCount,
    fallbackBlockCount,
    ...(lastCompileErrorCode ? { lastCompileErrorCode } : {}),
    prescreenSummary,
  };
}
