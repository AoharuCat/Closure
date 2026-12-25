import {
  isCliProtocol,
  isGoogleProtocol,
  isLocalProviderKey,
  LOCAL_MODEL_PROTOCOLS,
  resolveModelInfoWithDefaults,
  type ModelConfig,
  type ModelRef,
  type ResolvedModel,
  type SlotAssignment,
} from '@closure/shared-contracts';
import { computeClientUserAgentViaPort as computeClientUserAgent } from '@closure/shell-core/core/l3RuntimePorts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { isLocalLoopbackProviderUrl } from '../../model/localRuntimeProbe';
import { googleModelLimits, resolveGoogleConfig } from '../piDurable/googleNative';
import {
  ModelResolutionError,
  registerModelResolutionPorts,
} from '@closure/shell-core/core/modelResolutionPort';

export { ModelResolutionError };

/**
 * Resolve a `{keyId, modelId}` ref to a `ResolvedModel` with decrypted apiKey.
 * When keyId is 'default', uses the first available key with an enabled model.
 */
export function resolveModel(
  ref: ModelRef,
  config: ModelConfig = readModelConfigFromDisk(),
): ResolvedModel {
  let key = config.keys.find((k) => k.id === ref.keyId);
  let modelId = ref.modelId;

  const isDefaultRef = ref.keyId === 'default' || !ref.keyId;
  if (!key && isDefaultRef) {
    for (const k of config.keys) {
      if (k.decision) continue;
      const enabled = k.models.find((m) => m.enabled !== false && m.capability !== 'decision');
      if (enabled) {
        key = k;
        if (modelId === 'default' || !modelId) modelId = enabled.id;
        break;
      }
    }
  }

  if (!key) {
    throw new ModelResolutionError(`Model ref points to unknown key '${ref.keyId}'`);
  }
  if (key.decision) throw new ModelResolutionError('decision-model-requires-decision-gateway');

  let model = key.models.find((m) => m.id === modelId);
  if (!model && isDefaultRef) {
    model = key.models.find((m) => m.enabled !== false && m.capability !== 'decision');
  }
  if (!model) {
    throw new ModelResolutionError(`Model '${modelId}' not found in key '${key.name}'`);
  }
  if (model.capability === 'decision')
    throw new ModelResolutionError('decision-model-requires-decision-gateway');
  if (key.protocol === 'codex-cli' && (isDefaultRef || model.capability !== 'image')) {
    throw new ModelResolutionError('codex-cli-retired-manual-reselect');
  }
  if (model.enabled === false) {
    throw new ModelResolutionError(
      `Model '${model.alias || model.id}' is disabled in key '${key.name}'. Select an enabled model.`,
    );
  }
  if (
    !isCliProtocol(key.protocol) &&
    !isGoogleProtocol(key.protocol) &&
    key.protocol !== 'openai-chatgpt'
  ) {
    if (!key.baseUrl || key.baseUrl.trim().length === 0) {
      throw new ModelResolutionError(
        `HTTP-form key '${key.name}' is missing its baseUrl — fix the key in settings`,
      );
    }
    const keylessLocal =
      isLocalLoopbackProviderUrl(key.baseUrl) ||
      (key.localService === true && LOCAL_MODEL_PROTOCOLS.has(key.protocol));
    if ((!key.apiKey || key.apiKey.trim().length === 0) && !keylessLocal) {
      throw new ModelResolutionError(
        `HTTP-form key '${key.name}' is missing its apiKey — fix the key in settings`,
      );
    }
  }
  const info = resolveModelInfoWithDefaults(model.id, model.defaults);
  const googleConfig = isGoogleProtocol(key.protocol) ? resolveGoogleConfig(key) : undefined;
  return {
    keyId: key.id,
    modelId: model.id,
    protocol: key.protocol,
    baseUrl: key.baseUrl ?? '',
    apiKey: key.apiKey ?? '',
    ...(googleConfig ?? {}),
    capability: model.capability,
    ...(info.thinking ? { thinkingKind: info.thinking } : {}),
    ...(googleConfig
      ? { limits: googleModelLimits(model.id, googleConfig.google, model.defaults) }
      : info.limits
        ? { limits: info.limits }
        : {}),
    ...(isCliProtocol(key.protocol) && model.defaults?.maxOutputTokens !== undefined
      ? { configuredMaxOutputTokens: model.defaults.maxOutputTokens }
      : {}),
    ...(info.vision === undefined ? {} : { vision: info.vision }),
    ...(isCliProtocol(key.protocol)
      ? {
          ...(key.cliExecutable === undefined ? {} : { cliExecutable: key.cliExecutable }),
          ...(key.cliConfigRef === undefined ? {} : { cliConfigRef: key.cliConfigRef }),
        }
      : {}),
    ...(key.customHeaders && Object.keys(key.customHeaders).length > 0
      ? { customHeaders: key.customHeaders }
      : {}),
    ...(key.clientIdentity && !isCliProtocol(key.protocol)
      ? { clientUserAgent: computeClientUserAgent(key.clientIdentity) }
      : {}),
    ...(model.extraBody && Object.keys(model.extraBody).length > 0
      ? { extraBody: model.extraBody }
      : {}),
    ...(model.defaults?.temperature !== undefined
      ? { defaultTemperature: model.defaults.temperature }
      : {}),
    ...(model.defaults?.topP !== undefined ? { defaultTopP: model.defaults.topP } : {}),
    ...(model.defaults?.frequencyPenalty !== undefined
      ? { defaultFrequencyPenalty: model.defaults.frequencyPenalty }
      : {}),
    ...(model.defaults?.presencePenalty !== undefined
      ? { defaultPresencePenalty: model.defaults.presencePenalty }
      : {}),
    ...(key.timeoutSeconds !== undefined ? { timeoutSeconds: key.timeoutSeconds } : {}),
    ...(config.requestTimeoutPolicy ? { requestTimeoutPolicy: config.requestTimeoutPolicy } : {}),
    ...(key.verifySsl !== undefined ? { verifySsl: key.verifySsl } : {}),
    ...(key.streamingDisabled !== undefined ? { streamingDisabled: key.streamingDisabled } : {}),
    ...(key.localService === true && LOCAL_MODEL_PROTOCOLS.has(key.protocol)
      ? { localService: true as const }
      : {}),
  };
}

