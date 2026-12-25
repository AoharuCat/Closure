import { lstatSync } from 'node:fs';
import path from 'node:path';
import { resolveHostPathsPort } from '@closure/shell-core/core/hostPathsPort';
import { generateL5Text } from '@closure/shell-core/core/l5CreativePorts';
import {
  LLAMA_DECISION_SOURCE_REVISION,
  parseDecisionResponse,
  prepareDecisionRequest,
} from '@closure/model-protocols';
import { isCliProtocol, type ModelConfig, type ModelRef } from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { H2O_GGUF_FILENAME } from '@closure/shell-core/model/localLlama/h2oCatalogPreset';
import { isLocalLoopbackProviderUrl } from '@closure/pi-runtime-host/model/localRuntimeProbe';
import {
  DEFAULT_OPTIONAL_DECISION_COLD_START_TIMEOUT_MS,
  getOptionalDecisionLocalRuntimeResolver,
  type OptionalDecisionLocalRuntimeSource,
} from '@closure/pi-runtime-host/model/optionalDecisionRunner';
import {
  createSsrfGuardedSystemFetch,
  resolveSystemFetch,
} from '@closure/shell-core/net/systemFetch';
import { resolveEnhancedSafetyFallbackModelRef } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedSafetyFallback';
import {
  isProjectLocalOnly,
  scopeConfigForLocalOnly,
} from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import type { TavernDecisionRunner, TavernPromptNovelizeTextFn } from '../compiler';
import { assertPublicHostnameLexical } from '../sandbox';

const DEFAULT_DECISION_TIMEOUT_MS = 10_000;
const HOSTED_DECISION_TIMEOUT_MS = 15_000;

export interface CreateDefaultTavernDecisionRunnerOptions {
  readonly readConfig?: () => ModelConfig;
  /** Local-only projects only admit loopback/localService hosted decision connections. */
  readonly projectPath?: string;
  readonly localResolver?: ReturnType<typeof getOptionalDecisionLocalRuntimeResolver>;
  readonly fetchImpl?: typeof globalThis.fetch;
  readonly isLocalWeightsInstalled?: () => boolean;
}

function hasLocalLlamaWeightsInstalledSync(): boolean {
  try {
    const userData = resolveHostPathsPort().getUserDataDir();
    if (!userData) return false;
    const weightsPath = path.join(userData, 'local-llama', 'models', H2O_GGUF_FILENAME);
    const stat = lstatSync(weightsPath);
    return stat.isFile() && !stat.isSymbolicLink() && stat.size > 0;
  } catch {
    return false;
  }
}

function unwrapLocalDecisionHandle(source: OptionalDecisionLocalRuntimeSource | unknown) {
  if (!source || typeof source !== 'object') return undefined;
  type Handle = Extract<OptionalDecisionLocalRuntimeSource, { runtime?: unknown }>;
  if ('runtime' in source) {
    const w = source as Handle;
    if (!w.runtime || typeof w.runtime.runDecision !== 'function') return undefined;
    return { runtime: w.runtime, registration: w.registration };
  }
  const d = source as Extract<OptionalDecisionLocalRuntimeSource, { runDecision: unknown }>;
  if (typeof d.runDecision !== 'function') return undefined;
  const registration =
    typeof d.getRegistration === 'function' ? d.getRegistration() : d.registration;
  return { runtime: d, registration };
}

function hasEnsureLoaded(source: unknown): source is {
  readonly ensureLoaded: (
    s?: AbortSignal,
  ) => Promise<OptionalDecisionLocalRuntimeSource | null | undefined>;
} {
  return Boolean(
    source &&
      typeof source === 'object' &&
      'ensureLoaded' in source &&
      typeof (source as { ensureLoaded?: unknown }).ensureLoaded === 'function',
  );
}

function isLocalLlamaDecisionReadySync(
  resolver: NonNullable<ReturnType<typeof getOptionalDecisionLocalRuntimeResolver>>,
  options: CreateDefaultTavernDecisionRunnerOptions | undefined,
  hasExplicitLocalResolver: boolean,
): boolean {
  let probe: unknown;
  try {
    probe = resolver();
  } catch {
    return false;
  }
  if (!probe) return false;
  if (typeof (probe as PromiseLike<unknown>).then === 'function') {
    void Promise.resolve(probe).catch(() => undefined);
    return options?.isLocalWeightsInstalled
      ? options.isLocalWeightsInstalled()
      : hasExplicitLocalResolver;
  }
  if (unwrapLocalDecisionHandle(probe)) return true;
  if (hasEnsureLoaded(probe)) {
    if (options?.isLocalWeightsInstalled) return options.isLocalWeightsInstalled();
    return hasExplicitLocalResolver ? true : hasLocalLlamaWeightsInstalledSync();
  }
  return false;
}

