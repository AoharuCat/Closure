import { randomUUID } from 'node:crypto';
import type {
  AssistantMessage,
  Context,
  ImageContent,
  Message,
  Model,
  TextContent,
  ToolCall,
  ToolResultMessage,
} from '@earendil-works/pi-ai';
import { stream as streamOpenAI } from '@earendil-works/pi-ai/api/openai-completions';
import { stream as streamAnthropic } from '@earendil-works/pi-ai/api/anthropic-messages';
import { stream as streamGoogle } from '@earendil-works/pi-ai/api/google-generative-ai';
import { stream as streamVertex } from '@earendil-works/pi-ai/api/google-vertex';
import {
  assertGoogleReady,
  assertGoogleSignatures,
  googlePayload,
  verifyGoogleWire,
  googlePromptPriceBand,
} from './googleNative';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { PiNativePhysicalModelOperands, Json } from '@closure/shared-contracts';
import {
  getCurrentTools,
  toToolDeclaration,
  normalizeContext,
} from '@earendil-works/pi-ai/utils/transcript';
import type {
  GenerationMessage,
  GenerationUsage,
  ResolvedModel,
  TextGenerationRequest,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import {
  THINKING_PROFILES,
  applyAnthropicStablePrefixesToWireBody,
  isGoogleProtocol,
  isSafetyReasonToken,
  resolveGoogleThinkingConfig,
  resolveRequestTimeoutBudget,
} from '@closure/shared-contracts';
import {
  classifyGenerationFailure,
  dispatchGenerationCallRecord,
  getInsecureDispatcher,
  normalizeBaseUrl,
  resolveEffectiveDispatcherForUrl,
  ProtocolCapabilityError,
  ProtocolContextOverflowError,
  ProtocolHttpError,
  ProtocolSchemaError,
  ProtocolTimeoutError,
  StreamInterruptedError,
  truncateForLedger,
  usageToLedgerTokenFields,
} from '@closure/model-protocols';
import type { GenerationDelta, ProtocolCallContext } from '@closure/model-protocols';
import type { NativeCarrierPreparationContext } from './nativePreparationWitness';
import {
  getL3RuntimePorts,
  type L3TavernCarrierCallOptions as TavernCarrierCallOptions,
  type L3TavernCarrierDirectRunOverrides as TavernCarrierDirectRunOverrides,
} from '@closure/shell-core/core/l3RuntimePorts';
import { imageContentToGenerationPart } from './nativeGenerationTransport';
import { PI_NATIVE_IMAGE_REFERENCE_MIME } from '@closure/shared-contracts';
import { nativeToolImageDeliveries, nativeWireImageHashes } from './nativeToolImageDelivery';
import { UNBOUNDED_SYSTEM_FETCH } from '@closure/shell-core/net/llmSystemFetch';
import { isLocalLoopbackProviderUrl } from '../../model/localRuntimeProbe';
import {
  DEFAULT_AUTO_CONTINUATION_MAX_ROUNDS,
  DEFAULT_AUTO_CONTINUATION_MIN_CLEAN_CHARS,
  DEFAULT_DRAFT_ROLLBACK_MAX_RETRIES,
  DEFAULT_STREAM_CHUNK_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_TERMINAL_GRACE_MS,
  mergeContinuationProse,
  runPiDraftRollbackLoop,
  sanitizeAnthropicThinkingConflicts,
  wrapStreamReplacedNoticeForBuffer,
  type PiAutoContinuationOptions,
  type PiDraftRollbackOptions,
  type PiStreamWatchdogOptions,
} from './piTextCarrierResilience';
import { runPiAutoContinuationLoop } from './piTextCarrierContinuation';
import { resolveTavernCarrierHints } from './oneShotRoutingContext';
import {
  applyPayloadControls,
  bufferInteractiveResponse,
  finiteUsage,
  googleThinkingOption,
  markUsage,
  object,
  projectResponse,
  redactErrorText,
  usageObserver,
  usesMaxCompletionTokens,
  zeroUsage,
} from './piTextCarrierWireHelpers';

export {
  DEFAULT_AUTO_CONTINUATION_MAX_ROUNDS,
  DEFAULT_AUTO_CONTINUATION_MIN_CLEAN_CHARS,
  DEFAULT_DRAFT_ROLLBACK_MAX_RETRIES,
  DEFAULT_STREAM_CHUNK_IDLE_TIMEOUT_MS,
  DEFAULT_STREAM_TERMINAL_GRACE_MS,
  mergeContinuationProse,
};
export type { PiAutoContinuationOptions, PiDraftRollbackOptions, PiStreamWatchdogOptions };

const LOOPBACK_KEYLESS_SENTINEL = '__closure_local_loopback_keyless__';

/** Shell-local physical carrier input. Native admission remains the caller's responsibility. */
export interface PiTextCarrierContext {
  /** Original Pi effort for native Responses; never reconstructed from a collapsed generic tier. */
  readonly reasoningEffort?: import('../chatgptPlan').PlanAttempt['reasoningEffort'];
  readonly context: Context;
  readonly onMessage?: (message: AssistantMessage) => void;
  /** Reported request facts survive a later transport/parser failure; this does not certify completeness. */
  readonly onUsage?: (usage: GenerationUsage) => void;
  readonly preparation?: NativeCarrierPreparationContext;
  /** Request-local byte checks retained through fallback attempts. */
  readonly imageSourceChecks?: Set<() => void>;
}

export interface PiTextCarrierCallContext extends ProtocolCallContext {
  readonly responseMode?: 'json' | 'stream';
  readonly fetch?: typeof globalThis.fetch;
  readonly native?: PiTextCarrierContext;
  readonly assertImageModelCurrent?: () => void;
  readonly assertGoogleModelCurrent?: () => void;
  readonly tavern?: TavernCarrierCallOptions;
  readonly streamWatchdog?: PiStreamWatchdogOptions;
  readonly autoContinuation?: PiAutoContinuationOptions;
  readonly draftRollback?: PiDraftRollbackOptions;
}

const observerErrors = new WeakSet<object>();

export function classifyPiTextFailure(
  error: unknown,
): ReturnType<typeof classifyGenerationFailure> {
  if (error instanceof Object && observerErrors.has(error)) {
    return {
      kind: 'program',
      eligible: false,
      reason: 'program: physical carrier observer failed',
    };
  }
  return classifyGenerationFailure(error);
}

function notify<T>(observer: ((value: T) => void) | undefined, value: T): void {
  try {
    observer?.(value);
  } catch (error) {
    const failure = error instanceof Object ? error : new Error(String(error));
    observerErrors.add(failure);
    throw failure;
  }
}

function userContent(
  content: GenerationMessage['content'],
): string | (TextContent | ImageContent)[] {
  if (typeof content === 'string') return content;
  return content.map((part) =>
    part.type === 'text'
      ? { type: 'text', text: part.text }
      : { type: 'image', data: part.image.b64Json, mimeType: part.image.mimeType },
  );
}

/** Prepare tool pixels against this exact fallback target, leaving committed native history untouched. */
export async function prepareNativeToolImages(
  resolved: ResolvedModel,
  ctx: PiTextCarrierCallContext,
): Promise<PiTextCarrierContext | undefined> {
  const native = ctx.native;
  if (native === undefined) return undefined;
  const tools = native.context.messages.filter(
    (message): message is ToolResultMessage =>
      message.role === 'toolResult' && message.content.some((part) => part.type === 'image'),
  );
  if (!tools.length) return native;
  if (native.preparation === undefined) {
    if (
      tools.some((message) =>
        message.content.some(
          (part) => part.type === 'image' && part.mimeType === PI_NATIVE_IMAGE_REFERENCE_MIME,
        ),
      )
    ) {
      throw new ProtocolSchemaError('native image: preparation-context-missing');
    }
    return native;
  }
  const resolveImagePartsFn = getL3RuntimePorts().imageParts?.resolveImageParts;
  if (typeof resolveImagePartsFn !== 'function') {
    throw new ProtocolSchemaError('native image: attachment-unconfigured');
  }
  const imageSourceChecks = native.imageSourceChecks ?? new Set<() => void>();
  const prepared = await resolveImagePartsFn(
    tools.map((message) => ({
      ...message,
      content: message.content.map((part) =>
        part.type === 'text'
          ? { type: 'text', text: part.text }
          : imageContentToGenerationPart(part),
      ),
    })),
    resolved,
    {
      signal: ctx.signal,
      preparation: native.preparation,
      onSourceCheck: (check) => imageSourceChecks.add(check),
    },
  );
  let toolIndex = 0;
  return {
    ...native,
    imageSourceChecks,
    context: {
      ...native.context,
      messages: native.context.messages.map((message) => {
        if (message.role !== 'toolResult' || !message.content.some((part) => part.type === 'image'))
          return message;
        const content = (prepared[toolIndex++] as { content: GenerationMessage['content'] })
          .content;
        return { ...message, content: userContent(content) as (TextContent | ImageContent)[] };
      }),
    },
  };
}

function parseArguments(value: string): ToolCall['arguments'] {
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    throw new ProtocolSchemaError('Tool arguments must be a JSON object');
  }
  const parsed = object(decoded);
  if (parsed === undefined) throw new ProtocolSchemaError('Tool arguments must be a JSON object');
  return parsed as ToolCall['arguments'];
}

