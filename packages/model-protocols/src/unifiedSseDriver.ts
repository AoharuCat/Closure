import {
  applyAnthropicStablePrefixesToWireBody,
  type GenerationUsage,
  type ResolvedModel,
  type StablePrefixBlockInput,
} from '@closure/shared-contracts';
import { mergeHeadersCaseInsensitive } from './headers';
import { normalizeBaseUrl } from './http';
import { stripReasoningBlocksWithDetails } from './reasoningStripper';
import {
  classifyStreamOutcome,
  createStreamAnomalyError,
  parseEmbeddedStreamErrorPayload,
  type EmbeddedStreamError,
} from './streamErrorClassifier';
import { assertSseResponseOk, createSseIdleWatchdog } from './sseIdleWatchdog';
import { applyGoogleThinkingControls, applyThinkingControls } from './textControls';
import type {
  TurnEvent,
  UnifiedMessage,
  UnifiedProtocol,
  UnifiedToolCall,
  UnifiedToolDefinition,
  UnifiedTurnRequest,
} from './unifiedTransport';

let fallbackStreamCallSeq = 0;
const MAX_NON_DATA_FALLBACK_BYTES = 16 * 1024;

function parseRawNonSseErrorPayload(raw: string): EmbeddedStreamError | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = parseEmbeddedStreamErrorPayload(trimmed);
  if (direct) return direct;
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const embedded = parseEmbeddedStreamErrorPayload(item);
      if (embedded) return embedded;
    }
    return null;
  }
  if (parsed !== null && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if ('choices' in obj || 'candidates' in obj || 'content' in obj) return null;
    const rawStatus = obj.status ?? obj.status_code ?? obj.http_status ?? obj.code;
    const hasHttpErrorStatus =
      (typeof rawStatus === 'number' &&
        Number.isInteger(rawStatus) &&
        rawStatus >= 400 &&
        rawStatus <= 599) ||
      (typeof rawStatus === 'string' && /^(?:4\d\d|5\d\d)$/.test(rawStatus.trim()));
    if (!hasHttpErrorStatus) return null;
    const msg =
      (typeof obj.message === 'string' && obj.message.trim()) ||
      (typeof obj.msg === 'string' && obj.msg.trim()) ||
      (typeof obj.detail === 'string' && obj.detail.trim()) ||
      undefined;
    return parseEmbeddedStreamErrorPayload({
      error: {
        ...obj,
        ...(msg ? { message: msg } : {}),
      },
    });
  }
  return null;
}

