import { randomUUID } from 'node:crypto';
import type {
  TavernCompatPushEvent,
  TavernMatrixProgressEvent,
  TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
  attachSmartAnnotationsToMatrix,
  compileRoleRoutingMatrix,
  compileSmartAnnotationsWithDecisionModel,
  computeMatrixCacheKey,
  countMatrixCompileWorkItems,
  countSmartAnnotationTargets,
  type TavernDecisionRunner,
} from '../compiler';
import type { TavernAssetStore } from './assetStore';
import type { TavernDiagnosticRingBuffer } from './diagnosticRingBuffer';
import { errMsg, readWritingRulesDigest, safeCall } from './runtimeSupport';
import {
  buildSmartCompileCooldownKey,
  isSmartCompileCacheUpToDate,
  makeMatrixProgressEvent,
  shouldPreserveSuperiorDiskCache,
} from './smartCompileHelpers';
import { deriveSafeTavernProjectId } from './storageGuards';

export const DEFAULT_SMART_COMPILE_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

export interface SmartCompileScheduleRequest {
  readonly presetId: string;
  readonly projectPath?: string;
  readonly force?: boolean;
  readonly preferHeuristicOnly?: boolean;
}

export interface SmartCompileScheduleResult {
  readonly started: boolean;
  readonly reason:
    | 'started'
    | 'no_decision_model'
    | 'preset_not_found'
    | 'already_running'
    | 'up_to_date'
    | 'cooldown';
}

export interface SmartCompileRunResult {
  readonly matrix: TavernRoleRoutingMatrix;
  readonly cached: boolean;
  readonly recompiledCount: number;
  readonly preservedPreviousCache: boolean;
}

export interface TavernSmartCompileSchedulerDeps {
  readonly store: TavernAssetStore;
  readonly diagnostics: TavernDiagnosticRingBuffer;
  readonly closurePromptVersion: string;
  readonly getDecisionRunner?: () => TavernDecisionRunner | undefined;
  readonly pushEvent: (event: TavernCompatPushEvent) => void;
  readonly cooldownMs?: number;
  readonly now?: () => number;
}

interface ActiveJob {
  readonly runId: string;
  readonly presetId: string;
  readonly presetSha256: string;
  readonly preferHeuristicOnly: boolean;
  readonly controller: AbortController;
  readonly promise: Promise<SmartCompileRunResult>;
}

export interface TavernSmartCompileScheduler {
  schedule(req: SmartCompileScheduleRequest): SmartCompileScheduleResult;
  compileAndWait(req: SmartCompileScheduleRequest): Promise<SmartCompileRunResult>;
  cancel(target?: { readonly presetId?: string; readonly presetSha256?: string }): number;
  isRunning(presetSha256: string): boolean;
  clearCooldown(presetSha256?: string): void;
  waitForIdle(): Promise<void>;
  disposeAll(): void;
}

/**
 * Single-source single-flight compile scheduler deduplicated by `presetSha256`.
 * Unifies background smart-upgrades and manual `compile-matrix` runs so every path always
 * produces full `cells + smartAnnotations + smartAdaptSchemaVersion: 2`, emits strictly
 * monotonic `matrix_progress` events (`runId`, `phase`), preserves superior caches on total
 * decision-model failure, and applies bounded cooldown for repeated automatic failures.
 */
