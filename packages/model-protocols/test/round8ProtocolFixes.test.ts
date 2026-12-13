import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import {
  UNIFIED_KEEP_ALIVE_POOL_CONFIG,
  UnifiedModelTransport,
  getInsecureDispatcher,
  getUnifiedKeepAliveDispatcher,
  requestNovelAiImageBytes,
  requestNovelAiVibeBytes,
} from '../src';
import { postJson, postSse } from '../src/http';
import { MAX_CUSTOM_KEEP_ALIVE_DISPATCHERS } from '../src/unifiedTransport';

const ORIGINAL_FETCH = globalThis.fetch;

function makeModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'k-r8',
    modelId: 'test-model',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.invalid/v1',
    apiKey: 'sk-default',
    capability: 'text',
    ...overrides,
  };
}

function makeSseResponse(frames: readonly string[]): Response {
  const payload = frames.join('');
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(payload));
      ctrl.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('Round 8 — Micro P1-5 (case-insensitive header merging across SSE, NovelAI, and http helpers)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
  });

  it('unifiedSseDriver merges Title-Case customHeaders without duplicate keys or comma concatenation across all 4 protocols', async () => {
    const capturedHeaders: Array<Record<string, string>> = [];
    const mockFetch: typeof globalThis.fetch = vi.fn(async (input, init) => {
      capturedHeaders.push({ ...(init?.headers as Record<string, string>) });
      const url = String(input);
      if (url.includes('/v1/messages')) {
        return makeSseResponse([
          'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ant"}}\n\n',
          'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
        ]);
      }
      if (url.includes(':streamGenerateContent')) {
        return makeSseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"goog"}]},"finishReason":"STOP"}]}\n\n',
        ]);
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"oai"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    }) as unknown as typeof globalThis.fetch;

    const transport = new UnifiedModelTransport({ fetch: mockFetch });

    // 1. OpenAI-compatible with Title-Case Authorization, Content-Type, Accept
    await transport.collectTurn({
      model: makeModel({
        protocol: 'openai-compatible',
        customHeaders: {
          Authorization: 'Bearer custom-oai',
          'Content-Type': 'application/json; charset=utf-8',
          Accept: 'text/event-stream; charset=utf-8',
        },
      }),
      messages: [{ role: 'user', content: 'hi' }],
    });
    const oaiHeaders = capturedHeaders[0]!;
    expect(Object.keys(oaiHeaders).filter((k) => k.toLowerCase() === 'authorization')).toEqual([
      'Authorization',
    ]);
    expect(Object.keys(oaiHeaders).filter((k) => k.toLowerCase() === 'content-type')).toEqual([
      'Content-Type',
    ]);
    expect(Object.keys(oaiHeaders).filter((k) => k.toLowerCase() === 'accept')).toEqual(['Accept']);
    expect(new Headers(oaiHeaders).get('authorization')).toBe('Bearer custom-oai');

    // 2. Anthropic-compatible with Title-Case X-API-Key and Anthropic-Version
    await transport.collectTurn({
      model: makeModel({
        protocol: 'anthropic-compatible',
        baseUrl: 'https://api.anthropic.invalid',
        customHeaders: {
          'X-API-Key': 'sk-custom-ant',
          'Anthropic-Version': '2024-06-01',
        },
      }),
      messages: [{ role: 'user', content: 'hi' }],
    });
    const antHeaders = capturedHeaders[1]!;
    expect(Object.keys(antHeaders).filter((k) => k.toLowerCase() === 'x-api-key')).toEqual([
      'X-API-Key',
    ]);
    expect(Object.keys(antHeaders).filter((k) => k.toLowerCase() === 'anthropic-version')).toEqual([
      'Anthropic-Version',
    ]);
    expect(new Headers(antHeaders).get('x-api-key')).toBe('sk-custom-ant');
    expect(new Headers(antHeaders).get('anthropic-version')).toBe('2024-06-01');

    // 3. Anthropic-compatible without Anthropic-Version still injects default 2023-06-01
    await transport.collectTurn({
      model: makeModel({
        protocol: 'anthropic-compatible',
        baseUrl: 'https://api.anthropic.invalid',
        customHeaders: { 'X-Trace-Id': 't-1' },
      }),
      messages: [{ role: 'user', content: 'hi' }],
    });
    const antDefaultHeaders = capturedHeaders[2]!;
    expect(antDefaultHeaders['anthropic-version']).toBe('2023-06-01');
    expect(antDefaultHeaders['x-api-key']).toBe('sk-default');

    // 4. Google Vertex with Title-Case Authorization
    await transport.collectTurn({
      model: makeModel({
        protocol: 'google-vertex',
        baseUrl:
          'https://us-central1-aiplatform.invalid/v1/projects/p/locations/us-central1/publishers/google',
        customHeaders: { Authorization: 'Bearer custom-vertex' },
      }),
      messages: [{ role: 'user', content: 'hi' }],
    });
    const vertexHeaders = capturedHeaders[3]!;
    expect(Object.keys(vertexHeaders).filter((k) => k.toLowerCase() === 'authorization')).toEqual([
      'Authorization',
    ]);
    expect(new Headers(vertexHeaders).get('authorization')).toBe('Bearer custom-vertex');

    // 5. Google Generative AI with Title-Case X-Goog-Api-Key
    await transport.collectTurn({
      model: makeModel({
        protocol: 'google-generative-ai',
        baseUrl: 'https://generativelanguage.invalid/v1beta',
        customHeaders: { 'X-Goog-Api-Key': 'custom-goog-key' },
      }),
      messages: [{ role: 'user', content: 'hi' }],
    });
    const googHeaders = capturedHeaders[4]!;
    expect(Object.keys(googHeaders).filter((k) => k.toLowerCase() === 'x-goog-api-key')).toEqual([
      'X-Goog-Api-Key',
    ]);
    expect(new Headers(googHeaders).get('x-goog-api-key')).toBe('custom-goog-key');
  });

  it('novelAiImage merges Title-Case Authorization without comma concatenation for generate-image and encode-vibe', async () => {
    const captured: Headers[] = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      captured.push(init?.headers as Headers);
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    }) as typeof fetch;

    const naiModel = makeModel({
      capability: 'image',
      baseUrl: 'https://image.novelai.invalid',
      apiKey: 'nai-default-token',
      clientUserAgent: 'Closure/0.5',
      customHeaders: {
        Authorization: 'Bearer nai-override-token',
        'user-agent': 'Custom-NAI-UA',
      },
    });

    await requestNovelAiImageBytes(
      naiModel,
      { model: 'test-model', action: 'generate', input: 'sunrise', parameters: { n_samples: 1 } },
      { imageAttemptPolicy: 'single-dispatch' },
    );
    await requestNovelAiVibeBytes(
      naiModel,
      { model: 'test-model', image: 'AA==', information_extracted: 0.7 },
      { imageAttemptPolicy: 'single-dispatch' },
    );

    expect(captured).toHaveLength(2);
    expect(captured[0]!.get('authorization')).toBe('Bearer nai-override-token');
    expect(captured[0]!.get('user-agent')).toBe('Custom-NAI-UA');
    expect(captured[0]!.get('content-type')).toBe('application/json');
    expect(captured[0]!.get('accept')).toBe('application/zip');

    expect(captured[1]!.get('authorization')).toBe('Bearer nai-override-token');
    expect(captured[1]!.get('accept')).toBe('application/octet-stream');
  });

  it('http.ts postJson and postSse merge Content-Type and Accept case-insensitively without duplicates', async () => {
    const capturedHeaders: Array<Record<string, string>> = [];
    globalThis.fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedHeaders.push({ ...(init?.headers as Record<string, string>) });
      return makeSseResponse(['data: {"ok":true}\n\n']);
    }) as typeof fetch;

    await postJson({
      url: 'https://api.example.invalid/json',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: { a: 1 },
    });
    await postSse({
      url: 'https://api.example.invalid/sse',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        Accept: 'text/event-stream; q=0.9',
      },
      body: { a: 1 },
      onEvent: () => 'stop',
    });

    const jsonHeaders = capturedHeaders[0]!;
    expect(Object.keys(jsonHeaders).filter((k) => k.toLowerCase() === 'content-type')).toEqual([
      'Content-Type',
    ]);
    expect(new Headers(jsonHeaders).get('content-type')).toBe('application/json; charset=utf-8');

    const sseHeaders = capturedHeaders[1]!;
    expect(Object.keys(sseHeaders).filter((k) => k.toLowerCase() === 'content-type')).toEqual([
      'Content-Type',
    ]);
    expect(Object.keys(sseHeaders).filter((k) => k.toLowerCase() === 'accept')).toEqual(['Accept']);
    expect(new Headers(sseHeaders).get('accept')).toBe('text/event-stream; q=0.9');
  });
});

