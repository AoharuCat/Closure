import { randomUUID } from 'node:crypto';
import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { TextGenerationRequest, TextGenerationResponse } from '@closure/shared-contracts';
import * as modelProtocols from '@closure/model-protocols';
import {
  dispatchGenerationCallRecord,
  resolveGenerationUsageProjectId,
  usageToLedgerTokenFields,
} from '@closure/model-protocols';
import type { GenerationDelta } from '@closure/model-protocols';
import { generateChatgptPlanAttempt, type PlanUsage } from '../chatgptPlan';
import { classifyChatGPTPlanFailure, type ChatGPTPlanFailureCategory } from '../chatgptPlan/errors';
import {
  assertPlanTurnCurrent,
  currentChatgptPlanTurn,
  planResolvedModel,
  PLAN_MAX_OUTPUT,
} from './chatgptPlanNative';
import { prepareNativeToolImages, type PiTextCarrierContext } from './piTextCarrier';
import { nativeToolImageDeliveries, nativeWireImageHashes } from './nativeToolImageDelivery';

type NativePlanFailureCode =
  | ChatGPTPlanFailureCategory
  | 'native-admission-required'
  | 'thinking-unsupported'
  | 'main-registration-required'
  | 'request-output-cap-unsupported'
  | 'json-response-mode-unsupported'
  | 'temperature-unsupported'
  | 'cancelled'
  | 'interrupted';
// Narrow the adapter receipt to 1A's released category vocabulary; classification stays in 1A.
const planFailureCategories = new Set<ChatGPTPlanFailureCategory>([
  'not-eligible',
  'usage-limit',
  'reauth-required',
  'plan-not-authorized',
  'temporarily-unavailable',
  'unsupported-capability',
  'invalid-response',
]);
const BaseCapabilityError: new (message: string) => Error =
  'ProtocolCapabilityError' in modelProtocols &&
  typeof modelProtocols.ProtocolCapabilityError === 'function'
    ? modelProtocols.ProtocolCapabilityError
    : Error;
export class NativeChatgptPlanAttemptError extends BaseCapabilityError {
  constructor(readonly code: NativePlanFailureCode) {
    super(`chatgpt-plan-${code}`);
    this.name = 'ProtocolCapabilityError';
  }
}

