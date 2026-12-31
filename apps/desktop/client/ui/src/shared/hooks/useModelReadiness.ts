/**
 * Single source of truth for frontend model readiness across:
 *   1. Text / image LLM providers (`modelConfig`)
 *   2. Local embedding backend & runtime (`localEmbeddingStatus`)
 *   3. Local reranker runtime (`rerankerResourceSnapshot`)
 *   4. Managed local llama.cpp auxiliary decision runtime (`localLlamaResourcesApi`)
 *
 * Returns structured readiness flags and i18n-key guidance items (zero hardcoded
 * natural language strings) for consumption by W4B UI surfaces and feature pages.
 */

import { useEffect, useMemo, useState } from 'react';
import type {
  EmbeddingSettingsStatus,
  LocalLlamaResourceStatus,
  ModelConfig,
  RerankerResourceSnapshot,
} from '@closure/shared-contracts';
import {
  createDefaultLocalLlamaStatus,
  getLocalLlamaStatus,
  onLocalLlamaProgress,
} from '../api/localLlamaResources';
import {
  hasUserConfiguredModelKeys,
  isAutoProvisionedAntigravityKey,
  isManagedLocalDecisionKey,
} from '../model/antigravityAutoProvisionState';
import { useAppStore } from '../store/appStore';
import { useLocalEmbeddingStore } from '../store/localEmbeddingStore';
import { useRerankerResourceStore } from '../store/rerankerResourceStore';
import type { SettingsSection } from '../store/panelsSlice';
import { hasDesktopMethod } from '../api/callDesktop';

export type ModelReadinessOverall = 'ready' | 'degraded' | 'missing' | 'loading';

export interface ModelMissingGuidanceItem {
  readonly id: 'text-model' | 'embedding' | 'reranker' | 'local-llama';
  readonly severity: 'blocking' | 'recommended';
  readonly targetSettingsSection: SettingsSection;
  readonly titleKey: string;
  readonly actionKey: string;
}

export interface ModelReadinessSnapshot {
  readonly overall: ModelReadinessOverall;
  readonly textModel: {
    readonly ready: boolean;
    readonly configuredKeyCount: number;
    readonly enabledTextModelCount: number;
    readonly hasUserConfiguredKey: boolean;
    readonly hasAutoProvisionedKey: boolean;
  };
  readonly imageModel: {
    readonly ready: boolean;
    readonly enabledImageModelCount: number;
  };
  readonly embedding: {
    readonly ready: boolean;
    readonly backend: 'remote' | 'local' | 'unknown';
    readonly phase: string;
    readonly available: boolean;
    readonly reading: boolean;
    readonly error: string | null;
  };
  readonly reranker: {
    readonly ready: boolean;
    readonly state: string;
    readonly available: boolean;
    readonly reading: boolean;
    readonly error: string | null;
  };
  readonly localLlama: {
    readonly ready: boolean;
    readonly state: string;
    readonly available: boolean;
    readonly weightsPresent: boolean;
    readonly error: string | null;
  };
  readonly missingGuidance: readonly ModelMissingGuidanceItem[];
}

export interface DeriveModelReadinessInput {
  readonly modelConfig?: ModelConfig;
  readonly localEmbeddingStatus?: EmbeddingSettingsStatus | null;
  readonly localEmbeddingReading?: boolean;
  readonly localEmbeddingError?: string | null;
  readonly rerankerResourceSnapshot?: RerankerResourceSnapshot | null;
  readonly rerankerResourceReading?: boolean;
  readonly rerankerResourceError?: string | null;
  readonly localLlamaStatus?: LocalLlamaResourceStatus | null;
}