function projectCrossModelGoogleAssistant(message: AssistantMessage): AssistantMessage {
  const content: AssistantMessage['content'] = [];
  for (const block of message.content) {
    if (block.type === 'toolCall') {
      const { thoughtSignature: _ignored, ...rest } = block;
      content.push(rest);
    } else if (block.type === 'text') {
      const { textSignature: _ignored, ...rest } = block;
      content.push(rest);
    } else if (block.type === 'thinking') {
      const { thinkingSignature: _ignored, redacted: _redacted, ...rest } = block;
      if (rest.thinking.trim().length > 0) content.push(rest);
    } else {
      content.push(block);
    }
  }
  return {
    ...message,
    content:
      content.length > 0
        ? content
        : [{ type: 'text', text: '[Prior model redacted reasoning omitted after model switch]' }],
  };
}

function projectNonVisionToolResult(message: ToolResultMessage): ToolResultMessage {
  const content: (TextContent | ImageContent)[] = message.content.map((block) => {
    if (block.type !== 'image') return block;
    const mime =
      block.mimeType && block.mimeType !== PI_NATIVE_IMAGE_REFERENCE_MIME
        ? ` (${block.mimeType})`
        : '';
    return {
      type: 'text',
      text: `[Historical tool image omitted: current model does not support vision${mime}]`,
    };
  });
  return { ...message, content };
}

function requestContext(
  model: Model<string>,
  request: TextGenerationRequest,
  native?: PiTextCarrierContext,
): Context {
  if (native !== undefined) {
    const users = request.messages.filter((message) => message.role === 'user');
    let userIndex = 0;
    const projectedMessages: Message[] = [];
    for (const message of native.context.messages) {
      if (message.role === 'assistant') {
        const isGoogleHistory =
          message.api === 'google-generative-ai' || message.api === 'google-vertex';
        const hasGoogleSignatures =
          isGoogleHistory &&
          message.content.some(
            (block) =>
              (block.type === 'toolCall' && block.thoughtSignature) ||
              (block.type === 'text' && block.textSignature) ||
              (block.type === 'thinking' && block.thinkingSignature),
          );
        const isSamePhysicalModel =
          message.api === model.api &&
          message.provider === model.provider &&
          message.model === model.id;
        if (hasGoogleSignatures && !isSamePhysicalModel) {
          if (!message.provider || !message.model) {
            throw new ProtocolCapabilityError(
              'Signed native thinking lacks exact physical provider provenance',
            );
          }
          const stripped = projectCrossModelGoogleAssistant(message);
          projectedMessages.push(
            stripped.responseModel !== undefined
              ? { ...stripped, model: stripped.responseModel }
              : stripped,
          );
          continue;
        }
        assertGoogleSignatures(message);
        if (
          message.content.some(
            (block) => block.type === 'thinking' && (block.redacted || block.thinkingSignature),
          )
        ) {
          if (
            (message.api !== 'openai-completions' &&
              message.api !== 'anthropic-messages' &&
              message.api !== 'google-generative-ai' &&
              message.api !== 'google-vertex') ||
            !message.provider ||
            !message.model
          ) {
            throw new ProtocolCapabilityError(
              'Signed native thinking lacks exact physical provider provenance',
            );
          }
        }
        projectedMessages.push(
          isSamePhysicalModel || message.responseModel === undefined
            ? message
            : { ...message, model: message.responseModel },
        );
        continue;
      }
      if (message.role === 'toolResult') {
        projectedMessages.push(
          !model.input.includes('image') && message.content.some((block) => block.type === 'image')
            ? projectNonVisionToolResult(message)
            : message,
        );
        continue;
      }
      if (message.role === 'user') {
        projectedMessages.push({
          ...message,
          content: userContent(
            users[userIndex++]?.content ?? (message.content as GenerationMessage['content']),
          ),
        });
        continue;
      }
      projectedMessages.push(message);
    }
    return { ...native.context, messages: projectedMessages };
  }
  const toolNames = new Map(
    request.messages.flatMap((message) =>
      message.role === 'assistant'
        ? (message.toolCalls ?? []).map((call) => [call.id, call.name] as const)
        : [],
    ),
  );
  const messages: Message[] = request.messages.map((message) => {
    if (message.role === 'user')
      return { role: 'user', content: userContent(message.content), timestamp: 0 };
    if (message.role === 'system')
      return { role: 'system', content: message.content, timestamp: 0 };
    if (message.role === 'tool')
      return {
        role: 'toolResult',
        toolCallId: message.toolCallId,
        toolName: toolNames.get(message.toolCallId) ?? '',
        content: [{ type: 'text', text: message.content }],
        isError: false,
        timestamp: 0,
      };
    return {
      role: 'assistant',
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: zeroUsage(),
      stopReason: 'stop',
      timestamp: 0,
      content: [
        ...(message.reasoning_content
          ? [
              {
                type: 'thinking' as const,
                thinking: message.reasoning_content,
                ...(message.reasoningSignature
                  ? { thinkingSignature: message.reasoningSignature }
                  : {}),
              },
            ]
          : []),
        ...(typeof message.content === 'string' && message.content
          ? [{ type: 'text' as const, text: message.content }]
          : []),
        ...(message.toolCalls ?? []).map((call) => ({
          type: 'toolCall' as const,
          id: call.id,
          name: call.name,
          arguments: parseArguments(call.arguments),
        })),
      ],
    };
  });
  return {
    messages,
    ...(request.tools?.length
      ? {
          tools: request.tools.map((tool) => ({
            name: tool.function.name,
            description: tool.function.description ?? '',
            parameters: tool.function.parameters as never,
          })),
        }
      : {}),
  };
}

