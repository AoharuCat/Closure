import { randomUUID } from 'node:crypto';
import type { TavernCompatPushEvent, TavernMatrixProgressEvent } from '@closure/shared-contracts';
import {
  MATRIX_COMPILER_RUBRIC_VERSION,
  attachSmartAnnotationsToMatrix,
  compileRoleRoutingMatrix,
  compileSmartAnnotationsWithDecisionModel,
  computeMatrixCacheKey,
  isMatrixNeedsSmartUpgrade,
  type TavernDecisionRunner,
} from '../compiler';
import type { TavernAssetStore } from './assetStore';
import type { TavernDiagnosticRingBuffer } from './diagnosticRingBuffer';
import { errMsg, readWritingRulesDigest, safeCall } from './runtimeSupport';
import { deriveSafeTavernProjectId } from './storageGuards';

export interface SmartCompileScheduleRequest {
  readonly presetId: string;
  readonly projectPath?: string;
  readonly force?: boolean;
}

export interface SmartCompileScheduleResult {
  readonly started: boolean;
  readonly reason:
    | 'started'
    | 'no_decision_model'
    | 'preset_not_found'
    | 'already_running'
    | 'up_to_date';
}

export interface TavernSmartCompileSchedulerDeps {
  readonly store: TavernAssetStore;
  readonly diagnostics: TavernDiagnosticRingBuffer;
  readonly closurePromptVersion: string;
  readonly getDecisionRunner?: () => TavernDecisionRunner | undefined;
  readonly pushEvent: (event: TavernCompatPushEvent) => void;
}

interface ActiveJob {
  readonly presetId: string;
  readonly presetSha256: string;
  readonly controller: AbortController;
  readonly promise: Promise<void>;
}

export interface TavernSmartCompileScheduler {
  schedule(req: SmartCompileScheduleRequest): SmartCompileScheduleResult;
  cancel(target?: { readonly presetId?: string; readonly presetSha256?: string }): number;
  isRunning(presetSha256: string): boolean;
  waitForIdle(): Promise<void>;
  disposeAll(): void;
}

function makeProgressEvent(
  presetId: string,
  presetSha256: string,
  status: TavernMatrixProgressEvent['status'],
  completedEntries: number,
  totalEntries: number,
  backend: TavernMatrixProgressEvent['backend'],
  error?: string,
): TavernMatrixProgressEvent {
  return {
    type: 'matrix_progress',
    kind: 'matrix_progress',
    presetId,
    presetSha256,
    status,
    completedEntries,
    totalEntries,
    backend,
    ...(error ? { error } : {}),
  };
}

/**
 * Background streaming smart-compile scheduler deduplicated by `presetSha256`.
 * Upgrades `heuristic_fallback` or legacy v1 routing caches using the local/unmoderated
 * decision model WITHOUT ever mutating user `promptEnabledOverrides`.
 */