export function planAttemptUsage(receipt: PlanUsage): Usage {
  const t = receipt.tokens;
  return {
    input: Math.max(
      0,
      (t.promptTokens ?? 0) - (t.cacheReadTokens ?? 0) - (t.cacheWriteTokens ?? 0),
    ),
    output: t.completionTokens ?? 0,
    cacheRead: t.cacheReadTokens ?? 0,
    cacheWrite: t.cacheWriteTokens ?? 0,
    ...(t.thinkingTokens === undefined ? {} : { reasoning: t.thinkingTokens }),
    totalTokens: t.totalTokens ?? 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export async function generateNativeChatgptPlanAttempt(
  request: TextGenerationRequest,
  native: PiTextCarrierContext,
  onDelta?: (delta: GenerationDelta) => void,
  options: { signal?: AbortSignal; responseMode?: 'json' | 'stream' } = {},
): Promise<TextGenerationResponse> {
  const preparation = native.preparation;
  const active = preparation?.plan?.turn ?? currentChatgptPlanTurn();
  if (!active || !preparation?.plan || !preparation.onPlanUsage)
    throw new NativeChatgptPlanAttemptError('native-admission-required');
  if (options.responseMode === 'json')
    throw new NativeChatgptPlanAttemptError('json-response-mode-unsupported');
  if (request.temperature !== undefined)
    throw new NativeChatgptPlanAttemptError('temperature-unsupported');
  const custom = request.thinking?.level === 'custom' ? request.thinking.custom : undefined;
  if (
    custom !== undefined &&
    !['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(custom)
  )
    throw new NativeChatgptPlanAttemptError('thinking-unsupported');
  if (
    request.maxTokens !== undefined &&
    (active.registration.hardLimits === undefined || request.maxTokens < PLAN_MAX_OUTPUT)
  )
    throw new NativeChatgptPlanAttemptError('request-output-cap-unsupported');
  const signal = options.signal
    ? AbortSignal.any([active.lease.signal, options.signal])
    : active.lease.signal;
  const imageSourceChecks = native.imageSourceChecks ?? new Set<() => void>();
  const assertCurrent = () => {
    signal.throwIfAborted();
    active.lease.assertCurrent();
    for (const check of imageSourceChecks) check();
  };
  assertCurrent();
  await preparation.plan.assertAdmitted();
  assertPlanTurnCurrent(active);
  const preparedNative = await prepareNativeToolImages(
    planResolvedModel(active.registration, active.registration.binding),
    { signal, native: { ...native, imageSourceChecks } },
  );
  await preparation.assertCurrent();
  assertCurrent();
  const started = Date.now();
  const projectId = resolveGenerationUsageProjectId(preparation.projectPath);
  const chapterId =
    preparation.kind !== 'compaction-summary'
      ? preparation.targetChapterId?.trim() || undefined
      : undefined;
  const identity = {
    ts: started,
    protocol: 'openai-chatgpt' as const,
    keyId: active.registration.binding.keyId,
    modelId: active.registration.binding.modelId,
    callId: randomUUID(),
    stream: true,
    lane: request.lane,
    taskType: request.taskType,
    sessionId: request.sessionId,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(chapterId !== undefined ? { chapterId } : {}),
  };
  let receipt: PlanUsage | undefined;
  let deliveredImageHashes: readonly string[] | undefined;
  let success = false;
  try {
    const result = await generateChatgptPlanAttempt({
      target: {
        ...active.registration.binding,
        protocol: 'chatgpt-plan',
        auth: 'chatgpt-oauth',
        vision: active.registration.vision,
        reasoning: active.registration.reasoning,
        // Required Pi catalog estimate for unbounded domains; never used as a native request bound.
        contextWindow: active.registration.hardLimits?.contextWindow ?? 200_000,
      },
      lease: {
        signal,
        binding: active.lease.binding,
        fetch: async (url, init) => {
          assertCurrent();
          const response = await active.lease.fetch(url, init);
          if (response.ok && typeof init?.body === 'string')
            deliveredImageHashes = nativeWireImageHashes(init.body);
          return response;
        },
        assertCurrent,
        withBearer: (consume) =>
          active.lease.withBearer(async (bearer) => {
            assertCurrent();
            return consume(bearer);
          }),
        ...(active.lease.sdkStreamTimeoutMs !== undefined
          ? { sdkStreamTimeoutMs: active.lease.sdkStreamTimeoutMs }
          : {}),
      },
      context: preparedNative!.context,
      historyBinding: preparation.plan.historyBinding,
      namespace: 'closure',
      outputLimit: 'host-admitted-without-request-cap',
      reasoningEffort:
        native.reasoningEffort ??
        (request.thinking?.level === 'custom'
          ? (custom as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max')
          : request.thinking?.level === 'off' || request.thinking?.level === 'auto'
            ? undefined
            : request.thinking?.level),
      onDelta: (delta) =>
        onDelta?.({ type: delta.type === 'thinking' ? 'reasoning' : 'text', delta: delta.text }),
    });
    receipt = result.usage;
    // Independent receipt reaches native accounting before Pi's numeric cost projection.
    preparation.onPlanUsage(receipt);
    if (result.status !== 'completed' || !result.message) {
      const category = result.failure as ChatGPTPlanFailureCategory;
      throw new NativeChatgptPlanAttemptError(
        planFailureCategories.has(category)
          ? category
          : result.status === 'cancelled' || result.status === 'interrupted'
            ? result.status
            : classifyChatGPTPlanFailure(0),
      );
    }
    await preparation.plan.assertAdmitted();
    await preparation.assertCurrent();
    assertPlanTurnCurrent(active);
    assertCurrent();
    if (deliveredImageHashes && preparation.kind !== 'compaction-summary') {
      const deliveries = nativeToolImageDeliveries(
        native.context,
        preparedNative!.context,
        deliveredImageHashes,
        planResolvedModel(active.registration, active.registration.binding),
      );
      if (deliveries.length) await preparation.recordToolImageDeliveries?.(deliveries);
    }
    const message: AssistantMessage = result.message;
    native.onMessage?.(message);
    success = true;
    return {
      model: message.model,
      text: message.content
        .filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join(''),
      finishReason: message.stopReason === 'toolUse' ? 'tool_use' : 'stop',
      usage: receipt.tokens,
      ...(message.content.some((b) => b.type === 'toolCall')
        ? {
            toolCalls: message.content
              .filter((b) => b.type === 'toolCall')
              .map((b) => ({ id: b.id, name: b.name, arguments: JSON.stringify(b.arguments) })),
          }
        : {}),
    };
  } finally {
    // Existing single writer; unavailable money has no numeric price projection.
    dispatchGenerationCallRecord({
      ...identity,
      success,
      ...usageToLedgerTokenFields(receipt?.tokens),
      latencyMs: Date.now() - started,
      ...(success
        ? {}
        : { errorKind: 'program', errorMessage: 'chatgpt-plan-attempt-not-completed' }),
    });
  }
}