function physicalModel(
  resolved: ResolvedModel,
  directVision: boolean,
):
  | Model<'openai-completions'>
  | Model<'anthropic-messages'>
  | Model<'google-generative-ai'>
  | Model<'google-vertex'> {
  if (
    resolved.protocol !== 'openai-compatible' &&
    resolved.protocol !== 'anthropic-compatible' &&
    !isGoogleProtocol(resolved.protocol)
  ) {
    throw new ProtocolCapabilityError(
      `Pi physical text carrier does not support ${resolved.protocol}`,
    );
  }
  const common = {
    id: resolved.modelId,
    name: resolved.modelId,
    provider: resolved.keyId,
    baseUrl:
      resolved.protocol === 'anthropic-compatible'
        ? normalizeBaseUrl(resolved.baseUrl).replace(/\/v1$/, '')
        : normalizeBaseUrl(resolved.baseUrl),
    input:
      resolved.vision || directVision
        ? (['text', 'image'] as ('text' | 'image')[])
        : (['text'] as ('text' | 'image')[]),
    reasoning: resolved.thinkingKind !== undefined,
    contextWindow: resolved.limits?.contextWindow ?? 200_000,
    maxTokens: resolved.limits?.maxOutputTokens ?? 32_768,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  if (isGoogleProtocol(resolved.protocol))
    return {
      ...common,
      ...(resolved.protocol === 'google-vertex' ? { baseUrl: '' } : {}),
      api: resolved.protocol === 'google-vertex' ? 'google-vertex' : 'google-generative-ai',
    };
  return resolved.protocol === 'openai-compatible'
    ? {
        ...common,
        api: 'openai-completions',
        compat: {
          supportsStore: false,
          supportsDeveloperRole: false,
          supportsReasoningEffort: false,
          maxTokensField: usesMaxCompletionTokens(resolved)
            ? 'max_completion_tokens'
            : 'max_tokens',
          requiresThinkingAsText: false,
          requiresReasoningContentOnAssistantMessages:
            resolved.thinkingKind !== undefined &&
            THINKING_PROFILES[resolved.thinkingKind].reasoningRoundTrip === 'required',
          supportsStrictMode: true,
        },
      }
    : { ...common, api: 'anthropic-messages', compat: { supportsStrictTools: false } };
}

const operandControlKeys = new Set([
  'temperature',
  'top_p',
  'frequency_penalty',
  'presence_penalty',
  'max_tokens',
  'max_completion_tokens',
  'thinking',
  'reasoning_effort',
  'reasoning',
  'output_config',
  'response_format',
  'tool_choice',
  'parallel_tool_calls',
  'stop',
  'seed',
  'enable_thinking',
  'chat_template_kwargs',
]);
const operandEnvelopeKeys = new Set([
  'model',
  'messages',
  'system',
  'tools',
  'stream',
  'stream_options',
  'store',
  'metadata',
]);
const operandJson = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;
function operandControls(body: Record<string, unknown>): Json | undefined {
  if (
    Object.keys(body).some((key) => !operandControlKeys.has(key) && !operandEnvelopeKeys.has(key))
  )
    return undefined;
  return operandJson(
    Object.fromEntries(Object.entries(body).filter(([key]) => operandControlKeys.has(key))),
  );
}
function operandEndpoint(value: string, resolved: ResolvedModel): string | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(url.pathname);
  } catch {
    return undefined;
  }
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (resolved.apiKey &&
      (decodedPath.includes(resolved.apiKey) ||
        url.pathname.includes(resolved.apiKey) ||
        url.pathname.includes(encodeURIComponent(resolved.apiKey))))
  )
    return undefined;
  return url.origin + url.pathname;
}
/** Pure offline preparation of this carrier's supported operand subset. */
export function preparePiTextOperands(
  resolved: ResolvedModel,
  request: TextGenerationRequest,
  nativeContext: Context,
  responseMode: 'json' | 'stream',
): PiNativePhysicalModelOperands | undefined {
  if (resolved.protocol !== 'openai-compatible' && resolved.protocol !== 'anthropic-compatible')
    return undefined;
  const model = physicalModel(resolved, false),
    streaming = responseMode === 'stream';
  const endpoint = operandEndpoint(
    model.baseUrl!.replace(/\/$/, '') +
      (resolved.protocol === 'openai-compatible' ? '/chat/completions' : '/v1/messages'),
    resolved,
  );
  // Reject arbitrary body extensions that could carry credentials or undeclared controls.
  if (!endpoint || Object.keys(resolved.extraBody ?? {}).length > 0) return undefined;
  const body = applyPayloadControls(
    {
      ...((request.temperature ?? resolved.defaultTemperature) === undefined
        ? {}
        : { temperature: request.temperature ?? resolved.defaultTemperature }),
    },
    resolved,
    request,
    streaming,
    outputCap(resolved, request, streaming),
  );
  const parameters = operandControls(body);
  if (parameters === undefined) return undefined;
  const normalized = normalizeContext(nativeContext);
  const tools = getCurrentTools(normalized.messages)
    .map(toToolDeclaration)
    .map((tool) => ({
      name: tool.name,
      description: tool.description ?? '',
      parameters: operandJson(tool.parameters),
    }));
  return {
    version: 1,
    target: { provider: model.provider, protocol: resolved.protocol, endpoint, modelId: model.id },
    generation: operandJson({
      responseMode,
      cacheControl: request.cacheControl === true,
      parameters,
    }),
    tools,
  };
}
function dispatchedOperands(
  resolved: ResolvedModel,
  request: TextGenerationRequest,
  context: Context,
  responseMode: 'json' | 'stream',
  input: Parameters<typeof globalThis.fetch>[0],
  body: string,
): PiNativePhysicalModelOperands | undefined {
  const expected = preparePiTextOperands(resolved, request, context, responseMode);
  if (!expected) return undefined;
  const endpoint = operandEndpoint(
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    resolved,
  );
  if (endpoint !== expected.target.endpoint) return undefined;
  const wire = object(JSON.parse(body));
  if (!wire || wire.model !== resolved.modelId) return undefined;
  const parameters = operandControls(wire);
  if (parameters === undefined) return undefined;
  const tools = Array.isArray(wire.tools)
    ? wire.tools.map((value) => {
        const tool = object(value),
          fn = object(tool?.function) ?? tool;
        return {
          name: fn?.name,
          description: fn?.description ?? '',
          parameters: fn?.parameters ?? fn?.input_schema,
        };
      })
    : [];
  if (
    canonicalJsonHash(operandJson(tools)) !== canonicalJsonHash(operandJson(expected.tools)) ||
    canonicalJsonHash(parameters) !==
      canonicalJsonHash((expected.generation as { parameters: Json }).parameters)
  )
    return undefined;
  return expected;
}