export function deriveModelReadiness(input: DeriveModelReadinessInput): ModelReadinessSnapshot {
  const keys = input.modelConfig?.keys ?? [];
  let configuredKeyCount = 0;
  let enabledTextModelCount = 0;
  let enabledImageModelCount = 0;
  let hasAutoProvisionedKey = false;

  for (const key of keys) {
    if (isAutoProvisionedAntigravityKey(key)) {
      hasAutoProvisionedKey = true;
    }
    if (!isManagedLocalDecisionKey(key)) {
      configuredKeyCount += 1;
    }
    for (const model of key.models ?? []) {
      if (!model.enabled) continue;
      if (model.capability === 'image') {
        enabledImageModelCount += 1;
      } else if (model.capability === 'text' && !isManagedLocalDecisionKey(key)) {
        enabledTextModelCount += 1;
      }
    }
  }

  const hasUserConfiguredKey = hasUserConfiguredModelKeys(input.modelConfig);
  const textReady = enabledTextModelCount > 0;
  const imageReady = enabledImageModelCount > 0;

  // Embedding readiness
  const emb = input.localEmbeddingStatus ?? null;
  const embBackend: 'remote' | 'local' | 'unknown' = emb?.backend ?? 'unknown';
  const embPhase = emb
    ? emb.backend === 'local'
      ? emb.runtime.phase
      : emb.activation.phase
    : input.localEmbeddingReading
      ? 'loading'
      : 'unknown';
  const embReady =
    emb !== null &&
    (emb.backend === 'remote'
      ? emb.activation.phase === 'active' ||
        emb.activation.phase === 'provider-active' ||
        emb.vectorAdmission
      : emb.runtime.phase === 'ready' ||
        emb.artifacts.phase === 'downloaded' ||
        emb.activation.phase === 'active');
  const embAvailable = emb !== null && emb.runtime.phase !== 'unavailable';
  const embError =
    input.localEmbeddingError ?? emb?.runtime.errorCode ?? emb?.artifacts.errorCode ?? null;

  // Reranker readiness
  const rerank = input.rerankerResourceSnapshot ?? null;
  const rerankState = rerank?.state ?? (input.rerankerResourceReading ? 'checking' : 'unknown');
  const rerankReady = rerank !== null && (rerank.state === 'ready' || rerank.state === 'loaded');
  const rerankAvailable = rerank !== null ? rerank.runtimeAvailable !== false : false;
  const rerankError = input.rerankerResourceError ?? rerank?.error ?? null;

  // Local Llama auxiliary decision runtime readiness
  const llama = input.localLlamaStatus ?? null;
  const llamaState = llama?.state ?? 'unknown';
  const llamaReady =
    llama !== null &&
    (llama.state === 'ready' || llama.state === 'loaded' || llama.state === 'downloaded');
  const llamaAvailable = llama !== null && llama.serverAvailable !== false;
  const llamaWeightsPresent = Boolean(llama?.weightsPresent);
  const llamaError = llama?.error ?? null;

  const missingGuidance: ModelMissingGuidanceItem[] = [];
  if (!textReady) {
    missingGuidance.push({
      id: 'text-model',
      severity: 'blocking',
      targetSettingsSection: 'model',
      titleKey: 'settings.modelReadiness.missingTextModelTitle',
      actionKey: 'settings.modelReadiness.configureModelAction',
    });
  }
  if (emb && !embReady && embPhase !== 'loading') {
    missingGuidance.push({
      id: 'embedding',
      severity: 'recommended',
      targetSettingsSection: 'kb-index',
      titleKey: 'settings.modelReadiness.missingEmbeddingTitle',
      actionKey: 'settings.modelReadiness.configureEmbeddingAction',
    });
  }
  if (rerank && !rerankReady && rerankState !== 'downloading' && rerankState !== 'loading') {
    missingGuidance.push({
      id: 'reranker',
      severity: 'recommended',
      targetSettingsSection: 'kb-index',
      titleKey: 'settings.modelReadiness.missingRerankerTitle',
      actionKey: 'settings.modelReadiness.configureRerankerAction',
    });
  }
  if (
    llama &&
    !llamaReady &&
    llamaState !== 'downloading' &&
    llamaState !== 'loading' &&
    llamaState !== 'checking'
  ) {
    missingGuidance.push({
      id: 'local-llama',
      severity: 'recommended',
      targetSettingsSection: 'model',
      titleKey: 'settings.modelReadiness.missingLocalLlamaTitle',
      actionKey: 'settings.modelReadiness.configureLocalLlamaAction',
    });
  }

  let overall: ModelReadinessOverall;
  if (!textReady) {
    overall = 'missing';
  } else if (
    input.localEmbeddingReading ||
    input.rerankerResourceReading ||
    embPhase === 'loading' ||
    rerankState === 'loading' ||
    rerankState === 'downloading' ||
    llamaState === 'loading' ||
    llamaState === 'downloading'
  ) {
    overall = 'loading';
  } else if (missingGuidance.length > 0 || Boolean(embError) || Boolean(rerankError)) {
    overall = 'degraded';
  } else {
    overall = 'ready';
  }

  return {
    overall,
    textModel: {
      ready: textReady,
      configuredKeyCount,
      enabledTextModelCount,
      hasUserConfiguredKey,
      hasAutoProvisionedKey,
    },
    imageModel: {
      ready: imageReady,
      enabledImageModelCount,
    },
    embedding: {
      ready: embReady,
      backend: embBackend,
      phase: embPhase,
      available: embAvailable,
      reading: Boolean(input.localEmbeddingReading),
      error: embError,
    },
    reranker: {
      ready: rerankReady,
      state: rerankState,
      available: rerankAvailable,
      reading: Boolean(input.rerankerResourceReading),
      error: rerankError,
    },
    localLlama: {
      ready: llamaReady,
      state: llamaState,
      available: llamaAvailable,
      weightsPresent: llamaWeightsPresent,
      error: llamaError,
    },
    missingGuidance,
  };
}

