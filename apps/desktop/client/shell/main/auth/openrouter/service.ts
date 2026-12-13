import {
  DEFAULT_DECISION_ROUTING_CONFIG,
  DEFAULT_ENHANCED_GENERATION_CONFIG,
  MANAGED_OPENROUTER_DECISION_KEY_ID,
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  OPENROUTER_MODELS_API_URL,
  OPTIONAL_FALLBACK_DECISION_STAGES,
  apiKeyEntrySchema,
  decisionConnectionSchema,
  decisionRoutingConfigSchema,
  enhancedGenerationConfigSchema,
  isEnhancedGenerationArmed,
  openRouterDecisionModelSchema,
  openRouterListDecisionModelsResultSchema,
  openRouterSignInInputSchema,
  openRouterSignInResultSchema,
  openRouterSnapshotSchema,
  openRouterSyncInputSchema,
  openRouterSyncResultSchema,
  type ApiKeyEntry,
  type DecisionRoutingConfig,
  type EnhancedGenerationConfig,
  type ModelConfig,
  type OpenRouterDecisionModel,
  type OpenRouterDesktopApi,
  type OpenRouterErrorCode,
  type OpenRouterListDecisionModelsResult,
  type OpenRouterSignInInput,
  type OpenRouterSignInResult,
  type OpenRouterSnapshot,
  type OpenRouterSyncInput,
  type OpenRouterSyncResult,
} from '@closure/shared-contracts';
import {
  OpenRouterStore,
  OpenRouterStoreError,
  sanitizeOpenRouterText,
  type OpenRouterStoreOptions,
} from './openrouterStore';
import { OpenRouterPkceAuth } from './pkceAuth';
import { createAuthProxyAwareFetch } from '../authProxyFetch';

const UNCENSORED_MODEL_PATTERN = /uncensored|abliterated|dolphin|venice|heretic|unmoderated/i;
const EXCLUDED_NON_DECISION_ID_PATTERN =
  /(^|\/|-|:)(embed|embedding|embeddings|rerank|reranker)(-|:|$)/i;

export interface OpenRouterConfigPort {
  readModelConfig(): ModelConfig;
  writeModelConfig(next: ModelConfig): void | Promise<void>;
}

export interface OpenRouterServiceOptions {
  store: OpenRouterStore;
  pkceAuth?: OpenRouterPkceAuth;
  configPort?: OpenRouterConfigPort;
  modelsUrl?: string;
  fetch?: typeof globalThis.fetch;
  openExternal?: (url: string) => Promise<void> | void;
  pkceTimeoutMs?: number;
  now?: () => number;
}

function parseNonNegativeFinite(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

function hasNegativePricingSentinel(pricing: Record<string, unknown> | undefined): boolean {
  if (!pricing) return false;
  for (const field of ['prompt', 'completion', 'request'] as const) {
    const raw = pricing[field];
    if (raw === undefined || raw === null || raw === '') continue;
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0) return true;
  }
  return false;
}

function isEligibleTextOutputArchitecture(
  architecture: Record<string, unknown> | undefined,
): boolean {
  if (!architecture) return true;
  if (Array.isArray(architecture.output_modalities) && architecture.output_modalities.length > 0) {
    const outputs = architecture.output_modalities
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.toLowerCase());
    if (outputs.length > 0 && !outputs.includes('text')) {
      return false;
    }
  }
  if (typeof architecture.modality === 'string' && architecture.modality.includes('->')) {
    const [, outputPart = ''] = architecture.modality.toLowerCase().split('->');
    if (!outputPart.includes('text')) {
      return false;
    }
  }
  return true;
}

function detectSupportsImages(
  item: Record<string, unknown>,
  architecture: Record<string, unknown> | undefined,
): boolean {
  if (item.supportsImages === true) return true;
  if (Array.isArray(architecture?.input_modalities)) {
    const hasImage = architecture.input_modalities.some(
      (mod) => typeof mod === 'string' && mod.toLowerCase() === 'image',
    );
    if (hasImage) return true;
  }
  if (typeof architecture?.modality === 'string') {
    const [inputPart = ''] = architecture.modality.toLowerCase().split('->');
    if (inputPart.includes('image')) return true;
  }
  return false;
}

function modelPriorityTier(model: OpenRouterDecisionModel): number {
  if (model.isFree && model.uncensored) return 0;
  if (model.isFree) return 1;
  if (model.uncensored) return 2;
  return 3;
}

function totalPerMillionPrice(model: OpenRouterDecisionModel): number {
  if (
    model.promptPricePerMillionUsd === undefined &&
    model.completionPricePerMillionUsd === undefined
  ) {
    return model.isFree ? 0 : Number.POSITIVE_INFINITY;
  }
  return (model.promptPricePerMillionUsd ?? 0) + (model.completionPricePerMillionUsd ?? 0);
}

