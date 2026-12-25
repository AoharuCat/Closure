import type { AssistantMessage, Context, Model } from '@earendil-works/pi-ai';
import { stream } from '@earendil-works/pi-ai/api/openai-responses';
import {
  getCurrentTools,
  getDeclaredTools,
  normalizeContext,
} from '@earendil-works/pi-ai/utils/transcript';
import { classifyChatGPTPlanFailure } from './errors';
import { buildPlanPayload, PlanProtocolError } from './payload';
import { projectPlanUsage, record, type PlanUsage } from './usage';

export { PlanProtocolError } from './payload';
export type { PlanUsage, PlanTokens } from './usage';
export const PLAN_RESPONSES_URL = 'https://api.openai.com/v1/responses';
export const PLAN_CAPABILITIES = Object.freeze({
  supportsRequestOutputCap: false,
  structuredOutput: false,
  automaticRetry: false,
});

export interface PlanBinding {
  readonly keyId: string;
  readonly connectionId: string;
  /** Stable opaque registration version; changes on replacement, never contains account claims. */
  readonly registrationId: string;
  readonly modelId: string;
}
export interface PlanTarget extends PlanBinding {
  readonly protocol: 'chatgpt-plan';
  readonly auth: 'chatgpt-oauth';
  readonly vision: boolean;
  readonly reasoning: boolean;
  readonly contextWindow: number;
}
/** Main-owned, request-local capability. Do not serialize this interface or pass it to workers. */
export interface PlanMainLease {
  readonly signal: AbortSignal;
  readonly binding: PlanBinding;
  assertCurrent(): void;
  withBearer<T>(consume: (bearer: string) => Promise<T>): Promise<T>;
  readonly fetch: typeof globalThis.fetch;
  readonly sdkStreamTimeoutMs?: number;
}
export interface PlanAttempt {
  readonly target: PlanTarget;
  readonly lease: PlanMainLease;
  readonly context: Context;
  readonly historyBinding?: PlanBinding;
  readonly namespace: string;
  /** Must follow the host's real budget admission; local cancellation is not a server cap. */
  readonly outputLimit: 'server-cap-required' | 'host-admitted-without-request-cap';
  readonly outputSchema?: unknown;
  readonly reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  readonly timeoutMs?: number;
  readonly onDelta?: (delta: { type: 'text' | 'thinking'; text: string }) => void;
}
export interface PlanAttemptResult {
  status: 'completed' | 'failed' | 'incomplete' | 'interrupted' | 'cancelled';
  /** Only completed messages may be submitted to native history or tool execution. */
  message?: AssistantMessage;
  usage: PlanUsage;
  failure?: string;
  retryable: false;
}

function sameBinding(left: PlanBinding, right: PlanBinding): boolean {
  return (
    left.keyId === right.keyId &&
    left.connectionId === right.connectionId &&
    left.registrationId === right.registrationId &&
    left.modelId === right.modelId
  );
}

/** Diagnostic clone only: bound bytes/time, never consume or replace the SDK's original response. */
async function responseFailure(response: Response, signal: AbortSignal): Promise<string> {
  const clone = response.clone();
  const reader = clone.body?.getReader();
  if (!reader) return classifyChatGPTPlanFailure(response.status);
  const cancelReader = () => {
    void reader.cancel().catch(() => undefined);
  };
  let interrupted = false;
  const cancel = () => {
    interrupted = true;
    cancelReader();
  };
  const timeout = setTimeout(cancel, 1_000);
  signal.addEventListener('abort', cancel, { once: true });
  let code: string | undefined;
  try {
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    if (signal.aborted) return classifyChatGPTPlanFailure(response.status);
    while (true) {
      const next = await reader.read();
      // reader.cancel() can resolve a pending read with done:true; that is not document EOF.
      if (interrupted || signal.aborted) return classifyChatGPTPlanFailure(response.status);
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > 64 * 1024) return classifyChatGPTPlanFailure(response.status);
      chunks.push(next.value);
    }
    const body = record(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const supplied = record(body?.detail)?.code ?? record(body?.error)?.code;
    if (typeof supplied === 'string') code = supplied;
  } catch {
    // Optional diagnostic parsing cannot replace the SDK response or expose its raw body/error.
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', cancel);
    cancelReader(); // Do not await tee cancellation: the original branch belongs to the SDK.
    reader.releaseLock();
  }
  return classifyChatGPTPlanFailure(response.status, code);
}

