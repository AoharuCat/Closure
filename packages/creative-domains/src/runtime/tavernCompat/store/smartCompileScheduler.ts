import { randomUUID } from 'node:crypto';
import type { TavernCompatPushEvent, TavernRoleRoutingMatrix } from '@closure/shared-contracts';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
  compileRoleRoutingMatrix,
  countMatrixCompileWorkItems,
  type TavernDecisionRunner,
} from '../compiler';
import type { TavernAssetStore } from './assetStore';
import type { TavernDiagnosticRingBuffer } from './diagnosticRingBuffer';
import { errMsg, type readWritingRulesDigest, safeCall } from './runtimeSupport';
import {
  createMonotonicProgressEmitter,
  createPerPresetFifoQueue,
  createSmartCompileCooldownTracker,
  executeSingleEntryCompileAndPersist,
  isSmartCompileCacheUpToDate,
  makeMatrixProgressEvent,
  pushSmartCompileDiagnostic,
  resolveSmartCompileCacheInput,
  shouldPreserveSuperiorDiskCache,
} from './smartCompileHelpers';

export const DEFAULT_SMART_COMPILE_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

export interface SmartCompileScheduleRequest {
  readonly presetId: string;
  readonly projectPath?: string;
  readonly force?: boolean;
  readonly preferHeuristicOnly?: boolean;
  readonly targetPromptId?: string;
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

interface ActiveSingleEntry {
  readonly presetId: string;
  readonly presetSha256: string;
  readonly controller: AbortController;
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
 * Single-source single-flight compile scheduler deduplicated by `presetSha256`:
 * unified single-pass Layer 3 compilation, per-entry incremental disk persistence,
 * and bidirectional serialization with on-demand `targetPromptId` single-entry evals.
 */
export function createTavernSmartCompileScheduler(
  deps: TavernSmartCompileSchedulerDeps,
): TavernSmartCompileScheduler {
  const { store, diagnostics, closurePromptVersion, pushEvent } = deps;
  const cooldown = createSmartCompileCooldownTracker(
    deps.cooldownMs ?? DEFAULT_SMART_COMPILE_FAILURE_COOLDOWN_MS,
    deps.now ?? Date.now,
  );
  const activeBySha = new Map<string, ActiveJob>();
  const presetOpQueue = createPerPresetFifoQueue();
  const activeSingleEntries = new Set<ActiveSingleEntry>();

  const cancelJob = (job: ActiveJob): void => {
    if (!job.controller.signal.aborted) {
      job.controller.abort();
      pushEvent(
        makeMatrixProgressEvent({
          runId: job.runId,
          phase: 'unified',
          presetId: job.presetId,
          presetSha256: job.presetSha256,
          status: 'cancelled',
          completedEntries: 0,
          totalEntries: 0,
          backend: job.preferHeuristicOnly ? 'heuristic_fallback' : 'decision_model',
        }),
      );
    }
    if (activeBySha.get(job.presetSha256)?.runId === job.runId)
      activeBySha.delete(job.presetSha256);
  };

  const cancelForPreset = (presetId: string, onlyDifferentSha?: string): void => {
    for (const job of [...activeBySha.values()]) {
      if (job.presetId !== presetId) continue;
      if (onlyDifferentSha && job.presetSha256 === onlyDifferentSha) continue;
      cancelJob(job);
    }
  };

  const runSingleEntrySerialized = async (params: {
    readonly req: SmartCompileScheduleRequest;
    readonly preset: NonNullable<ReturnType<TavernAssetStore['getPreset']>>;
    readonly targetPromptId: string;
    readonly decisionRunner: TavernDecisionRunner | undefined;
    readonly preferHeuristicOnly: boolean;
  }): Promise<SmartCompileRunResult> => {
    const { req, preset, targetPromptId, decisionRunner, preferHeuristicOnly } = params;
    const controller = new AbortController();
    const handle: ActiveSingleEntry = {
      presetId: preset.id,
      presetSha256: preset.sha256,
      controller,
    };
    activeSingleEntries.add(handle);
    try {
      return await presetOpQueue.enqueue(preset.id, () =>
        executeSingleEntryCompileAndPersist({
          store,
          closurePromptVersion,
          pushEvent,
          preset,
          projectPath: req.projectPath,
          targetPromptId,
          decisionRunner,
          preferHeuristicOnly,
          signal: controller.signal,
        }),
      );
    } finally {
      activeSingleEntries.delete(handle);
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
    const workCount = useDecisionModel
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
    const totalEntries = useDecisionModel ? Math.max(1, workCount) : 1;
    const progress = createMonotonicProgressEmitter({
      runId,
      presetId: preset.id,
      presetSha256: preset.sha256,
      totalEntries,
      pushEvent,
    });
    const emit = progress.emit;

    const promise = presetOpQueue.enqueue(preset.id, async (): Promise<SmartCompileRunResult> => {
      try {
        if (controller.signal.aborted) {
          throw Object.assign(new Error('tavern-smart-compile-aborted'), { name: 'AbortError' });
        }

        const latestBeforeStart =
          store.getRoutingMatrix(cacheKey) ?? store.findLatestRoutingMatrixForPreset(preset.id);
        if (
          !req.force &&
          isSmartCompileCacheUpToDate(
            latestBeforeStart,
            preset.sha256,
            cacheKey,
            useDecisionModel,
            {
              preset,
              writingRulesSha256: rules.sha256,
              closurePromptVersion,
            },
          )
        ) {
          return {
            matrix: latestBeforeStart,
            cached: true,
            recompiledCount: 0,
            preservedPreviousCache: false,
          };
        }
        const effectiveExisting = latestBeforeStart ?? existing;
        const existingSameShaAtStart =
          effectiveExisting && effectiveExisting.presetSha256 === preset.sha256
            ? effectiveExisting
            : null;

        emit('running', 0, useDecisionModel ? 'decision_model' : 'heuristic_fallback');

        const matrixOut = await compileRoleRoutingMatrix({
          preset,
          writingRulesSha256: rules.sha256,
          writingRulesSummary: rules.summary,
          closurePromptVersion,
          rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
          decisionRunner: useDecisionModel ? decisionRunner : undefined,
          preferHeuristicOnly: !useDecisionModel,
          previousMatrix: effectiveExisting,
          forceRecompile: req.force,
          matrixUserOverrides: [],
          signal: controller.signal,
          onEntryCompleted: (info) => {
            if (controller.signal.aborted) return;
            const protectDisk = shouldPreserveSuperiorDiskCache({
              existingSameSha: existingSameShaAtStart,
              finalBackend: info.workingBaseMatrix.compilerBackend,
              decisionTotalFailure:
                useDecisionModel && (info.workingBaseMatrix.decisionEntryCount ?? 0) === 0,
            });
            if (!protectDisk) {
              store.writeRoutingMatrixCache(info.workingBaseMatrix, { expectedCacheKey: cacheKey });
            }
            if (useDecisionModel) {
              emit(
                'running',
                info.completed,
                info.usedDecisionModel ? 'decision_model' : 'heuristic_fallback',
                {
                  updatedEntryId: info.entryId,
                  updatedAnnotation: info.annotation,
                },
              );
            }
          },
        });
        if (controller.signal.aborted) {
          throw Object.assign(new Error('tavern-smart-compile-aborted'), { name: 'AbortError' });
        }

        const totalDecisionCount = matrixOut.decisionEntryCount;
        const totalFallbackCount = useDecisionModel
          ? matrixOut.fallbackBlockCount
          : matrixOut.prescreenSummary.classified;
        const lastCompileErrorCode = matrixOut.lastCompileErrorCode;
        const finalBackend = matrixOut.baseMatrix.compilerBackend;
        const compileStatus = matrixOut.baseMatrix.compileStatus ?? 'heuristic_only';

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

        if (decisionTotalFailure && decisionRunner) {
          cooldown.recordFailure(preset.sha256, decisionRunner);
        } else if (totalDecisionCount > 0) {
          cooldown.clear(preset.sha256);
        }

        const persisted = preservedPreviousCache
          ? existingSameSha!
          : store.writeRoutingMatrixCache(matrixOut.baseMatrix, { expectedCacheKey: cacheKey });

        pushSmartCompileDiagnostic({
          diagnostics,
          pushEvent,
          projectPath: req.projectPath,
          decisionTotalFailure,
          lastCompileErrorCode,
          preservedPreviousCache,
          persisted,
          compileStatus,
          totalDecisionCount,
          totalFallbackCount,
          activePromptCount: matrixOut.prescreenSummary.classified,
        });
        emit('completed', totalEntries, persisted.compilerBackend, {
          ...(decisionTotalFailure && lastCompileErrorCode ? { error: lastCompileErrorCode } : {}),
        });
        return {
          matrix: persisted,
          cached: false,
          recompiledCount: matrixOut.recompiledCount,
          preservedPreviousCache,
        };
      } catch (err) {
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError'))
          throw err;
        emit('failed', progress.getLastCompleted(), 'heuristic_fallback', { error: errMsg(err) });
        throw err;
      } finally {
        if (activeBySha.get(preset.sha256)?.runId === runId) activeBySha.delete(preset.sha256);
      }
    });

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
      if (!preferHeuristicOnly && !decisionRunner)
        return { started: false, reason: 'no_decision_model' };
      const preset = safeCall(() => store.getPreset(req.presetId));
      if (!preset) return { started: false, reason: 'preset_not_found' };

      if (req.force) {
        cooldown.clear(preset.sha256);
        cancelForPreset(preset.id);
      } else {
        if (activeBySha.has(preset.sha256)) return { started: false, reason: 'already_running' };
        if (decisionRunner && cooldown.isActive(preset.sha256, decisionRunner))
          return { started: false, reason: 'cooldown' };
      }

      const { rules, cacheKey } = resolveSmartCompileCacheInput({
        preset,
        projectPath: req.projectPath,
        closurePromptVersion,
      });
      const exact = store.getRoutingMatrix(cacheKey);
      if (
        !req.force &&
        isSmartCompileCacheUpToDate(exact, preset.sha256, cacheKey, !preferHeuristicOnly, {
          preset,
          writingRulesSha256: rules.sha256,
          closurePromptVersion,
        })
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

      if (req.targetPromptId) {
        return await runSingleEntrySerialized({
          req,
          preset,
          targetPromptId: req.targetPromptId,
          decisionRunner,
          preferHeuristicOnly: !useDecisionModel,
        });
      }

      if (req.force) {
        cooldown.clear(preset.sha256);
        cancelForPreset(preset.id);
      } else {
        const running = activeBySha.get(preset.sha256);
        if (running && (!running.preferHeuristicOnly || preferHeuristicOnly))
          return await running.promise;
      }

      const { rules, cacheKey } = resolveSmartCompileCacheInput({
        preset,
        projectPath: req.projectPath,
        closurePromptVersion,
      });
      const exact = store.getRoutingMatrix(cacheKey);
      if (
        !req.force &&
        isSmartCompileCacheUpToDate(exact, preset.sha256, cacheKey, useDecisionModel, {
          preset,
          writingRulesSha256: rules.sha256,
          closurePromptVersion,
        })
      ) {
        return { matrix: exact, cached: true, recompiledCount: 0, preservedPreviousCache: false };
      }
      const existing = exact ?? store.findLatestRoutingMatrixForPreset(preset.id);
      cancelForPreset(preset.id);
      return await launchJob({
        req,
        preset,
        decisionRunner,
        preferHeuristicOnly: !useDecisionModel,
        existing,
        cacheKey,
        rules,
      }).promise;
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
      for (const single of [...activeSingleEntries]) {
        const matchSha = !target?.presetSha256 || single.presetSha256 === target.presetSha256;
        const matchId = !target?.presetId || single.presetId === target.presetId;
        if (matchSha && matchId && !single.controller.signal.aborted) {
          single.controller.abort();
          count += 1;
        }
      }
      return count;
    },

    isRunning: (presetSha256) => activeBySha.has(presetSha256),
    clearCooldown: cooldown.clear,
    async waitForIdle() {
      while (activeBySha.size > 0 || presetOpQueue.size() > 0) {
        await Promise.allSettled([
          ...[...activeBySha.values()].map((j) => j.promise),
          ...presetOpQueue.values(),
        ]);
      }
    },
    disposeAll() {
      for (const job of [...activeBySha.values()]) cancelJob(job);
      for (const single of [...activeSingleEntries]) {
        if (!single.controller.signal.aborted) single.controller.abort();
      }
    },
  };
}