function isSafeDecisionHttpEndpoint(rawUrl: string): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  if (isLocalLoopbackProviderUrl(rawUrl)) return true;
  try {
    assertPublicHostnameLexical(rawUrl);
    return true;
  } catch {
    return false;
  }
}

function readConfigSafe(readConfig?: () => ModelConfig): ModelConfig | undefined {
  try {
    return (readConfig ?? readModelConfigFromDisk)();
  } catch {
    return undefined;
  }
}

function findDecisionModelOnKey(
  key: ModelConfig['keys'][number],
  preferredModelId?: string,
): ModelConfig['keys'][number]['models'][number] | undefined {
  if (preferredModelId) {
    const exact = key.models.find(
      (m) => m.id === preferredModelId && m.enabled !== false && m.capability === 'decision',
    );
    if (exact) return exact;
  }
  return key.models.find((m) => m.enabled !== false && m.capability === 'decision');
}

function selectLocalLlamaDecisionTarget(config: ModelConfig): {
  readonly key: ModelConfig['keys'][number];
  readonly modelId: string;
} | null {
  const keys = Array.isArray(config.keys) ? config.keys : [];
  const pref = config.decisionRouting?.defaultModel;
  if (pref) {
    const key = keys.find(
      (k) =>
        k.id === pref.keyId &&
        k.protocol === 'openai-compatible' &&
        k.decision?.backend === 'llama-systemone',
    );
    const model = key ? findDecisionModelOnKey(key, pref.modelId) : undefined;
    if (key && model) return { key, modelId: model.id };
  }
  const fallbackKey = keys.find(
    (k) =>
      k.protocol === 'openai-compatible' &&
      k.decision?.backend === 'llama-systemone' &&
      k.models.some((m) => m.enabled !== false && m.capability === 'decision'),
  );
  const fallbackModel = fallbackKey ? findDecisionModelOnKey(fallbackKey) : undefined;
  return fallbackKey && fallbackModel ? { key: fallbackKey, modelId: fallbackModel.id } : null;
}

function isEligibleHostedUnmoderatedDecisionKey(key: ModelConfig['keys'][number]): boolean {
  if (key.protocol !== 'openai-compatible') return false;
  if (!key.decision) return false;
  if (key.decision.backend === 'semif' || key.decision.backend === 'llama-systemone') return false;
  if (key.providerTag !== 'unmoderated') return false;
  if (typeof key.apiKey !== 'string' || key.apiKey.trim().length === 0) return false;
  if (!isSafeDecisionHttpEndpoint(key.decision.endpoint)) return false;
  return key.models.some((m) => m.enabled !== false && m.capability === 'decision');
}

function selectHostedUnmoderatedDecisionTarget(config: ModelConfig): {
  readonly key: ModelConfig['keys'][number];
  readonly modelId: string;
} | null {
  const keys = Array.isArray(config.keys) ? config.keys : [];
  const pref = config.decisionRouting?.defaultModel;
  if (pref) {
    const key = keys.find((k) => k.id === pref.keyId && isEligibleHostedUnmoderatedDecisionKey(k));
    const model = key ? findDecisionModelOnKey(key, pref.modelId) : undefined;
    if (key && model) return { key, modelId: model.id };
  }
  const fallbackKey = keys.find((k) => isEligibleHostedUnmoderatedDecisionKey(k));
  const fallbackModel = fallbackKey ? findDecisionModelOnKey(fallbackKey) : undefined;
  return fallbackKey && fallbackModel ? { key: fallbackKey, modelId: fallbackModel.id } : null;
}

/**
 * Single source of truth for tavern-compat `TavernDecisionRunner` resolution:
 * 1. Priority 1: Local `llama-systemone` decision runtime (zero cloud exposure).
 * 2. Priority 2: Hosted HTTP decision connection (`backend !== 'semif'`) ONLY when the user
 *    explicitly tagged the provider key as `providerTag === 'unmoderated'` (reuses `providerTagSchema`).
 * 3. Unmarked or `low-moderation` hosted decision keys are skipped (`undefined`) so tavern
 *    prompt splitting / judging safely degrades to 0-LLM heuristics.
 */
