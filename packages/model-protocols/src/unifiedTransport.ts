import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { Agent as UndiciAgent } from 'undici';
import type {
  GenerationUsage,
  ModelProtocol,
  ResolvedModel,
  ThinkingControl,
} from '@closure/shared-contracts';
import { ProtocolCapabilityError, ProtocolHttpError } from './errors';
import { normalizeBaseUrl } from './http';
import { sanitizePortableToolsForEngine, type WeakSchemaEngineTarget } from './portableToolSchema';
import { stripReasoningBlocksWithDetails } from './reasoningStripper';
import {
  classifyStreamOutcome,
  createStreamAnomalyError,
  parseEmbeddedStreamErrorPayload,
  type StreamErrorClassification,
} from './streamErrorClassifier';
import { streamBuiltInHttpSse } from './unifiedSseDriver';
import {
  DEFAULT_TRANSIENT_IDEMPOTENT_RETRY_POLICY,
  withPolicyStreamRetry,
  type IdempotentRetryPolicy,
  type NonIdempotentRetryPolicy,
  type RetryPolicy,
} from './withPolicyRetry';

/** Four canonical protocols supported by the unified model transport. */
export type UnifiedProtocol =
  | 'openai-compatible'
  | 'anthropic-compatible'
  | 'google-generative-ai'
  | 'google-vertex';

export const UNIFIED_PROTOCOLS: readonly UnifiedProtocol[] = Object.freeze([
  'openai-compatible',
  'anthropic-compatible',
  'google-generative-ai',
  'google-vertex',
]);

/**
 * LIFO + 8s freeSocketTimeout Keep-Alive pool settings.
 * Eliminates stale-socket `-1s Socket Hang Up` against reverse proxies / CDNs whose idle
 * timeout is typically 10–15s by preferring hot connections (LIFO) and closing idle sockets at 8s.
 */
export const UNIFIED_KEEP_ALIVE_POOL_CONFIG = Object.freeze({
  scheduling: 'lifo' as const,
  freeSocketTimeout: 8_000,
  keepAliveTimeout: 8_000,
  keepAliveMaxTimeout: 8_000,
  pipelining: 0,
});

export interface KeepAlivePoolOptions {
  readonly freeSocketTimeoutMs?: number;
  readonly insecure?: boolean;
  readonly connections?: number;
  /** Optional pinned DNS lookup callback for TCP-connect-level SSRF IP pinning. */
  readonly lookup?: (...args: any[]) => void;
  /** Optional TLS SNI servername override when connecting via a pinned IP. */
  readonly servername?: string;
}

const rawToAdaptedDispatchers = new WeakMap<object, object>();
const adaptedDispatcherProxies = new WeakSet<object>();

function toRawHeaderBuffers(headers: unknown): Buffer[] {
  if (Array.isArray(headers)) return headers as Buffer[];
  const out: Buffer[] = [];
  if (!headers || typeof headers !== 'object') return out;
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (Array.isArray(value)) {
      for (const item of value)
        out.push(Buffer.from(key, 'latin1'), Buffer.from(String(item), 'latin1'));
    } else if (value !== undefined) {
      out.push(Buffer.from(key, 'latin1'), Buffer.from(String(value), 'latin1'));
    }
  }
  return out;
}

/**
 * Single-source bridge allowing `undici@8+` (Dispatcher v2 `onRequestStart`) Agents and
 * ProxyAgents to work seamlessly with Node 24 / Electron 45 built-in `globalThis.fetch`
 * (built-in `undici@7.30.x` Dispatcher v1 `onConnect`/`onHeaders`/`onData`/`onComplete`/`onError`),
 * while passing native v2 callers straight through, preserving `close()`/`destroy()`/
 * `[Symbol.asyncDispose]()`, and caching `raw -> wrapped` idempotently via WeakMap.
 */
export function adaptUndiciDispatcherForRuntimeFetch<
  T extends { dispatch: (...args: any[]) => any },