export function createTavernSmartCompileScheduler(
  deps: TavernSmartCompileSchedulerDeps,
): TavernSmartCompileScheduler {
  const { store, diagnostics, closurePromptVersion, pushEvent } = deps;
  const cooldownMs = deps.cooldownMs ?? DEFAULT_SMART_COMPILE_FAILURE_COOLDOWN_MS;
  const now = deps.now ?? Date.now;
  const activeBySha = new Map<string, ActiveJob>();
  const failedCooldownUntil = new Map<string, number>();

  const clearCooldownForSha = (presetSha256?: string): void => {
    if (!presetSha256) {
      failedCooldownUntil.clear();
      return;
    }
    const prefix = `${presetSha256}::`;
    for (const key of [...failedCooldownUntil.keys()]) {
      if (key.startsWith(prefix)) failedCooldownUntil.delete(key);
    }
  };

  const isInCooldown = (presetSha256: string, runner: TavernDecisionRunner): boolean => {
    const key = buildSmartCompileCooldownKey(presetSha256, runner);
    const until = failedCooldownUntil.get(key);
    if (until === undefined) return false;
    if (now() >= until) {
      failedCooldownUntil.delete(key);
      return false;
    }
    return true;
  };

  const cancelJob = (job: ActiveJob): void => {
    if (!job.controller.signal.aborted) {
      job.controller.abort();
      pushEvent(
        makeMatrixProgressEvent({
          runId: job.runId,
          phase: 'matrix',
          presetId: job.presetId,
          presetSha256: job.presetSha256,
          status: 'cancelled',
          completedEntries: 0,
          totalEntries: 0,
          backend: job.preferHeuristicOnly ? 'heuristic_fallback' : 'decision_model',
        }),
      );
    }
    if (activeBySha.get(job.presetSha256)?.runId === job.runId) {
      activeBySha.delete(job.presetSha256);
    }
  };

  const cancelForPreset = (presetId: string, onlyDifferentSha?: string): void => {
    for (const job of [...activeBySha.values()]) {
      if (job.presetId !== presetId) continue;
      if (onlyDifferentSha && job.presetSha256 === onlyDifferentSha) continue;
      cancelJob(job);
    }
  };

  const launchJob = (params: {
    readonly req: SmartCompileScheduleRequest;
    readonly preset: NonNullable<ReturnType<TavernAssetStore['getPreset']>>;
    readonly decisionRunner: TavernDecisionRunner | undefined;
    readonly preferHeuristicOnly: boolean;
    readonly existing: TavernRoleRoutingMatrix | null;
    readonly cacheKey: string;
    readonly rules: ReturnType<typeof readWritingRulesDigest>;
  }): ActiveJob => {
    const { req, preset, decisionRunner, preferHeuristicOnly, existing, cacheKey, rules } = params;
    const runId = randomUUID();
    const controller = new AbortController();
    const useDecisionModel = Boolean(decisionRunner) && !preferHeuristicOnly;
    const matrixWorkCount = useDecisionModel
      ? countMatrixCompileWorkItems({
          preset,
          writingRulesSha256: rules.sha256,
          closurePromptVersion,
          rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
          previousMatrix: existing,
          forceRecompile: req.force,
          useDecisionModel: true,
        })
      : 0;
    const annotTargetCount = useDecisionModel ? countSmartAnnotationTargets(preset) : 0;
    const totalEntries = useDecisionModel ? Math.max(1, matrixWorkCount + annotTargetCount) : 1;

    let lastCompleted = 0;
    let activePhase: 'matrix' | 'annotations' = 'matrix';
    const emit = (
      phase: 'matrix' | 'annotations',
      status: TavernMatrixProgressEvent['status'],
      completed: number,
      backend: TavernMatrixProgressEvent['backend'],
      error?: string,
    ): void => {
      activePhase = phase;
      const nextCompleted =
        status === 'completed'
          ? totalEntries
          : Math.max(lastCompleted, Math.min(totalEntries, completed));
      lastCompleted = nextCompleted;
      pushEvent(
        makeMatrixProgressEvent({
          runId,
          phase,
          presetId: preset.id,
          presetSha256: preset.sha256,
          status,
          completedEntries: nextCompleted,
          totalEntries,
          backend,
          ...(error ? { error } : {}),
        }),
      );
    };

    const promise = (async (): Promise<SmartCompileRunResult> => {
      try {
        emit('matrix', 'running', 0, useDecisionModel ? 'decision_model' : 'heuristic_fallback');

        const matrixOut = await compileRoleRoutingMatrix({
          preset,
          writingRulesSha256: rules.sha256,
          writingRulesSummary: rules.summary,
          closurePromptVersion,
          rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
          decisionRunner: useDecisionModel ? decisionRunner : undefined,
          preferHeuristicOnly: !useDecisionModel,
          previousMatrix: existing,
          forceRecompile: req.force,
          matrixUserOverrides: [],
          signal: controller.signal,
          onProgress: (p) => {
            if (controller.signal.aborted || !useDecisionModel) return;
            emit('matrix', 'running', Math.min(p.completed, matrixWorkCount), p.backend);
          },
        });
        if (controller.signal.aborted) {
          throw Object.assign(new Error('tavern-smart-compile-aborted'), { name: 'AbortError' });
        }

        const matrixBaseCompleted = useDecisionModel ? Math.max(lastCompleted, matrixWorkCount) : 0;
        const annotOut = await compileSmartAnnotationsWithDecisionModel({
          preset,
          decisionRunner: useDecisionModel ? decisionRunner : undefined,
          signal: controller.signal,
          onTargetProgress: (info) => {
            if (controller.signal.aborted || !useDecisionModel) return;
            emit(
              'annotations',
              'running',
              matrixBaseCompleted + info.completedTargets,
              info.usedDecisionModel ? 'decision_model' : 'heuristic_fallback',
            );
          },
        });
        if (controller.signal.aborted || annotOut.aborted) {
          throw Object.assign(new Error('tavern-smart-compile-aborted'), { name: 'AbortError' });
        }

        const totalDecisionCount = matrixOut.decisionEntryCount + annotOut.decisionCount;
        const totalFallbackCount =
          (useDecisionModel
            ? matrixOut.fallbackBlockCount
            : matrixOut.prescreenSummary.classified) + annotOut.failedCount;
        const lastCompileErrorCode = matrixOut.lastCompileErrorCode ?? annotOut.lastErrorCode;
        const nothingNeededDecision =
          useDecisionModel &&
          matrixWorkCount === 0 &&
          annotTargetCount === 0 &&
          totalFallbackCount === 0;
        const finalBackend: 'decision_model' | 'heuristic_fallback' =
          totalDecisionCount > 0 || nothingNeededDecision ? 'decision_model' : 'heuristic_fallback';
        const compileStatus: 'decision_full' | 'decision_partial' | 'heuristic_only' =
          finalBackend === 'heuristic_fallback'
            ? 'heuristic_only'
            : totalFallbackCount > 0
              ? 'decision_partial'
              : 'decision_full';

        const upgraded: TavernRoleRoutingMatrix = {
          ...attachSmartAnnotationsToMatrix(matrixOut.baseMatrix, annotOut.annotations),
          compilerBackend: finalBackend,
          ...(finalBackend === 'decision_model'
            ? {
                decisionBackendName:
                  decisionRunner?.backend ?? matrixOut.baseMatrix.decisionBackendName,
              }
            : { decisionBackendName: undefined }),
          decisionEntryCount: totalDecisionCount,
          fallbackEntryCount: totalFallbackCount,
          compileStatus,
          ...(lastCompileErrorCode ? { lastCompileErrorCode } : {}),
        };

        const latestOnDisk =
          store.getRoutingMatrix(cacheKey) ?? store.findLatestRoutingMatrixForPreset(preset.id);
        const existingSameSha =
          latestOnDisk && latestOnDisk.presetSha256 === preset.sha256 ? latestOnDisk : null;
        const decisionTotalFailure =
          useDecisionModel && totalDecisionCount === 0 && totalFallbackCount > 0;
        const preservedPreviousCache = shouldPreserveSuperiorDiskCache({
          existingSameSha,
          finalBackend,
          decisionTotalFailure,
        });

        if (decisionTotalFailure && decisionRunner && cooldownMs > 0) {
          failedCooldownUntil.set(
            buildSmartCompileCooldownKey(preset.sha256, decisionRunner),
            now() + cooldownMs,
          );
        } else if (totalDecisionCount > 0) {
          clearCooldownForSha(preset.sha256);
        }

        const persisted = preservedPreviousCache
          ? existingSameSha!
          : store.saveRoutingMatrix(upgraded);

        const diagEntry = diagnostics.push({
          id: `diag_${randomUUID()}`,
          timestamp: new Date().toISOString(),
          ...(req.projectPath ? { projectId: deriveSafeTavernProjectId(req.projectPath) } : {}),
          level: decisionTotalFailure ? 'warn' : 'info',
          stage: 'matrix_compile',
          message: decisionTotalFailure
            ? `Smart compile fell back to heuristics (0 decision entries, error=${lastCompileErrorCode ?? 'unknown'}, preservedCache=${String(preservedPreviousCache)})`
            : `Smart compile completed (${persisted.compilerBackend}, status=${compileStatus}, decisionEntries=${totalDecisionCount}, fallbackEntries=${totalFallbackCount})`,
          l1ActivePromptCount: matrixOut.prescreenSummary.classified,
          relaxedAuditDimensions: persisted.relaxedAuditDimensions,
        });
        pushEvent({ type: 'diagnostic', entry: diagEntry });
        emit(
          'annotations',
          'completed',
          totalEntries,
          persisted.compilerBackend,
          decisionTotalFailure ? lastCompileErrorCode : undefined,
        );
        return {
          matrix: persisted,
          cached: false,
          recompiledCount: matrixOut.recompiledCount,
          preservedPreviousCache,
        };
      } catch (err) {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        emit(activePhase, 'failed', lastCompleted, 'heuristic_fallback', errMsg(err));
        throw err;
      } finally {
        if (activeBySha.get(preset.sha256)?.runId === runId) activeBySha.delete(preset.sha256);
      }
    })();

    void promise.catch(() => undefined);
    const job: ActiveJob = {
      runId,
      presetId: preset.id,
      presetSha256: preset.sha256,
      preferHeuristicOnly,
      controller,
      promise,
    };
    activeBySha.set(preset.sha256, job);
    return job;
  };

  return {
    schedule(req): SmartCompileScheduleResult {
      const preferHeuristicOnly = Boolean(req.preferHeuristicOnly);
      const decisionRunner = preferHeuristicOnly
        ? undefined
        : (safeCall(() => deps.getDecisionRunner?.()) ?? undefined);
      if (!preferHeuristicOnly && !decisionRunner) {
        return { started: false, reason: 'no_decision_model' };
      }
      const preset = safeCall(() => store.getPreset(req.presetId));
      if (!preset) return { started: false, reason: 'preset_not_found' };

      if (req.force) {
        clearCooldownForSha(preset.sha256);
        cancelForPreset(preset.id);
      } else {
        if (activeBySha.has(preset.sha256)) return { started: false, reason: 'already_running' };
        if (decisionRunner && isInCooldown(preset.sha256, decisionRunner)) {
          return { started: false, reason: 'cooldown' };
        }
      }

      const rules = readWritingRulesDigest(req.projectPath);
      const cacheKey = computeMatrixCacheKey({
        presetSha256: preset.sha256,
        writingRulesSha256: rules.sha256,
        closurePromptVersion,
        rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
      });
      const exact = store.getRoutingMatrix(cacheKey);
      if (
        !req.force &&
        isSmartCompileCacheUpToDate(exact, preset.sha256, cacheKey, !preferHeuristicOnly)
      ) {
        return { started: false, reason: 'up_to_date' };
      }
      const existing = exact ?? store.findLatestRoutingMatrixForPreset(preset.id);

      cancelForPreset(preset.id, preset.sha256);
      launchJob({ req, preset, decisionRunner, preferHeuristicOnly, existing, cacheKey, rules });
      return { started: true, reason: 'started' };
    },

    async compileAndWait(req): Promise<SmartCompileRunResult> {
      const preset = safeCall(() => store.getPreset(req.presetId));
      if (!preset) throw new Error(`Preset "${req.presetId}" not found.`);
      const preferHeuristicOnly = Boolean(req.preferHeuristicOnly);
      const decisionRunner = preferHeuristicOnly
        ? undefined
        : (safeCall(() => deps.getDecisionRunner?.()) ?? undefined);
      const useDecisionModel = Boolean(decisionRunner) && !preferHeuristicOnly;

      if (req.force) {
        clearCooldownForSha(preset.sha256);
        cancelForPreset(preset.id);
      } else {
        const running = activeBySha.get(preset.sha256);
        if (running && (!running.preferHeuristicOnly || preferHeuristicOnly)) {
          return await running.promise;
        }
      }

      const rules = readWritingRulesDigest(req.projectPath);
      const cacheKey = computeMatrixCacheKey({
        presetSha256: preset.sha256,
        writingRulesSha256: rules.sha256,
        closurePromptVersion,
        rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
      });
      const exact = store.getRoutingMatrix(cacheKey);
      if (
        !req.force &&
        isSmartCompileCacheUpToDate(exact, preset.sha256, cacheKey, useDecisionModel)
      ) {
        return { matrix: exact, cached: true, recompiledCount: 0, preservedPreviousCache: false };
      }
      const existing = exact ?? store.findLatestRoutingMatrixForPreset(preset.id);

      cancelForPreset(preset.id);
      const job = launchJob({
        req,
        preset,
        decisionRunner,
        preferHeuristicOnly: !useDecisionModel,
        existing,
        cacheKey,
        rules,
      });
      return await job.promise;
    },

    cancel(target) {
      let count = 0;
      for (const job of [...activeBySha.values()]) {
        const matchSha = !target?.presetSha256 || job.presetSha256 === target.presetSha256;
        const matchId = !target?.presetId || job.presetId === target.presetId;
        if (matchSha && matchId) {
          cancelJob(job);
          count += 1;
        }
      }
      return count;
    },

    isRunning: (presetSha256) => activeBySha.has(presetSha256),
    clearCooldown: clearCooldownForSha,
    async waitForIdle() {
      const pending = [...activeBySha.values()].map((j) => j.promise);
      if (pending.length > 0) await Promise.allSettled(pending);
    },
    disposeAll() {
      for (const job of [...activeBySha.values()]) cancelJob(job);
    },
  };
}