/** Parse, filter, annotate, and rank OpenRouter `/api/v1/models` entries for decision routing. */
export function parseOpenRouterDecisionModels(rawPayload: unknown): OpenRouterDecisionModel[] {
  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new Error('Invalid OpenRouter models payload');
  }
  const root = rawPayload as Record<string, unknown>;
  const rawList = Array.isArray(root.data)
    ? root.data
    : Array.isArray(root.models)
      ? root.models
      : null;
  if (!rawList) {
    throw new Error('OpenRouter models response missing data array');
  }

  const seenIds = new Set<string>();
  const parsedModels: OpenRouterDecisionModel[] = [];

  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id || seenIds.has(id)) continue;
    if (EXCLUDED_NON_DECISION_ID_PATTERN.test(id)) continue;

    const architecture =
      item.architecture && typeof item.architecture === 'object'
        ? (item.architecture as Record<string, unknown>)
        : undefined;
    if (!isEligibleTextOutputArchitecture(architecture)) continue;

    const pricing =
      item.pricing && typeof item.pricing === 'object'
        ? (item.pricing as Record<string, unknown>)
        : undefined;
    if (hasNegativePricingSentinel(pricing)) continue;

    const rawName = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;
    const name = sanitizeOpenRouterText(rawName);

    const promptPerToken = parseNonNegativeFinite(pricing?.prompt);
    const completionPerToken = parseNonNegativeFinite(pricing?.completion);
    const requestPrice = parseNonNegativeFinite(pricing?.request ?? item.requestPriceUsd);

    const hasFreeSuffix = id.toLowerCase().endsWith(':free');
    const isZeroTokenPrice =
      promptPerToken === 0 &&
      completionPerToken === 0 &&
      (requestPrice === undefined || requestPrice === 0);
    const isFree = item.isFree === true || hasFreeSuffix || isZeroTokenPrice;

    const topProvider =
      item.top_provider && typeof item.top_provider === 'object'
        ? (item.top_provider as Record<string, unknown>)
        : undefined;
    const topProviderUnmoderated = topProvider?.is_moderated === false;
    const uncensored =
      item.uncensored === true ||
      topProviderUnmoderated ||
      UNCENSORED_MODEL_PATTERN.test(id) ||
      UNCENSORED_MODEL_PATTERN.test(name);

    const supportsImages = detectSupportsImages(item, architecture);

    const rawContext = item.context_length ?? topProvider?.context_length ?? item.contextLength;
    const contextLength =
      typeof rawContext === 'number' && Number.isFinite(rawContext) && rawContext >= 1
        ? Math.floor(rawContext)
        : undefined;

    const promptPricePerMillionUsd =
      promptPerToken !== undefined
        ? Number((promptPerToken * 1_000_000).toFixed(6))
        : parseNonNegativeFinite(item.promptPricePerMillionUsd);
    const completionPricePerMillionUsd =
      completionPerToken !== undefined
        ? Number((completionPerToken * 1_000_000).toFixed(6))
        : parseNonNegativeFinite(item.completionPricePerMillionUsd);

    const rawDescription =
      typeof item.description === 'string' && item.description.trim()
        ? sanitizeOpenRouterText(item.description.trim())
        : undefined;

    const candidate = openRouterDecisionModelSchema.safeParse({
      id,
      name,
      isFree,
      uncensored,
      supportsImages,
      ...(contextLength !== undefined ? { contextLength } : {}),
      ...(promptPricePerMillionUsd !== undefined ? { promptPricePerMillionUsd } : {}),
      ...(completionPricePerMillionUsd !== undefined ? { completionPricePerMillionUsd } : {}),
      ...(requestPrice !== undefined ? { requestPriceUsd: requestPrice } : {}),
      ...(rawDescription ? { description: rawDescription } : {}),
    });

    if (candidate.success) {
      seenIds.add(id);
      parsedModels.push(candidate.data);
    }
  }

  parsedModels.sort((a, b) => {
    const tierDiff = modelPriorityTier(a) - modelPriorityTier(b);
    if (tierDiff !== 0) return tierDiff;
    const priceDiff = totalPerMillionPrice(a) - totalPerMillionPrice(b);
    if (Number.isFinite(priceDiff) && priceDiff !== 0) return priceDiff;
    if (totalPerMillionPrice(a) !== totalPerMillionPrice(b)) {
      return totalPerMillionPrice(a) < totalPerMillionPrice(b) ? -1 : 1;
    }
    const ctxDiff = (b.contextLength ?? 0) - (a.contextLength ?? 0);
    if (ctxDiff !== 0) return ctxDiff;
    return a.id.localeCompare(b.id);
  });

  return parsedModels;
}