>(dispatcher: T): T {
  if (!dispatcher || typeof dispatcher !== 'object' || adaptedDispatcherProxies.has(dispatcher)) {
    return dispatcher;
  }
  const cached = rawToAdaptedDispatchers.get(dispatcher);
  if (cached) return cached as T;
  const wrapped = new Proxy(dispatcher, {
    get(target, prop) {
      if (prop === 'dispatch') {
        return (
          opts: Record<string, unknown>,
          handler: Record<string, (...args: any[]) => any>,
        ) => {
          if (
            handler &&
            typeof handler === 'object' &&
            typeof handler.onRequestStart !== 'function'
          ) {
            const compatOpts = opts && opts.allowH2 !== false ? { ...opts, allowH2: false } : opts;
            const rawOf = (ctrlVal: unknown, fallback: unknown) =>
              Array.isArray(ctrlVal) ? ctrlVal : toRawHeaderBuffers(ctrlVal ?? fallback);
            return target.dispatch(compatOpts, {
              onRequestStart(ctrl: { abort: (r?: unknown) => void }, ctx?: unknown) {
                handler.onConnect?.((r?: unknown) => ctrl.abort(r), ctx);
              },
              onRequestUpgrade(
                ctrl: { rawHeaders?: unknown },
                sc: number,
                h: unknown,
                sock: unknown,
              ) {
                handler.onUpgrade?.(sc, rawOf(ctrl?.rawHeaders, h), sock);
              },
              onResponseStart(
                ctrl: { rawHeaders?: unknown; pause: () => void; resume: () => void },
                sc: number,
                h: unknown,
                msg: string,
              ) {
                if (
                  handler.onHeaders?.(sc, rawOf(ctrl?.rawHeaders, h), () => ctrl.resume(), msg) ===
                  false
                ) {
                  ctrl.pause();
                }
              },
              onResponseData(ctrl: { pause: () => void }, chunk: Uint8Array) {
                if (handler.onData?.(chunk) === false) ctrl.pause();
              },
              onResponseEnd(ctrl: { rawTrailers?: unknown }, trailers: unknown) {
                handler.onComplete?.(rawOf(ctrl?.rawTrailers, trailers));
              },
              onResponseError(_ctrl: unknown, err: unknown) {
                if (typeof handler.onError !== 'function') throw err;
                handler.onError(err);
              },
              onBodySent(chunk: Uint8Array) {
                handler.onBodySent?.(chunk);
              },
              onRequestSent() {
                handler.onRequestSent?.();
              },
              onResponseStarted() {
                handler.onResponseStarted?.();
              },
            });
          }
          return target.dispatch(opts, handler);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' && !Object.prototype.hasOwnProperty.call(target, prop)
        ? value.bind(target)
        : value;
    },
  });
  rawToAdaptedDispatchers.set(dispatcher, wrapped);
  adaptedDispatcherProxies.add(wrapped);
  return wrapped;
}

/** Creates an undici Agent configured with 8s keep-alive ceiling, pipelining disabled, and optional pinned TCP lookup. */
export function createLifoKeepAliveAgent(options: KeepAlivePoolOptions = {}): UndiciAgent {
  const timeout = options.freeSocketTimeoutMs ?? UNIFIED_KEEP_ALIVE_POOL_CONFIG.freeSocketTimeout;
  const connect: Record<string, unknown> = {};
  if (options.insecure === true) connect.rejectUnauthorized = false;
  if (options.lookup !== undefined) connect.lookup = options.lookup;
  if (options.servername !== undefined) connect.servername = options.servername;
  return adaptUndiciDispatcherForRuntimeFetch(
    new UndiciAgent({
      keepAliveTimeout: timeout,
      keepAliveMaxTimeout: timeout,
      pipelining: UNIFIED_KEEP_ALIVE_POOL_CONFIG.pipelining,
      ...(options.connections !== undefined ? { connections: options.connections } : {}),
      ...(Object.keys(connect).length > 0 ? { connect } : {}),
    }),
  );
}

/**
 * Creates Node `http.Agent` / `https.Agent` pair with explicit LIFO scheduling and
 * 8s `freeSocketTimeout` (for SDKs/transports using Node `http(s)` agents).
 */
export function createNodeLifoKeepAliveAgents(options: KeepAlivePoolOptions = {}): {
  readonly httpAgent: HttpAgent;
  readonly httpsAgent: HttpsAgent;
  readonly freeSocketTimeout: number;
  readonly scheduling: 'lifo';
} {
  const freeSocketTimeout =
    options.freeSocketTimeoutMs ?? UNIFIED_KEEP_ALIVE_POOL_CONFIG.freeSocketTimeout;
  const httpAgent = new HttpAgent({
    keepAlive: true,
    scheduling: 'lifo',
    timeout: freeSocketTimeout,
  });
  const httpsAgent = new HttpsAgent({
    keepAlive: true,
    scheduling: 'lifo',
    timeout: freeSocketTimeout,
    ...(options.insecure === true ? { rejectUnauthorized: false } : {}),
  });
  return { httpAgent, httpsAgent, freeSocketTimeout, scheduling: 'lifo' };
}

export const MAX_CUSTOM_KEEP_ALIVE_DISPATCHERS = 16;

let defaultKeepAliveDispatcher: UndiciAgent | undefined;
let insecureKeepAliveDispatcher: UndiciAgent | undefined;
const customKeepAliveDispatchers = new Map<string, UndiciAgent>();

function normalizeCustomFreeSocketTimeoutMs(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const normalized = Math.max(1, Math.round(value));
  return normalized === UNIFIED_KEEP_ALIVE_POOL_CONFIG.freeSocketTimeout ? undefined : normalized;
}

export function getUnifiedKeepAliveDispatcher(
  insecure = false,
  freeSocketTimeoutMs?: number,
): UndiciAgent {
  const customTimeout = normalizeCustomFreeSocketTimeoutMs(freeSocketTimeoutMs);
  if (customTimeout !== undefined) {
    const cacheKey = `${insecure ? 'insecure' : 'secure'}:${customTimeout}`;
    const cached = customKeepAliveDispatchers.get(cacheKey);
    if (cached) {
      customKeepAliveDispatchers.delete(cacheKey);
      customKeepAliveDispatchers.set(cacheKey, cached);
      return cached;
    }
    const created = createLifoKeepAliveAgent({ insecure, freeSocketTimeoutMs: customTimeout });
    customKeepAliveDispatchers.set(cacheKey, created);
    while (customKeepAliveDispatchers.size > MAX_CUSTOM_KEEP_ALIVE_DISPATCHERS) {
      const oldestKey = customKeepAliveDispatchers.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = customKeepAliveDispatchers.get(oldestKey);
      customKeepAliveDispatchers.delete(oldestKey);
      void evicted?.close().catch(() => {});
    }
    return created;
  }

  if (insecure) {
    insecureKeepAliveDispatcher ??= createLifoKeepAliveAgent({ insecure: true });
    return insecureKeepAliveDispatcher;
  }
  defaultKeepAliveDispatcher ??= createLifoKeepAliveAgent({ insecure: false });
  return defaultKeepAliveDispatcher;
}

// ── Unified message / tool / turn event contracts ──

export type UnifiedMessageRole = 'system' | 'developer' | 'user' | 'assistant' | 'tool';

export interface UnifiedToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
  readonly thoughtSignature?: string;
}

export interface UnifiedMessage {
  readonly role: UnifiedMessageRole;
  readonly content: string | ReadonlyArray<Record<string, unknown>>;
  readonly toolCalls?: readonly UnifiedToolCall[];
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly reasoning?: string;
  readonly reasoningSignature?: string;
}

export interface UnifiedToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly parameters: Record<string, unknown>;
}

