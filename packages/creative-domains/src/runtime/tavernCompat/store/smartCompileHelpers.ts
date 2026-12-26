import { randomUUID } from 'node:crypto';
import {
  TAVERN_SMART_ADAPT_SCHEMA_VERSION,
  type TavernCompatPushEvent,
  type TavernMatrixProgressEvent,
  type TavernPresetAsset,
  type TavernPromptSmartAnnotation,
  type TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
  analyzePresetStNativeStructure,
  compileSinglePromptEntry,
  computeMatrixCacheKey,
  countMatrixCompileWorkItems,
  deriveRelaxedAuditDimensions,
  type TavernDecisionRunner,
} from '../compiler';
import type { TavernAssetStore } from './assetStore';
import type { TavernDiagnosticRingBuffer } from './diagnosticRingBuffer';
import { errMsg, readWritingRulesDigest } from './runtimeSupport';
import { deriveSafeTavernProjectId } from './storageGuards';

export function makeMatrixProgressEvent(params: {
  readonly runId: string;
  readonly phase: 'matrix' | 'annotations' | 'unified';
  readonly presetId: string;
  readonly presetSha256: string;
  readonly status: TavernMatrixProgressEvent['status'];
  readonly completedEntries: number;
  readonly totalEntries: number;
  readonly backend: TavernMatrixProgressEvent['backend'];
  readonly updatedEntryId?: string;
  readonly updatedAnnotation?: TavernPromptSmartAnnotation;
  readonly error?: string;
}): TavernMatrixProgressEvent {
  return {
    type: 'matrix_progress',
    kind: 'matrix_progress',
    runId: params.runId,
    phase: params.phase,
    presetId: params.presetId,
    presetSha256: params.presetSha256,
    status: params.status,
    completedEntries: params.completedEntries,
    totalEntries: params.totalEntries,
    backend: params.backend,
    ...(params.updatedEntryId ? { updatedEntryId: params.updatedEntryId } : {}),
    ...(params.updatedAnnotation ? { updatedAnnotation: params.updatedAnnotation } : {}),
    ...(params.error ? { error: params.error } : {}),
  };
}

/**
 * Non-destructively overlays fresh Layer 1 `st_native` annotations (and normalizes stale
 * non-`user_override` cells for those Layer-1 entries) over cached matrices.
 * Because iteration is restricted to `analyzePresetStNativeStructure(preset).annotations`,
 * non-Layer-1 entries (`decision_model` or otherwise) are left untouched.
 */
export function overlayStNativeLayer1OnMatrix(
  preset: TavernPresetAsset,
  matrix: TavernRoleRoutingMatrix,
): TavernRoleRoutingMatrix {
  const existing = matrix.smartAnnotations;
  if (!existing) return matrix;
  const analysis = analyzePresetStNativeStructure(preset);
  const enabledById = new Map<string, boolean>();
  for (const item of [...analysis.orderedEntries, ...analysis.detachedEntries]) {
    enabledById.set(item.entry.identifier, item.orderEnabled);
  }
  let merged: Record<string, TavernPromptSmartAnnotation> | null = null;
  for (const [id, fresh] of analysis.annotations) {
    const prev = existing[id];
    if (
      prev &&
      prev.source === fresh.source &&
      prev.functionalCategory === fresh.functionalCategory &&
      prev.effectiveness === fresh.effectiveness &&
      prev.reason === fresh.reason &&
      prev.recommendedEnabled === fresh.recommendedEnabled
    ) {
      continue;
    }
    if (!merged) merged = { ...existing };
    merged[id] = fresh;
  }

  let nextCells: TavernRoleRoutingMatrix['cells'] | null = null;
  for (let i = 0; i < matrix.cells.length; i += 1) {
    const cell = matrix.cells[i]!;
    const stAnn =
      cell.source === 'user_override' ? undefined : analysis.annotations.get(cell.promptId);
    if (!stAnn) {
      if (nextCells) nextCells.push(cell);
      continue;
    }
    if (stAnn.functionalCategory === 'st_marker') {
      if (!nextCells) nextCells = matrix.cells.slice(0, i);
      continue;
    }
    if (stAnn.effectiveness === 'inert_shell') {
      const normalized =
        cell.action === 'skip' &&
        cell.category === 'doc_or_slot_meta' &&
        cell.conflictLevel === 'none' &&
        cell.source !== 'decision_model'
          ? cell
          : {
              ...cell,
              category: 'doc_or_slot_meta' as const,
              action: 'skip' as const,
              conflictLevel: 'none' as const,
              replacesSlots: [],
              conditionTags: [],
              source: 'heuristic' as const,
              reason: 'stage0:doc_or_slot_meta',
            };
      if (normalized !== cell && !nextCells) nextCells = matrix.cells.slice(0, i);
      if (nextCells) nextCells.push(normalized);
      continue;
    }
    if (stAnn.functionalCategory === 'st_system_slot') {
      const enabled = enabledById.get(cell.promptId) ?? true;
      const targetAction = enabled && cell.role === 'prose_writer' ? 'overlay' : 'skip';
      const targetCategory = enabled ? 'collab_framing' : 'doc_or_slot_meta';
      const normalized =
        cell.action === targetAction &&
        cell.category === targetCategory &&
        cell.conflictLevel === 'none' &&
        cell.source !== 'decision_model'
          ? cell
          : {
              ...cell,
              category: targetCategory as 'collab_framing' | 'doc_or_slot_meta',
              action: targetAction as 'overlay' | 'skip',
              conflictLevel: 'none' as const,
              replacesSlots: [],
              conditionTags: [],
              source: 'heuristic' as const,
              reason: enabled ? 'st_native:system_slot_overlay' : 'stage0:disabled_in_prompt_order',
            };
      if (normalized !== cell && !nextCells) nextCells = matrix.cells.slice(0, i);
      if (nextCells) nextCells.push(normalized);
      continue;
    }
    if (nextCells) nextCells.push(cell);
  }

  if (!merged && !nextCells) return matrix;
  const finalCells = nextCells ?? matrix.cells;
  const relaxedAuditDimensions = nextCells
    ? deriveRelaxedAuditDimensions(
        finalCells
          .filter(
            (c) =>
              c.role === 'prose_writer' &&
              c.action === 'replace' &&
              (enabledById.get(c.promptId) ?? true),
          )
          .flatMap((c) => c.replacesSlots),
      )
    : matrix.relaxedAuditDimensions;
  return {
    ...matrix,
    ...(merged ? { smartAnnotations: merged } : {}),
    ...(nextCells ? { cells: finalCells, relaxedAuditDimensions } : {}),
  };
}