function outputCap(
  resolved: ResolvedModel,
  request: TextGenerationRequest,
  stream: boolean,
): number {
  const ceiling = resolved.limits?.maxOutputTokens;
  const requested = request.maxTokens ?? (stream ? (ceiling ?? 32_768) : 32_768);
  const cap = Math.min(requested, ceiling ?? requested);
  return stream && request.maxTokens === undefined && resolved.thinkingKind === 'kimi-k3'
    ? Math.min(cap, 262_144)
    : cap;
}

export async function generatePiTextAttempt(
  resolved: ResolvedModel,
  request: TextGenerationRequest,
  ctx: PiTextCarrierCallContext = {},
  onDelta?: (delta: GenerationDelta) => void,
): Promise<TextGenerationResponse> {
  const executeOnce = async (
    attemptRequest: TextGenerationRequest,
    attemptCtx: PiTextCarrierCallContext,
    attemptOnDelta?: (delta: GenerationDelta) => void,
    resetDeltaBuffer?: () => void,
  ): Promise<TextGenerationResponse> => {
    const tavernHints = resolveTavernCarrierHints(
      attemptCtx.tavern,
      attemptCtx.native?.preparation,
    );
    if (!tavernHints.bypass) {
      const executeWithTavernCompatIfArmed =
        getL3RuntimePorts().tavernCompat?.executeWithTavernCompatIfArmed;
      if (typeof executeWithTavernCompatIfArmed === 'function') {
        return executeWithTavernCompatIfArmed({
          ...attemptCtx.tavern,
          ...tavernHints,
          ...(tavernHints.projectPath ? { projectPath: tavernHints.projectPath } : {}),
          ...wrapStreamReplacedNoticeForBuffer(attemptCtx, resetDeltaBuffer),
          resolved,
          request: attemptRequest,
          onDelta: attemptOnDelta,
          responseMode: attemptCtx.responseMode,
          signal: attemptCtx.signal,
          upstreamFetch: attemptCtx.fetch,
          taskType: attemptCtx.taskType,
          lane: attemptCtx.lane,
          deps: {
            ...attemptCtx.tavern?.deps,
            onCommitAssistantMessage: (msg, res) => {
              if (msg) notify(attemptCtx.native?.onMessage, msg as AssistantMessage);
              if (res !== undefined) attemptCtx.tavern?.deps?.onCommitAssistantMessage?.(msg, res);
            },
          },
          runDirect: (nextReq, ov) =>
            runPiTextAttemptCore(
              ov?.resolved ?? resolved,
              nextReq,
              attemptCtx,
              ov?.onDelta ?? attemptOnDelta,
              ov,
            ),
        });
      }
    }
    return runPiTextAttemptCore(
      resolved,
      attemptRequest,
      attemptCtx,
      attemptOnDelta,
      attemptCtx.draftRollback?.enabled ? { independentAttempt: true } : undefined,
    );
  };

  return runPiDraftRollbackLoop({
    request,
    ctx,
    onDelta,
    executeOnce,
    notifyMessage: notify,
  });
}