function unbindManagedKeyFromModelConfig(
  currentConfig: ModelConfig,
  managedId: string,
): { changed: boolean; nextConfig: ModelConfig } {
  const hasNonOpenRouterSameId = currentConfig.keys.some(
    (k) => k.id === managedId && k.decision?.backend !== 'openrouter-decisions',
  );
  if (hasNonOpenRouterSameId) {
    return { changed: false, nextConfig: currentConfig };
  }

  const hasManagedKey = currentConfig.keys.some(
    (k) => k.id === managedId && k.decision?.backend === 'openrouter-decisions',
  );
  const nextKeys = hasManagedKey
    ? currentConfig.keys.filter((k) => k.id !== managedId)
    : currentConfig.keys;

  let routingChanged = false;
  let nextRouting = currentConfig.decisionRouting;
  if (nextRouting) {
    let updatedRouting: DecisionRoutingConfig = { ...nextRouting };
    if (updatedRouting.defaultModel?.keyId === managedId) {
      const { defaultModel: _removedDefault, ...restRouting } = updatedRouting;
      updatedRouting = restRouting;
      routingChanged = true;
    }
    for (const stage of OPTIONAL_FALLBACK_DECISION_STAGES) {
      const stageRule = updatedRouting[stage];
      if (stageRule?.model?.keyId === managedId) {
        const { model: _removedStageModel, ...restRule } = stageRule;
        updatedRouting = {
          ...updatedRouting,
          [stage]: restRule,
        };
        routingChanged = true;
      }
    }
    if (routingChanged) {
      nextRouting = updatedRouting;
    }
  }

  let enhancedChanged = false;
  let nextEnhanced = currentConfig.enhancedGeneration;
  if (nextEnhanced) {
    const clearClassifier = nextEnhanced.classifier?.keyId === managedId;
    const clearEvaluator = nextEnhanced.evaluator?.keyId === managedId;
    if (clearClassifier || clearEvaluator) {
      enhancedChanged = true;
      let updatedEnhanced: EnhancedGenerationConfig = { ...nextEnhanced };
      if (clearClassifier) {
        const { classifier: _removedClassifier, ...restEnhanced } = updatedEnhanced;
        updatedEnhanced = restEnhanced;
        if (updatedEnhanced.sexAuto.enabled || updatedEnhanced.violenceAuto.enabled) {
          updatedEnhanced = {
            ...updatedEnhanced,
            sexAuto: { ...updatedEnhanced.sexAuto, enabled: false },
            violenceAuto: { ...updatedEnhanced.violenceAuto, enabled: false },
          };
        }
        if (updatedEnhanced.tracks) {
          updatedEnhanced = {
            ...updatedEnhanced,
            tracks: {
              ...(updatedEnhanced.tracks.allAges
                ? {
                    allAges: {
                      ...updatedEnhanced.tracks.allAges,
                      sexAuto: { ...updatedEnhanced.tracks.allAges.sexAuto, enabled: false },
                      violenceAuto: {
                        ...updatedEnhanced.tracks.allAges.violenceAuto,
                        enabled: false,
                      },
                    },
                  }
                : {}),
              ...(updatedEnhanced.tracks.r18
                ? {
                    r18: {
                      ...updatedEnhanced.tracks.r18,
                      sexAuto: { ...updatedEnhanced.tracks.r18.sexAuto, enabled: false },
                      violenceAuto: { ...updatedEnhanced.tracks.r18.violenceAuto, enabled: false },
                    },
                  }
                : {}),
            },
          };
        }
      }
      if (clearEvaluator) {
        const { evaluator: _removedEvaluator, ...restEnhanced } = updatedEnhanced;
        updatedEnhanced = restEnhanced;
        const isLegacyTvd = !updatedEnhanced.tracks && updatedEnhanced.executionMode === 'tvd';
        if (isLegacyTvd && isEnhancedGenerationArmed(updatedEnhanced)) {
          updatedEnhanced = {
            ...updatedEnhanced,
            manualEnabled: false,
            sexAuto: { ...updatedEnhanced.sexAuto, enabled: false },
            violenceAuto: { ...updatedEnhanced.violenceAuto, enabled: false },
          };
        }
        if (updatedEnhanced.tracks) {
          updatedEnhanced = {
            ...updatedEnhanced,
            tracks: {
              ...(updatedEnhanced.tracks.allAges
                ? {
                    allAges:
                      updatedEnhanced.tracks.allAges.executionMode === 'tvd'
                        ? {
                            ...updatedEnhanced.tracks.allAges,
                            manualEnabled: false,
                            sexAuto: { ...updatedEnhanced.tracks.allAges.sexAuto, enabled: false },
                            violenceAuto: {
                              ...updatedEnhanced.tracks.allAges.violenceAuto,
                              enabled: false,
                            },
                          }
                        : updatedEnhanced.tracks.allAges,
                  }
                : {}),
              ...(updatedEnhanced.tracks.r18
                ? {
                    r18:
                      updatedEnhanced.tracks.r18.executionMode === 'tvd'
                        ? {
                            ...updatedEnhanced.tracks.r18,
                            manualEnabled: false,
                            sexAuto: { ...updatedEnhanced.tracks.r18.sexAuto, enabled: false },
                            violenceAuto: {
                              ...updatedEnhanced.tracks.r18.violenceAuto,
                              enabled: false,
                            },
                          }
                        : updatedEnhanced.tracks.r18,
                  }
                : {}),
            },
          };
        }
      }
      nextEnhanced = updatedEnhanced;
    }
  }

  const changed = hasManagedKey || routingChanged || enhancedChanged;
  if (!changed) {
    return { changed: false, nextConfig: currentConfig };
  }

  return {
    changed: true,
    nextConfig: {
      ...currentConfig,
      keys: nextKeys,
      ...(nextRouting !== undefined ? { decisionRouting: nextRouting } : {}),
      ...(nextEnhanced !== undefined ? { enhancedGeneration: nextEnhanced } : {}),
    },
  };
}