/**
 * Unified turn event stream emitted across all 4 protocols.
 * Abolishes separate `oneshot` / `child` transport channels: a oneshot call is simply
 * `{ maxRounds: 1, tools: [] }` over this exact stream.
 */
export type TurnEvent =
  | {
      readonly type: 'start';
      readonly model: string;
      readonly protocol: UnifiedProtocol;
      readonly attempt: number;
    }
  | { readonly type: 'text-delta'; readonly delta: string }
  | { readonly type: 'reasoning-delta'; readonly delta: string }
  | {
      readonly type: 'tool-call-delta';
      readonly id: string;
      readonly name?: string;
      readonly argumentsDelta: string;
    }
  | { readonly type: 'tool-call'; readonly toolCall: UnifiedToolCall }
  | { readonly type: 'usage'; readonly usage: GenerationUsage }
  | {
      readonly type: 'done';
      readonly text: string;
      readonly reasoning?: string;
      readonly reasoningSignature?: string;
      readonly toolCalls: readonly UnifiedToolCall[];
      readonly finishReason: string;
      readonly usage?: GenerationUsage;
      readonly downgradedDeveloperRole?: boolean;
    }
  | {
      readonly type: 'error';
      readonly error: Error;
      readonly classification?: StreamErrorClassification;
    };