function assertHistory(attempt: PlanAttempt): Set<string> {
  const { context, target, historyBinding, namespace } = attempt;
  if (
    context.messages.some(
      (message) => message.role === 'assistant' || message.role === 'toolResult',
    ) &&
    (!historyBinding || !sameBinding(historyBinding, target))
  )
    throw new PlanProtocolError('foreign-history');
  const pending = new Map<string, string>();
  const seen = new Set<string>();
  for (const message of context.messages) {
    if (message.role === 'assistant') {
      if (
        message.provider !== target.keyId ||
        message.api !== 'openai-responses' ||
        message.model !== target.modelId
      )
        throw new PlanProtocolError('foreign-history');
      if (pending.size || !['stop', 'toolUse'].includes(message.stopReason))
        throw new PlanProtocolError('unsettled-history');
      for (const block of message.content) {
        if (block.type !== 'toolCall') continue;
        if (
          block.namespace !== namespace ||
          block.argumentsError ||
          !/^[A-Za-z0-9_-]{1,64}\|(fc|ctc)_[A-Za-z0-9_-]{1,61}$/.test(block.id)
        )
          throw new PlanProtocolError('unsettled-history');
        const callId = block.id.split('|')[0];
        if (seen.has(callId)) throw new PlanProtocolError('unsettled-history');
        seen.add(callId);
        pending.set(block.id, block.name);
      }
    } else if (message.role === 'toolResult') {
      if (pending.get(message.toolCallId) !== message.toolName)
        throw new PlanProtocolError('unsettled-history');
      pending.delete(message.toolCallId);
    } else if (message.role === 'user' && pending.size)
      throw new PlanProtocolError('unsettled-history');
    if (
      !target.vision &&
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === 'image')
    )
      throw new PlanProtocolError('unsupported-payload');
  }
  if (pending.size) throw new PlanProtocolError('unsettled-history');
  return seen;
}