/** Resolve the configured default identity; the host selects its qualified physical carrier. */
export function resolveDefaultNativeModelRef(
  config: ModelConfig = readModelConfigFromDisk(),
  opts?: { readonly localOnly?: boolean },
): ModelRef {
  for (const key of config.keys) {
    if (key.decision) continue;
    if (opts?.localOnly && !isLocalProviderKey(key)) continue;
    const enabled = key.models.find((m) => m.enabled !== false && m.capability !== 'decision');
    if (enabled) {
      if (key.protocol === 'codex-cli')
        throw new ModelResolutionError('codex-cli-retired-manual-reselect');
      return { keyId: key.id, modelId: enabled.id };
    }
  }
  throw new ModelResolutionError('No enabled model available for native lanes');
}

/**
 * Runtime-only enrichment of a `SlotAssignment` with key-level `contextWindowTokens` and
 * authoritative `protocol` (falling back to the first enabled non-decision key on default refs).
 */
export function enrichSlotAssignment(
  assignment: SlotAssignment | undefined,
  config?: ModelConfig,
): SlotAssignment | undefined {
  if (!assignment) return assignment;
  const cfg = config ?? readModelConfigFromDisk();
  const isDefaultRef = assignment.keyId === 'default' || !assignment.keyId;
  const key =
    cfg.keys.find((k) => k.id === assignment.keyId) ??
    (isDefaultRef
      ? cfg.keys.find(
          (k) =>
            !k.decision && k.models.some((m) => m.enabled !== false && m.capability !== 'decision'),
        )
      : undefined);
  const override = key?.models.find((m) => m.id === assignment.modelId)?.defaults?.contextWindow;
  const validOverride = override !== undefined && Number.isInteger(override) && override > 0;
  const protocol = key?.protocol;
  if (!validOverride && !protocol) return assignment;
  return {
    ...assignment,
    ...(validOverride ? { contextWindowTokens: override } : {}),
    ...(protocol ? { protocol } : {}),
  };
}

