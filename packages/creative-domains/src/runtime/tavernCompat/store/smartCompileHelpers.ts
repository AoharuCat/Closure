import {
  TAVERN_SMART_ADAPT_SCHEMA_VERSION,
  type TavernMatrixProgressEvent,
  type TavernRoleRoutingMatrix,
} from '@closure/shared-contracts';
import type { TavernDecisionRunner } from '../compiler';

export function makeMatrixProgressEvent(params: {
  readonly runId: string;
  readonly phase: 'matrix' | 'annotations';
  readonly presetId: string;
  readonly presetSha256: string;
  readonly status: TavernMatrixProgressEvent['status'];
  readonly completedEntries: number;
  readonly totalEntries: number;
  readonly backend: TavernMatrixProgressEvent['backend'];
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
    ...(params.error ? { error: params.error } : {}),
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
): existing is TavernRoleRoutingMatrix {
  if (!existing || existing.presetSha256 !== presetSha256) return false;
  if (existing.cacheKey !== expectedCacheKey) return false;
  if ((existing.smartAdaptSchemaVersion ?? 0) < TAVERN_SMART_ADAPT_SCHEMA_VERSION) return false;
  if (!existing.smartAnnotations) return false;
  if (requireDecisionModel && existing.compilerBackend !== 'decision_model') return false;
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
    existingSameSha.compilerBackend === 'decision_model'
  ) {
    return true;
  }
  const existingHasAnnotations = Boolean(
    existingSameSha.smartAnnotations && Object.keys(existingSameSha.smartAnnotations).length > 0,
  );
  return decisionTotalFailure && existingHasAnnotations;
}
