import { describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import { streamBuiltInHttpSse } from '../src/unifiedSseDriver';
import type { TurnEvent, UnifiedTurnRequest } from '../src/unifiedTransport';

function makeModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'k-r30',
    modelId: 'test-model',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.invalid/v1',
    apiKey: 'sk-synthetic',
    capability: 'text',
    ...overrides,
  };
}

function makeRequest(model: ResolvedModel): UnifiedTurnRequest {
  return {
    model,
    messages: [{ role: 'user', content: 'ping' }],
  };
}

/**
 * Builds a keep-alive SSE Response whose ReadableStream emits `chunks` and then
 * deliberately NEVER closes — simulating a reverse proxy that holds the HTTP
 * keep-alive socket open after the terminal SSE sentinel.
 */
function makeNeverClosingSseResponse(chunks: readonly string[]): {
  response: Response;
  cancelSpy: ReturnType<typeof vi.fn>;
  pullCalls: () => number;
} {
  let index = 0;
  let pulls = 0;
  const cancelSpy = vi.fn(async () => {});
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index]!));
        index += 1;
        return;
      }
      // Deliberately never resolve/close: if the driver keeps calling reader.read(), it will hang.
      return new Promise<void>(() => {});
    },
    cancel: cancelSpy,
  });

  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    cancelSpy,
    pullCalls: () => pulls,
  };
}

async function collectWithTimeout<T>(iter: AsyncIterable<T>, timeoutMs = 1500): Promise<T[]> {
  const events: T[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      (async () => {
        for await (const ev of iter) {
          events.push(ev);
        }
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`SSE stream hung for > ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return events;
}

describe('Round 30 · Micro P2-1 streamBuiltInHttpSse early termination on [DONE] and message_stop', () => {
  it('stops reading immediately on OpenAI data: [DONE] and cancels a keep-alive stream', async () => {
    const { response, cancelSpy } = makeNeverClosingSseResponse([
      'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" world"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    ]);
    const fetchFn = vi.fn(async () => response) as unknown as typeof globalThis.fetch;
    const model = makeModel({ protocol: 'openai-compatible' });

    const events = await collectWithTimeout(
      streamBuiltInHttpSse({
        protocol: 'openai-compatible',
        request: makeRequest(model),
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        fetchFn,
        attempt: 1,
        downgradedDeveloperRole: false,
      }),
    );

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    const doneEvent = events.find(
      (e): e is Extract<TurnEvent, { type: 'done' }> => e.type === 'done',
    );
    expect(doneEvent).toMatchObject({
      type: 'done',
      text: 'Hello world',
      finishReason: 'stop',
    });
  });

  it('stops reading on OpenAI data: [DONE] even when proxy omits the trailing blank line and ignores trailing payload', async () => {
    const { response, cancelSpy } = makeNeverClosingSseResponse([
      'data: {"choices":[{"delta":{"content":"Done fast"},"finish_reason":"stop"}]}\n\ndata: [DONE]\ndata: {"choices":[{"delta":{"content":"SHOULD_NOT_APPEAR"}}]}\n\n',
    ]);
    const fetchFn = vi.fn(async () => response) as unknown as typeof globalThis.fetch;
    const model = makeModel({ protocol: 'openai-compatible' });

    const events = await collectWithTimeout(
      streamBuiltInHttpSse({
        protocol: 'openai-compatible',
        request: makeRequest(model),
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        fetchFn,
        attempt: 1,
        downgradedDeveloperRole: false,
      }),
    );

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    const doneEvent = events.find(
      (e): e is Extract<TurnEvent, { type: 'done' }> => e.type === 'done',
    );
    expect(doneEvent?.text).toBe('Done fast');
  });

  it('stops reading immediately on Anthropic message_stop JSON frame and cancels a keep-alive stream', async () => {
    const { response, cancelSpy } = makeNeverClosingSseResponse([
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"output_tokens":0}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Anthropic reply"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n' +
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]);
    const fetchFn = vi.fn(async () => response) as unknown as typeof globalThis.fetch;
    const model = makeModel({ protocol: 'anthropic-compatible' });

    const events = await collectWithTimeout(
      streamBuiltInHttpSse({
        protocol: 'anthropic-compatible',
        request: makeRequest(model),
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        fetchFn,
        attempt: 1,
        downgradedDeveloperRole: false,
      }),
    );

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    const doneEvent = events.find(
      (e): e is Extract<TurnEvent, { type: 'done' }> => e.type === 'done',
    );
    expect(doneEvent).toMatchObject({
      type: 'done',
      text: 'Anthropic reply',
      finishReason: 'end_turn',
      usage: {
        promptTokens: 12,
        completionTokens: 7,
        totalTokens: 19,
      },
    });
  });

  it('stops reading on Anthropic event: message_stop even when data payload is {}', async () => {
    const { response, cancelSpy } = makeNeverClosingSseResponse([
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Proxy stop"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n' +
        'event: message_stop\ndata: {}\n\n',
    ]);
    const fetchFn = vi.fn(async () => response) as unknown as typeof globalThis.fetch;
    const model = makeModel({ protocol: 'anthropic-compatible' });

    const events = await collectWithTimeout(
      streamBuiltInHttpSse({
        protocol: 'anthropic-compatible',
        request: makeRequest(model),
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        fetchFn,
        attempt: 1,
        downgradedDeveloperRole: false,
      }),
    );

    expect(cancelSpy).toHaveBeenCalledTimes(1);
    const doneEvent = events.find(
      (e): e is Extract<TurnEvent, { type: 'done' }> => e.type === 'done',
    );
    expect(doneEvent).toMatchObject({
      type: 'done',
      text: 'Proxy stop',
      finishReason: 'end_turn',
    });
  });
});
