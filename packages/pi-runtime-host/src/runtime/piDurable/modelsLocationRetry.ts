import type { AnyModel, AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai';
import { isRetryableAssistantError } from '@earendil-works/pi-ai/utils/retry';
import {
  DEFAULT_TRANSIENT_MAX_RETRIES,
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
  isLocationUnsupportedProtocolError,
  sleepWithAbort,
} from '@closure/model-protocols';
import {
  isLocationUnsupportedModelError,
  type PiInvocationCarrier,
} from '@closure/shared-contracts';
import {
  getGatewayRetryPolicyForTest,
  notifyModelRetryEvent,
} from '@closure/shell-core/model/modelRetryContext';

export function normalizeCarrierOf(raw: unknown, onInvalid: () => Error): PiInvocationCarrier {
  const shape = raw as Record<string, unknown> | null | undefined;
  if (shape === null || shape === undefined || typeof shape !== 'object') throw onInvalid();
  const id = (value: unknown): string => {
    if (typeof value !== 'number' && typeof value !== 'string') throw onInvalid();
    return String(value);
  };
  const phase = shape.phase;
  if (typeof phase !== 'string' || phase === '') throw onInvalid();
  const attempt = shape.attempt;
  if (attempt !== undefined && typeof attempt !== 'number') throw onInvalid();
  const model = shape.model;
  const modelShape =
    model !== null && typeof model === 'object'
      ? (model as { provider?: unknown; modelId?: unknown })
      : undefined;
  if (
    modelShape === undefined ||
    typeof modelShape.provider !== 'string' ||
    typeof modelShape.modelId !== 'string'
  ) {
    throw onInvalid();
  }
  return {
    conversationId: id(shape.conversationId),
    task: id(shape.task),
    phase,
    ...(attempt === undefined ? {} : { attempt }),
    ...(shape.cutoff === undefined ? {} : { cutoff: id(shape.cutoff) }),
    ...(shape.firstKept === undefined ? {} : { firstKept: id(shape.firstKept) }),
    model: { provider: modelShape.provider, modelId: modelShape.modelId },
  };
}

export function readUsageObjectOf<TUsage extends object>(holder: unknown): TUsage | undefined {
  const usage = (holder as { usage?: unknown } | null | undefined)?.usage;
  return usage !== undefined && usage !== null && typeof usage === 'object' && !Array.isArray(usage)
    ? (usage as TUsage)
    : undefined;
}

export function readEventUsageOf<TUsage extends object>(
  event: AssistantMessageEvent,
): TUsage | undefined {
  const source = event as { message?: unknown; partial?: unknown };
  return readUsageObjectOf<TUsage>(source.message) ?? readUsageObjectOf<TUsage>(source.partial);
}

export function usageUnknownReasonFor(
  message: unknown,
  diagnosticType: string,
): string | undefined {
  const diagnostics = (message as { diagnostics?: unknown } | null | undefined)?.diagnostics;
  if (!Array.isArray(diagnostics)) return undefined;
  for (const entry of diagnostics) {
    const shape = entry as { type?: unknown; details?: unknown } | null;
    if (shape !== null && typeof shape === 'object' && shape.type === diagnosticType) {
      const reason = (shape.details as { reason?: unknown } | undefined)?.reason;
      return typeof reason === 'string' ? reason : 'unspecified';
    }
  }
  return undefined;
}

export function failureReasonOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  const message = error as { errorMessage?: unknown } | null | undefined;
  if (
    message !== null &&
    typeof message === 'object' &&
    typeof message.errorMessage === 'string' &&
    message.errorMessage !== ''
  ) {
    return message.errorMessage;
  }
  return String(error);
}

export function denialErrorEventOf(
  model: AnyModel,
  error: unknown,
  aborted = false,
): AssistantMessageEvent {
  const stopReason: 'error' | 'aborted' = aborted ? 'aborted' : 'error';
  return {
    type: 'error',
    reason: stopReason,
    error: {
      role: 'assistant',
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      errorMessage: failureReasonOf(error),
      timestamp: Date.now(),
    },
  };
}