export interface UnifiedTurnRequest {
  readonly model: ResolvedModel;
  readonly messages: readonly UnifiedMessage[];
  readonly tools?: readonly UnifiedToolDefinition[];
  /** Unified execution profile: `oneshot` is simply `maxRounds: 1, tools: []`. */
  readonly maxRounds?: number;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly thinking?: ThinkingControl;
  readonly cacheControl?: boolean;
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
  /** Retry policy (defaults to idempotent 8 attempts (1 initial + 7 retries); set `{ idempotent: false, maxAttempts: 1 }` for non-idempotent). */
  readonly retryPolicy?: RetryPolicy;
  /** Optional weak-engine metadata for outbound portable tool schema sanitization. */
  readonly engineTarget?: WeakSchemaEngineTarget;
  /** Strip `<think>` / headless reasoning leaks from final visible text when provider embeds them inline. */
  readonly stripInlineReasoningTags?: boolean;
}

export interface CollectedTurnResult {
  readonly text: string;
  readonly reasoning?: string;
  readonly reasoningSignature?: string;
  readonly toolCalls: readonly UnifiedToolCall[];
  readonly finishReason: string;
  readonly usage?: GenerationUsage;
  readonly downgradedDeveloperRole: boolean;
}

/** Helper expressing the single-route invariant: oneshot is `maxRounds: 1, tools: []`. */
export function createOneShotTurnRequest(
  base: Omit<UnifiedTurnRequest, 'maxRounds' | 'tools'>,
): UnifiedTurnRequest {
  return {
    ...base,
    maxRounds: 1,
    tools: [],
  };
}

// ── Developer-role pre-first-packet auto-probe & downgrade cache ──

export class DeveloperRoleCompatibilityCache {
  private readonly unsupportedKeys = new Set<string>();

  gatewayKey(model: Pick<ResolvedModel, 'protocol' | 'baseUrl' | 'modelId'>): string {
    const normalizedBase = model.baseUrl ? normalizeBaseUrl(model.baseUrl).toLowerCase() : '';
    return `${model.protocol}|${normalizedBase}|${model.modelId.toLowerCase()}`;
  }

  isUnsupported(model: Pick<ResolvedModel, 'protocol' | 'baseUrl' | 'modelId'>): boolean {
    return this.unsupportedKeys.has(this.gatewayKey(model));
  }

  markUnsupported(model: Pick<ResolvedModel, 'protocol' | 'baseUrl' | 'modelId'>): void {
    this.unsupportedKeys.add(this.gatewayKey(model));
  }

  clear(): void {
    this.unsupportedKeys.clear();
  }
}

export const defaultDeveloperRoleCache = new DeveloperRoleCompatibilityCache();

export function hasDeveloperRoleMessage(messages: readonly UnifiedMessage[]): boolean {
  return messages.some((m) => m.role === 'developer');
}

export function rewriteDeveloperMessagesToSystem(
  messages: readonly UnifiedMessage[],
): UnifiedMessage[] {
  return messages.map((m) => (m.role === 'developer' ? { ...m, role: 'system' } : m));
}

const DEVELOPER_ROLE_REJECT_PATTERNS = [
  /developer/i,
  /invalid[_ -]?role|unsupported[_ -]?role|unknown[_ -]?role|role.*must be one of|messages\[\d+\]\.role/i,
];