async function runPiTextAttemptCore(
  resolved: ResolvedModel,
  request: TextGenerationRequest,
  ctx: PiTextCarrierCallContext = {},
  onDelta?: (delta: GenerationDelta) => void,
  ov?: TavernCarrierDirectRunOverrides,
): Promise<TextGenerationResponse> {
  const preparation = ctx.native?.preparation;
  const assertGoogleModelCurrent = ov?.resolved ? undefined : ctx.assertGoogleModelCurrent;
  if (
    preparation?.supportsImagePreparation === false &&
    (request.messages.some(
      (message) =>
        Array.isArray(message.content) && message.content.some((part) => part.type === 'image'),
    ) ||
      ctx.native?.context.messages.some(
        (message) =>
          Array.isArray(message.content) && message.content.some((part) => part.type === 'image'),
      ))
  ) {
    throw new ProtocolSchemaError('native image: exact-preparation-unsupported');
  }
  const directVision = preparation?.directVision === true;
  if (
    directVision &&
    (preparation?.directVisionModel?.keyId !== resolved.keyId ||
      preparation.directVisionModel?.modelId !== resolved.modelId)
  ) {
    throw new ProtocolSchemaError('native image: vision-target-assignment-mismatch');
  }
  const containsImages =
    request.messages.some(
      (message) =>
        Array.isArray(message.content) && message.content.some((part) => part.type === 'image'),
    ) ||
    ctx.native?.context.messages.some(
      (message) =>
        Array.isArray(message.content) && message.content.some((part) => part.type === 'image'),
    ) === true;
  const assertImageModelCurrent = () => {
    if (containsImages) ctx.assertImageModelCurrent?.();
  };
  if (containsImages) {
    const assertKnown = getL3RuntimePorts().imageParts?.assertImageTargetKnown;
    if (typeof assertKnown === 'function') {
      assertKnown(resolved, directVision ? preparation?.directVisionModel : undefined);
    } else {
      const targetDirect = directVision ? preparation?.directVisionModel : undefined;
      const isDirect =
        targetDirect !== undefined &&
        targetDirect.keyId === resolved.keyId &&
        targetDirect.modelId === resolved.modelId;
      if (isDirect && resolved.vision === false) {
        throw new ProtocolCapabilityError('native image: declared-nonvision-target');
      }
      if (resolved.vision === undefined && !isDirect) {
        throw new ProtocolCapabilityError(
          'native image: model-vision-unverified — declare image capability in Settings or select a known vision model',
        );
      }
    }
  }
  const google = isGoogleProtocol(resolved.protocol) ? assertGoogleReady(resolved) : undefined;
  const assertGoogleAuthorityCurrent = async () => {
    await preparation?.assertCurrent();
    assertGoogleModelCurrent?.();
    for (const check of ctx.native?.imageSourceChecks ?? []) check();
    if (ctx.signal?.aborted)
      throw ctx.signal.reason ?? new DOMException('Request aborted', 'AbortError');
  };
  const googleAuth =
    google?.channel === 'vertex'
      ? await (await import('./googleCredentials')).resolveSelectedGoogleAuth(google, {
          signal: ctx.signal,
          fetch: ctx.fetch,
          assertCurrent: assertGoogleAuthorityCurrent,
        })
      : undefined;
  if (google) await assertGoogleAuthorityCurrent();
  const model = physicalModel(resolved, directVision);
  for (const field of [
    'model',
    'messages',
    'tools',
    'stream',
    'stream_options',
    'max_tokens',
    'max_completion_tokens',
  ]) {
    if (Object.prototype.hasOwnProperty.call(resolved.extraBody ?? {}, field))
      throw new ProtocolCapabilityError(`extraBody cannot override the admitted ${field} field`);
  }
  if (ctx.native?.preparation !== undefined && ctx.native.imageSourceChecks === undefined)
    ctx = { ...ctx, native: { ...ctx.native, imageSourceChecks: new Set() } };
  const preparedNative = await prepareNativeToolImages(resolved, ctx);
  const context = normalizeContext(
    requestContext(model, request, ov?.messagesRewritten ? undefined : preparedNative),
  );
  const callId = ov?.independentAttempt ? randomUUID() : (ctx.callId ?? randomUUID());
  const mode = ov?.responseMode ?? ctx.responseMode ?? (onDelta === undefined ? 'json' : 'stream');
  const run = async (responseMode: 'json' | 'stream'): Promise<TextGenerationResponse> => {
    const streaming = responseMode === 'stream';
    const startedAt = Date.now();
    const identity = {
      ts: startedAt,
      protocol: resolved.protocol,
      keyId: resolved.keyId,
      modelId: resolved.modelId,
      callId,
      stream: streaming,
      lane: ctx.lane,
      taskType: request.taskType ?? ctx.taskType,
      sessionId: request.sessionId ?? ctx.sessionId,
    };
    const accounting = ov?.independentAttempt ? undefined : preparation?.physicalAccounting;
    let physicalStarted = false;
    const controller = new AbortController();
    const adoptAbort = () => controller.abort(ctx.signal?.reason);
    if (ctx.signal?.aborted) adoptAbort();
    else ctx.signal?.addEventListener('abort', adoptAbort, { once: true });
    const timeout = new ProtocolTimeoutError(
      streaming
        ? 'Pi text first useful event timed out'
        : 'Pi text JSON response exceeded its total ceiling',
    );
    const idleTimeout = new ProtocolTimeoutError('Pi text stream inter-chunk idle timed out');
    const terminalGraceAbort = new DOMException(
      'Pi text stream terminal grace close',
      'AbortError',
    );
    let timedOut = false;
    let activeTimeoutError: ProtocolTimeoutError = timeout;
    let graceFinalized = false;
    let produced = false;
    let hadToolCallDelta = false;
    let wireFailure: unknown;
    let terminal: AssistantMessage | undefined;
    let lastGoodPartial: AssistantMessage | undefined;
    let terminalNotified = false;
    let observerFailure: unknown;
    let serializedMessages: readonly unknown[] | undefined;
    const observed = usageObserver(model.api === 'anthropic-messages', google !== undefined);
    let lastUsage: string | undefined;
    const publishUsage = () => {
      const usage = finiteUsage(observed.projection());
      if (usage === undefined) return;
      const encoded = JSON.stringify(usage);
      if (encoded === lastUsage) return;
      lastUsage = encoded;
      try {
        notify(ctx.native?.onUsage, usage);
      } catch (error) {
        observerFailure = error;
        throw error;
      }
    };
    const background = ctx.lane === 'background';
    const timeoutBudget = resolveRequestTimeoutBudget({
      policy: resolved.requestTimeoutPolicy,
      timeoutSeconds: resolved.timeoutSeconds,
      lane: background ? 'background' : 'interactive',
    });
    const initialTimerMs = streaming
      ? timeoutBudget.firstEventMs
      : timeoutBudget.backgroundTotalCeilingMs;
    let timer: ReturnType<typeof setTimeout> | undefined =
      (streaming || background) && initialTimerMs > 0
        ? setTimeout(() => {
            timedOut = true;
            activeTimeoutError = timeout;
            controller.abort(timeout);
          }, initialTimerMs)
        : undefined;
    const chunkIdleMs = timeoutBudget.unlimited
      ? 0
      : (ctx.streamWatchdog?.idleTimeoutMs ??
        Math.max(DEFAULT_STREAM_CHUNK_IDLE_TIMEOUT_MS, timeoutBudget.chunkIdleMs));
    const terminalGraceMs = ctx.streamWatchdog?.terminalGraceMs ?? DEFAULT_STREAM_TERMINAL_GRACE_MS;
    let idleTimer: ReturnType<typeof setTimeout> | undefined, terminalGraceTimer: typeof idleTimer;
    const resetIdleTimer = () => {
      if (!streaming || chunkIdleMs <= 0 || graceFinalized) return;
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        activeTimeoutError = idleTimeout;
        controller.abort(idleTimeout);
      }, chunkIdleMs);
    };
    const isSafetyFinishReason = (r: string | undefined) =>
      !!r && (isSafetyReasonToken(r) || r.trim().toLowerCase() === 'recitation');
    const armTerminalGraceTimer = () => {
      const skip = !streaming || terminalGraceMs <= 0 || terminalGraceTimer !== undefined;
      if (skip || graceFinalized || isSafetyFinishReason(observed.finishReason())) return;
      terminalGraceTimer = setTimeout(() => {
        graceFinalized = true;
        clearTimeout(idleTimer);
        idleTimer = undefined;
        controller.abort(terminalGraceAbort);
      }, terminalGraceMs);
    };
    const totalTimer =
      streaming && background && timeoutBudget.backgroundTotalCeilingMs > 0
        ? setTimeout(() => {
            timedOut = true;
            activeTimeoutError = new ProtocolTimeoutError(
              'Pi text stream exceeded its total ceiling',
            );
            controller.abort(activeTimeoutError);
          }, timeoutBudget.backgroundTotalCeilingMs)
        : undefined;
    const useful = () => {
      if (!produced) {
        produced = true;
        clearTimeout(timer);
        timer = undefined;
      }
      resetIdleTimer();
    };
    const cap = outputCap(resolved, request, streaming);
    const headers: Record<string, string | null> = {
      'User-Agent': resolved.clientUserAgent ?? null,
    };
    let googlePhysicalStarted = false;
    let deliveredImageHashes: readonly string[] | undefined;
    for (const [name, value] of Object.entries(resolved.customHeaders ?? {})) {
      for (const existing of Object.keys(headers))
        if (existing.toLowerCase() === name.toLowerCase()) delete headers[existing];
      headers[name] = value;
    }
    const hasExplicitAuth = Object.entries(headers).some(
      ([k, v]) =>
        /^(?:authorization|x-api-key)$/i.test(k) && typeof v === 'string' && v.trim().length > 0,
    );
    const localEndpoint = resolved.localService || isLocalLoopbackProviderUrl(resolved.baseUrl);
    const keylessLocal = !resolved.apiKey.trim() && !hasExplicitAuth && localEndpoint;
    const transport: typeof globalThis.fetch = async (input, init) => {
      try {
        if (google && googlePhysicalStarted)
          throw new ProtocolCapabilityError('google-unadmitted-automatic-retry-refused');
        assertGoogleModelCurrent?.();
        await ctx.native?.preparation?.assertCurrent();
        if (
          directVision &&
          (preparation?.directVisionModel?.keyId !== resolved.keyId ||
            preparation.directVisionModel?.modelId !== resolved.modelId)
        ) {
          throw new ProtocolSchemaError('native image: vision-target-assignment-mismatch');
        }
        for (const check of ctx.native?.imageSourceChecks ?? []) check();
        if (ctx.signal?.aborted)
          throw ctx.signal.reason ?? new DOMException('Request aborted', 'AbortError');
        assertImageModelCurrent();
        googleAuth?.assertCurrent();
        if (google) verifyGoogleWire(google, resolved, input, init, cap, streaming);
        if (
          !ov?.independentAttempt &&
          ctx.native?.preparation?.kind !== 'compaction-summary' &&
          typeof init?.body === 'string'
        ) {
          await ctx.native?.preparation?.recordHttpInput?.(resolved.protocol, init.body, {
            messages: ctx.native?.context.messages ?? [],
            serializedMessages: serializedMessages ?? [],
            physicalOperands: dispatchedOperands(
              resolved,
              request,
              context,
              responseMode,
              input,
              init.body,
            ),
          });
        }
        await ctx.native?.preparation?.assertCurrent();
        if (controller.signal.aborted) throw controller.signal.reason;
        if (google) {
          await ctx.native?.preparation?.assertCurrent();
          assertGoogleModelCurrent?.();
          googleAuth?.assertDispatchCurrent();
          for (const check of ctx.native?.imageSourceChecks ?? []) check();
          if (controller.signal.aborted) throw controller.signal.reason;
          googlePhysicalStarted = true;
        }
        accounting?.claimDispatch(identity);
        physicalStarted = true;
        const targetUrlStr =
          input instanceof URL
            ? input.href
            : typeof Request !== 'undefined' && input instanceof Request
              ? input.url
              : String(input);
        const insecureDispatcher =
          resolved.verifySsl === true
            ? resolveEffectiveDispatcherForUrl(targetUrlStr, getInsecureDispatcher())
            : undefined;
        const defaultFetch =
          insecureDispatcher !== undefined ? globalThis.fetch : UNBOUNDED_SYSTEM_FETCH;
        let sanitizedHeaders = init?.headers;
        if (keylessLocal && sanitizedHeaders !== undefined) {
          const cleaned = new Headers(sanitizedHeaders);
          if (cleaned.get('authorization')?.includes(LOOPBACK_KEYLESS_SENTINEL))
            cleaned.delete('authorization');
          if (cleaned.get('x-api-key') === LOOPBACK_KEYLESS_SENTINEL) cleaned.delete('x-api-key');
          sanitizedHeaders = cleaned;
        }
        let response = await (ov?.wrapFetch
          ? ov.wrapFetch(ctx.fetch ?? defaultFetch)
          : (ov?.fetch ?? ctx.fetch ?? defaultFetch))(input, {
          ...init,
          ...(sanitizedHeaders !== init?.headers ? { headers: sanitizedHeaders } : {}),
          ...(google ? { redirect: 'manual' as const } : {}),
          // Interactive JSON uses controller signal (no stock headers timer); streams keep SDK signal.
          ...(!streaming && !background ? { signal: controller.signal } : {}),
          ...(insecureDispatcher !== undefined ? { dispatcher: insecureDispatcher } : {}),
        } as RequestInit);
        if (
          response.ok &&
          model.input.includes('image') &&
          typeof init?.body === 'string' &&
          ctx.native?.context.messages.some(
            (message) =>
              message.role === 'toolResult' &&
              message.content.some((part) => part.type === 'image'),
          )
        ) {
          deliveredImageHashes = nativeWireImageHashes(init.body);
        }
        assertImageModelCurrent();
        googleAuth?.assertCurrent();
        assertGoogleModelCurrent?.();
        if (!streaming && !background)
          response = await bufferInteractiveResponse(response, controller.signal);
        assertImageModelCurrent();
        if (!streaming || !response.ok) {
          const responseBody = await response.clone().text();
          let errorPayload: unknown;
          try {
            errorPayload = JSON.parse(responseBody);
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
          }
          if (errorPayload !== undefined) {
            // A fully received JSON document can report final cost even when
            // content validation or the HTTP status later rejects its answer.
            observed.observe(errorPayload, true);
            ov?.onProviderEvent?.(errorPayload);
            if (!response.ok) publishUsage();
          }
          if (!response.ok) {
            const detail = redactErrorText(
              responseBody.slice(0, 2_000),
              resolved,
              googleAuth?.accessToken,
            );
            wireFailure = new ProtocolHttpError(
              `HTTP ${response.status}: ${detail}`,
              response.status,
              detail,
            );
            if (
              /context[_ ](?:length|window)|prompt is too long/i.test(detail) ||
              (google && /input token.{0,80}(?:exceed|maximum|limit)/i.test(detail))
            )
              wireFailure = new ProtocolContextOverflowError(
                `HTTP ${response.status}: ${detail}`,
                response.status,
                detail,
              );
          }
        }
        return response;
      } catch (error) {
        wireFailure = error;
        throw error;
      }
    };
    try {
      const googleWireThinking = google
        ? resolveGoogleThinkingConfig(request.thinking, resolved.modelId, {
            thinkingKind: resolved.thinkingKind,
            maxTokens: cap,
          })
        : undefined;
      const googleSdkThinking = googleThinkingOption(googleWireThinking);
      const options = {
        apiKey: keylessLocal ? LOOPBACK_KEYLESS_SENTINEL : resolved.apiKey,
        headers,
        env: {},
        fetch: transport,
        signal: controller.signal,
        ...(google?.channel === 'vertex'
          ? {
              project: google.project,
              location: google.location,
              accessToken: googleAuth!.accessToken,
            }
          : {}),
        ...(googleSdkThinking !== undefined ? { thinking: googleSdkThinking } : {}),
        maxRetries: 0,
        timeoutMs: streaming ? timeoutBudget.sdkStreamTimeoutMs : timeoutBudget.sdkJsonTimeoutMs,
        cacheRetention: request.cacheControl === true ? ('short' as const) : ('none' as const),
        sessionId: request.sessionKey ?? request.sessionId,
        maxTokens: cap,
        temperature: request.temperature ?? resolved.defaultTemperature,
        ...(streaming ? {} : { responseMode: 'json' as const }),
        onProviderStreamEvent: (event: unknown) => {
          try {
            observed.observe(event);
            ov?.onProviderEvent?.(event);
            if (streaming && produced) resetIdleTimer();
            if (streaming && observed.finishReason()) armTerminalGraceTimer();
          } catch (error) {
            wireFailure = error;
            throw error;
          }
          publishUsage();
        },
        onPayload: (payload: unknown) => {
          try {
            if (google) {
              const payloadRequest =
                request.thinking?.level === 'custom' &&
                googleWireThinking?.thinkingLevel !== undefined
                  ? { ...request, thinking: undefined }
                  : request;
              const body = googlePayload(
                payload,
                google,
                resolved,
                payloadRequest,
                cap,
                controller.signal,
              );
              const cfg = object(body.config);
              if (cfg) {
                if (googleWireThinking !== undefined)
                  cfg.thinkingConfig = { ...googleWireThinking };
                else delete cfg.thinkingConfig;
              }
              ov?.applyPayloadOverlay?.(body, request, true);
              serializedMessages = Array.isArray(body.contents)
                ? structuredClone(body.contents)
                : undefined;
              return body;
            }
            const body = structuredClone(object(payload) ?? {});
            serializedMessages = Array.isArray(body.messages)
              ? structuredClone(body.messages)
              : undefined;
            const controlled = applyPayloadControls(body, resolved, request, streaming, cap);
            ov?.applyPayloadOverlay?.(controlled, request, false);
            if (resolved.protocol === 'anthropic-compatible') {
              sanitizeAnthropicThinkingConflicts(controlled, ov?.tavernParams?.clippedParams);
            }
            if (
              resolved.protocol === 'anthropic-compatible' &&
              request.cacheControl === true &&
              request.stablePrefixes &&
              request.stablePrefixes.length > 0
            ) {
              applyAnthropicStablePrefixesToWireBody(controlled, {
                stablePrefixes: request.stablePrefixes,
                cacheControl: true,
              });
            }
            return controlled;
          } catch (error) {
            wireFailure = error;
            throw error;
          }
        },
      };
      const events =
        model.api === 'openai-completions'
          ? streamOpenAI(model, context, options)
          : model.api === 'anthropic-messages'
            ? streamAnthropic(model, context, options)
            : model.api === 'google-vertex'
              ? streamVertex(model, context, options)
              : streamGoogle(model, context, options);
      const normalizeGraceStopReason = (
        reason: string | undefined,
      ): AssistantMessage['stopReason'] => {
        const lower = (reason ?? '').trim().toLowerCase();
        if (isSafetyFinishReason(reason)) return 'error';
        if (lower === 'length' || lower === 'max_tokens') return 'length';
        if (lower === 'tool_calls' || lower === 'tool_use') return 'toolUse';
        return 'stop';
      };
      const canResolveGraceCleanly = (): boolean =>
        graceFinalized &&
        lastGoodPartial !== undefined &&
        !ctx.signal?.aborted &&
        observerFailure === undefined &&
        wireFailure === undefined &&
        !isSafetyFinishReason(observed.finishReason());
      try {
        for await (const event of events) {
          if ('partial' in event) {
            terminal = event.partial;
            lastGoodPartial = event.partial;
          }
          if (
            event.type === 'text_delta' ||
            event.type === 'thinking_delta' ||
            event.type === 'toolcall_delta'
          ) {
            if (event.type === 'toolcall_delta') hadToolCallDelta = true;
            if (event.delta.length > 0) useful();
            if (streaming && event.delta.length > 0) {
              const block = event.partial.content[event.contentIndex];
              try {
                notify(
                  onDelta,
                  event.type === 'text_delta'
                    ? { type: 'text', delta: event.delta }
                    : event.type === 'thinking_delta'
                      ? { type: 'reasoning', delta: event.delta }
                      : {
                          type: 'tool',
                          delta: event.delta,
                          toolName: block?.type === 'toolCall' ? block.name : undefined,
                        },
                );
              } catch (error) {
                observerFailure = error;
                throw error;
              }
            }
          }
          if (event.type === 'done') {
            terminal = event.message;
            lastGoodPartial = event.message;
          }
          if (event.type === 'error') {
            if (canResolveGraceCleanly()) {
              terminal = {
                ...lastGoodPartial!,
                stopReason: normalizeGraceStopReason(observed.finishReason()),
              };
              break;
            }
            if (
              graceFinalized &&
              lastGoodPartial === undefined &&
              !wireFailure &&
              !observerFailure
            ) {
              throw new ProtocolTimeoutError(
                'Pi text stream terminal grace expired without a partial message',
              );
            }
            terminal = event.error;
            throw (
              wireFailure ??
              (timedOut
                ? activeTimeoutError
                : new Error(event.error.errorMessage ?? 'Pi provider request failed'))
            );
          }
        }
      } catch (streamErr) {
        if (canResolveGraceCleanly()) {
          terminal = {
            ...lastGoodPartial!,
            stopReason: normalizeGraceStopReason(observed.finishReason()),
          };
        } else if (
          graceFinalized &&
          lastGoodPartial === undefined &&
          !ctx.signal?.aborted &&
          !observerFailure &&
          !wireFailure
        ) {
          throw new ProtocolTimeoutError(
            'Pi text stream terminal grace expired without a partial message',
          );
        } else {
          throw streamErr;
        }
      }
      if (canResolveGraceCleanly() && terminal !== undefined) {
        terminal = {
          ...terminal,
          stopReason: normalizeGraceStopReason(observed.finishReason()),
        };
      }
      if (ctx.signal?.aborted)
        throw ctx.signal.reason ?? new DOMException('Request aborted', 'AbortError');
      if (terminal === undefined)
        throw new ProtocolSchemaError('Pi provider ended without a terminal message');
      assertImageModelCurrent();
      if (google) {
        await ctx.native?.preparation?.assertCurrent();
        assertGoogleModelCurrent?.();
        for (const check of ctx.native?.imageSourceChecks ?? []) check();
      }
      googleAuth?.assertCurrent();
      if (google) assertGoogleSignatures(terminal);
      if (google && !observed.finishReason())
        throw new ProtocolSchemaError('google-native-terminal-reason-missing');
      if (google && !['STOP', 'MAX_TOKENS'].includes(observed.finishReason()!)) {
        const reason = observed.finishReason()!;
        throw new ProtocolCapabilityError(`google-native-terminal-${reason}`);
      }
      const usage = observed.projection();
      publishUsage();
      if (google) {
        const rates =
          usage?.promptTokens === undefined
            ? undefined
            : googlePromptPriceBand(
                model.id,
                google.channel,
                usage.promptTokens,
                google.channel === 'vertex' ? google.location : undefined,
              );
        terminal.diagnostics = [
          ...(terminal.diagnostics ?? []),
          {
            type: rates ? 'closure.google-rate-estimate' : 'closure.price-unknown',
            timestamp: Date.now(),
            details: {
              ...(rates ?? {}),
              channel: google.channel,
              promptTokens: usage?.promptTokens ?? null,
              creditEligibility: 'unknown',
              actualBilling: 'unverified',
            },
          },
        ];
      }
      markUsage(terminal, usage);
      await ctx.native?.preparation?.assertCurrent();
      for (const check of ctx.native?.imageSourceChecks ?? []) check();
      if (ctx.signal?.aborted)
        throw ctx.signal.reason ?? new DOMException('Request aborted', 'AbortError');
      if (
        ctx.native &&
        preparedNative &&
        deliveredImageHashes &&
        ctx.native.preparation?.kind !== 'compaction-summary'
      ) {
        const deliveries = nativeToolImageDeliveries(
          ctx.native.context,
          preparedNative.context,
          deliveredImageHashes,
          resolved,
        );
        if (deliveries.length)
          await ctx.native.preparation?.recordToolImageDeliveries?.(deliveries);
      }
      if (google && ctx.signal?.aborted)
        throw ctx.signal.reason ?? new DOMException('Request aborted', 'AbortError');
      terminalNotified = true;
      if (ov?.suppressNativeMessageCommit) ov.onCapturedTerminalMessage?.(terminal);
      else notify(ctx.native?.onMessage, terminal);
      const record = {
        ...identity,
        success: true,
        ...usageToLedgerTokenFields(finiteUsage(usage)),
        latencyMs: Date.now() - startedAt,
      };
      if (physicalStarted) {
        if (accounting)
          accounting.record(record, finiteUsage(usage), finiteUsage(observed.projection(true)));
        else dispatchGenerationCallRecord(record);
      }
      return projectResponse(terminal, usage);
    } catch (error) {
      let failure =
        observerFailure ??
        (ctx.signal?.aborted
          ? (ctx.signal.reason ?? new DOMException('Request aborted', 'AbortError'))
          : error);
      if (
        google &&
        !observerFailure &&
        !ctx.signal?.aborted &&
        observed.finishReason() &&
        !['STOP', 'MAX_TOKENS'].includes(observed.finishReason()!)
      ) {
        failure = new ProtocolCapabilityError(`google-native-terminal-${observed.finishReason()}`);
      }
      if (
        !ctx.signal?.aborted &&
        classifyPiTextFailure(failure).kind !== 'program' &&
        classifyPiTextFailure(failure).kind !== 'overflow'
      ) {
        if (produced) {
          const hasTools =
            hadToolCallDelta ||
            Boolean(terminal?.content.some((block) => block.type === 'toolCall'));
          failure = new StreamInterruptedError({
            message: failure instanceof Error ? failure.message : String(failure),
            accumulatedText:
              terminal?.content
                .filter((block) => block.type === 'text')
                .map((block) => block.text)
                .join('') ?? '',
            accumulatedReasoning: terminal?.content
              .filter((block) => block.type === 'thinking')
              .map((block) => block.thinking)
              .join(''),
            recoverableDraft: !hasTools && ctx.draftRollback?.enabled === true,
            hadToolCalls: hasTools,
          });
        } else if (timedOut) failure = activeTimeoutError;
      }
      const usage = observed.projection();
      publishUsage();
      if (terminal !== undefined && !terminalNotified) {
        if (google)
          terminal = {
            ...terminal,
            stopReason: ctx.signal?.aborted ? 'aborted' : 'error',
            errorMessage: failure instanceof Error ? failure.message : String(failure),
          };
        markUsage(terminal, usage);
        if (ov?.suppressNativeMessageCommit) ov.onCapturedTerminalMessage?.(terminal);
        else notify(ctx.native?.onMessage, terminal);
      }
      const record = {
        ...identity,
        success: false,
        ...usageToLedgerTokenFields(finiteUsage(usage)),
        errorKind: classifyPiTextFailure(failure).kind,
        errorMessage: truncateForLedger(
          redactErrorText(
            failure instanceof Error ? failure.message : String(failure),
            resolved,
            googleAuth?.accessToken,
          ),
        ),
        latencyMs: Date.now() - startedAt,
      };
      if (physicalStarted) {
        if (accounting)
          accounting.record(record, finiteUsage(usage), finiteUsage(observed.projection(true)));
        else dispatchGenerationCallRecord(record);
      }
      throw failure;
    } finally {
      clearTimeout(timer);
      clearTimeout(idleTimer);
      clearTimeout(terminalGraceTimer);
      clearTimeout(totalTimer);
      ctx.signal?.removeEventListener('abort', adoptAbort);
      controller.abort(new DOMException('Pi carrier completed', 'AbortError'));
    }
  };
  const executeSinglePass = async (
    onMessageOverride?: (msg: AssistantMessage) => void,
  ): Promise<TextGenerationResponse> => {
    const origNative = ctx.native;
    if (onMessageOverride && origNative) {
      return runPiTextAttemptCore(
        resolved,
        request,
        {
          ...ctx,
          native: { ...origNative, onMessage: onMessageOverride },
          autoContinuation: { enabled: false },
        },
        onDelta,
        ov,
      );
    }
    try {
      return await run(mode);
    } catch (error) {
      if (
        google ||
        ctx.native?.preparation !== undefined ||
        mode !== 'stream' ||
        ctx.lane !== 'background' ||
        ctx.signal?.aborted ||
        !(error instanceof ProtocolTimeoutError)
      )
        throw error;
      return run('json');
    }
  };

  return runPiAutoContinuationLoop({
    resolved,
    request,
    autoContinuation: ctx.autoContinuation,
    signal: ctx.signal,
    hasPreparation: ctx.native?.preparation !== undefined,
    suppressNativeMessageCommit: Boolean(ov?.suppressNativeMessageCommit),
    nativeOnMessage: ctx.native?.onMessage,
    onDelta,
    classifyFailureKind: (err) => classifyPiTextFailure(err).kind,
    notifyMessage: notify,
    notifyDelta: notify,
    executeBasePass: executeSinglePass,
    executeContinuationRound: (contRequest) =>
      runPiTextAttemptCore(
        resolved,
        contRequest,
        {
          ...ctx,
          responseMode: mode,
          autoContinuation: { enabled: false },
          ...(ctx.native ? { native: { ...ctx.native, onMessage: undefined } } : {}),
        },
        undefined,
        { ...ov, messagesRewritten: true, independentAttempt: true },
      ),
  });
}