describe('Round 8 — Micro P2-2 (UndiciAgent pool reuse, LRU eviction, and insecure LIFO routing)', () => {
  it('reuses cached UndiciAgent across turns for custom freeSocketTimeoutMs and routes verifySsl:true through LIFO pool', async () => {
    const seenDispatchers: unknown[] = [];
    const mockFetch: typeof globalThis.fetch = vi.fn(async (_input, init) => {
      seenDispatchers.push((init as { dispatcher?: unknown } | undefined)?.dispatcher);
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    }) as unknown as typeof globalThis.fetch;

    // 1. Custom freeSocketTimeoutMs reuses the exact same UndiciAgent across turns
    const customTransport = new UnifiedModelTransport({
      fetch: mockFetch,
      freeSocketTimeoutMs: 5_000,
    });
    await customTransport.collectTurn({
      model: makeModel(),
      messages: [{ role: 'user', content: '1' }],
    });
    await customTransport.collectTurn({
      model: makeModel(),
      messages: [{ role: 'user', content: '2' }],
    });
    expect(seenDispatchers[0]).toBeDefined();
    expect(seenDispatchers[0]).toBe(seenDispatchers[1]);
    expect(seenDispatchers[0]).not.toBe(getUnifiedKeepAliveDispatcher(false));

    // 2. Custom timeout with verifySsl: true gets a distinct cached pool from verifySsl: false
    await customTransport.collectTurn({
      model: makeModel({ verifySsl: true }),
      messages: [{ role: 'user', content: '3' }],
    });
    await customTransport.collectTurn({
      model: makeModel({ verifySsl: true }),
      messages: [{ role: 'user', content: '4' }],
    });
    expect(seenDispatchers[2]).toBe(seenDispatchers[3]);
    expect(seenDispatchers[2]).not.toBe(seenDispatchers[0]);

    // 3. Default timeout with verifySsl: true routes to getUnifiedKeepAliveDispatcher(true), NOT getInsecureDispatcher()
    const defaultTransport = new UnifiedModelTransport({ fetch: mockFetch });
    await defaultTransport.collectTurn({
      model: makeModel({ verifySsl: true }),
      messages: [{ role: 'user', content: '5' }],
    });
    expect(seenDispatchers[4]).toBe(getUnifiedKeepAliveDispatcher(true));
    expect(seenDispatchers[4]).not.toBe(getInsecureDispatcher());

    // 4. Explicit timeout equal to default 8000ms reuses the default singleton dispatcher
    const equalDefaultTransport = new UnifiedModelTransport({
      fetch: mockFetch,
      freeSocketTimeoutMs: UNIFIED_KEEP_ALIVE_POOL_CONFIG.freeSocketTimeout,
    });
    await equalDefaultTransport.collectTurn({
      model: makeModel({ verifySsl: false }),
      messages: [{ role: 'user', content: '6' }],
    });
    expect(seenDispatchers[5]).toBe(getUnifiedKeepAliveDispatcher(false));
  });

  it('evicts least-recently-used custom UndiciAgent and closes it when exceeding cache bound', () => {
    const baseTimeout = 31_000;
    const first = getUnifiedKeepAliveDispatcher(false, baseTimeout);
    const second = getUnifiedKeepAliveDispatcher(false, baseTimeout + 1);
    const firstCloseSpy = vi.spyOn(first, 'close').mockResolvedValue(undefined);
    const secondCloseSpy = vi.spyOn(second, 'close').mockResolvedValue(undefined);

    // Touch `second` again so `first` remains the oldest LRU entry
    expect(getUnifiedKeepAliveDispatcher(false, baseTimeout + 1)).toBe(second);

    // Fill remaining slots + 1 more to trigger eviction of `first`
    for (let i = 2; i <= MAX_CUSTOM_KEEP_ALIVE_DISPATCHERS; i += 1) {
      getUnifiedKeepAliveDispatcher(false, baseTimeout + i);
    }

    expect(firstCloseSpy).toHaveBeenCalledTimes(1);
    expect(secondCloseSpy).not.toHaveBeenCalled();
    // `second` was recently used so it stays cached
    expect(getUnifiedKeepAliveDispatcher(false, baseTimeout + 1)).toBe(second);
  });
});