export function isUnsupportedDeveloperRoleError(err: unknown): boolean {
  const status =
    err instanceof ProtocolHttpError
      ? err.status
      : err && typeof err === 'object' && typeof (err as { status?: unknown }).status === 'number'
        ? (err as { status: number }).status
        : undefined;
  if (status !== undefined && status !== 400 && status !== 422) {
    return false;
  }
  const message = err instanceof Error ? err.message : String(err);
  const excerpt = err instanceof ProtocolHttpError ? (err.bodyExcerpt ?? '') : '';
  const combined = `${message}\n${excerpt}`;
  return (
    DEVELOPER_ROLE_REJECT_PATTERNS[0]!.test(combined) &&
    DEVELOPER_ROLE_REJECT_PATTERNS[1]!.test(combined)
  );
}

// ── Structural @earendil-works/pi-ai@1.6.0 driver seam ──

export type PiAiAssistantStreamEvent =
  | { readonly type: 'start' }
  | { readonly type: 'text_delta'; readonly delta: string }
  | { readonly type: 'thinking_delta'; readonly delta: string }
  | {
      readonly type: 'toolcall_delta';
      readonly delta: string;
      readonly contentIndex?: number;
      readonly id?: string;
      readonly name?: string;
    }
  | {
      readonly type: 'toolcall_end';
      readonly toolCall: {
        readonly id: string;
        readonly name: string;
        readonly arguments: Record<string, unknown> | string;
        readonly thoughtSignature?: string;
      };
    }
  | {
      readonly type: 'done';
      readonly reason: string;
      readonly message: {
        readonly content: ReadonlyArray<
          | { readonly type: 'text'; readonly text: string }
          | {
              readonly type: 'thinking';
              readonly thinking: string;
              readonly thinkingSignature?: string;
            }
          | {
              readonly type: 'toolCall';
              readonly id: string;
              readonly name: string;
              readonly arguments: Record<string, unknown> | string;
              readonly thoughtSignature?: string;
            }
        >;
        readonly usage?: {
          readonly input?: number;
          readonly output?: number;
          readonly cacheRead?: number;
          readonly cacheWrite?: number;
          readonly reasoning?: number;
          readonly totalTokens?: number;
        };
      };
    }
  | {
      readonly type: 'error';
      readonly reason: string;
      readonly error: { readonly errorMessage?: string };
    };

export type PiAiProtocolDriver = (input: {
  readonly protocol: UnifiedProtocol;
  readonly model: ResolvedModel;
  readonly messages: readonly UnifiedMessage[];
  readonly tools: readonly UnifiedToolDefinition[];
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly thinking?: ThinkingControl;
  readonly cacheControl?: boolean;
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
  readonly fetch: typeof globalThis.fetch;
}) => AsyncIterable<PiAiAssistantStreamEvent>;

export type PiAiDriverRegistry = Partial<Record<UnifiedProtocol, PiAiProtocolDriver>>;

let registeredPiAiDrivers: PiAiDriverRegistry = {};

/**
 * Registers host-provided `@earendil-works/pi-ai@1.6.0` protocol drivers (e.g. from desktop shell)
 * without coupling `@closure/model-protocols` `package.json` to shell runtime tarballs.
 */
export function registerPiAiTransportDrivers(drivers: PiAiDriverRegistry): void {
  registeredPiAiDrivers = { ...registeredPiAiDrivers, ...drivers };
}

export function clearPiAiTransportDriversForTest(): void {
  registeredPiAiDrivers = {};
}

export interface UnifiedModelTransportOptions {
  readonly fetch?: typeof globalThis.fetch;
  readonly drivers?: PiAiDriverRegistry;
  readonly developerRoleCache?: DeveloperRoleCompatibilityCache;
  readonly defaultRetryPolicy?: IdempotentRetryPolicy | NonIdempotentRetryPolicy;
  readonly freeSocketTimeoutMs?: number;
}

function assertUnifiedProtocol(protocol: ModelProtocol): UnifiedProtocol {
  if (
    protocol === 'openai-compatible' ||
    protocol === 'anthropic-compatible' ||
    protocol === 'google-generative-ai' ||
    protocol === 'google-vertex'
  ) {
    return protocol;
  }
  if (protocol === 'google-studio') {
    return 'google-generative-ai';
  }
  throw new ProtocolCapabilityError(
    `UnifiedModelTransport does not support protocol "${protocol}"`,
  );
}