/** Exactly one physical Pi request. Admission, ledger, history and local effects remain host-owned. */
export async function generateChatgptPlanAttempt(attempt: PlanAttempt): Promise<PlanAttemptResult> {
  const { target, lease, namespace } = attempt;
  if (target.protocol !== 'chatgpt-plan' || target.auth !== 'chatgpt-oauth')
    throw new PlanProtocolError('unsupported-payload');
  if (!sameBinding(lease.binding, target)) throw new PlanProtocolError('stale-lease');
  if (attempt.outputLimit !== 'host-admitted-without-request-cap')
    throw new PlanProtocolError('server-output-cap-unsupported');
  if (attempt.outputSchema !== undefined)
    throw new PlanProtocolError('structured-output-unsupported');
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(namespace)) throw new PlanProtocolError('invalid-tool');
  const completedCalls = assertHistory(attempt);
  for (const tools of [
    attempt.context.tools ?? [],
    ...attempt.context.messages.flatMap((message) =>
      message.role === 'system' ? [message.toolsAdded ?? []] : [],
    ),
  ]) {
    if (new Set(tools.map((tool) => tool.name)).size !== tools.length)
      throw new PlanProtocolError('invalid-tool');
  }
  const context = normalizeContext(attempt.context);
  const offered = new Map(getCurrentTools(context.messages).map((tool) => [tool.name, tool]));
  const declared = new Map(getDeclaredTools(context.messages).map((tool) => [tool.name, tool]));
  for (const message of context.messages) {
    if (message.role !== 'assistant') continue;
    for (const block of message.content) {
      if (block.type !== 'toolCall') continue;
      const config = declared.get(block.name)?.constrainedSampling;
      if (block.id.split('|')[1].startsWith('ctc_') !== (!!config && config.type === 'grammar'))
        throw new PlanProtocolError('unsettled-history');
    }
  }
  const controller = new AbortController();
  const signal = AbortSignal.any([lease.signal, controller.signal]);
  const assertLive = () => {
    if (lease.signal.aborted) throw new PlanProtocolError('stale-lease');
    try {
      lease.assertCurrent();
    } catch {
      throw new PlanProtocolError('stale-lease');
    }
  };
  const model: Model<'openai-responses'> = {
    id: target.modelId,
    name: target.modelId,
    provider: target.keyId,
    api: 'openai-responses',
    baseUrl: 'https://api.openai.com/v1',
    input: target.vision ? ['text', 'image'] : ['text'],
    reasoning: target.reasoning,
    contextWindow: target.contextWindow,
    // Pi requires a model maxTokens declaration. It is neither sent nor used as an admission guarantee.
    maxTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {
      supportsDeveloperRole: true,
      supportsMidConvoSystemMessages: true,
      supportsStrictMode: true,
      supportsOpenAIGrammarTools: true,
      supportsAdditionalTools: false,
      supportsMaxOutputTokens: false,
    },
  };
  let usage = projectPlanUsage(undefined);
  let reported: Record<string, unknown> = {};
  let terminalUsageKnown = false;
  let terminal: PlanAttemptResult['status'] | undefined;
  let message: AssistantMessage | undefined;
  let failure: string | undefined;
  const callSlots = new Map<number, string>();
  const requestFetch: typeof globalThis.fetch = async (input, init) => {
    assertLive();
    if (String(input) !== PLAN_RESPONSES_URL || init?.method !== 'POST')
      throw new PlanProtocolError('unsupported-payload');
    return lease.withBearer(async (bearer) => {
      assertLive();
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${bearer}`);
      const response = await lease.fetch(PLAN_RESPONSES_URL, {
        ...init,
        headers,
        signal,
        redirect: 'error',
      });
      if (!response.ok) {
        terminal = 'failed';
        failure = await responseFailure(response, signal);
      }
      return response;
    });
  };
  try {
    assertLive();
    const timeoutMs = attempt.timeoutMs ?? lease.sdkStreamTimeoutMs;
    const events = stream(model, context, {
      // Actual OAuth bearer is only available inside requestFetch. Pi's token heuristic is irrelevant.
      apiKey: 'sk-closure-request-local-placeholder',
      fetch: requestFetch,
      signal,
      ...(timeoutMs !== undefined && timeoutMs > 0 ? { timeoutMs } : {}),
      maxRetries: 0,
      cacheRetention: 'none',
      reasoningEffort: attempt.reasoningEffort,
      onPayload: (payload) => {
        try {
          return buildPlanPayload(payload, target.modelId, namespace);
        } catch (error) {
          terminal = 'failed';
          failure = error instanceof PlanProtocolError ? error.code : 'unsupported-payload';
          throw error;
        }
      },
      onProviderStreamEvent: (event) => {
        try {
          const row = record(event);
          const eventType = row?.type;
          const response = record(row?.response);
          const incomingUsage = record(response?.usage);
          if (incomingUsage) {
            reported = {
              ...reported,
              ...incomingUsage,
              ...(incomingUsage.input_tokens_details
                ? {
                    input_tokens_details: {
                      ...record(reported.input_tokens_details),
                      ...record(incomingUsage.input_tokens_details),
                    },
                  }
                : {}),
              ...(incomingUsage.output_tokens_details
                ? {
                    output_tokens_details: {
                      ...record(reported.output_tokens_details),
                      ...record(incomingUsage.output_tokens_details),
                    },
                  }
                : {}),
            };
            usage = projectPlanUsage(reported);
          }
          // Already received usage remains an accounting fact after publication authority is revoked.
          assertLive();
          if (
            terminal !== undefined &&
            typeof eventType === 'string' &&
            [
              'response.output_',
              'response.content_part.',
              'response.function_call_arguments.',
              'response.custom_tool_call_input.',
              'response.reasoning_',
              'response.refusal.',
            ].some((prefix) => eventType.startsWith(prefix))
          ) {
            throw new PlanProtocolError('invalid-terminal');
          }
          if (
            row?.type === 'response.output_item.added' ||
            row?.type === 'response.output_item.done'
          ) {
            const item = record(row.item);
            if (
              !item ||
              typeof item.type !== 'string' ||
              !['reasoning', 'message', 'function_call', 'custom_tool_call'].includes(item.type)
            )
              throw new PlanProtocolError('invalid-tool');
            if (item?.type === 'function_call' || item?.type === 'custom_tool_call') {
              if (
                typeof item.name !== 'string' ||
                typeof item.call_id !== 'string' ||
                typeof item.id !== 'string'
              )
                throw new PlanProtocolError('invalid-tool');
              const tool = offered.get(item.name);
              const custom =
                tool?.constrainedSampling && tool.constrainedSampling.type === 'grammar';
              if (
                !tool ||
                item.namespace !== namespace ||
                (item.type === 'custom_tool_call') !== !!custom ||
                completedCalls.has(item.call_id) ||
                !/^[A-Za-z0-9_-]{1,64}$/.test(item.call_id) ||
                !(
                  item.type === 'function_call'
                    ? /^fc_[A-Za-z0-9_-]{1,61}$/
                    : /^ctc_[A-Za-z0-9_-]{1,61}$/
                ).test(item.id)
              )
                throw new PlanProtocolError('invalid-tool');
              const identity = JSON.stringify([
                item.type,
                item.id,
                item.call_id,
                item.name,
                item.namespace,
              ]);
              const slot = row.output_index as number;
              if (
                typeof slot !== 'number' ||
                !Number.isSafeInteger(slot) ||
                slot < 0 ||
                (callSlots.has(slot) && callSlots.get(slot) !== identity)
              )
                throw new PlanProtocolError('invalid-tool');
              callSlots.set(slot, identity);
              if (row.type === 'response.output_item.done') {
                completedCalls.add(item.call_id);
              }
            }
          }
          if (row?.type === 'error') {
            terminal = 'failed';
            failure = 'provider-error';
          }
          if (
            [
              'response.completed',
              'response.failed',
              'response.incomplete',
              'response.cancelled',
            ].includes(String(row?.type))
          ) {
            terminalUsageKnown = projectPlanUsage(response?.usage).state === 'known';
            if (terminal !== undefined) throw new PlanProtocolError('invalid-terminal');
            if (row?.type === 'response.completed' && response?.status === 'completed')
              terminal = 'completed';
            else if (row?.type === 'response.incomplete' && response?.status === 'incomplete')
              terminal = 'incomplete';
            else if (row?.type === 'response.cancelled' || response?.status === 'cancelled')
              terminal = 'cancelled';
            else if (row?.type === 'response.failed' && response?.status === 'failed')
              terminal = 'failed';
            else throw new PlanProtocolError('invalid-terminal');
            if (terminal === 'failed') {
              const code = record(response?.error)?.code;
              failure = classifyChatGPTPlanFailure(0, typeof code === 'string' ? code : undefined);
            }
            if (terminal === 'cancelled') throw new PlanProtocolError('stale-lease');
          }
        } catch (error) {
          if (error instanceof PlanProtocolError) {
            terminal = error.code === 'stale-lease' ? 'cancelled' : 'failed';
            failure = error.code;
          }
          throw error;
        }
      },
    });
    for await (const event of events) {
      assertLive();
      if (event.type === 'text_delta' || event.type === 'thinking_delta') {
        attempt.onDelta?.({
          type: event.type === 'text_delta' ? 'text' : 'thinking',
          text: event.delta,
        });
        // A host callback can switch the selection without delivering another provider event.
        assertLive();
      }
      if (event.type === 'done') message = event.message;
      if (event.type === 'error') {
        message = event.error;
        failure ??= 'provider-or-parser-error';
      }
    }
    assertLive();
    if (message?.content.some((block) => block.type === 'toolCall' && block.argumentsError)) {
      terminal = 'failed';
      failure = 'invalid-tool-arguments';
    }
    if (
      terminal === 'completed' &&
      (!message || message.stopReason === 'error' || message.stopReason === 'aborted')
    ) {
      terminal = 'failed';
      failure ??= 'provider-or-parser-error';
    }
  } catch (error) {
    if (
      lease.signal.aborted ||
      (error instanceof PlanProtocolError && error.code === 'stale-lease')
    )
      terminal = 'cancelled';
    else if (error instanceof PlanProtocolError) {
      terminal = 'failed';
      failure = error.code;
    } else {
      terminal = 'failed';
      failure = 'observer-or-stream-error';
    }
  } finally {
    controller.abort();
  }
  const status = terminal ?? 'interrupted';
  if (!terminalUsageKnown) usage = { ...usage, state: 'unknown' };
  if (message) {
    delete message.errorMessage;
    // Pi's required numeric usage/cost object is internal. Host accounting MUST use this separate receipt.
    message.diagnostics = [
      {
        type: 'closure.chatgpt-plan-accounting',
        timestamp: message.timestamp,
        details: { usage: usage.state, billing: 'chatgpt-plan', cost: 'unavailable' },
      },
      ...(usage.state === 'unknown'
        ? [
            {
              type: 'closure.usage-unknown',
              timestamp: message.timestamp,
              details: {
                reason: 'response-usage-absent-or-incomplete',
                provider: target.keyId,
                model: target.modelId,
              },
            },
          ]
        : []),
    ];
  }
  return {
    status,
    ...(message ? { message } : {}),
    usage,
    retryable: false,
    ...(status !== 'completed'
      ? { failure: failure ?? (status === 'interrupted' ? 'stream-interrupted' : status) }
      : {}),
  };
}