export function createTavernSmartCompileScheduler(
  deps: TavernSmartCompileSchedulerDeps,
): TavernSmartCompileScheduler {
  const { store, diagnostics, closurePromptVersion, pushEvent } = deps;
  const activeBySha = new Map<string, ActiveJob>();

  const cancelJob = (job: ActiveJob): void => {
    if (!job.controller.signal.aborted) {
      job.controller.abort();
      pushEvent(
        makeProgressEvent(job.presetId, job.presetSha256, 'cancelled', 0, 0, 'decision_model'),
      );
    }
    activeBySha.delete(job.presetSha256);
  };

  return {
    schedule(req): SmartCompileScheduleResult {
      const decisionRunner = safeCall(() => deps.getDecisionRunner?.());
      if (!decisionRunner) return { started: false, reason: 'no_decision_model' };

      const preset = safeCall(() => store.getPreset(req.presetId));
      if (!preset) return { started: false, reason: 'preset_not_found' };

      if (activeBySha.has(preset.sha256)) {
        return { started: false, reason: 'already_running' };
      }

      const rules = readWritingRulesDigest(req.projectPath);
      const cacheKey = computeMatrixCacheKey({
        presetSha256: preset.sha256,
        writingRulesSha256: rules.sha256,
        closurePromptVersion,
        rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
      });
      const existing =
        store.getRoutingMatrix(cacheKey) ?? store.findLatestRoutingMatrixForPreset(preset.id);
      if (!req.force && !isMatrixNeedsSmartUpgrade(existing, preset.sha256)) {
        return { started: false, reason: 'up_to_date' };
      }

      // Cancel stale sha runs for the same presetId before launching the latest version.
      for (const job of [...activeBySha.values()]) {
        if (job.presetId === preset.id && job.presetSha256 !== preset.sha256) {
          cancelJob(job);
        }
      }

      const controller = new AbortController();
      const totalEntries = preset.prompts.length;
      const promise = (async () => {
        try {
          pushEvent(
            makeProgressEvent(
              preset.id,
              preset.sha256,
              'running',
              0,
              totalEntries,
              'decision_model',
            ),
          );
          const matrixOut = await compileRoleRoutingMatrix({
            preset,
            writingRulesSha256: rules.sha256,
            writingRulesSummary: rules.summary,
            closurePromptVersion,
            rubricVersion: MATRIX_COMPILER_RUBRIC_VERSION,
            decisionRunner,
            previousMatrix: existing,
            forceRecompile: req.force,
            matrixUserOverrides: [],
            signal: controller.signal,
            onProgress: (p) => {
              if (controller.signal.aborted) return;
              pushEvent(
                makeProgressEvent(
                  preset.id,
                  preset.sha256,
                  'running',
                  Math.min(p.completed, totalEntries),
                  totalEntries,
                  p.backend,
                ),
              );
            },
          });
          if (controller.signal.aborted) return;

          const annotOut = await compileSmartAnnotationsWithDecisionModel({
            preset,
            decisionRunner,
            signal: controller.signal,
            onProgress: (ev) => {
              if (!controller.signal.aborted && ev.status === 'running') pushEvent(ev);
            },
          });
          if (controller.signal.aborted || annotOut.aborted) return;

          const upgraded = attachSmartAnnotationsToMatrix(
            matrixOut.baseMatrix,
            annotOut.annotations,
          );
          store.saveRoutingMatrix(upgraded);
          const entry = diagnostics.push({
            id: `diag_${randomUUID()}`,
            timestamp: new Date().toISOString(),
            ...(req.projectPath ? { projectId: deriveSafeTavernProjectId(req.projectPath) } : {}),
            level: 'info',
            stage: 'matrix_compile',
            message: `Smart background compile completed (${upgraded.compilerBackend}, decisionAnnotated=${annotOut.decisionCount}, heuristic=${annotOut.heuristicCount})`,
            l1ActivePromptCount: totalEntries,
          });
          pushEvent({ type: 'diagnostic', entry });
          pushEvent(
            makeProgressEvent(
              preset.id,
              preset.sha256,
              'completed',
              totalEntries,
              totalEntries,
              upgraded.compilerBackend,
            ),
          );
        } catch (err) {
          if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
            return;
          }
          pushEvent(
            makeProgressEvent(
              preset.id,
              preset.sha256,
              'failed',
              0,
              totalEntries,
              'heuristic_fallback',
              errMsg(err),
            ),
          );
        } finally {
          if (activeBySha.get(preset.sha256)?.controller === controller) {
            activeBySha.delete(preset.sha256);
          }
        }
      })();

      activeBySha.set(preset.sha256, {
        presetId: preset.id,
        presetSha256: preset.sha256,
        controller,
        promise,
      });
      return { started: true, reason: 'started' };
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

    async waitForIdle() {
      const pending = [...activeBySha.values()].map((j) => j.promise);
      if (pending.length > 0) await Promise.allSettled(pending);
    },

    disposeAll() {
      for (const job of [...activeBySha.values()]) cancelJob(job);
    },
  };
}