export function buildSmartCompileCooldownKey(
  presetSha256: string,
  runner: TavernDecisionRunner,
): string {
  return `${presetSha256}::${runner.backend}:${runner.model.keyId}:${runner.model.modelId}:${runner.modelRevision ?? ''}`;
}

export function isSmartCompileCacheUpToDate(
  existing: TavernRoleRoutingMatrix | null | undefined,
  presetSha256: string,
  expectedCacheKey: string,
  requireDecisionModel: boolean,
  resumeCheck?: {
    readonly preset: TavernPresetAsset;
    readonly writingRulesSha256: string;
    readonly closurePromptVersion: string;
    readonly rubricVersion?: string;
  },
): existing is TavernRoleRoutingMatrix {
  if (!existing || existing.presetSha256 !== presetSha256) return false;
  if (existing.cacheKey !== expectedCacheKey) return false;
  if ((existing.smartAdaptSchemaVersion ?? 0) < TAVERN_SMART_ADAPT_SCHEMA_VERSION) return false;
  if (!existing.smartAnnotations) return false;
  if (requireDecisionModel && existing.compilerBackend !== 'decision_model') return false;
  if (requireDecisionModel && existing.compileStatus === 'decision_partial') {
    if (!resumeCheck) {
      if ((existing.fallbackEntryCount ?? 0) === 0) return false;
    } else {
      const pendingWork = countMatrixCompileWorkItems({
        preset: resumeCheck.preset,
        writingRulesSha256: resumeCheck.writingRulesSha256,
        closurePromptVersion: resumeCheck.closurePromptVersion,
        rubricVersion: resumeCheck.rubricVersion ?? MATRIX_COMPILER_RUBRIC_VERSION,
        previousMatrix: existing,
        forceRecompile: false,
        useDecisionModel: true,
      });
      if (pendingWork > (existing.fallbackEntryCount ?? 0)) return false;
    }
  }
  return true;
}

export function shouldPreserveSuperiorDiskCache(params: {
  readonly existingSameSha: TavernRoleRoutingMatrix | null;
  readonly finalBackend: 'decision_model' | 'heuristic_fallback';
  readonly decisionTotalFailure: boolean;
}): boolean {
  const { existingSameSha, finalBackend, decisionTotalFailure } = params;
  if (!existingSameSha) return false;
  if (
    finalBackend === 'heuristic_fallback' &&
    existingSameSha.compilerBackend === 'decision_model' &&
    (existingSameSha.smartAdaptSchemaVersion ?? 0) >= TAVERN_SMART_ADAPT_SCHEMA_VERSION
  ) {
    return true;
  }
  const existingHasCurrentAnnotations = Boolean(
    (existingSameSha.smartAdaptSchemaVersion ?? 0) >= TAVERN_SMART_ADAPT_SCHEMA_VERSION &&
      existingSameSha.smartAnnotations &&
      Object.keys(existingSameSha.smartAnnotations).length > 0,
  );
  return decisionTotalFailure && existingHasCurrentAnnotations;
}