function createKeepAliveFetch(
  baseFetch: typeof globalThis.fetch,
  insecure: boolean,
  freeSocketTimeoutMs?: number,
): typeof globalThis.fetch {
  const dispatcher = getUnifiedKeepAliveDispatcher(insecure, freeSocketTimeoutMs);
  return (input, init) => {
    const nextInit: RequestInit = { ...(init ?? {}) };
    if ((nextInit as { dispatcher?: unknown }).dispatcher === undefined) {
      (nextInit as { dispatcher?: unknown }).dispatcher = dispatcher;
    }
    return baseFetch(input, nextInit);
  };
}

/**
 * Adapts a registered `@earendil-works/pi-ai@1.6.0` protocol driver into the unified `TurnEvent` stream.
 */
async function* streamViaPiAiDriver(input: {
  readonly driver: PiAiProtocolDriver;
  readonly protocol: UnifiedProtocol;
  readonly request: UnifiedTurnRequest;
  readonly messages: readonly UnifiedMessage[];
  readonly tools: readonly UnifiedToolDefinition[];
  readonly fetchFn: typeof globalThis.fetch;
  readonly attempt: number;
  readonly downgradedDeveloperRole: boolean;
}): AsyncIterable<TurnEvent> {
  const { driver, protocol, request, messages, tools, fetchFn, attempt, downgradedDeveloperRole } =
    input;
  yield { type: 'start', model: request.model.modelId, protocol, attempt };

  let text = '';
  let reasoning = '';
  let reasoningSignature: string | undefined;
  let finishReason: string | null = null;
  let chunkCount = 0;
  let usage: GenerationUsage | undefined;
  const toolCalls: UnifiedToolCall[] = [];

  const stream = driver({
    protocol,
    model: request.model,
    messages,
    tools,
    temperature: request.temperature,
    maxTokens: request.maxTokens,
    thinking: request.thinking,
    cacheControl: request.cacheControl,
    sessionId: request.sessionId,
    signal: request.signal,
    fetch: fetchFn,
  });

  for await (const ev of stream) {
    if (ev.type === 'text_delta' && ev.delta.length > 0) {
      text += ev.delta;
      chunkCount += 1;
      yield { type: 'text-delta', delta: ev.delta };
    } else if (ev.type === 'thinking_delta' && ev.delta.length > 0) {
      reasoning += ev.delta;
      chunkCount += 1;
      yield { type: 'reasoning-delta', delta: ev.delta };
    } else if (ev.type === 'toolcall_delta' && ev.delta.length > 0) {
      chunkCount += 1;
      yield {
        type: 'tool-call-delta',
        id: ev.id ?? `call_${ev.contentIndex ?? 0}`,
        name: ev.name,
        argumentsDelta: ev.delta,
      };
    } else if (ev.type === 'toolcall_end') {
      const argsStr =
        typeof ev.toolCall.arguments === 'string'
          ? ev.toolCall.arguments
          : JSON.stringify(ev.toolCall.arguments);
      const tc: UnifiedToolCall = {
        id: ev.toolCall.id,
        name: ev.toolCall.name,
        arguments: argsStr,
        ...(ev.toolCall.thoughtSignature ? { thoughtSignature: ev.toolCall.thoughtSignature } : {}),
      };
      toolCalls.push(tc);
      chunkCount += 1;
      yield { type: 'tool-call', toolCall: tc };
    } else if (ev.type === 'done') {
      finishReason = ev.reason;
      const textParts: string[] = [];
      const thinkingParts: string[] = [];
      for (const block of ev.message.content) {
        if (block.type === 'text') textParts.push(block.text);
        else if (block.type === 'thinking') {
          thinkingParts.push(block.thinking);
          if (block.thinkingSignature) reasoningSignature = block.thinkingSignature;
        }
      }
      if (textParts.length > 0) text = textParts.join('');
      if (thinkingParts.length > 0) reasoning = thinkingParts.join('');
      if (ev.message.usage) {
        usage = {
          promptTokens: ev.message.usage.input,
          completionTokens: ev.message.usage.output,
          totalTokens: ev.message.usage.totalTokens,
          thinkingTokens: ev.message.usage.reasoning,
          cacheReadTokens: ev.message.usage.cacheRead,
        };
        yield { type: 'usage', usage };
      }
    } else if (ev.type === 'error') {
      const msg = ev.error.errorMessage ?? 'Pi provider request failed';
      const embedded = parseEmbeddedStreamErrorPayload(msg);
      if (embedded) {
        throw createStreamAnomalyError(
          classifyStreamOutcome({
            finishReason: null,
            chunkCount,
            visibleTextLength: text.length,
            embeddedError: embedded,
          })!,
          { embeddedError: embedded },
        );
      }
      throw new ProtocolHttpError(msg, 502);
    }
  }

  let finalText = text;
  let finalReasoning = reasoning;
  if (request.stripInlineReasoningTags && finalText.length > 0) {
    const stripped = stripReasoningBlocksWithDetails(finalText);
    finalText = stripped.text;
    if (stripped.reasoning) {
      finalReasoning = finalReasoning
        ? `${finalReasoning}\n${stripped.reasoning}`
        : stripped.reasoning;
    }
  }

  const anomaly = classifyStreamOutcome({
    finishReason,
    chunkCount,
    visibleTextLength: finalText.length,
    reasoningLength: finalReasoning.length,
    toolCallCount: toolCalls.length,
  });
  if (anomaly) {
    throw createStreamAnomalyError(anomaly, {
      accumulatedText: finalText,
      accumulatedReasoning: finalReasoning || undefined,
    });
  }

  yield {
    type: 'done',
    text: finalText,
    ...(finalReasoning ? { reasoning: finalReasoning } : {}),
    ...(reasoningSignature ? { reasoningSignature } : {}),
    toolCalls,
    finishReason: finishReason ?? 'stop',
    ...(usage ? { usage } : {}),
    ...(downgradedDeveloperRole ? { downgradedDeveloperRole: true } : {}),
  };
}