export class OpenRouterService implements OpenRouterDesktopApi {
  private readonly store: OpenRouterStore;
  private readonly pkceAuth: OpenRouterPkceAuth;
  private readonly configPort?: OpenRouterConfigPort;
  private readonly modelsUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly now: () => number;

  private lastError?: { errorCode: OpenRouterErrorCode; error: string };
  private transientModels: OpenRouterDecisionModel[] = [];

  constructor(options: OpenRouterServiceOptions) {
    this.store = options.store;
    this.configPort = options.configPort;
    this.modelsUrl = options.modelsUrl ?? OPENROUTER_MODELS_API_URL;
    this.fetchImpl = options.fetch ?? createAuthProxyAwareFetch();
    this.now = options.now ?? Date.now;
    this.pkceAuth =
      options.pkceAuth ??
      new OpenRouterPkceAuth({
        fetch: this.fetchImpl,
        openExternal: options.openExternal,
        timeoutMs: options.pkceTimeoutMs,
      });
  }

  forOwner(owner: string): OpenRouterDesktopApi {
    return {
      getSnapshot: () => this.getSnapshot(),
      signIn: (input) => this.signInForOwner(owner, input),
      cancelSignIn: (input) => this.cancelSignInForOwner(owner, input),
      signOut: () => this.signOut(),
      listDecisionModels: (input) => this.listDecisionModels(input),
      syncConnection: (input) => this.syncConnection(input),
    };
  }

  async cancelOwner(owner: string): Promise<void> {
    await this.pkceAuth.cancelOwner(owner);
  }

  private buildSnapshot(): OpenRouterSnapshot {
    const active = this.pkceAuth.getActiveAttempt();
    let metadata: ReturnType<OpenRouterStore['readMetadata']> | undefined;
    try {
      metadata = this.store.readMetadata();
    } catch {
      metadata = undefined;
    }
    const modelsOverride =
      metadata && metadata.models.length > 0
        ? undefined
        : this.transientModels.length > 0
          ? this.transientModels
          : undefined;

    if (active) {
      const baseSnapshot = this.store.toSnapshot({
        status: 'signing-in',
        attemptId: active.attemptId,
        ...(modelsOverride ? { modelsOverride } : {}),
      });
      return active.browserFallback
        ? openRouterSnapshotSchema.parse({
            ...baseSnapshot,
            browserFallback: active.browserFallback,
          })
        : baseSnapshot;
    }

    return this.store.toSnapshot({
      ...(this.lastError
        ? { errorCode: this.lastError.errorCode, error: this.lastError.error }
        : {}),
      ...(modelsOverride ? { modelsOverride } : {}),
    });
  }

  async getSnapshot(): Promise<OpenRouterSnapshot> {
    return this.buildSnapshot();
  }

  async signIn(input?: Partial<OpenRouterSignInInput>): Promise<OpenRouterSignInResult> {
    return this.signInForOwner('default', input);
  }

