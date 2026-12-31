import { generateL5Text } from '@closure/shell-core/core/l5CreativePorts';
import { isCliProtocol, type ModelConfig, type ModelRef } from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { isLocalLoopbackProviderUrl } from '@closure/pi-runtime-host/model/localRuntimeProbe';
import { resolveEnhancedSafetyFallbackModelRef } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSafetyFallback';
import {
  isProjectLocalOnly,
  scopeConfigForLocalOnly,
} from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import type { TavernPromptNovelizeTextFn } from '../compiler';

function readConfigSafe(readConfig?: () => ModelConfig): ModelConfig | undefined {
  try {
    return (readConfig ?? readModelConfigFromDisk)();
  } catch {
    return undefined;
  }
}

function isEligibleNovelizeTextKey(key: ModelConfig['keys'][number]): boolean {
  if (key.decision) return false;
  if (isCliProtocol(key.protocol)) return false;
  if (key.protocol === 'openai-chatgpt' || (key.protocol as string) === 'chatgpt-plan') {
    return false;
  }
  const hasApiKey = typeof key.apiKey === 'string' && key.apiKey.trim().length > 0;
  const isLoopback = Boolean(key.baseUrl && isLocalLoopbackProviderUrl(key.baseUrl));
  const hasVertexCredential = key.google?.channel === 'vertex' && Boolean(key.google.credentialRef);
  return hasApiKey || isLoopback || key.localService === true || hasVertexCredential;
}

/**
 * Selects the best enabled text model for minimal sanitized prompt novelization:
 * 1. Local loopback text model (zero cloud refusal risk).
 * 2. Low-moderation / unmoderated enhanced-generation direct/fallback text model.
 * 3. User's regular default chat text model.
 */
export function selectTavernNovelizeModelRef(
  config: ModelConfig,
  projectPath?: string,
): ModelRef | undefined {
  const localOnly = isProjectLocalOnly(projectPath);
  const scopedConfig = scopeConfigForLocalOnly(projectPath, config);
  const keys = Array.isArray(scopedConfig.keys) ? scopedConfig.keys : [];
  const enabledTextOn = (k: ModelConfig['keys'][number]) =>
    isEligibleNovelizeTextKey(k)
      ? k.models.find((m) => m.enabled !== false && m.capability === 'text')
      : undefined;
  const isEligibleRef = (ref: ModelRef): boolean => {
    const key = keys.find((k) => k.id === ref.keyId);
    if (!key || !isEligibleNovelizeTextKey(key)) return false;
    return key.models.some(
      (m) => m.id === ref.modelId && m.enabled !== false && m.capability === 'text',
    );
  };

  for (const key of keys) {
    if (!key.baseUrl || !isLocalLoopbackProviderUrl(key.baseUrl)) continue;
    const model = enabledTextOn(key);
    if (model) return { keyId: key.id, modelId: model.id };
  }

  const enhancedFallback = resolveEnhancedSafetyFallbackModelRef(undefined, scopedConfig, 'r18', {
    localOnly,
  });
  if (enhancedFallback && isEligibleRef(enhancedFallback)) return enhancedFallback;

  for (const tag of ['unmoderated', 'low-moderation'] as const) {
    for (const key of keys) {
      if (key.providerTag !== tag) continue;
      const model = enabledTextOn(key);
      if (model) return { keyId: key.id, modelId: model.id };
    }
  }

  const preferredSlots = ['dialogue', 'writer-draft', 'dispatch', 'writer-selfcheck'] as const;
  for (const slot of preferredSlots) {
    const raw = (scopedConfig.taskModels as Record<string, unknown> | undefined)?.[slot];
    if (raw && typeof raw === 'object' && 'keyId' in raw && 'modelId' in raw) {
      const ref = raw as ModelRef;
      if (isEligibleRef(ref)) return { keyId: ref.keyId, modelId: ref.modelId };
    }
  }
  for (const key of keys) {
    const model = enabledTextOn(key);
    if (model) return { keyId: key.id, modelId: model.id };
  }
  return undefined;
}

/**
 * Default text-rewriter runner for `preview_novelize_prompt`.
 * Always passes `tavern: { bypass: true }` to `handleGenerateText` to prevent recursive interception.
 */
export function createDefaultTavernNovelizeTextRunner(options?: {
  readonly readConfig?: () => ModelConfig;
  readonly projectPath?: string;
}): TavernPromptNovelizeTextFn {
  return async (input) => {
    const { systemPrompt, userPrompt, signal } = input;
    const projectPath =
      (input as { readonly projectPath?: string }).projectPath ?? options?.projectPath;
    const config = readConfigSafe(options?.readConfig);
    if (!config) return null;
    const ref = selectTavernNovelizeModelRef(config, projectPath);
    if (!ref) return null;
    const res = await generateL5Text(
      {
        ref,
        request: {
          model: ref.modelId,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.2,
        },
      },
      signal,
      undefined,
      undefined,
      { bypass: true },
      projectPath ? { projectPath } : undefined,
    );
    return {
      text: res.text,
      backendName: `${ref.keyId}:${ref.modelId}`,
    };
  };
}