export interface UseModelReadinessOptions {
  /**
   * When true (default), probes `localLlamaResourcesApi.getStatus()` on mount
   * and subscribes to download/load progress updates when the preload bridge is present.
   */
  readonly observeLocalLlama?: boolean;
}

export function useModelReadiness(options?: UseModelReadinessOptions): ModelReadinessSnapshot {
  const observeLocalLlama = options?.observeLocalLlama !== false;
  const modelConfig = useAppStore((s) => s.modelConfig);
  const localEmbeddingStatus = useLocalEmbeddingStore((s) => s.localEmbeddingStatus);
  const localEmbeddingReading = useLocalEmbeddingStore((s) => s.localEmbeddingReading);
  const localEmbeddingError = useLocalEmbeddingStore((s) => s.localEmbeddingError);
  const rerankerResourceSnapshot = useRerankerResourceStore((s) => s.rerankerResourceSnapshot);
  const rerankerResourceReading = useRerankerResourceStore((s) => s.rerankerResourceReading);
  const rerankerResourceError = useRerankerResourceStore((s) => s.rerankerResourceError);

  const [localLlamaStatus, setLocalLlamaStatus] = useState<LocalLlamaResourceStatus | null>(null);

  useEffect(() => {
    if (!observeLocalLlama || typeof window === 'undefined') return;
    if (!hasDesktopMethod('localMl', 'llamaGetStatus')) return;

    let active = true;
    void getLocalLlamaStatus().then((status) => {
      if (active) setLocalLlamaStatus(status);
    });

    const unsub = onLocalLlamaProgress((progress) => {
      if (!active) return;
      setLocalLlamaStatus((prev) => ({
        ...(prev ?? createDefaultLocalLlamaStatus()),
        state: progress.state,
        operationId: progress.operationId,
        receivedBytes: progress.receivedBytes,
        ...(progress.totalBytes !== undefined ? { totalBytes: progress.totalBytes } : {}),
        ...(progress.error !== undefined ? { error: progress.error } : {}),
      }));
    });

    return () => {
      active = false;
      unsub();
    };
  }, [observeLocalLlama]);

  return useMemo(
    () =>
      deriveModelReadiness({
        modelConfig,
        localEmbeddingStatus,
        localEmbeddingReading,
        localEmbeddingError,
        rerankerResourceSnapshot,
        rerankerResourceReading,
        rerankerResourceError,
        localLlamaStatus,
      }),
    [
      modelConfig,
      localEmbeddingStatus,
      localEmbeddingReading,
      localEmbeddingError,
      rerankerResourceSnapshot,
      rerankerResourceReading,
      rerankerResourceError,
      localLlamaStatus,
    ],
  );
}