export function createDefaultTavernDecisionRunner(
  options?: CreateDefaultTavernDecisionRunnerOptions,
): TavernDecisionRunner | undefined {
  const config = readConfigSafe(options?.readConfig);
  if (!config) return undefined;

  const hasExplicitLocalResolver = Boolean(options && 'localResolver' in options);
  const resolver = hasExplicitLocalResolver
    ? options?.localResolver
    : getOptionalDecisionLocalRuntimeResolver();
  const localTarget = resolver ? selectLocalLlamaDecisionTarget(config) : null;
  const localDecision = localTarget?.key.decision;
  const localReady =
    Boolean(resolver && localTarget && localDecision?.backend === 'llama-systemone') &&
    isLocalLlamaDecisionReadySync(resolver!, options, hasExplicitLocalResolver);

  if (localReady && resolver && localTarget && localDecision?.backend === 'llama-systemone') {
    const { key, modelId } = localTarget;
    const modelRef: ModelRef = { keyId: key.id, modelId };
    const decisionConfig = localDecision;
    return {
      backend: 'llama-systemone',
      model: modelRef,
      adapterVersion: 'closure-tavern-runtime-v1',
      async run(decisionReq, signal) {
        let rawSource = await Promise.resolve(resolver());
        let handle = unwrapLocalDecisionHandle(rawSource);
        if (!handle && hasEnsureLoaded(rawSource)) {
          const coldCtrl = new AbortController();
          const coldTimer = setTimeout(
            () => coldCtrl.abort(new Error('local-decision-cold-start-timeout')),
            DEFAULT_OPTIONAL_DECISION_COLD_START_TIMEOUT_MS,
          );
          const coldSignal = signal ? AbortSignal.any([signal, coldCtrl.signal]) : coldCtrl.signal;
          try {
            rawSource = await rawSource.ensureLoaded(coldSignal);
          } catch (err) {
            if (coldCtrl.signal.aborted && !signal?.aborted) {
              throw new Error('local-decision-cold-start-timeout');
            }
            throw err;
          } finally {
            clearTimeout(coldTimer);
          }
          if (coldCtrl.signal.aborted && !signal?.aborted) {
            throw new Error('local-decision-cold-start-timeout');
          }
          handle = unwrapLocalDecisionHandle(rawSource);
        }
        if (!handle) throw new Error('local-decision-runtime-not-loaded');
        const llamaPrepare = handle.registration?.llama ?? {
          modelId: modelRef.modelId,
          serverRevision: LLAMA_DECISION_SOURCE_REVISION,
          questionTypes: ['noul', 'choice', 'score'],
          maxChoices: 255,
          imageMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
        };
        const effectiveReq =
          handle.registration?.modelRevision && !decisionReq.modelRevision
            ? { ...decisionReq, modelRevision: handle.registration.modelRevision }
            : decisionReq;
        const prepared = prepareDecisionRequest(
          effectiveReq,
          {
            id: key.id,
            protocol: key.protocol,
            decision: decisionConfig,
            ...(key.apiKey !== undefined ? { apiKey: key.apiKey } : {}),
          },
          { llama: llamaPrepare },
        );
        if (prepared.transport !== 'http') throw new Error('local-decision-unsupported-transport');
        const binding = {
          endpoint: decisionConfig.endpoint,
          ...(effectiveReq.modelRevision ? { modelRevision: effectiveReq.modelRevision } : {}),
          llama: llamaPrepare,
        };
        handle.runtime.assertSelection(binding);
        const timeoutCtrl = new AbortController();
        const timer = setTimeout(
          () => timeoutCtrl.abort(new Error('local-decision-timeout')),
          DEFAULT_DECISION_TIMEOUT_MS,
        );
        const combined = signal
          ? AbortSignal.any([signal, timeoutCtrl.signal])
          : timeoutCtrl.signal;
        try {
          return await handle.runtime.runDecision(
            binding,
            combined,
            async (ownedSignal, privateHeaders, liveEndpoint) => {
              const url = liveEndpoint
                ? new URL(new URL(prepared.url).pathname, liveEndpoint).toString()
                : prepared.url;
              const fetchImpl = options?.fetchImpl ?? resolveSystemFetch();
              if (typeof fetchImpl !== 'function') {
                throw new Error('local-decision-fetch-unavailable');
              }
              const res = await fetchImpl(url, {
                method: prepared.method,
                headers: { ...prepared.headers, ...privateHeaders },
                body: JSON.stringify(prepared.body),
                signal: ownedSignal,
              });
              if (!res.ok) throw new Error(`local-decision-http-${res.status}`);
              return parseDecisionResponse(prepared, await res.json(), {
                resolveNoul: (probability) => probability >= 0.5,
              }).result;
            },
          );
        } catch (err) {
          if (timeoutCtrl.signal.aborted && !signal?.aborted) {
            throw new Error('local-decision-timeout');
          }
          throw err;
        } finally {
          clearTimeout(timer);
        }
      },
    };
  }

  const hostedTarget = selectHostedUnmoderatedDecisionTarget(config);
  const hostedDecision = hostedTarget?.key.decision;
  if (!hostedTarget || !hostedDecision || hostedDecision.backend === 'semif') {
    return undefined;
  }
  // Local-only projects only admit a localService or loopback hosted decision connection.
  const keyIsLocal =
    hostedTarget.key.localService === true || isLocalLoopbackProviderUrl(hostedDecision.endpoint);
  if (isProjectLocalOnly(options?.projectPath) && !keyIsLocal) return undefined;
  const { key, modelId } = hostedTarget;
  const backend = hostedDecision.backend;
  const decisionConfig = hostedDecision;
  const modelRef: ModelRef = { keyId: key.id, modelId };
  return {
    backend,
    model: modelRef,
    adapterVersion: 'closure-tavern-runtime-v1',
    async run(decisionReq, signal) {
      const prepared = prepareDecisionRequest(decisionReq, {
        id: key.id,
        protocol: key.protocol,
        decision: decisionConfig,
        ...(key.apiKey !== undefined ? { apiKey: key.apiKey } : {}),
      });
      if (prepared.transport !== 'http') throw new Error('hosted-decision-unsupported-transport');
      const isLoopback = isLocalLoopbackProviderUrl(prepared.url);
      if (!isLoopback) {
        assertPublicHostnameLexical(prepared.url);
      }
      const fetchImpl =
        options?.fetchImpl ?? (isLoopback ? resolveSystemFetch() : createSsrfGuardedSystemFetch());
      if (typeof fetchImpl !== 'function') throw new Error('hosted-decision-fetch-unavailable');
      const timeoutCtrl = new AbortController();
      const timer = setTimeout(
        () => timeoutCtrl.abort(new Error('hosted-decision-timeout')),
        HOSTED_DECISION_TIMEOUT_MS,
      );
      const combined = signal ? AbortSignal.any([signal, timeoutCtrl.signal]) : timeoutCtrl.signal;
      try {
        const res = await fetchImpl(prepared.url, {
          method: prepared.method,
          headers: prepared.headers,
          body: JSON.stringify(prepared.body),
          signal: combined,
        });
        if (!res.ok) throw new Error(`hosted-decision-http-${res.status}`);
        return parseDecisionResponse(prepared, await res.json(), {
          resolveNoul: (probability) => probability >= 0.5,
        }).result;
      } catch (err) {
        if (timeoutCtrl.signal.aborted && !signal?.aborted) {
          throw new Error('hosted-decision-timeout');
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function isEligibleNovelizeTextKey(key: ModelConfig['keys'][number]): boolean {
  if (key.decision) return false;
  if (isCliProtocol(key.protocol)) return false;
  if (key.protocol === 'openai-chatgpt' || (key.protocol as string) === 'chatgpt-plan') {
    return false;
  }
  const hasApiKey = typeof key.apiKey === 'string' && key.apiKey.trim().length > 0;
  const isLoopback = Boolean(key.baseUrl && isLocalLoopbackProviderUrl(key.baseUrl));
  // Stored localService marks only exist on HTTP-compatible keys (schema invariant).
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

  // 1. Local loopback text model
  for (const key of keys) {
    if (!key.baseUrl || !isLocalLoopbackProviderUrl(key.baseUrl)) continue;
    const model = enabledTextOn(key);
    if (model) return { keyId: key.id, modelId: model.id };
  }

  // 2. Enhanced-generation uncensored/low-moderation fallback or tagged provider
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

  // 3. Regular user chat model (real taskModels slots or first eligible enabled text model)
  const preferredSlots = ['dialogue', 'writer-draft', 'dispatch', 'writer-selfcheck'] as const;
  for (const slot of preferredSlots) {
    const raw = (scopedConfig.taskModels as Record<string, unknown> | undefined)?.[slot];
    if (raw && typeof raw === 'object' && 'keyId' in raw && 'modelId' in raw) {
      const ref = raw as ModelRef;
      if (isEligibleRef(ref)) {
        return { keyId: ref.keyId, modelId: ref.modelId };
      }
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