  private async signInForOwner(
    owner: string,
    rawInput?: Partial<OpenRouterSignInInput>,
  ): Promise<OpenRouterSignInResult> {
    const parsedInput = openRouterSignInInputSchema.strict().safeParse(rawInput ?? {});
    if (!parsedInput.success) {
      const result: OpenRouterSignInResult = {
        ok: false,
        errorCode: 'invalid-input',
        error: 'Invalid OpenRouter sign-in parameters.',
        snapshot: this.buildSnapshot(),
      };
      return openRouterSignInResultSchema.parse(result);
    }

    const input = parsedInput.data;
    const exchange = await this.pkceAuth.startSignIn({ owner });

    if (!exchange.ok) {
      if (exchange.errorCode === 'login-busy') {
        return openRouterSignInResultSchema.parse({
          ok: false,
          errorCode: 'login-busy',
          error: exchange.error,
          snapshot: this.buildSnapshot(),
        });
      }

      if (exchange.cancelled) {
        return openRouterSignInResultSchema.parse({
          ok: false,
          cancelled: true,
          errorCode: 'cancelled',
          error: exchange.error,
          snapshot: this.buildSnapshot(),
        });
      }

      this.lastError = {
        errorCode: exchange.errorCode,
        error: sanitizeOpenRouterText(exchange.error),
      };
      return openRouterSignInResultSchema.parse({
        ok: false,
        errorCode: exchange.errorCode,
        error: this.lastError.error,
        snapshot: this.buildSnapshot(),
      });
    }

    try {
      const existing = this.store.readMetadata();
      const targetKeyId = existing.connectedKeyId ?? MANAGED_OPENROUTER_DECISION_KEY_ID;
      const effectiveLabel =
        input.keyName ?? exchange.keyLabel ?? existing.keyLabel ?? 'OpenRouter Decisions (OAuth)';

      this.store.saveAuthorizedKey({
        apiKey: exchange.apiKey,
        connectedKeyId: targetKeyId,
        keyLabel: effectiveLabel,
        endpoint: existing.endpoint || OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
        creditLimitUsd:
          exchange.creditLimitUsd !== undefined
            ? exchange.creditLimitUsd
            : (input.creditLimitUsd ?? existing.creditLimitUsd),
        creditRemainingUsd:
          exchange.creditRemainingUsd !== undefined
            ? exchange.creditRemainingUsd
            : existing.creditRemainingUsd,
        isFreeTier: exchange.isFreeTier !== undefined ? exchange.isFreeTier : existing.isFreeTier,
        models: existing.models.length > 0 ? existing.models : this.transientModels,
      });
      this.lastError = undefined;
    } catch (error) {
      const storeErr =
        error instanceof OpenRouterStoreError
          ? error
          : new OpenRouterStoreError('storage-failed', 'Failed to store OpenRouter API key.');
      this.lastError = {
        errorCode: storeErr.code,
        error: sanitizeOpenRouterText(storeErr.message, exchange.apiKey),
      };
      return openRouterSignInResultSchema.parse({
        ok: false,
        errorCode: storeErr.code,
        error: this.lastError.error,
        snapshot: this.buildSnapshot(),
      });
    }

    if (input.autoSyncConnection && this.configPort) {
      const currentMeta = this.store.readMetadata();
      if (currentMeta.models.length === 0) {
        await this.fetchModelsBestEffort();
      }
      const syncResult = await this.syncConnection({
        ...(input.keyName ? { keyName: input.keyName } : {}),
      });
      if (!syncResult.ok) {
        return openRouterSignInResultSchema.parse({
          ok: false,
          errorCode: syncResult.errorCode ?? 'operation-failed',
          error: syncResult.error,
          snapshot: syncResult.snapshot ?? this.buildSnapshot(),
        });
      }
      return openRouterSignInResultSchema.parse({
        ok: true,
        syncedKeyId: syncResult.keyId,
        snapshot: syncResult.snapshot,
      });
    }

    return openRouterSignInResultSchema.parse({
      ok: true,
      snapshot: this.buildSnapshot(),
    });
  }

  async cancelSignIn(input?: { attemptId?: string }): Promise<{
    ok: boolean;
    snapshot?: OpenRouterSnapshot;
  }> {
    return this.cancelSignInForOwner(undefined, input);
  }

  private async cancelSignInForOwner(
    owner: string | undefined,
    input?: { attemptId?: string },
  ): Promise<{ ok: boolean; snapshot?: OpenRouterSnapshot }> {
    const active = this.pkceAuth.getActiveAttempt();
    if (!active) {
      if (input?.attemptId) {
        return { ok: false, snapshot: this.buildSnapshot() };
      }
      return { ok: true, snapshot: this.buildSnapshot() };
    }
    if (owner !== undefined && active.owner !== owner && active.owner !== 'default') {
      return { ok: false, snapshot: this.buildSnapshot() };
    }
    const cancelled = await this.pkceAuth.cancelSignIn(input?.attemptId);
    return {
      ok: cancelled,
      snapshot: this.buildSnapshot(),
    };
  }