export function summaryTextOf(message: unknown): string | undefined {
  const shape = message as { stopReason?: unknown; content?: unknown } | null | undefined;
  if (
    shape === null ||
    typeof shape !== 'object' ||
    shape.stopReason !== 'stop' ||
    !Array.isArray(shape.content)
  ) {
    return undefined;
  }
  if (shape.content.some((part) => (part as { type?: unknown } | null)?.type === 'toolCall'))
    return undefined;
  const text = shape.content
    .flatMap((part) => {
      const p = part as { type?: unknown; text?: unknown };
      return p.type === 'text' && typeof p.text === 'string' ? [p.text] : [];
    })
    .join('\n')
    .trim();
  return text.length === 0 ? undefined : text;
}

export function isLocationUnsupportedAdmissionFailure(value: unknown): boolean {
  if (isLocationUnsupportedProtocolError(value)) return true;
  if (value && typeof value === 'object') {
    const rec = value as { errorMessage?: unknown; error?: unknown };
    if (
      typeof rec.errorMessage === 'string' &&
      isLocationUnsupportedProtocolError(rec.errorMessage)
    ) {
      return true;
    }
    if (rec.error !== undefined && rec.error !== value) {
      return isLocationUnsupportedAdmissionFailure(rec.error);
    }
  }
  return false;
}

export function hasAnyVisibleAssistantOutput(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.some((part) => {
    if (!part || typeof part !== 'object') return false;
    const p = part as { type?: unknown; text?: unknown; thinking?: unknown };
    if (p.type === 'toolCall') return true;
    if (p.type === 'text') return typeof p.text === 'string' && p.text.length > 0;
    if (p.type === 'thinking') return typeof p.thinking === 'string' && p.thinking.length > 0;
    return true;
  });
}

export function isLocationRetryBlockedByAdmissionDenial(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const rawReason = (error as Error & { reason?: unknown }).reason;
  const reason = typeof rawReason === 'string' ? rawReason : error.message;
  return (
    reason.startsWith('unknown-replay-refused:') ||
    reason.startsWith('run-budget-') ||
    error.message.includes('unknown-replay-refused:') ||
    error.message.includes('run-budget-')
  );
}

export function hasRemainingLocationRetry(nextRetryIndex: number): boolean {
  const delays = getGatewayRetryPolicyForTest()?.delaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
  return nextRetryIndex >= 1 && nextRetryIndex <= delays.length;
}

export async function waitLocationUnsupportedRetryBackoff(params: {
  readonly retryIndex: number;
  readonly modelId: string;
  readonly protocol: string;
  readonly signal: AbortSignal | undefined;
}): Promise<void> {
  const override = getGatewayRetryPolicyForTest();
  const delays = override?.delaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
  const sleep = override?.sleep ?? sleepWithAbort;
  const maxRetries = delays.length;
  const delayMs = delays[params.retryIndex - 1] ?? 0;
  notifyModelRetryEvent({
    attempt: params.retryIndex,
    maxRetries,
    delayMs,
    nextRetryAt: Date.now() + delayMs,
    reasonCode: 'acp-network',
    modelId: params.modelId,
    protocol: params.protocol,
  });
  await sleep(delayMs, params.signal);
  if (params.signal?.aborted) {
    throw params.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError');
  }
}

export function isNonStartContentEvent(event: AssistantMessageEvent): boolean {
  return event.type !== 'start' && event.type !== 'error' && event.type !== 'done';
}

export type AdmissionLocationRetryStep<T> =
  | { readonly kind: 'done'; readonly value: T }
  | { readonly kind: 'retry'; readonly deliverFallback: () => T | Promise<T> };

/**
 * Runs a per-admission attempt loop for `location-unsupported` HTTP 400 errors.
 * Each iteration obtains a fresh `attemptId`, `physicalAccounting`, and preparation witness.
 * If a subsequent admission is denied by budget/unknownResidue gates, invokes `deliverFallback`
 * so the original `location-unsupported` failure is preserved without bypassing any guard.
 */