/**
 * Single unified model transport for Closure 0.5.0:
 * - Thinly wraps `@earendil-works/pi-ai@1.6.0` (when registered) or built-in SSE across all 4 protocols
 * - LIFO + `freeSocketTimeout: 8000` Keep-Alive pool
 * - `developer` -> `system` pre-first-packet auto-probe downgrade & cache
 * - Weak-engine outbound portable tool schema sanitization (clone-only)
 * - 3-state stream error classifier + `withPolicyStreamRetry` 0-chunk-only retry invariant
 */
export class UnifiedModelTransport {
  private readonly baseFetch: typeof globalThis.fetch;
  private readonly drivers: PiAiDriverRegistry;
  private readonly developerCache: DeveloperRoleCompatibilityCache;
  private readonly defaultRetryPolicy: RetryPolicy;
  private readonly freeSocketTimeoutMs?: number;

  constructor(options: UnifiedModelTransportOptions = {}) {
    this.baseFetch = options.fetch ?? globalThis.fetch;
    this.drivers = options.drivers ?? {};
    this.developerCache = options.developerRoleCache ?? defaultDeveloperRoleCache;
    this.defaultRetryPolicy =
      options.defaultRetryPolicy ?? DEFAULT_TRANSIENT_IDEMPOTENT_RETRY_POLICY;
    this.freeSocketTimeoutMs = options.freeSocketTimeoutMs;
  }

