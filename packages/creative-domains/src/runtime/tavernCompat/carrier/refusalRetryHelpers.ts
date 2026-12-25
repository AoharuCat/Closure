import type {
  CliGenerationMessage,
  ModelRetryReasonCode,
  TavernEscalationFallback,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { notifyModelRetryEvent } from '@closure/shell-core/model/modelRetryContext';
import type { RefusalEscalationDecision } from '../compiler';
import type { ChatHistoryMessageInput } from '../l1';
import { msgText } from './carrierHelpers';
import {
  canConsumeRefusalRetry,
  consumeRefusalRetry,
  type RefusalRetryBudget,
  type RefusalRetryStage,
  type TavernStreamReplacedNotice,
} from './carrierTypes';

export const appendSystemBlock = (base: string, addition?: string): string =>
  addition?.trim() ? (base.trim() ? `${base}\n\n${addition.trim()}` : addition.trim()) : base;

export const buildCliChatHistory = (
  messages: readonly CliGenerationMessage[],
): ChatHistoryMessageInput[] =>
  messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role,
      content: msgText(m.content),
      ...(m.role === 'assistant' && m.toolCalls?.length ? { tool_calls: m.toolCalls } : {}),
      ...(m.role === 'tool' ? { tool_call_id: m.toolCallId } : {}),
    }));

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('Request aborted', 'AbortError');
  }
}

export function isCliTavernBypassed(input: {
  readonly tavernBypass?: boolean;
  readonly projectPath?: string;
}): boolean {
  const projectPath = input.projectPath?.trim() || undefined;
  return (
    input.tavernBypass === true || isShowcaseSandboxTarget({ projectPath, projectDir: projectPath })
  );
}

/** Maps a stream-replacement notice to its exact `ModelRetryReasonCode`, keeping non-refusal stream drops distinct. */
export function resolveStreamReplacedReasonCode(
  notice: TavernStreamReplacedNotice,
): ModelRetryReasonCode {
  if (
    notice.reason.startsWith('mid_stream_interrupted_') ||
    notice.reason === 'stream_interrupted'
  ) {
    return 'silent-stream-drop';
  }
  if (notice.stage === 'l1-same-model') return 'refusal-l1-same-model';
  if (notice.stage === 'l2-tavern' || notice.escalatingTo === 'tavern-compat') {
    return 'refusal-l2-tavern-preset';
  }
  if (
    notice.stage === 'l3-fallback' ||
    notice.escalatingTo === 'tagged-direct' ||
    notice.escalatingTo === 'tvd'
  ) {
    return 'refusal-l3-fallback-model';
  }
  return 'silent-stream-drop';
}

export function notifyStreamReplacedRetryEvent(
  notice: TavernStreamReplacedNotice,
  protocol = 'tavern-compat',
): void {
  notifyModelRetryEvent({
    attempt: notice.attempt ?? 1,
    maxRetries: notice.maxAttempts ?? 1,
    delayMs: 0,
    nextRetryAt: Date.now(),
    reasonCode: resolveStreamReplacedReasonCode(notice),
    modelId: notice.escalatingTo,
    protocol,
  });
}

export function emitRefusalReplacedNotice(
  handler: ((notice: TavernStreamReplacedNotice) => void) | undefined,
  params: {
    readonly reason: string;
    readonly detectedVia: RefusalEscalationDecision['detectedVia'];
    readonly streamedChunkCount: number;
    readonly stage: RefusalRetryStage;
    readonly escalatingTo: TavernStreamReplacedNotice['escalatingTo'];
    readonly attempt: number;
    readonly maxAttempts: number;
  },
): void {
  handler?.({
    reason: params.reason,
    detectedVia: params.detectedVia,
    streamedChunkCount: params.streamedChunkCount,
    escalatingTo: params.escalatingTo,
    stage: params.stage,
    attempt: params.attempt,
    maxAttempts: params.maxAttempts,
  });
}

export interface L1RetryAttemptState<
  TAttempt extends {
    readonly caught?: unknown;
    readonly response?: TextGenerationResponse;
    readonly streamedChunkCount: number;
  },
> {
  readonly attempt: TAttempt;
  readonly decision: RefusalEscalationDecision;
  readonly priorStreamNotice: boolean;
  readonly recovered: boolean;
}

/** Runs 0..2 unpolluted same-model L1 retries against the shared `RefusalRetryBudget`. */
export async function runSharedL1RefusalRetryLoop<
  TAttempt extends {
    readonly caught?: unknown;
    readonly response?: TextGenerationResponse;
    readonly streamedChunkCount: number;
    readonly signalPayload: { readonly isProtocolRefusal: boolean };
  },
>(params: {
  readonly budget: RefusalRetryBudget;
  readonly initialAttempt: TAttempt;
  readonly initialDecision: RefusalEscalationDecision;
  readonly signal?: AbortSignal;
  readonly onStreamReplacedNotice?: (notice: TavernStreamReplacedNotice) => void;
  readonly runSameModelAttempt: () => Promise<TAttempt>;
  readonly evaluateAttempt: (attempt: TAttempt) => Promise<RefusalEscalationDecision>;
}): Promise<L1RetryAttemptState<TAttempt>> {
  let attempt = params.initialAttempt;
  let decision = params.initialDecision;
  let priorStreamNotice = false;

  while (canConsumeRefusalRetry(params.budget, 'l1-same-model')) {
    throwIfAborted(params.signal);
    consumeRefusalRetry(params.budget, 'l1-same-model');
    if (decision.requiresStreamReplacedNotice) {
      priorStreamNotice = true;
      emitRefusalReplacedNotice(params.onStreamReplacedNotice, {
        reason: decision.reason,
        detectedVia: decision.detectedVia,
        streamedChunkCount: attempt.streamedChunkCount,
        stage: 'l1-same-model',
        escalatingTo: 'same-model',
        attempt: params.budget.sameModelUsed,
        maxAttempts: params.budget.sameModelMax,
      });
    }
    attempt = await params.runSameModelAttempt();
    throwIfAborted(params.signal);
    if (attempt.caught !== undefined && !attempt.signalPayload.isProtocolRefusal) {
      throw attempt.caught;
    }
    decision = await params.evaluateAttempt(attempt);
    if (decision.verdict.completed && attempt.response !== undefined) {
      return { attempt, decision, priorStreamNotice, recovered: true };
    }
  }
  return { attempt, decision, priorStreamNotice, recovered: false };
}

export function withSafetyFallbackAttribution(
  response: TextGenerationResponse,
  keyId: string,
  modelId: string,
): TextGenerationResponse {
  return {
    ...response,
    modelRef: response.modelRef ?? { keyId, modelId },
    keyId: response.keyId ?? keyId,
    safetyFallbackUsed: true,
  };
}

export function buildUnarmedSecondaryFallbackFlag(
  policy: TavernEscalationFallback,
  hasSecondaryHandler: boolean,
  hasDirectRef: boolean,
): boolean {
  return policy !== 'none' && (hasSecondaryHandler || (policy === 'tagged-direct' && hasDirectRef));
}