export async function runWithAdmissionLocationRetry<T>(params: {
  readonly modelId: string;
  readonly protocol: string;
  readonly signal: AbortSignal | undefined;
  readonly isDeniedByBudgetOrUnknown: (error: unknown) => boolean;
  readonly runAttempt: (retryIndex: number) => Promise<AdmissionLocationRetryStep<T>>;
}): Promise<T> {
  let retryIndex = 0;
  let lastFallback: (() => T | Promise<T>) | undefined;
  while (true) {
    let step: AdmissionLocationRetryStep<T>;
    try {
      step = await params.runAttempt(retryIndex);
    } catch (error) {
      if (retryIndex > 0 && lastFallback !== undefined && params.isDeniedByBudgetOrUnknown(error)) {
        return await lastFallback();
      }
      throw error;
    }
    if (step.kind === 'done') return step.value;
    lastFallback = step.deliverFallback;
    retryIndex += 1;
    await waitLocationUnsupportedRetryBackoff({
      retryIndex,
      modelId: params.modelId,
      protocol: params.protocol,
      signal: params.signal,
    });
  }
}

export interface PreparationAttemptRowLike {
  readonly attempt_id: string;
  readonly phase: string;
  readonly carrier_attempt: number;
  readonly actor: string;
  readonly model_provider: string;
  readonly model_id: string;
  readonly status: string;
  readonly cutoff: string | null;
  readonly admitted_at_ms: number;
  readonly settled_at_ms: number | null;
  readonly usage_json: string | null;
  readonly outcome_json: string | null;
}

/**
 * Identifies prior `closure_pi_attempts` rows on the same `(conversation_id, task_id)` that
 * strictly represent bounded, serial, zero-usage, same-model HTTP `location-unsupported`
 * in-admission retries prior to a successor attempt on the SAME `carrier_attempt` ordinal.
 * Never qualifies CLI attempts, concurrent/unsettled attempts, foreign models, changed origins,
 * or non-`location-unsupported` failures (all stay fail-closed `other-attempt-unsettled`).
 */
export function collectQualifiedLocationUnsupportedRetryPriors(params: {
  readonly rows: readonly PreparationAttemptRowLike[];
  readonly currentAttemptId: string;
  readonly current: PreparationAttemptRowLike;
  readonly actor: string;
  readonly cliBudgetPresent: boolean;
  readonly expectedOriginHash: string;
  readonly hashJson: (value: unknown) => string;
}): ReadonlySet<string> {
  if (params.cliBudgetPresent) return new Set();
  const byOrdinal = new Map<number, PreparationAttemptRowLike[]>();
  for (const row of params.rows) {
    const bucket = byOrdinal.get(row.carrier_attempt) ?? [];
    bucket.push(row);
    byOrdinal.set(row.carrier_attempt, bucket);
  }
  const qualified = new Set<string>();
  for (const [, bucket] of byOrdinal) {
    if (bucket.length < 2) continue;
    const ordered = [...bucket].sort((a, b) => a.admitted_at_ms - b.admitted_at_ms);
    const tail = ordered[ordered.length - 1]!;
    if (ordered.length - 1 > DEFAULT_TRANSIENT_MAX_RETRIES) return new Set();
    for (let i = 0; i < ordered.length - 1; i += 1) {
      const prior = ordered[i]!;
      const next = ordered[i + 1]!;
      if (prior.attempt_id === params.currentAttemptId) return new Set();
      if (
        prior.status !== 'unknown' ||
        prior.settled_at_ms === null ||
        prior.settled_at_ms > next.admitted_at_ms ||
        prior.usage_json !== null ||
        prior.phase !== 'generation' ||
        prior.actor !== params.actor ||
        prior.model_provider !== params.current.model_provider ||
        prior.model_id !== params.current.model_id ||
        prior.cutoff === null ||
        !/^[1-9][0-9]*$/.test(prior.cutoff) ||
        prior.cutoff !== tail.cutoff ||
        (tail.attempt_id === params.currentAttemptId && tail.cutoff !== params.current.cutoff)
      ) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = prior.outcome_json === null ? null : JSON.parse(prior.outcome_json);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const facts = parsed as Record<string, unknown>;
      if (facts.cliInvocation !== undefined) continue;
      if (typeof facts.reason !== 'string' || !isLocationUnsupportedModelError(facts.reason)) {
        continue;
      }
      if (
        !facts.nativeInputOrigin ||
        typeof facts.nativeInputOrigin !== 'object' ||
        Array.isArray(facts.nativeInputOrigin) ||
        params.hashJson(facts.nativeInputOrigin) !== params.expectedOriginHash
      ) {
        continue;
      }
      qualified.add(prior.attempt_id);
    }
  }
  return qualified;
}