export async function executeSingleEntryCompileAndPersist(params: {
  readonly store: TavernAssetStore;
  readonly closurePromptVersion: string;
  readonly pushEvent: (event: TavernCompatPushEvent) => void;
  readonly preset: TavernPresetAsset;
  readonly projectPath?: string;
  readonly targetPromptId: string;
  readonly decisionRunner: TavernDecisionRunner | undefined;
  readonly preferHeuristicOnly: boolean;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly matrix: TavernRoleRoutingMatrix;
  readonly cached: boolean;
  readonly recompiledCount: number;
  readonly preservedPreviousCache: boolean;
}> {
  const {
    store,
    closurePromptVersion,
    pushEvent,
    preset,
    projectPath,
    targetPromptId,
    decisionRunner,
    preferHeuristicOnly,
    signal,
  } = params;
  const rules = readWritingRulesDigest(projectPath);
  const cacheKey = computeMatrixCacheKey({
    presetSha256: preset.sha256,
    writingRulesSha256: rules.sha256,
    closurePromptVersion,
    rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
  });
  const existing =
    store.getRoutingMatrix(cacheKey) ?? store.findLatestRoutingMatrixForPreset(preset.id);
  const existingSameSha = existing && existing.presetSha256 === preset.sha256 ? existing : null;
  const useDecisionModel = Boolean(decisionRunner) && !preferHeuristicOnly;
  const backend: TavernMatrixProgressEvent['backend'] = useDecisionModel
    ? 'decision_model'
    : 'heuristic_fallback';
  const runId = randomUUID();

  if (signal?.aborted) {
    throw Object.assign(new Error('tavern-smart-compile-aborted'), { name: 'AbortError' });
  }

  pushEvent(
    makeMatrixProgressEvent({
      runId,
      phase: 'unified',
      presetId: preset.id,
      presetSha256: preset.sha256,
      status: 'running',
      completedEntries: 0,
      totalEntries: 1,
      backend,
    }),
  );

  try {
    const singleOut = await compileSinglePromptEntry({
      preset,
      targetPromptId,
      writingRulesSha256: rules.sha256,
      writingRulesSummary: rules.summary,
      closurePromptVersion,
      rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
      existingMatrix: existingSameSha,
      decisionRunner: useDecisionModel ? decisionRunner : undefined,
      preferHeuristicOnly: !useDecisionModel,
      signal,
    });
    if (signal?.aborted) {
      throw Object.assign(new Error('tavern-smart-compile-aborted'), { name: 'AbortError' });
    }

    const persisted = store.writeRoutingMatrixCache(singleOut.baseMatrix, {
      expectedCacheKey: cacheKey,
    });

    pushEvent(
      makeMatrixProgressEvent({
        runId,
        phase: 'unified',
        presetId: preset.id,
        presetSha256: preset.sha256,
        status: 'completed',
        completedEntries: 1,
        totalEntries: 1,
        backend: singleOut.usedDecisionModel ? 'decision_model' : 'heuristic_fallback',
        updatedEntryId: targetPromptId,
        updatedAnnotation: singleOut.annotation,
        ...(singleOut.errorCode ? { error: singleOut.errorCode } : {}),
      }),
    );

    return { matrix: persisted, cached: false, recompiledCount: 1, preservedPreviousCache: false };
  } catch (err) {
    const cancelled =
      Boolean(signal?.aborted) || (err instanceof Error && err.name === 'AbortError');
    pushEvent(
      makeMatrixProgressEvent({
        runId,
        phase: 'unified',
        presetId: preset.id,
        presetSha256: preset.sha256,
        status: cancelled ? 'cancelled' : 'failed',
        completedEntries: 0,
        totalEntries: 1,
        backend,
        ...(cancelled ? {} : { error: errMsg(err) }),
      }),
    );
    throw err;
  }
}

export function resolveSmartCompileCacheInput(params: {
  readonly preset: TavernPresetAsset;
  readonly projectPath?: string;
  readonly closurePromptVersion: string;
}) {
  const rules = readWritingRulesDigest(params.projectPath);
  const cacheKey = computeMatrixCacheKey({
    presetSha256: params.preset.sha256,
    writingRulesSha256: rules.sha256,
    closurePromptVersion: params.closurePromptVersion,
    rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
  });
  return { rules, cacheKey };
}

export function pushSmartCompileDiagnostic(params: {
  readonly diagnostics: TavernDiagnosticRingBuffer;
  readonly pushEvent: (event: TavernCompatPushEvent) => void;
  readonly projectPath?: string;
  readonly decisionTotalFailure: boolean;
  readonly lastCompileErrorCode?: string;
  readonly preservedPreviousCache: boolean;
  readonly persisted: TavernRoleRoutingMatrix;
  readonly compileStatus: string;
  readonly totalDecisionCount: number;
  readonly totalFallbackCount: number;
  readonly activePromptCount: number;
}): void {
  const entry = params.diagnostics.push({
    id: `diag_${randomUUID()}`,
    timestamp: new Date().toISOString(),
    ...(params.projectPath ? { projectId: deriveSafeTavernProjectId(params.projectPath) } : {}),
    level: params.decisionTotalFailure ? 'warn' : 'info',
    stage: 'matrix_compile',
    message: params.decisionTotalFailure
      ? `Smart compile fell back to heuristics (0 decision entries, error=${params.lastCompileErrorCode ?? 'unknown'}, preservedCache=${String(params.preservedPreviousCache)})`
      : `Smart compile completed (${params.persisted.compilerBackend}, status=${params.compileStatus}, decisionEntries=${params.totalDecisionCount}, fallbackEntries=${params.totalFallbackCount})`,
    l1ActivePromptCount: params.activePromptCount,
    relaxedAuditDimensions: params.persisted.relaxedAuditDimensions,
  });
  params.pushEvent({ type: 'diagnostic', entry });
}

export function createMonotonicProgressEmitter(params: {
  readonly runId: string;
  readonly presetId: string;
  readonly presetSha256: string;
  readonly totalEntries: number;
  readonly pushEvent: (event: TavernCompatPushEvent) => void;
}) {
  let lastCompleted = 0;
  return {
    getLastCompleted: () => lastCompleted,
    emit(
      status: TavernMatrixProgressEvent['status'],
      completed: number,
      backend: TavernMatrixProgressEvent['backend'],
      extra?: {
        readonly updatedEntryId?: string;
        readonly updatedAnnotation?: TavernPromptSmartAnnotation;
        readonly error?: string;
      },
    ): void {
      const nextCompleted =
        status === 'completed'
          ? params.totalEntries
          : Math.max(lastCompleted, Math.min(params.totalEntries, completed));
      lastCompleted = nextCompleted;
      params.pushEvent(
        makeMatrixProgressEvent({
          runId: params.runId,
          phase: 'unified',
          presetId: params.presetId,
          presetSha256: params.presetSha256,
          status,
          completedEntries: nextCompleted,
          totalEntries: params.totalEntries,
          backend,
          ...extra,
        }),
      );
    },
  };
}

export function createSmartCompileCooldownTracker(cooldownMs: number, now: () => number) {
  const failedCooldownUntil = new Map<string, number>();
  return {
    clear(presetSha256?: string): void {
      if (!presetSha256) {
        failedCooldownUntil.clear();
        return;
      }
      const prefix = `${presetSha256}::`;
      for (const key of [...failedCooldownUntil.keys()]) {
        if (key.startsWith(prefix)) failedCooldownUntil.delete(key);
      }
    },
    isActive(presetSha256: string, runner: TavernDecisionRunner): boolean {
      const key = buildSmartCompileCooldownKey(presetSha256, runner);
      const until = failedCooldownUntil.get(key);
      if (until === undefined) return false;
      if (now() >= until) {
        failedCooldownUntil.delete(key);
        return false;
      }
      return true;
    },
    recordFailure(presetSha256: string, runner: TavernDecisionRunner): void {
      if (cooldownMs <= 0) return;
      failedCooldownUntil.set(
        buildSmartCompileCooldownKey(presetSha256, runner),
        now() + cooldownMs,
      );
    },
  };
}

/** Strict per-preset FIFO DAG serializer: every op awaits only the prior tail (zero AB-BA deadlock). */
export function createPerPresetFifoQueue() {
  const tails = new Map<string, Promise<void>>();
  return {
    enqueue<T>(presetId: string, work: () => Promise<T>): Promise<T> {
      const prevTail = tails.get(presetId) ?? Promise.resolve();
      const resultPromise = prevTail.then(() => work());
      const nextTail = resultPromise.then(
        () => undefined,
        () => undefined,
      );
      tails.set(presetId, nextTail);
      void nextTail.finally(() => {
        if (tails.get(presetId) === nextTail) tails.delete(presetId);
      });
      return resultPromise;
    },
    size: () => tails.size,
    values: () => [...tails.values()],
  };
}