/** Resolve the embedding model for KB indexing; never throws and returns null when unavailable. */
export function resolveEmbeddingModel(
  config?: ModelConfig,
  opts?: { readonly localOnly?: boolean },
): ResolvedModel | null {
  const cfg = config ?? readModelConfigFromDisk();
  const localOnly = opts?.localOnly === true;
  const accepts = (resolved: ResolvedModel): boolean =>
    !localOnly ||
    cfg.keys.some((key) => key.id === resolved.keyId && !key.decision && isLocalProviderKey(key));

  if (cfg.embeddingModel) {
    try {
      const resolved = resolveModel(cfg.embeddingModel, cfg);
      if (accepts(resolved)) return resolved;
    } catch {
      // fall through to auto-detect
    }
  }

  for (const key of cfg.keys) {
    if (localOnly && (key.decision || !isLocalProviderKey(key))) continue;
    for (const m of key.models) {
      if (m.enabled !== false && m.capability === 'embedding') {
        try {
          return resolveModel({ keyId: key.id, modelId: m.id }, cfg);
        } catch {
          // keep scanning
        }
      }
    }
  }

  return null;
}

const SUMMARY_TASK_SLOT_PRIORITY = ['extraction', 'writer-selfcheck', 'dialogue'] as const;

/** Resolve the summary model for index-time one-line summary generation; never throws. */
export function resolveSummaryModel(
  config?: ModelConfig,
  opts?: { readonly localOnly?: boolean },
): ResolvedModel | null {
  const cfg = config ?? readModelConfigFromDisk();
  const localOnly = opts?.localOnly === true;

  const tryResolveTextModelRef = (ref: ModelRef): ResolvedModel | null => {
    const keyEntry = cfg.keys.find((k) => k.id === ref.keyId);
    if (!keyEntry || keyEntry.decision) return null;
    if (localOnly && !isLocalProviderKey(keyEntry)) return null;
    const modelEntry = keyEntry.models.find((m) => m.id === ref.modelId);
    if (!modelEntry || modelEntry.enabled === false || modelEntry.capability !== 'text') {
      return null;
    }
    try {
      return resolveModel(ref, cfg);
    } catch {
      return null;
    }
  };

  if (cfg.taskModels) {
    for (const slotName of SUMMARY_TASK_SLOT_PRIORITY) {
      const slot = cfg.taskModels[slotName];
      if (!slot) continue;
      const primary = tryResolveTextModelRef({ keyId: slot.keyId, modelId: slot.modelId });
      if (primary) return primary;
      if (Array.isArray(slot.fallbacks)) {
        for (const fb of slot.fallbacks) {
          const fallbackResolved = tryResolveTextModelRef({ keyId: fb.keyId, modelId: fb.modelId });
          if (fallbackResolved) return fallbackResolved;
        }
      }
    }
  }

  for (const key of cfg.keys) {
    for (const m of key.models) {
      if (m.enabled !== false && m.capability === 'text') {
        const resolved = tryResolveTextModelRef({ keyId: key.id, modelId: m.id });
        if (resolved) return resolved;
      }
    }
  }

  return null;
}

/** Resolve the rerank model for the KB retrieval rerank stage; returns null when unavailable. */
export function resolveRerankModel(
  config?: ModelConfig,
  opts?: { readonly localOnly?: boolean },
): ResolvedModel | null {
  const cfg = config ?? readModelConfigFromDisk();
  const localOnly = opts?.localOnly === true;
  if (cfg.rerankBackend === 'local') throw new Error('selected-local-needs-local-resolver');
  const accepts = (resolved: ResolvedModel): boolean =>
    !localOnly ||
    cfg.keys.some((key) => key.id === resolved.keyId && !key.decision && isLocalProviderKey(key));

  if (cfg.rerankModel) {
    try {
      const resolved = resolveModel(cfg.rerankModel, cfg);
      if (accepts(resolved)) return resolved;
    } catch {
      // fall through to auto-detect
    }
  }

  for (const key of cfg.keys) {
    if (localOnly && (key.decision || !isLocalProviderKey(key))) continue;
    for (const m of key.models) {
      if (m.enabled !== false && m.capability === 'rerank') {
        try {
          return resolveModel({ keyId: key.id, modelId: m.id }, cfg);
        } catch {
          // keep scanning
        }
      }
    }
  }

  return null;
}

registerModelResolutionPorts({
  resolveModel: resolveModel as never,
  resolveSummaryModel: resolveSummaryModel as never,
  resolveRerankModel: resolveRerankModel as never,
  resolveEmbeddingModel: resolveEmbeddingModel as never,
});