  async signOut(): Promise<{ ok: boolean; error?: string; snapshot: OpenRouterSnapshot }> {
    const active = this.pkceAuth.getActiveAttempt();
    if (active) {
      await this.pkceAuth.cancelSignIn(active.attemptId);
    }

    let previousKeyId: string | undefined;
    try {
      previousKeyId = this.store.readMetadata().connectedKeyId;
    } catch {
      previousKeyId = undefined;
    }

    try {
      if (this.configPort) {
        const managedId = previousKeyId ?? MANAGED_OPENROUTER_DECISION_KEY_ID;
        const currentConfig = this.configPort.readModelConfig();
        const { changed, nextConfig } = unbindManagedKeyFromModelConfig(currentConfig, managedId);
        if (changed) {
          await this.configPort.writeModelConfig(nextConfig);
        }
      }

      this.store.clear();
      this.lastError = undefined;
      this.transientModels = [];

      return {
        ok: true,
        snapshot: this.buildSnapshot(),
      };
    } catch (error) {
      const message = sanitizeOpenRouterText(
        error instanceof Error ? error.message : 'Failed to sign out from OpenRouter.',
      );
      return {
        ok: false,
        error: message,
        snapshot: this.buildSnapshot(),
      };
    }
  }

  private async fetchModelsBestEffort(): Promise<void> {
    try {
      const res = await this.fetchAndPersistModels();
      if (res.ok) {
        this.transientModels = res.models;
      }
    } catch {
      /* best-effort during auto-sync */
    }
  }

  private async fetchAndPersistModels(): Promise<OpenRouterListDecisionModelsResult> {
    let storedApiKey: string | null = null;
    try {
      storedApiKey = this.store.readApiKey();
    } catch (error) {
      const storeErr =
        error instanceof OpenRouterStoreError
          ? error
          : new OpenRouterStoreError('storage-failed', 'Failed to read stored OpenRouter API key.');
      return {
        ok: false,
        errorCode: storeErr.code,
        error: sanitizeOpenRouterText(storeErr.message),
      };
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (storedApiKey) {
      headers.Authorization = `Bearer ${storedApiKey}`;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(this.modelsUrl, {
        method: 'GET',
        headers,
      });
    } catch {
      return {
        ok: false,
        errorCode: 'network',
        error: 'Network error while fetching OpenRouter decision models.',
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        errorCode: 'invalid-response',
        error: `OpenRouter models API responded with HTTP ${response.status}.`,
      };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        ok: false,
        errorCode: 'invalid-response',
        error: 'OpenRouter models API returned malformed JSON.',
      };
    }

    let models: OpenRouterDecisionModel[];
    try {
      models = parseOpenRouterDecisionModels(payload);
    } catch {
      return {
        ok: false,
        errorCode: 'invalid-response',
        error: 'OpenRouter models API returned an unexpected schema.',
      };
    }

    this.transientModels = models;
    if (storedApiKey) {
      try {
        this.store.updateMetadata({ models });
      } catch {
        /* keep in-memory models if metadata update fails */
      }
    }

    return {
      ok: true,
      models,
      snapshot: this.buildSnapshot(),
    };
  }

  async listDecisionModels(input?: {
    refresh?: boolean;
  }): Promise<OpenRouterListDecisionModelsResult> {
    if (input?.refresh === false) {
      const metadata = this.store.readMetadata();
      const cached = metadata.models.length > 0 ? metadata.models : this.transientModels;
      if (cached.length > 0) {
        return openRouterListDecisionModelsResultSchema.parse({
          ok: true,
          models: cached,
          snapshot: this.buildSnapshot(),
        });
      }
    }

    const fetched = await this.fetchAndPersistModels();
    return openRouterListDecisionModelsResultSchema.parse(fetched);
  }

