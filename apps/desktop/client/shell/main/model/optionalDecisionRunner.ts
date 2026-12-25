import { randomUUID } from 'node:crypto';
import { resolveSystemFetch } from '@closure/shell-core/net/systemFetch';
import {
  DEFAULT_DECISION_ROUTING_CONFIG,
  OPTIONAL_FALLBACK_DECISION_STAGES,
  OPTIONAL_STAGE_DECISION_PURPOSE,
  isFlagshipLockedStage,
  isLocalProviderKey,
  resolveOptionalDecisionStageModel,
  type DecisionInput,
  type DecisionQuestion,
  type DecisionRequest,
  type DecisionResult,
  type DecisionRoutingConfig,
  type FlagshipLockedStage,
  type ModelConfig,
  type ModelRef,
  type OptionalFallbackDecisionStage,
} from '@closure/shared-contracts';
import {
  DecisionProtocolError,
  LLAMA_DECISION_SOURCE_REVISION,
  parseDecisionResponse,
  prepareDecisionRequest,
  type DecisionParseOptions,
  type DecisionPrepareOptions,
  type PreparedDecisionHttpRequest,
} from '@closure/model-protocols';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { isProjectLocalOnly } from '@closure/storage-engine/sync/projectLocalOnlyPolicy';
import { LocalLlamaError } from '@closure/shell-core/model/localLlama/catalog';
import type {
  LocalLlamaDecisionBinding,
  LocalLlamaDecisionRuntime,
  LocalLlamaRegistration,
} from './localLlama/owner';

export const DEFAULT_OPTIONAL_DECISION_TIMEOUT_MS = 8_000;
export const DEFAULT_OPTIONAL_DECISION_COLD_START_TIMEOUT_MS = 60_000;
export const DEFAULT_OPTIONAL_DECISION_RUBRIC_VERSION = 'optional-decision-v1';
export const DEFAULT_OPTIONAL_DECISION_ADAPTER_VERSION = 'closure-optional-decision-runner-v1';

export type OptionalDecisionFallbackReason =
  | 'flagship-locked'
  | 'unknown-stage'
  | 'unconfigured'
  | 'stage-disabled'
  | 'missing-key'
  | 'local-runtime-unavailable'
  | 'local-only-blocked'
  | 'unsupported-transport'
  | 'timeout'
  | 'aborted'
  | 'http-error'
  | 'invalid-response'
  | 'execution-error';

export type OptionalDecisionRunOutcome =
  | {
      status: 'ok';
      stage: OptionalFallbackDecisionStage;
      model: ModelRef;
      backend: DecisionRequest['backend'];
      result: DecisionResult;
    }
  | {
      status: 'fallback';
      reason: OptionalDecisionFallbackReason;
      detail?: string;
    };

export interface OptionalDecisionLocalRuntimeHandle {
  readonly runtime: LocalLlamaDecisionRuntime | null | undefined;
  readonly registration?: Pick<LocalLlamaRegistration, 'endpoint' | 'modelRevision' | 'llama'>;
  /** Optional async cold-start loader invoked when `runtime` is currently unloaded/standby. */
  readonly ensureLoaded?: (
    signal?: AbortSignal,
  ) => Promise<OptionalDecisionLocalRuntimeSource | null | undefined>;
}

export type OptionalDecisionLocalRuntimeSource =
  | (LocalLlamaDecisionRuntime & {
      readonly registration?: Pick<LocalLlamaRegistration, 'endpoint' | 'modelRevision' | 'llama'>;
      getRegistration?():
        | Pick<LocalLlamaRegistration, 'endpoint' | 'modelRevision' | 'llama'>
        | undefined;
    })
  | OptionalDecisionLocalRuntimeHandle
  | null
  | undefined;

export type OptionalDecisionLocalRuntimeResolver = () =>
  | OptionalDecisionLocalRuntimeSource
  | Promise<OptionalDecisionLocalRuntimeSource>;

export type OptionalDecisionConfigSnapshot = {
  readonly keys?: ModelConfig['keys'];
  readonly decisionRouting?: Partial<DecisionRoutingConfig>;
};

export interface OptionalDecisionRunnerDeps {
  readonly readModelConfig?: () =>
    | OptionalDecisionConfigSnapshot
    | undefined
    | Promise<OptionalDecisionConfigSnapshot | undefined>;
  readonly getLocalRuntime?: OptionalDecisionLocalRuntimeResolver;
  readonly fetchImpl?: typeof fetch;
  readonly defaultTimeoutMs?: number;
}