  async *streamTurn(request: UnifiedTurnRequest): AsyncIterable<TurnEvent> {
    const protocol = assertUnifiedProtocol(request.model.protocol);
    const driver = this.drivers[protocol] ?? registeredPiAiDrivers[protocol];
    const fetchFn = createKeepAliveFetch(
      this.baseFetch,
      request.model.verifySsl === true,
      this.freeSocketTimeoutMs,
    );
    const targetInfo: WeakSchemaEngineTarget = {
      baseUrl: request.model.baseUrl,
      provider: request.model.keyId,
      modelId: request.model.modelId,
      ...(request.engineTarget ?? {}),
    };
    const outboundTools = sanitizePortableToolsForEngine(request.tools ?? [], targetInfo);

    const policy: RetryPolicy = request.retryPolicy
      ? { ...request.retryPolicy, signal: request.signal ?? request.retryPolicy.signal }
      : { ...this.defaultRetryPolicy, signal: request.signal };

    const runAttempt = (
      messages: readonly UnifiedMessage[],
      attempt: number,
      downgraded: boolean,
    ): AsyncIterable<TurnEvent> =>
      driver
        ? streamViaPiAiDriver({
            driver,
            protocol,
            request,
            messages,
            tools: outboundTools,
            fetchFn,
            attempt,
            downgradedDeveloperRole: downgraded,
          })
        : streamBuiltInHttpSse({
            protocol,
            request,
            messages,
            tools: outboundTools,
            fetchFn,
            attempt,
            downgradedDeveloperRole: downgraded,
          });

    const { developerCache } = this;
    yield* withPolicyStreamRetry<TurnEvent>(
      (ctx) =>
        (async function* () {
          const containsDeveloper = hasDeveloperRoleMessage(request.messages);
          const alreadyUnsupported =
            containsDeveloper && developerCache.isUnsupported(request.model);
          const initialMessages = alreadyUnsupported
            ? rewriteDeveloperMessagesToSystem(request.messages)
            : request.messages;

          try {
            for await (const ev of runAttempt(initialMessages, ctx.attempt, alreadyUnsupported)) {
              if (
                ev.type === 'text-delta' ||
                ev.type === 'reasoning-delta' ||
                ev.type === 'tool-call-delta' ||
                ev.type === 'tool-call'
              ) {
                ctx.markChunkEmitted();
              }
              yield ev;
            }
            return;
          } catch (err) {
            // Auto-probe developer role downgrade ONLY before any chunk is emitted.
            if (
              containsDeveloper &&
              !alreadyUnsupported &&
              !ctx.hasEmittedChunk() &&
              !request.signal?.aborted &&
              isUnsupportedDeveloperRoleError(err)
            ) {
              developerCache.markUnsupported(request.model);
              const downgradedMessages = rewriteDeveloperMessagesToSystem(request.messages);
              for await (const ev of runAttempt(downgradedMessages, ctx.attempt, true)) {
                if (
                  ev.type === 'text-delta' ||
                  ev.type === 'reasoning-delta' ||
                  ev.type === 'tool-call-delta' ||
                  ev.type === 'tool-call'
                ) {
                  ctx.markChunkEmitted();
                }
                yield ev;
              }
              return;
            }
            throw err;
          }
        })(),
      policy,
      {
        // Only content/tool chunks latch the 0-chunk gate; `start` metadata alone does not.
        countsAsChunk: (ev) =>
          ev.type === 'text-delta' ||
          ev.type === 'reasoning-delta' ||
          ev.type === 'tool-call-delta' ||
          ev.type === 'tool-call',
      },
    );
  }

  async collectTurn(request: UnifiedTurnRequest): Promise<CollectedTurnResult> {
    let text = '';
    let reasoning: string | undefined;
    let reasoningSignature: string | undefined;
    let toolCalls: readonly UnifiedToolCall[] = [];
    let finishReason = 'stop';
    let usage: GenerationUsage | undefined;
    let downgradedDeveloperRole = false;

    for await (const event of this.streamTurn(request)) {
      if (event.type === 'done') {
        text = event.text;
        reasoning = event.reasoning;
        reasoningSignature = event.reasoningSignature;
        toolCalls = event.toolCalls;
        finishReason = event.finishReason;
        usage = event.usage;
        downgradedDeveloperRole = event.downgradedDeveloperRole === true;
      }
    }

    return {
      text,
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(reasoningSignature !== undefined ? { reasoningSignature } : {}),
      toolCalls,
      finishReason,
      ...(usage !== undefined ? { usage } : {}),
      downgradedDeveloperRole,
    };
  }
}

export function createUnifiedModelTransport(
  options?: UnifiedModelTransportOptions,
): UnifiedModelTransport {
  return new UnifiedModelTransport(options);
}