function createUniqueGoogleStreamCallPrefix(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (typeof randomUuid === 'string' && randomUuid.length > 0) {
    return randomUuid.replace(/-/g, '').slice(0, 12);
  }
  fallbackStreamCallSeq = (fallbackStreamCallSeq + 1) % 0x100000;
  return `${Date.now().toString(36)}_${fallbackStreamCallSeq.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { _raw: raw };
  }
}

function serializeGoogleToolResponse(content: UnifiedMessage['content']): Record<string, unknown> {
  if (typeof content !== 'string') {
    return { result: content };
  }
  const trimmed = content.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall back to string wrapper
    }
  }
  return { output: content };
}

function serializeOpenAiMessages(messages: readonly UnifiedMessage[]): unknown[] {
  return messages.map((m) => {
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId ?? '',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      };
    }
    if (m.role === 'assistant') {
      return {
        role: 'assistant',
        content: typeof m.content === 'string' ? m.content : '',
        ...(m.reasoning ? { reasoning_content: m.reasoning } : {}),
        ...(m.toolCalls && m.toolCalls.length > 0
          ? {
              tool_calls: m.toolCalls.map((tc) => ({
                id: tc.id,
                type: 'function',
                function: { name: tc.name, arguments: tc.arguments },
              })),
            }
          : {}),
      };
    }
    return { role: m.role, content: m.content };
  });
}

function toAnthropicUserBlocks(content: UnifiedMessage['content']): unknown[] {
  if (Array.isArray(content)) return [...content];
  return content.length > 0 ? [{ type: 'text', text: content }] : [];
}

function appendAnthropicUserMessage(
  wireMessages: Array<{ role: string; content: unknown }>,
  input:
    | { readonly kind: 'blocks'; readonly blocks: readonly unknown[] }
    | { readonly kind: 'raw'; readonly content: UnifiedMessage['content'] },
): void {
  const prev = wireMessages[wireMessages.length - 1];
  if (prev && prev.role === 'user') {
    const merged = Array.isArray(prev.content)
      ? prev.content
      : toAnthropicUserBlocks(prev.content as UnifiedMessage['content']);
    const nextBlocks =
      input.kind === 'blocks' ? input.blocks : toAnthropicUserBlocks(input.content);
    merged.push(...nextBlocks);
    prev.content = merged;
    return;
  }
  if (input.kind === 'blocks') {
    wireMessages.push({ role: 'user', content: [...input.blocks] });
  } else {
    wireMessages.push({ role: 'user', content: input.content });
  }
}

function serializeAnthropicPayload(
  model: ResolvedModel,
  messages: readonly UnifiedMessage[],
  tools: readonly UnifiedToolDefinition[],
  req: UnifiedTurnRequest,
): Record<string, unknown> {
  const systemParts: string[] = [];
  const wireMessages: Array<{ role: string; content: unknown }> = [];
  for (const m of messages) {
    if (m.role === 'system' || m.role === 'developer') {
      if (typeof m.content === 'string' && m.content.length > 0) systemParts.push(m.content);
      continue;
    }
    if (m.role === 'tool') {
      appendAnthropicUserMessage(wireMessages, {
        kind: 'blocks',
        blocks: [
          {
            type: 'tool_result',
            tool_use_id: m.toolCallId ?? '',
            content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
          },
        ],
      });
      continue;
    }
    if (m.role === 'user') {
      appendAnthropicUserMessage(wireMessages, { kind: 'raw', content: m.content });
      continue;
    }
    if (
      m.role === 'assistant' &&
      ((m.toolCalls && m.toolCalls.length > 0) || (m.reasoning && m.reasoningSignature))
    ) {
      const blocks: unknown[] = [];
      if (m.reasoning && m.reasoningSignature) {
        blocks.push({ type: 'thinking', thinking: m.reasoning, signature: m.reasoningSignature });
      }
      if (typeof m.content === 'string' && m.content.length > 0) {
        blocks.push({ type: 'text', text: m.content });
      } else if (Array.isArray(m.content)) {
        blocks.push(...m.content);
      }
      for (const tc of m.toolCalls ?? []) {
        blocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: parseJsonObjectSafe(tc.arguments),
        });
      }
      wireMessages.push({ role: 'assistant', content: blocks });
      continue;
    }
    wireMessages.push({ role: m.role, content: m.content });
  }
  const body: Record<string, unknown> = {
    model: model.modelId,
    max_tokens: req.maxTokens ?? model.limits?.maxOutputTokens ?? 8192,
    stream: true,
    messages: wireMessages,
    ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(tools.length > 0
      ? {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description ?? '',
            input_schema: t.parameters,
          })),
        }
      : {}),
  };
  applyThinkingControls(body, req.thinking, model.thinkingKind, 'anthropic-compatible', {
    limits: model.limits,
  });
  const stablePrefixes = (
    req as UnifiedTurnRequest & { readonly stablePrefixes?: readonly StablePrefixBlockInput[] }
  ).stablePrefixes;
  if (req.cacheControl === true && stablePrefixes && stablePrefixes.length > 0) {
    applyAnthropicStablePrefixesToWireBody(body, {
      stablePrefixes,
      cacheControl: true,
    });
  }
  return body;
}

/**
 * Pure protocol serializer exported for cross-protocol testing (Anthropic vs OpenAI vs Google).
 * Ensures `stablePrefixes` / `cache_control` ONLY ever affect `anthropic-compatible` payloads.
 */
export function serializeUnifiedProviderPayloadForProtocol(
  protocol: UnifiedProtocol,
  model: ResolvedModel,
  messages: readonly UnifiedMessage[],
  tools: readonly UnifiedToolDefinition[],
  req: UnifiedTurnRequest & { readonly stablePrefixes?: readonly StablePrefixBlockInput[] },
): Record<string, unknown> {
  if (protocol === 'anthropic-compatible') {
    return serializeAnthropicPayload(model, messages, tools, req);
  }
  if (protocol === 'google-generative-ai' || protocol === 'google-vertex') {
    return serializeGooglePayload(model, messages, tools, req);
  }
  return {
    model: model.modelId,
    stream: true,
    messages: serializeOpenAiMessages(messages),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
    ...(tools.length > 0
      ? {
          tools: tools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description ?? '', parameters: t.parameters },
          })),
        }
      : {}),
  };
}

function appendGoogleUserParts(
  contents: Array<{ role: string; parts: unknown[] }>,
  parts: readonly unknown[],
): void {
  const prev = contents[contents.length - 1];
  if (prev && prev.role === 'user') {
    prev.parts.push(...parts);
    return;
  }
  contents.push({ role: 'user', parts: [...parts] });
}

function serializeGooglePayload(
  model: ResolvedModel,
  messages: readonly UnifiedMessage[],
  tools: readonly UnifiedToolDefinition[],
  req: UnifiedTurnRequest,
): Record<string, unknown> {
  const systemParts: string[] = [];
  const contents: Array<{ role: string; parts: unknown[] }> = [];
  const toolNameById = new Map<string, string>();
  for (const m of messages) {
    if (m.role === 'assistant' && m.toolCalls) {
      for (const tc of m.toolCalls) {
        if (tc.id && tc.name) toolNameById.set(tc.id, tc.name);
      }
    }
  }

  for (const m of messages) {
    if (m.role === 'system' || m.role === 'developer') {
      if (typeof m.content === 'string' && m.content.length > 0) systemParts.push(m.content);
      continue;
    }
    if (m.role === 'tool') {
      const fnName =
        m.toolName ||
        (m.toolCallId ? toolNameById.get(m.toolCallId) : undefined) ||
        m.toolCallId ||
        'tool';
      appendGoogleUserParts(contents, [
        {
          functionResponse: {
            name: fnName,
            ...(m.toolCallId ? { id: m.toolCallId } : {}),
            response: serializeGoogleToolResponse(m.content),
          },
        },
      ]);
      continue;
    }
    if (m.role === 'assistant') {
      const parts: unknown[] = [];
      const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
      if (text.length > 0) parts.push({ text });
      for (const tc of m.toolCalls ?? []) {
        parts.push({
          functionCall: {
            ...(tc.id ? { id: tc.id } : {}),
            name: tc.name,
            args: parseJsonObjectSafe(tc.arguments),
          },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        });
      }
      contents.push({ role: 'model', parts: parts.length > 0 ? parts : [{ text: '' }] });
      continue;
    }
    const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    appendGoogleUserParts(contents, [{ text }]);
  }

  const generationConfig: Record<string, unknown> = {};
  if (req.temperature !== undefined) generationConfig.temperature = req.temperature;
  if (req.maxTokens !== undefined) generationConfig.maxOutputTokens = req.maxTokens;
  applyGoogleThinkingControls(generationConfig, req.thinking, model, req.maxTokens);
  return {
    contents,
    ...(systemParts.length > 0
      ? { systemInstruction: { parts: [{ text: systemParts.join('\n\n') }] } }
      : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
    ...(tools.length > 0
      ? {
          tools: [
            {
              functionDeclarations: tools.map((t) => ({
                name: t.name,
                description: t.description ?? '',
                parameters: t.parameters,
              })),
            },
          ],
        }
      : {}),
  };
}

/**
 * Clean-room built-in SSE stream execution across all 4 protocols when no external
 * `@earendil-works/pi-ai` driver is registered (honors LIFO Keep-Alive + HTTP 200 masked
 * error unwrapping + 3-state anomaly classification + full Anthropic/Google tool & usage codecs).
 */
export async function* streamBuiltInHttpSse(input: {
  readonly protocol: UnifiedProtocol;
  readonly request: UnifiedTurnRequest;
  readonly messages: readonly UnifiedMessage[];
  readonly tools: readonly UnifiedToolDefinition[];
  readonly fetchFn: typeof globalThis.fetch;
  readonly attempt: number;
  readonly downgradedDeveloperRole: boolean;
  readonly firstByteTimeoutMs?: number;
  readonly chunkIdleTimeoutMs?: number;
}): AsyncIterable<TurnEvent> {
  const { protocol, request, messages, tools, fetchFn, attempt, downgradedDeveloperRole } = input;
  const { model, signal } = request;
  const baseUrl = normalizeBaseUrl(model.baseUrl);
  let url: string;
  let body: Record<string, unknown>;
  const defaultHeaders: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
  };

  if (protocol === 'openai-compatible') {
    url = `${baseUrl}/chat/completions`;
    defaultHeaders.authorization = `Bearer ${model.apiKey}`;
    body = {
      model: model.modelId,
      stream: true,
      messages: serializeOpenAiMessages(messages),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
      ...(tools.length > 0
        ? {
            tools: tools.map((t) => ({
              type: 'function',
              function: {
                name: t.name,
                description: t.description ?? '',
                parameters: t.parameters,
              },
            })),
          }
        : {}),
    };
    applyThinkingControls(body, request.thinking, model.thinkingKind, 'openai-compatible', {
      limits: model.limits,
    });
  } else if (protocol === 'anthropic-compatible') {
    url = `${baseUrl.replace(/\/v1$/, '')}/v1/messages`;
    defaultHeaders['x-api-key'] = model.apiKey;
    defaultHeaders['anthropic-version'] = '2023-06-01';
    body = serializeAnthropicPayload(model, messages, tools, request);
  } else {
    const cleanBase = model.baseUrl.replace(/\/+$/, '');
    url = `${cleanBase}/models/${encodeURIComponent(model.modelId)}:streamGenerateContent?alt=sse`;
    if (protocol === 'google-vertex') {
      defaultHeaders.authorization = `Bearer ${model.apiKey}`;
    } else {
      defaultHeaders['x-goog-api-key'] = model.apiKey;
    }
    body = serializeGooglePayload(model, messages, tools, request);
  }

  const headers = mergeHeadersCaseInsensitive(defaultHeaders, model.customHeaders);

  yield { type: 'start', model: model.modelId, protocol, attempt };

  const queue: TurnEvent[] = [];
  let text = '';
  let reasoning = '';
  let reasoningSignature = '';
  let finishReason: string | null = null;
  let chunkCount = 0;
  let embeddedError: EmbeddedStreamError | null = null;
  let usage: GenerationUsage | undefined;
  let anthropicInputTokens = 0;
  let anthropicCacheReadTokens: number | undefined;
  let anthropicOutputTokens = 0;
  let googleToolCounter = 0;
  const googleStreamUid = createUniqueGoogleStreamCallPrefix();
  const toolBuilders = new Map<
    number,
    { id: string; name: string; arguments: string; thoughtSignature?: string }
  >();

  const watchdog = createSseIdleWatchdog({
    signal,
    firstByteTimeoutMs: input.firstByteTimeoutMs,
    chunkIdleTimeoutMs: input.chunkIdleTimeoutMs,
  });
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    const response = await watchdog.fetch(fetchFn, url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    await assertSseResponseOk(response);
    if (!response.body) {
      throw createStreamAnomalyError(
        classifyStreamOutcome({ finishReason: null, chunkCount: 0, visibleTextLength: 0 })!,
      );
    }
    reader = response.body.getReader();
  } catch (err) {
    watchdog.dispose();
    throw err;
  }
  const decoder = new TextDecoder();
  const nonDataEncoder = new TextEncoder();
  let sseBuffer = '';
  let dataLines: string[] = [];
  let currentEventName = '';
  let streamStopped = false;
  const nonDataLines: string[] = [];
  let nonDataBytes = 0;

  const appendNonDataLine = (rawLine: string): void => {
    if (!rawLine || nonDataBytes >= MAX_NON_DATA_FALLBACK_BYTES) return;
    const sepBytes = nonDataLines.length > 0 ? 1 : 0;
    const lineBytes = nonDataEncoder.encode(rawLine).byteLength + sepBytes;
    if (nonDataBytes + lineBytes <= MAX_NON_DATA_FALLBACK_BYTES) {
      nonDataLines.push(rawLine);
      nonDataBytes += lineBytes;
    } else {
      const remaining = MAX_NON_DATA_FALLBACK_BYTES - nonDataBytes - sepBytes;
      if (remaining > 0) nonDataLines.push(rawLine.slice(0, remaining));
      nonDataBytes = MAX_NON_DATA_FALLBACK_BYTES;
    }
  };

  const processFrame = (rawData: string, eventName = ''): boolean => {
    const trimmed = rawData.trim();
    if (trimmed === '[DONE]') return true;
    if (!trimmed) return protocol === 'anthropic-compatible' && eventName === 'message_stop';
    const embedded = parseEmbeddedStreamErrorPayload(trimmed);
    if (embedded) {
      embeddedError = embedded;
      return true;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return protocol === 'anthropic-compatible' && eventName === 'message_stop';
    }

    if (protocol === 'openai-compatible') {
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const first = choices[0] as Record<string, unknown> | undefined;
      const delta = first?.delta as Record<string, unknown> | undefined;
      if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
        reasoning += delta.reasoning_content;
        chunkCount += 1;
        queue.push({ type: 'reasoning-delta', delta: delta.reasoning_content });
      }
      if (typeof delta?.content === 'string' && delta.content.length > 0) {
        text += delta.content;
        chunkCount += 1;
        queue.push({ type: 'text-delta', delta: delta.content });
      }
      if (Array.isArray(delta?.tool_calls)) {
        for (const rawTc of delta.tool_calls as Array<Record<string, unknown>>) {
          const idx = typeof rawTc.index === 'number' ? rawTc.index : 0;
          const fnObj = rawTc.function as Record<string, unknown> | undefined;
          const existing = toolBuilders.get(idx) ?? {
            id: typeof rawTc.id === 'string' ? rawTc.id : `call_${idx}`,
            name: typeof fnObj?.name === 'string' ? fnObj.name : '',
            arguments: '',
          };
          if (typeof rawTc.id === 'string' && rawTc.id) existing.id = rawTc.id;
          if (typeof fnObj?.name === 'string' && fnObj.name) existing.name = fnObj.name;
          if (typeof fnObj?.arguments === 'string' && fnObj.arguments.length > 0) {
            existing.arguments += fnObj.arguments;
            chunkCount += 1;
            queue.push({
              type: 'tool-call-delta',
              id: existing.id,
              name: existing.name || undefined,
              argumentsDelta: fnObj.arguments,
            });
          }
          toolBuilders.set(idx, existing);
        }
      }
      if (typeof first?.finish_reason === 'string' && first.finish_reason.length > 0) {
        finishReason = first.finish_reason;
      }
      const rawUsage = parsed.usage as Record<string, unknown> | undefined;
      if (rawUsage && typeof rawUsage.prompt_tokens === 'number') {
        usage = {
          promptTokens: rawUsage.prompt_tokens,
          completionTokens:
            typeof rawUsage.completion_tokens === 'number' ? rawUsage.completion_tokens : undefined,
          totalTokens:
            typeof rawUsage.total_tokens === 'number' ? rawUsage.total_tokens : undefined,
        };
        queue.push({ type: 'usage', usage });
      }
    } else if (protocol === 'anthropic-compatible') {
      const eventType = parsed.type;
      if (eventType === 'message_start') {
        const messageObj = parsed.message as Record<string, unknown> | undefined;
        const startUsage = messageObj?.usage as Record<string, unknown> | undefined;
        if (startUsage) {
          const baseIn = typeof startUsage.input_tokens === 'number' ? startUsage.input_tokens : 0;
          const cacheRead =
            typeof startUsage.cache_read_input_tokens === 'number'
              ? startUsage.cache_read_input_tokens
              : 0;
          const cacheCreate =
            typeof startUsage.cache_creation_input_tokens === 'number'
              ? startUsage.cache_creation_input_tokens
              : 0;
          anthropicInputTokens = baseIn + cacheRead + cacheCreate;
          if (typeof startUsage.cache_read_input_tokens === 'number') {
            anthropicCacheReadTokens = startUsage.cache_read_input_tokens;
          }
          if (typeof startUsage.output_tokens === 'number') {
            anthropicOutputTokens = startUsage.output_tokens;
          }
        }
      } else if (eventType === 'content_block_start') {
        const idx = typeof parsed.index === 'number' ? parsed.index : toolBuilders.size;
        const block = parsed.content_block as Record<string, unknown> | undefined;
        if (block?.type === 'tool_use') {
          const id = typeof block.id === 'string' && block.id ? block.id : `toolu_${idx}`;
          const name = typeof block.name === 'string' ? block.name : '';
          const initialInput =
            block.input &&
            typeof block.input === 'object' &&
            Object.keys(block.input as Record<string, unknown>).length > 0
              ? JSON.stringify(block.input)
              : '';
          toolBuilders.set(idx, { id, name, arguments: initialInput });
        }
      } else if (eventType === 'content_block_delta') {
        const idx = typeof parsed.index === 'number' ? parsed.index : 0;
        const delta = parsed.delta as Record<string, unknown> | undefined;
        if (
          delta?.type === 'text_delta' &&
          typeof delta.text === 'string' &&
          delta.text.length > 0
        ) {
          text += delta.text;
          chunkCount += 1;
          queue.push({ type: 'text-delta', delta: delta.text });
        } else if (
          delta?.type === 'thinking_delta' &&
          typeof delta.thinking === 'string' &&
          delta.thinking.length > 0
        ) {
          reasoning += delta.thinking;
          chunkCount += 1;
          queue.push({ type: 'reasoning-delta', delta: delta.thinking });
        } else if (delta?.type === 'signature_delta' && typeof delta.signature === 'string') {
          reasoningSignature += delta.signature;
        } else if (
          delta?.type === 'input_json_delta' &&
          typeof delta.partial_json === 'string' &&
          delta.partial_json.length > 0
        ) {
          const existing = toolBuilders.get(idx) ?? { id: `toolu_${idx}`, name: '', arguments: '' };
          existing.arguments += delta.partial_json;
          toolBuilders.set(idx, existing);
          chunkCount += 1;
          queue.push({
            type: 'tool-call-delta',
            id: existing.id,
            name: existing.name || undefined,
            argumentsDelta: delta.partial_json,
          });
        }
      } else if (eventType === 'message_delta') {
        const delta = parsed.delta as Record<string, unknown> | undefined;
        if (typeof delta?.stop_reason === 'string' && delta.stop_reason.length > 0) {
          finishReason = delta.stop_reason === 'max_tokens' ? 'length' : delta.stop_reason;
        }
        const deltaUsage = parsed.usage as Record<string, unknown> | undefined;
        if (deltaUsage && typeof deltaUsage.output_tokens === 'number') {
          anthropicOutputTokens = deltaUsage.output_tokens;
        }
        if (anthropicInputTokens > 0 || anthropicOutputTokens > 0) {
          usage = {
            promptTokens: anthropicInputTokens,
            completionTokens: anthropicOutputTokens,
            totalTokens: anthropicInputTokens + anthropicOutputTokens,
            ...(anthropicCacheReadTokens !== undefined
              ? { cacheReadTokens: anthropicCacheReadTokens }
              : {}),
          };
          queue.push({ type: 'usage', usage });
        }
      } else if (eventType === 'message_stop' || eventName === 'message_stop') {
        return true;
      }
    } else {
      const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
      const first = candidates[0] as Record<string, unknown> | undefined;
      const content = first?.content as Record<string, unknown> | undefined;
      const parts = Array.isArray(content?.parts) ? content.parts : [];
      for (const part of parts as Array<Record<string, unknown>>) {
        if (typeof part.text === 'string' && part.text.length > 0) {
          if (part.thought === true) {
            reasoning += part.text;
            chunkCount += 1;
            queue.push({ type: 'reasoning-delta', delta: part.text });
          } else {
            text += part.text;
            chunkCount += 1;
            queue.push({ type: 'text-delta', delta: part.text });
          }
        }
        const fnCall = part.functionCall as Record<string, unknown> | undefined;
        if (fnCall && typeof fnCall.name === 'string' && fnCall.name.length > 0) {
          const idx = googleToolCounter++;
          const explicitId = typeof fnCall.id === 'string' ? fnCall.id.trim() : '';
          const id = explicitId || `google_call_${googleStreamUid}_${idx}`;
          const argsStr = JSON.stringify(fnCall.args ?? {});
          const thoughtSig =
            typeof part.thoughtSignature === 'string' ? part.thoughtSignature : undefined;
          toolBuilders.set(idx, {
            id,
            name: fnCall.name,
            arguments: argsStr,
            ...(thoughtSig ? { thoughtSignature: thoughtSig } : {}),
          });
          chunkCount += 1;
          queue.push({ type: 'tool-call-delta', id, name: fnCall.name, argumentsDelta: argsStr });
        }
      }
      if (typeof first?.finishReason === 'string' && first.finishReason.length > 0) {
        finishReason =
          first.finishReason === 'MAX_TOKENS' ? 'length' : first.finishReason.toLowerCase();
      }
      const meta = parsed.usageMetadata as Record<string, unknown> | undefined;
      if (
        meta &&
        (typeof meta.promptTokenCount === 'number' || typeof meta.candidatesTokenCount === 'number')
      ) {
        const promptTokens =
          typeof meta.promptTokenCount === 'number' ? meta.promptTokenCount : undefined;
        const candidatesTokens =
          typeof meta.candidatesTokenCount === 'number' ? meta.candidatesTokenCount : undefined;
        const thoughtsTokens =
          typeof meta.thoughtsTokenCount === 'number' ? meta.thoughtsTokenCount : undefined;
        const completionTokens =
          candidatesTokens !== undefined
            ? candidatesTokens + (thoughtsTokens ?? 0)
            : thoughtsTokens;
        const totalTokens =
          typeof meta.totalTokenCount === 'number'
            ? meta.totalTokenCount
            : promptTokens !== undefined && completionTokens !== undefined
              ? promptTokens + completionTokens
              : undefined;
        usage = {
          ...(promptTokens !== undefined ? { promptTokens } : {}),
          ...(completionTokens !== undefined ? { completionTokens } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
          ...(thoughtsTokens !== undefined ? { thinkingTokens: thoughtsTokens } : {}),
          ...(typeof meta.cachedContentTokenCount === 'number'
            ? { cacheReadTokens: meta.cachedContentTokenCount }
            : {}),
        };
        queue.push({ type: 'usage', usage });
      }
    }
    return false;
  };

  const drainSseLines = (flushTrailingLine: boolean): boolean => {
    let nl = sseBuffer.indexOf('\n');
    while (nl !== -1) {
      const line = sseBuffer.slice(0, nl).replace(/\r$/, '');
      sseBuffer = sseBuffer.slice(nl + 1);
      if (line === '') {
        if (dataLines.length > 0) {
          const stop = processFrame(dataLines.join('\n'), currentEventName);
          dataLines = [];
          currentEventName = '';
          if (stop) return true;
        } else if (protocol === 'anthropic-compatible' && currentEventName === 'message_stop') {
          currentEventName = '';
          return true;
        } else {
          currentEventName = '';
        }
      } else if (line.startsWith('data:')) {
        const payload = line.slice(5).replace(/^ /, '');
        if (dataLines.length === 0 && payload.trim() === '[DONE]') {
          currentEventName = '';
          return true;
        }
        dataLines.push(payload);
      } else if (line.startsWith('event:')) {
        currentEventName = line.slice(6).trim();
      } else {
        appendNonDataLine(line);
      }
      nl = sseBuffer.indexOf('\n');
    }
    if (flushTrailingLine && sseBuffer.length > 0) {
      const trailing = sseBuffer.replace(/\r$/, '');
      sseBuffer = '';
      if (trailing.startsWith('data:')) {
        const payload = trailing.slice(5).replace(/^ /, '');
        if (dataLines.length === 0 && payload.trim() === '[DONE]') return true;
        dataLines.push(payload);
      } else if (trailing.startsWith('event:')) {
        currentEventName = trailing.slice(6).trim();
      } else {
        appendNonDataLine(trailing);
      }
    }
    return false;
  };

  try {
    for (;;) {
      const { done, value } = await watchdog.readChunk(reader);
      if (done) break;
      sseBuffer += decoder.decode(value, { stream: true });
      const stopped = drainSseLines(false);
      while (queue.length > 0) yield queue.shift()!;
      if (stopped || embeddedError) {
        streamStopped = true;
        break;
      }
    }
    if (!embeddedError && !streamStopped) {
      sseBuffer += decoder.decode();
      const stoppedOnFlush = drainSseLines(true);
      while (queue.length > 0) yield queue.shift()!;
      if (!embeddedError && !stoppedOnFlush && dataLines.length > 0) {
        processFrame(dataLines.join('\n'), currentEventName);
        dataLines = [];
        currentEventName = '';
        while (queue.length > 0) yield queue.shift()!;
      }
    }
  } finally {
    watchdog.dispose();
    await reader.cancel().catch(() => {});
  }

  if (!embeddedError && chunkCount === 0 && finishReason === null && nonDataLines.length > 0) {
    embeddedError = parseRawNonSseErrorPayload(nonDataLines.join('\n'));
  }

  const toolCalls: UnifiedToolCall[] = [...toolBuilders.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => ({
      id: tc.id,
      name: tc.name,
      arguments: tc.arguments || '{}',
      ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
    }));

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

  // Classify stream outcome before flushing pending tool calls so premature EOF or masked errors never leak truncated tools.
  const anomaly = classifyStreamOutcome({
    finishReason,
    chunkCount,
    visibleTextLength: finalText.length,
    reasoningLength: finalReasoning.length,
    toolCallCount: toolCalls.length,
    embeddedError,
  });
  if (anomaly) {
    throw createStreamAnomalyError(anomaly, {
      accumulatedText: finalText,
      accumulatedReasoning: finalReasoning || undefined,
      embeddedError: embeddedError ?? undefined,
    });
  }

  for (const tc of toolCalls) {
    yield { type: 'tool-call', toolCall: tc };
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