  async syncConnection(rawInput?: OpenRouterSyncInput): Promise<OpenRouterSyncResult> {
    const parsedInput = openRouterSyncInputSchema.strict().safeParse(rawInput ?? {});
    if (!parsedInput.success) {
      return openRouterSyncResultSchema.parse({
        ok: false,
        errorCode: 'invalid-input',
        error: 'Invalid OpenRouter sync input.',
        snapshot: this.buildSnapshot(),
      });
    }

    const input = parsedInput.data;

    let apiKey: string | null;
    try {
      apiKey = this.store.readApiKey();
    } catch (error) {
      const storeErr =
        error instanceof OpenRouterStoreError
          ? error
          : new OpenRouterStoreError('storage-failed', 'Failed to decrypt OpenRouter API key.');
      return openRouterSyncResultSchema.parse({
        ok: false,
        errorCode: storeErr.code,
        error: sanitizeOpenRouterText(storeErr.message),
        snapshot: this.buildSnapshot(),
      });
    }

    if (!apiKey) {
      return openRouterSyncResultSchema.parse({
        ok: false,
        errorCode: 'not-connected',
        error: 'OpenRouter OAuth is not connected.',
        snapshot: this.buildSnapshot(),
      });
    }

    if (!this.configPort) {
      return openRouterSyncResultSchema.parse({
        ok: false,
        errorCode: 'operation-failed',
        error: 'Model configuration port is unavailable.',
        snapshot: this.buildSnapshot(),
      });
    }

    const metadata = this.store.readMetadata();
    const endpoint = input.endpoint ?? metadata.endpoint ?? OPENROUTER_DECISIONS_DEFAULT_ENDPOINT;
    const connectionCheck = decisionConnectionSchema.safeParse({
      backend: 'openrouter-decisions',
      endpoint,
    });
    if (!connectionCheck.success) {
      return openRouterSyncResultSchema.parse({
        ok: false,
        errorCode: 'invalid-input',
        error: 'Invalid OpenRouter decision endpoint URL.',
        snapshot: this.buildSnapshot(),
      });
    }

    const targetKeyId =
      input.keyId ?? metadata.connectedKeyId ?? MANAGED_OPENROUTER_DECISION_KEY_ID;
    const targetKeyName = input.keyName ?? metadata.keyLabel ?? 'OpenRouter Decisions (OAuth)';

    let knownModels = metadata.models.length > 0 ? metadata.models : this.transientModels;
    if (knownModels.length === 0 && !input.enabledModelIds?.length) {
      await this.fetchModelsBestEffort();
      const refreshedMeta = this.store.readMetadata();
      knownModels = refreshedMeta.models.length > 0 ? refreshedMeta.models : this.transientModels;
    }

    try {
      const currentConfig = this.configPort.readModelConfig();
      const existingEntry = currentConfig.keys.find((k) => k.id === targetKeyId);

      const boundModelIds = [
        input.bindDefaultDecisionModelId,
        input.bindClassifierModelId,
        input.bindEvaluatorModelId,
      ].filter((id): id is string => Boolean(id));

      let enabledSet: Set<string>;
      if (input.enabledModelIds !== undefined) {
        enabledSet = new Set([...input.enabledModelIds, ...boundModelIds]);
      } else if (
        existingEntry &&
        existingEntry.models.some((m) => m.enabled && m.capability === 'decision')
      ) {
        enabledSet = new Set([
          ...existingEntry.models
            .filter((m) => m.enabled && m.capability === 'decision')
            .map((m) => m.id),
          ...boundModelIds,
        ]);
      } else {
        const autoFreeIds = knownModels.filter((m) => m.isFree).map((m) => m.id);
        const fallbackTopIds =
          autoFreeIds.length > 0 ? autoFreeIds : knownModels.slice(0, 5).map((m) => m.id);
        enabledSet = new Set([...fallbackTopIds, ...boundModelIds]);
      }

      const knownById = new Map(knownModels.map((m) => [m.id, m]));
      const existingById = new Map(
        (existingEntry?.models ?? [])
          .filter((m) => m.capability === 'decision')
          .map((m) => [m.id, m]),
      );

      const orderedIds: string[] = [];
      const seenOrdered = new Set<string>();
      const pushOrdered = (id: string) => {
        if (!seenOrdered.has(id)) {
          seenOrdered.add(id);
          orderedIds.push(id);
        }
      };

      for (const id of enabledSet) pushOrdered(id);
      for (const m of knownModels) pushOrdered(m.id);
      for (const id of existingById.keys()) pushOrdered(id);

      const entryModels: ApiKeyEntry['models'] = orderedIds.map((id) => {
        const discovered = knownById.get(id);
        const prev = existingById.get(id);
        if (discovered) {
          const defaults: Record<string, number | boolean> = {};
          if (discovered.contextLength !== undefined) {
            defaults.contextWindow = discovered.contextLength;
          }
          if (discovered.supportsImages) {
            defaults.vision = true;
          }
          const hasPricing =
            discovered.promptPricePerMillionUsd !== undefined ||
            discovered.completionPricePerMillionUsd !== undefined;
          return {
            id: discovered.id,
            capability: 'decision' as const,
            alias: discovered.name || discovered.id,
            enabled: enabledSet.has(discovered.id),
            ...(Object.keys(defaults).length > 0 ? { defaults } : {}),
            ...(hasPricing
              ? {
                  pricing: {
                    ...(discovered.promptPricePerMillionUsd !== undefined
                      ? { inputPerMillion: discovered.promptPricePerMillionUsd }
                      : {}),
                    ...(discovered.completionPricePerMillionUsd !== undefined
                      ? { outputPerMillion: discovered.completionPricePerMillionUsd }
                      : {}),
                  },
                }
              : {}),
          };
        }
        if (prev) {
          const { extraBody: _ignoredExtraBody, ...restPrev } = prev;
          return {
            ...restPrev,
            capability: 'decision' as const,
            enabled: enabledSet.has(id),
          };
        }
        return {
          id,
          capability: 'decision' as const,
          alias: id,
          enabled: enabledSet.has(id),
        };
      });

      const upsertedEntry: ApiKeyEntry = apiKeyEntrySchema.parse({
        id: targetKeyId,
        name: targetKeyName,
        protocol: 'openai-compatible',
        apiKey,
        providerTag: 'unmoderated',
        decision: connectionCheck.data,
        models: entryModels,
        ...(existingEntry?.customHeaders ? { customHeaders: existingEntry.customHeaders } : {}),
        ...(existingEntry?.timeoutSeconds !== undefined
          ? { timeoutSeconds: existingEntry.timeoutSeconds }
          : {}),
        ...(existingEntry?.clientIdentity ? { clientIdentity: existingEntry.clientIdentity } : {}),
        ...(existingEntry?.verifySsl !== undefined ? { verifySsl: existingEntry.verifySsl } : {}),
      });

      const keyExists = currentConfig.keys.some((k) => k.id === targetKeyId);
      const nextKeys = keyExists
        ? currentConfig.keys.map((k) => (k.id === targetKeyId ? upsertedEntry : k))
        : [...currentConfig.keys, upsertedEntry];

      const nextDecisionRouting: DecisionRoutingConfig | undefined =
        input.bindDefaultDecisionModelId
          ? {
              ...(currentConfig.decisionRouting
                ? decisionRoutingConfigSchema.parse(currentConfig.decisionRouting)
                : DEFAULT_DECISION_ROUTING_CONFIG),
              defaultModel: {
                keyId: targetKeyId,
                modelId: input.bindDefaultDecisionModelId,
              },
            }
          : currentConfig.decisionRouting;

      const nextEnhancedGeneration: EnhancedGenerationConfig | undefined =
        input.bindClassifierModelId || input.bindEvaluatorModelId
          ? {
              ...(currentConfig.enhancedGeneration
                ? enhancedGenerationConfigSchema.parse(currentConfig.enhancedGeneration)
                : DEFAULT_ENHANCED_GENERATION_CONFIG),
              ...(input.bindClassifierModelId
                ? {
                    classifier: {
                      keyId: targetKeyId,
                      modelId: input.bindClassifierModelId,
                    },
                  }
                : {}),
              ...(input.bindEvaluatorModelId
                ? {
                    evaluator: {
                      keyId: targetKeyId,
                      modelId: input.bindEvaluatorModelId,
                    },
                  }
                : {}),
            }
          : currentConfig.enhancedGeneration;

      const nextConfig: ModelConfig = {
        ...currentConfig,
        keys: nextKeys,
        ...(nextDecisionRouting !== undefined ? { decisionRouting: nextDecisionRouting } : {}),
        ...(nextEnhancedGeneration !== undefined
          ? { enhancedGeneration: nextEnhancedGeneration }
          : {}),
      };

      await this.configPort.writeModelConfig(nextConfig);

      const syncedIso = new Date(this.now()).toISOString();
      this.store.updateMetadata({
        connectedKeyId: targetKeyId,
        keyLabel: targetKeyName,
        endpoint,
        models: knownModels,
        lastSyncedAt: syncedIso,
      });
      this.lastError = undefined;

      const enabledModelIds = upsertedEntry.models.filter((m) => m.enabled).map((m) => m.id);

      return openRouterSyncResultSchema.parse({
        ok: true,
        keyId: targetKeyId,
        enabledModelIds,
        snapshot: this.buildSnapshot(),
      });
    } catch (error) {
      const safeMsg = sanitizeOpenRouterText(
        error instanceof Error ? error.message : 'Failed to sync OpenRouter decision connection.',
        apiKey,
      );
      return openRouterSyncResultSchema.parse({
        ok: false,
        errorCode: 'operation-failed',
        error: safeMsg,
        snapshot: this.buildSnapshot(),
      });
    }
  }
}

export function createOpenRouterService(options: OpenRouterServiceOptions): OpenRouterService {
  return new OpenRouterService(options);
}

export interface ProductionOpenRouterOptions extends OpenRouterStoreOptions {
  configPort?: OpenRouterConfigPort;
  fetch?: typeof globalThis.fetch;
  openExternal?: (url: string) => Promise<void> | void;
  pkceTimeoutMs?: number;
}

export function createProductionOpenRouterService(
  options: ProductionOpenRouterOptions = {},
): OpenRouterService {
  const store = new OpenRouterStore({
    modelDir: options.modelDir,
    encrypt: options.encrypt,
    decrypt: options.decrypt,
    isEncryptionAvailable: options.isEncryptionAvailable,
  });
  return new OpenRouterService({
    store,
    configPort: options.configPort,
    fetch: options.fetch ?? createAuthProxyAwareFetch(),
    openExternal: options.openExternal,
    pkceTimeoutMs: options.pkceTimeoutMs,
  });
}
