import type { AssistantMessage, Usage } from '@earendil-works/pi-ai';
import type { GoogleOptions } from '@earendil-works/pi-ai/api/google-generative-ai';
import type {
  GenerationUsage,
  GoogleWireThinkingConfig,
  ResolvedModel,
  TextGenerationRequest,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import {
  ProtocolCapabilityError,
  ProtocolSchemaError,
  applyThinkingControls,
} from '@closure/model-protocols';

export function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function mergeBody(target: Record<string, unknown>, extra: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(extra)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const current = object(target[key]);
    const patch = object(value);
    if (current !== undefined && patch !== undefined) mergeBody(current, patch);
    else target[key] = value;
  }
}

/** Complete genuine interactive JSON bytes before the SDK starts its body timer. */
export async function bufferInteractiveResponse(
  response: Response,
  signal: AbortSignal,
): Promise<Response> {
  if (response.body === null) return response;
  const reader = response.body.getReader();
  const abortRead = () => {
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener('abort', abortRead, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    if (signal.aborted) {
      abortRead();
      throw signal.reason;
    }
    while (true) {
      const next = await reader.read();
      if (signal.aborted) throw signal.reason;
      if (next.done) break;
      chunks.push(next.value);
      length += next.value.byteLength;
    }
  } finally {
    signal.removeEventListener('abort', abortRead);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new Response(bytes, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function zeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function usesMaxCompletionTokens(resolved: ResolvedModel): boolean {
  return (
    resolved.protocol === 'openai-compatible' &&
    (resolved.thinkingKind === 'kimi-k3' ||
      resolved.thinkingKind === 'openai-o' ||
      resolved.thinkingKind === 'gpt5')
  );
}

const SENSITIVE_HEADER_NAME_RE =
  /(?:^|[-_])(auth|authorization|api[-_]?key|apikey|token|secret|password|passwd|credential|cookie|private[-_]?key|access[-_]?key|client[-_]?secret)(?:$|[-_])/i;
const SENSITIVE_HEADER_VALUE_RE =
  /^(?:Bearer|Basic|Token)\s+\S+|\b(?:sk-(?:proj-|ant-|or-)?[A-Za-z0-9._-]{8,}|AIza[A-Za-z0-9._-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|pst-[A-Za-z0-9_-]{12,}|AKIA[0-9A-Z]{16}|csv1:[A-Za-z0-9+/=]{16,})/i;

export function redactErrorText(
  text: string,
  resolved: ResolvedModel,
  accessToken?: string,
): string {
  const secrets = new Set<string>();
  const addSecret = (value: string | undefined) => {
    const trimmed = value?.trim();
    if (!trimmed || trimmed.length < 4) return;
    secrets.add(trimmed);
    const bare = trimmed.replace(/^(?:Bearer|Basic|Token)\s+/i, '');
    if (bare !== trimmed && bare.length >= 4) {
      secrets.add(bare);
      try {
        const encodedBare = encodeURIComponent(bare);
        if (encodedBare && encodedBare !== bare) secrets.add(encodedBare);
      } catch {
        /* ignore */
      }
    }
    try {
      const encoded = encodeURIComponent(trimmed);
      if (encoded && encoded !== trimmed) secrets.add(encoded);
    } catch {
      /* ignore */
    }
  };
  addSecret(resolved.apiKey);
  addSecret(accessToken);
  for (const [name, value] of Object.entries(resolved.customHeaders ?? {})) {
    if (SENSITIVE_HEADER_NAME_RE.test(name) || SENSITIVE_HEADER_VALUE_RE.test(value))
      addSecret(value);
  }
  let out = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length))
    out = out.replaceAll(secret, '[redacted]');
  return out;
}

export function googleThinkingOption(
  cfg: GoogleWireThinkingConfig | undefined,
): GoogleOptions['thinking'] | undefined {
  if (!cfg) return undefined;
  if (!cfg.includeThoughts) return { enabled: false };
  if (cfg.thinkingLevel !== undefined) return { enabled: true, level: cfg.thinkingLevel };
  if (cfg.thinkingBudget !== undefined) return { enabled: true, budgetTokens: cfg.thinkingBudget };
  return { enabled: true };
}

/** The same request-control overlay is used by preparation and final SDK payload. */
export function applyPayloadControls(
  body: Record<string, unknown>,
  resolved: ResolvedModel,
  request: TextGenerationRequest,
  streaming: boolean,
  cap: number,
): Record<string, unknown> {
  if (resolved.defaultTopP !== undefined) body.top_p = resolved.defaultTopP;
  if (resolved.defaultFrequencyPenalty !== undefined)
    body.frequency_penalty = resolved.defaultFrequencyPenalty;
  if (resolved.defaultPresencePenalty !== undefined)
    body.presence_penalty = resolved.defaultPresencePenalty;
  applyThinkingControls(body, request.thinking, resolved.thinkingKind, resolved.protocol, {
    limits: resolved.limits,
    maxTokensCeiling: cap,
    skipWarnKey: `${resolved.keyId}:${resolved.thinkingKind}`,
  });
  if (resolved.extraBody !== undefined) mergeBody(body, resolved.extraBody);
  body.model = resolved.modelId;
  body.stream = streaming;
  const capKey = usesMaxCompletionTokens(resolved) ? 'max_completion_tokens' : 'max_tokens';
  if (capKey === 'max_completion_tokens') delete body.max_tokens;
  if (typeof body[capKey] === 'number' && body[capKey] > cap)
    throw new ProtocolCapabilityError('Thinking or extraBody exceeds the admitted output ceiling');
  body[capKey] = cap;
  if (!streaming) delete body.stream_options;
  return body;
}

/** Usage observation is read-only; Pi owns response decoding and content normalization. */
export function usageObserver(anthropic: boolean, google: boolean) {
  let reported: Record<string, unknown> | undefined;
  let finalReported: Record<string, unknown> | undefined;
  let anthropicFinalDelta: Record<string, unknown> | undefined;
  let finishReason: string | undefined;
  let googleTerminalSeen = false;
  return {
    finishReason: () => finishReason,
    observe(event: unknown, completeResponse = false): void {
      const row = object(event);
      if (completeResponse) {
        const usage = object(google ? row?.usageMetadata : row?.usage);
        if (usage) {
          reported = { ...reported, ...usage };
          finalReported = { ...usage };
        }
        return;
      }
      if (google) {
        const usage = object(row?.usageMetadata);
        if (usage) reported = { ...reported, ...usage };
        if (
          googleTerminalSeen &&
          Array.isArray(row?.candidates) &&
          row.candidates.some((candidate) => {
            const parts = object(object(candidate)?.content)?.parts;
            return (
              Array.isArray(parts) &&
              parts.some((value) => {
                const part = object(value);
                return (
                  (typeof part?.text === 'string' && part.text.length > 0) ||
                  object(part?.functionCall) !== undefined
                );
              })
            );
          })
        ) {
          finalReported = undefined;
          throw new ProtocolSchemaError('google-native-content-after-terminal');
        }
        const candidate = Array.isArray(row?.candidates) ? object(row.candidates[0]) : undefined;
        if (typeof candidate?.finishReason === 'string') finishReason = candidate.finishReason;
        if (object(row?.promptFeedback)?.blockReason) finishReason = 'SAFETY';
        if (finishReason) googleTerminalSeen = true;
        if (usage && googleTerminalSeen) finalReported = { ...usage };
        return;
      }
      const choice = Array.isArray(row?.choices) ? object(row.choices[0]) : undefined;
      const usage =
        object(row?.usage) ?? object(object(row?.message)?.usage) ?? object(choice?.usage);
      if (usage !== undefined) reported = { ...reported, ...usage };
      if (anthropic) {
        const deltaStop = object(row?.delta)?.stop_reason;
        if (row?.type === 'message_delta' && typeof deltaStop === 'string' && deltaStop) {
          finishReason = deltaStop;
          if (usage) anthropicFinalDelta = { ...usage };
        }
        if (row?.type === 'message_stop') {
          finishReason = finishReason ?? 'end_turn';
          if (anthropicFinalDelta) {
            const { output_tokens: _initialOutput, ...input } = reported ?? {};
            finalReported = { ...input, ...anthropicFinalDelta };
          }
        }
      } else {
        if (typeof choice?.finish_reason === 'string' && choice.finish_reason)
          finishReason = choice.finish_reason;
        if (usage && finishReason) finalReported = { ...usage };
      }
    },
    projection(final = false): GenerationUsage | undefined {
      const counters = final ? finalReported : reported;
      if (counters === undefined) return undefined;
      if (google) {
        const fields = {
          promptTokenCount: 'promptTokens',
          candidatesTokenCount: 'completionTokens',
          totalTokenCount: 'totalTokens',
          thoughtsTokenCount: 'thinkingTokens',
          cachedContentTokenCount: 'cacheReadTokens',
        } as const;
        const projection: GenerationUsage = {};
        for (const [source, target] of Object.entries(fields)) {
          if (counters[source] !== undefined)
            projection[target as keyof GenerationUsage] =
              typeof counters[source] === 'number' &&
              Number.isSafeInteger(counters[source]) &&
              counters[source] >= 0
                ? counters[source]
                : Number.NaN;
        }
        if (projection.completionTokens !== undefined && projection.thinkingTokens !== undefined)
          projection.completionTokens += projection.thinkingTokens;
        return projection;
      }
      const inputNames = anthropic
        ? ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
        : ['prompt_tokens'];
      const inputs = inputNames
        .filter((name) => counters[name] !== undefined)
        .map((name) => counters[name]);
      const numeric = (value: unknown) =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : Number.NaN;
      const sum = inputs.length
        ? inputs.reduce<number>((total, count) => total + numeric(count), 0)
        : undefined;
      const output = counters[anthropic ? 'output_tokens' : 'completion_tokens'];
      const reasoning =
        object(counters.completion_tokens_details)?.reasoning_tokens ??
        object(counters.output_tokens_details)?.thinking_tokens;
      const cacheRead = anthropic
        ? counters.cache_read_input_tokens
        : (object(counters.prompt_tokens_details)?.cached_tokens ??
          counters.prompt_cache_hit_tokens ??
          counters.cached_tokens);
      const cacheWrite = anthropic
        ? counters.cache_creation_input_tokens
        : object(counters.prompt_tokens_details)?.cache_write_tokens;
      return {
        ...(sum !== undefined ? { promptTokens: sum } : {}),
        ...(output !== undefined ? { completionTokens: numeric(output) } : {}),
        ...(counters.total_tokens !== undefined
          ? { totalTokens: numeric(counters.total_tokens) }
          : sum !== undefined && output !== undefined
            ? { totalTokens: sum + numeric(output) }
            : {}),
        ...(reasoning !== undefined ? { thinkingTokens: numeric(reasoning) } : {}),
        ...(cacheRead !== undefined ? { cacheReadTokens: numeric(cacheRead) } : {}),
        ...(cacheWrite !== undefined ? { cacheWriteTokens: numeric(cacheWrite) } : {}),
      };
    },
  };
}

export function finiteUsage(usage: GenerationUsage | undefined): GenerationUsage | undefined {
  if (usage === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(usage).filter(([, count]) => Number.isFinite(count) && count >= 0),
  );
}

export function markUsage(message: AssistantMessage, usage: GenerationUsage | undefined): void {
  const known =
    usage?.promptTokens !== undefined &&
    usage.completionTokens !== undefined &&
    Object.values(usage).every((value) => Number.isFinite(value) && value >= 0);
  if (!known)
    message.diagnostics = [
      ...(message.diagnostics ?? []),
      {
        type: 'closure.usage-unknown',
        timestamp: Date.now(),
        details: {
          reason: usage === undefined ? 'usage-absent' : 'usage-incomplete',
          provider: message.provider,
          model: message.model,
        },
      },
    ];
}

export function projectResponse(
  message: AssistantMessage,
  usage: GenerationUsage | undefined,
): TextGenerationResponse {
  const thinking = message.content.filter((block) => block.type === 'thinking');
  const tools = message.content.filter((block) => block.type === 'toolCall');
  return {
    model: message.responseModel ?? message.model,
    text: message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join(''),
    ...(thinking.length
      ? {
          reasoning: thinking.map((block) => block.thinking).join(''),
          reasoningSignature: thinking.at(-1)?.thinkingSignature,
        }
      : {}),
    finishReason:
      message.stopReason === 'toolUse'
        ? 'tool_use'
        : message.stopReason === 'length'
          ? 'length'
          : 'stop',
    ...(usage !== undefined ? { usage } : {}),
    ...(tools.length
      ? {
          toolCalls: tools.map((call) => ({
            id: call.id,
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          })),
        }
      : {}),
  };
}