export interface RunOptionalDecisionInput {
  readonly stage: OptionalFallbackDecisionStage | FlagshipLockedStage | (string & {});
  readonly projectPath?: string;
  readonly input: DecisionInput[];
  readonly questions: DecisionQuestion[];
  readonly requestId?: string;
  readonly modelRevision?: string;
  readonly rubricVersion?: string;
  readonly adapterVersion?: string;
  readonly prepareOptions?: Omit<DecisionPrepareOptions, 'semif' | 'llama'>;
  readonly parseOptions?: DecisionParseOptions;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly readModelConfig?: OptionalDecisionRunnerDeps['readModelConfig'];
  readonly getLocalRuntime?: OptionalDecisionLocalRuntimeResolver;
  readonly fetchImpl?: typeof fetch;
}

let registeredLocalRuntimeResolver: OptionalDecisionLocalRuntimeResolver | undefined;

/**
 * Registers the Main-owned local llama.cpp (`H2O-Lightning-4B`) runtime resolver.
 * When unset or unavailable (e.g. weights missing), `llama-systemone` optional stages
 * silently return `{ status: 'fallback', reason: 'local-runtime-unavailable' }`.
 * When `ensureLoaded` is provided on a standby handle, it transparently cold-starts
 * `llama-server` on demand before dispatching the request.
 */
export function setOptionalDecisionLocalRuntimeResolver(
  resolver: OptionalDecisionLocalRuntimeResolver | undefined,
): void {
  registeredLocalRuntimeResolver = resolver;
}

export function getOptionalDecisionLocalRuntimeResolver():
  | OptionalDecisionLocalRuntimeResolver
  | undefined {
  return registeredLocalRuntimeResolver;
}

function unwrapLocalRuntime(source: OptionalDecisionLocalRuntimeSource):
  | {
      runtime: LocalLlamaDecisionRuntime;
      registration?: Pick<LocalLlamaRegistration, 'endpoint' | 'modelRevision' | 'llama'>;
    }
  | undefined {
  if (!source) return undefined;
  if ('runtime' in source) {
    if (!source.runtime || typeof source.runtime.runDecision !== 'function') return undefined;
    return {
      runtime: source.runtime,
      registration: source.registration,
    };
  }
  const direct = source as LocalLlamaDecisionRuntime & {
    readonly registration?: Pick<LocalLlamaRegistration, 'endpoint' | 'modelRevision' | 'llama'>;
    getRegistration?():
      | Pick<LocalLlamaRegistration, 'endpoint' | 'modelRevision' | 'llama'>
      | undefined;
  };
  if (typeof direct.runDecision !== 'function') return undefined;
  const registration =
    typeof direct.getRegistration === 'function' ? direct.getRegistration() : direct.registration;
  return { runtime: direct, registration };
}

function isOptionalStage(stage: string): stage is OptionalFallbackDecisionStage {
  return (OPTIONAL_FALLBACK_DECISION_STAGES as readonly string[]).includes(stage);
}

/**
 * Creates an optional decision runner with 100% silent fallback semantics:
 * - Flagship literary & creative stages (`reader-audit`, `director`, `tvd-solver`,
 *   `writer-draft`, `activity-r4`) are hard-locked and immediately refused with
 *   `{ status: 'fallback', reason: 'flagship-locked' }`.
 * - For the 4 optional acceleration stages (`lintClassify`, `retrievalTriage`,
 *   `worldGrounding`, `visionTriage`), any unconfigured state, disabled toggle,
 *   missing credential, unloaded local H2O runtime, timeout, HTTP error, or
 *   malformed response is caught and returned as `{ status: 'fallback', reason }`
 *   without ever throwing to business callers.
 */