export function verifyStockHttpRetryRows(params: {
  readonly rows: readonly PreparationAttemptRowLike[];
  readonly entries: readonly { readonly record: string }[];
  readonly witnessAttemptId: string;
  readonly witnessConversationId: string;
  readonly witnessTaskId: string;
  readonly witnessOrdinal: number;
  readonly requestCheckpointCutoff: unknown;
  readonly actor: string;
  readonly modelProvider: string;
  readonly modelId: string;
  readonly expectedOriginHash: string;
  readonly hashJson: (value: unknown) => string;
  readonly realKeyIdOf: (provider: string) => string;
}): boolean {
  const { rows, entries } = params;
  const isObj = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === 'object' && !Array.isArray(v);
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (
      row.carrier_attempt !== index + 1 ||
      row.phase !== 'generation' ||
      row.actor !== params.actor ||
      row.model_provider !== params.modelProvider ||
      row.model_id !== params.modelId ||
      row.cutoff === null ||
      !/^[1-9][0-9]*$/.test(row.cutoff)
    )
      return false;
    const facts: unknown =
      row.outcome_json === null
        ? index === rows.length - 1
          ? {}
          : null
        : JSON.parse(row.outcome_json);
    if (!isObj(facts) || facts.cliInvocation !== undefined) return false;
    if (index === rows.length - 1) {
      if (
        row.attempt_id !== params.witnessAttemptId ||
        row.status !== 'dispatching' ||
        Number(row.cutoff) !== params.requestCheckpointCutoff ||
        (facts.nativeInputOrigin !== undefined &&
          params.hashJson(facts.nativeInputOrigin) !== params.expectedOriginHash)
      )
        return false;
      continue;
    }
    if (
      row.status !== 'unknown' ||
      row.settled_at_ms === null ||
      row.settled_at_ms > rows[index + 1]!.admitted_at_ms ||
      row.usage_json !== null ||
      !isObj(facts.nativeInputOrigin) ||
      params.hashJson(facts.nativeInputOrigin) !== params.expectedOriginHash
    )
      return false;
    const entry: unknown = JSON.parse(entries[index]!.record);
    const message =
      isObj(entry) && Array.isArray(entry.model) && entry.model.length === 1
        ? entry.model[0]
        : undefined;
    if (
      !isObj(entry) ||
      entry.kind !== 'pi.assistant' ||
      entry.byTaskId !== Number(params.witnessTaskId) ||
      String(entry.conversationId) !== params.witnessConversationId ||
      entry.id !== Number(rows[index + 1]!.cutoff) ||
      Number(row.cutoff) >= Number(entry.id) ||
      !isObj(message) ||
      message.role !== 'assistant' ||
      message.stopReason !== 'error' ||
      (message.provider !== row.model_provider &&
        message.provider !== params.realKeyIdOf(row.model_provider)) ||
      message.model !== row.model_id ||
      message.errorMessage !== facts.reason ||
      !Array.isArray(message.content) ||
      message.content.some(
        (part) => !isObj(part) || !['text', 'thinking'].includes(String(part.type)),
      ) ||
      !isRetryableAssistantError(message as unknown as AssistantMessage)
    )
      return false;
  }
  return true;
}

export type LocationRetryAssistantMessage = AssistantMessage;