export function createOptionalDecisionRunner(deps: OptionalDecisionRunnerDeps = {}) {
  return async function run(input: RunOptionalDecisionInput): Promise<OptionalDecisionRunOutcome> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let coldStartTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutController = new AbortController();
    const coldStartTimeoutController = new AbortController();
    try {
      const rawStage = typeof input?.stage === 'string' ? input.stage : '';
      if (!rawStage) {
        return { status: 'fallback', reason: 'unknown-stage' };
      }
      if (isFlagshipLockedStage(rawStage)) {
        return { status: 'fallback', reason: 'flagship-locked' };
      }
      if (!isOptionalStage(rawStage)) {
        return { status: 'fallback', reason: 'unknown-stage' };
      }
      if (input.signal?.aborted) {
        return { status: 'fallback', reason: 'aborted' };
      }

      const stage: OptionalFallbackDecisionStage = rawStage;
      const readConfig = input.readModelConfig ?? deps.readModelConfig ?? readModelConfigFromDisk;
      const config = await Promise.resolve(readConfig());
      const rawRouting = config?.decisionRouting;
      if (!rawRouting) {
        return { status: 'fallback', reason: 'unconfigured' };
      }
      const routing: DecisionRoutingConfig = {
        ...DEFAULT_DECISION_ROUTING_CONFIG,
        ...rawRouting,
      };

      const stageRule = routing[stage];
      if (stageRule?.enabled === false) {
        return { status: 'fallback', reason: 'stage-disabled' };
      }

      const candidateRef = stageRule?.model ?? routing.defaultModel;
      if (!candidateRef) {
        return { status: 'fallback', reason: 'unconfigured' };
      }

      const keys = Array.isArray(config?.keys) ? config.keys : undefined;
      const resolvedRef = resolveOptionalDecisionStageModel(routing, stage, keys);
      if (!resolvedRef || !keys) {
        return { status: 'fallback', reason: 'missing-key' };
      }

      const key = keys.find((entry) => entry.id === resolvedRef.keyId);
      const modelEntry = key?.models.find((m) => m.id === resolvedRef.modelId && m.enabled);
      if (
        !key ||
        !modelEntry ||
        modelEntry.capability !== 'decision' ||
        !key.decision ||
        key.protocol !== 'openai-compatible'
      ) {
        return { status: 'fallback', reason: 'missing-key' };
      }
      if (isProjectLocalOnly(input.projectPath) && !isLocalProviderKey(key)) {
        return { status: 'fallback', reason: 'local-only-blocked' };
      }

      const backend = key.decision.backend;
      if (backend === 'semif') {
        return { status: 'fallback', reason: 'unsupported-transport' };
      }

      let localHandle: ReturnType<typeof unwrapLocalRuntime>;
      let localBinding: LocalLlamaDecisionBinding | undefined;
      let llamaPrepare: DecisionPrepareOptions['llama'] | undefined;
      let effectiveModelRevision = input.modelRevision;

      if (backend === 'llama-systemone') {
        const resolveLocal =
          input.getLocalRuntime ?? deps.getLocalRuntime ?? registeredLocalRuntimeResolver;
        let rawSource = await Promise.resolve(resolveLocal?.());
        localHandle = unwrapLocalRuntime(rawSource);
        if (
          !localHandle &&
          rawSource &&
          typeof rawSource === 'object' &&
          'ensureLoaded' in rawSource &&
          typeof rawSource.ensureLoaded === 'function'
        ) {
          const explicitTimeout =
            typeof input.timeoutMs === 'number' &&
            Number.isFinite(input.timeoutMs) &&
            input.timeoutMs > 0
              ? Math.floor(input.timeoutMs)
              : undefined;
          const defaultBudget =
            typeof deps.defaultTimeoutMs === 'number' &&
            Number.isFinite(deps.defaultTimeoutMs) &&
            deps.defaultTimeoutMs > 0
              ? Math.floor(deps.defaultTimeoutMs)
              : DEFAULT_OPTIONAL_DECISION_TIMEOUT_MS;
          const coldStartBudgetMs =
            explicitTimeout ??
            Math.max(defaultBudget, DEFAULT_OPTIONAL_DECISION_COLD_START_TIMEOUT_MS);
          coldStartTimer = setTimeout(() => {
            coldStartTimeoutController.abort(new Error('optional-decision-cold-start-timeout'));
          }, coldStartBudgetMs);
          try {
            const coldSignal = input.signal
              ? AbortSignal.any([input.signal, coldStartTimeoutController.signal])
              : coldStartTimeoutController.signal;
            rawSource = await rawSource.ensureLoaded(coldSignal);
          } finally {
            clearTimeout(coldStartTimer);
            coldStartTimer = undefined;
          }
          if (coldStartTimeoutController.signal.aborted) {
            return { status: 'fallback', reason: 'timeout' };
          }
          if (input.signal?.aborted) {
            return { status: 'fallback', reason: 'aborted' };
          }
          localHandle = unwrapLocalRuntime(rawSource);
        }
        if (!localHandle) {
          return { status: 'fallback', reason: 'local-runtime-unavailable' };
        }
        llamaPrepare = localHandle.registration?.llama ?? {
          modelId: resolvedRef.modelId,
          serverRevision: LLAMA_DECISION_SOURCE_REVISION,
          questionTypes: ['noul', 'choice', 'score'],
          maxChoices: 255,
          imageMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
        };
        effectiveModelRevision ??= localHandle.registration?.modelRevision;
        localBinding = {
          endpoint: key.decision.endpoint,
          ...(effectiveModelRevision !== undefined
            ? { modelRevision: effectiveModelRevision }
            : {}),
          llama: llamaPrepare,
        };
        localHandle.runtime.assertSelection(localBinding);
      } else if (!key.apiKey?.trim()) {
        return { status: 'fallback', reason: 'missing-key' };
      }

      const request: DecisionRequest = {
        requestId: input.requestId ?? `opt-decision-${stage}-${randomUUID()}`,
        backend,
        model: resolvedRef,
        ...(effectiveModelRevision !== undefined ? { modelRevision: effectiveModelRevision } : {}),
        rubricVersion: input.rubricVersion ?? DEFAULT_OPTIONAL_DECISION_RUBRIC_VERSION,
        adapterVersion: input.adapterVersion ?? DEFAULT_OPTIONAL_DECISION_ADAPTER_VERSION,
        purpose: OPTIONAL_STAGE_DECISION_PURPOSE[stage],
        input: input.input,
        questions: input.questions,
      };

      const prepared = prepareDecisionRequest(
        request,
        {
          id: key.id,
          protocol: key.protocol,
          decision: key.decision,
          ...(key.apiKey !== undefined ? { apiKey: key.apiKey } : {}),
        },
        {
          ...input.prepareOptions,
          ...(llamaPrepare ? { llama: llamaPrepare } : {}),
        },
      );

      if (prepared.transport !== 'http') {
        return { status: 'fallback', reason: 'unsupported-transport' };
      }

      const rawTimeout =
        input.timeoutMs ?? deps.defaultTimeoutMs ?? DEFAULT_OPTIONAL_DECISION_TIMEOUT_MS;
      const timeoutMs =
        typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
          ? Math.floor(rawTimeout)
          : DEFAULT_OPTIONAL_DECISION_TIMEOUT_MS;

      timer = setTimeout(() => {
        timeoutController.abort(new Error('optional-decision-timeout'));
      }, timeoutMs);

      const combinedSignal = input.signal
        ? AbortSignal.any([input.signal, timeoutController.signal])
        : timeoutController.signal;

      const fetchFn = resolveSystemFetch(input.fetchImpl ?? deps.fetchImpl);
      if (typeof fetchFn !== 'function') {
        return { status: 'fallback', reason: 'unsupported-transport', detail: 'fetch-unavailable' };
      }

      const dispatchHttp = async (
        httpReq: PreparedDecisionHttpRequest,
        activeSignal: AbortSignal,
      ): Promise<{ status: number; bodyText: string }> => {
        const response = await fetchFn(httpReq.url, {
          method: httpReq.method,
          headers: httpReq.headers,
          body: JSON.stringify(httpReq.body),
          redirect: 'error',
          signal: activeSignal,
        });
        const bodyText = await response.text();
        return { status: response.status, bodyText };
      };

      const httpResponse =
        localHandle && localBinding
          ? await localHandle.runtime.runDecision(
              localBinding,
              combinedSignal,
              async (ownedSignal, privateHeaders) =>
                dispatchHttp(
                  {
                    ...prepared,
                    headers: { ...prepared.headers, ...privateHeaders },
                  },
                  ownedSignal,
                ),
            )
          : await dispatchHttp(prepared, combinedSignal);

      if (httpResponse.status < 200 || httpResponse.status >= 300) {
        return {
          status: 'fallback',
          reason: 'http-error',
          detail: `http-status-${httpResponse.status}`,
        };
      }

      let decodedBody: unknown;
      try {
        decodedBody = JSON.parse(httpResponse.bodyText);
      } catch {
        return {
          status: 'fallback',
          reason: 'invalid-response',
          detail: 'response-json-invalid',
        };
      }

      const effectiveParseOptions: DecisionParseOptions = {
        resolveNoul: (probability) => probability >= 0.5,
        ...input.parseOptions,
      };
      const parsed = parseDecisionResponse(prepared, decodedBody, effectiveParseOptions);
      return {
        status: 'ok',
        stage,
        model: resolvedRef,
        backend,
        result: parsed.result,
      };
    } catch (error) {
      if (timeoutController.signal.aborted || coldStartTimeoutController.signal.aborted) {
        return { status: 'fallback', reason: 'timeout' };
      }
      if (input?.signal?.aborted) {
        return { status: 'fallback', reason: 'aborted' };
      }
      if (error instanceof LocalLlamaError) {
        return {
          status: 'fallback',
          reason: 'local-runtime-unavailable',
          detail: error.code,
        };
      }
      if (error instanceof DecisionProtocolError) {
        return {
          status: 'fallback',
          reason: 'invalid-response',
          detail: error.code,
        };
      }
      if (error instanceof SyntaxError) {
        return {
          status: 'fallback',
          reason: 'invalid-response',
          detail: 'response-json-invalid',
        };
      }
      return {
        status: 'fallback',
        reason: 'execution-error',
        detail: error instanceof Error ? error.message : 'unknown-error',
      };
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (coldStartTimer !== undefined) {
        clearTimeout(coldStartTimer);
      }
    }
  };
}

const defaultOptionalDecisionRunner = createOptionalDecisionRunner();

export function runOptionalDecision(
  input: RunOptionalDecisionInput,
): Promise<OptionalDecisionRunOutcome> {
  return defaultOptionalDecisionRunner(input);
}
