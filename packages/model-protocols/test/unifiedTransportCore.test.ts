import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel } from '@closure/shared-contracts';
import {
  MaskedHttp200StreamError,
  NON_IDEMPOTENT_SINGLE_DISPATCH_POLICY,
  ProtocolHttpError,
  SilentStreamDropError,
  StreamInterruptedError,
  StreamReasoningExhaustedError,
  UNIFIED_KEEP_ALIVE_POOL_CONFIG,
  DeveloperRoleCompatibilityCache,
  UnifiedModelTransport,
  classifyStreamOutcome,
  clearPiAiTransportDriversForTest,
  createHandoffGate,
  createLifoKeepAliveAgent,
  createNodeLifoKeepAliveAgents,
  createOneShotTurnRequest,
  isPolicyRetryableError,
  isToolResultError,
  isWeakSchemaEngine,
  parseEmbeddedStreamErrorPayload,
  registerPiAiTransportDrivers,
  sanitizePortableToolSchema,
  sanitizePortableToolsForEngine,
  stripReasoningBlocks,
  stripReasoningBlocksWithDetails,
  withPolicyRetry,
  withPolicyStreamRetry,
  type NonIdempotentRetryPolicy,
  type TurnEvent,
} from '../src';

function makeModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'k-test',
    modelId: 'test-model',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.invalid/v1',
    apiKey: 'sk-synthetic',
    capability: 'text',
    ...overrides,
  };
}

function makeSseResponse(frames: readonly string[], status = 200): Response {
  const payload = frames.join('');
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(payload));
      ctrl.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream' },
  });
}

afterEach(() => {
  clearPiAiTransportDriversForTest();
  vi.restoreAllMocks();
});

describe('UnifiedModelTransport (LIFO keep-alive, developer downgrade, 3-state SSE, pi-ai drivers)', () => {
  it('exposes LIFO + 8000ms freeSocketTimeout keep-alive pool config and agent factories', () => {
    expect(UNIFIED_KEEP_ALIVE_POOL_CONFIG).toMatchObject({
      scheduling: 'lifo',
      freeSocketTimeout: 8_000,
      keepAliveTimeout: 8_000,
      pipelining: 0,
    });
    const undiciAgent = createLifoKeepAliveAgent();
    expect(undiciAgent).toBeDefined();
    void undiciAgent.close();

    const nodeAgents = createNodeLifoKeepAliveAgents();
    expect(nodeAgents.scheduling).toBe('lifo');
    expect(nodeAgents.freeSocketTimeout).toBe(8_000);
    nodeAgents.httpAgent.destroy();
    nodeAgents.httpsAgent.destroy();
  });

  it('auto-probes and downgrades developer role to system pre-first-packet and caches gateway', async () => {
    const cache = new DeveloperRoleCompatibilityCache();
    const sentRoles: string[][] = [];

    const mockFetch: typeof globalThis.fetch = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string }> };
      const roles = body.messages.map((m) => m.role);
      sentRoles.push(roles);
      if (roles.includes('developer')) {
        return new Response(
          JSON.stringify({
            error: { message: 'Invalid role "developer": must be one of system, user, assistant' },
          }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Downgraded OK"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    }) as unknown as typeof globalThis.fetch;

    const transport = new UnifiedModelTransport({ fetch: mockFetch, developerRoleCache: cache });
    const req = createOneShotTurnRequest({
      model: makeModel({ baseUrl: 'https://compat-relay.invalid/v1' }),
      messages: [
        { role: 'developer', content: 'Strict instructions' },
        { role: 'user', content: 'Hello' },
      ],
    });
    expect(req.maxRounds).toBe(1);
    expect(req.tools).toEqual([]);

    const first = await transport.collectTurn(req);
    expect(first.text).toBe('Downgraded OK');
    expect(first.downgradedDeveloperRole).toBe(true);
    expect(sentRoles).toEqual([
      ['developer', 'user'],
      ['system', 'user'],
    ]);

    // Second request to same gateway immediately sends `system` with zero wasted 400 probe.
    const second = await transport.collectTurn(req);
    expect(second.text).toBe('Downgraded OK');
    expect(second.downgradedDeveloperRole).toBe(true);
    expect(sentRoles).toHaveLength(3);
    expect(sentRoles[2]).toEqual(['system', 'user']);
  });

  it('retries HTTP 200 masked Cloudflare 524 and silent 0-chunk drop, but rejects reasoning exhaustion without retry', async () => {
    let calls = 0;
    const cfFetch: typeof globalThis.fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return makeSseResponse([
          'data: {"error":{"status":524,"message":"Cloudflare timeout"}}\n\n',
        ]);
      }
      if (calls === 2) {
        return makeSseResponse([]); // silent 0-chunk drop
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Recovered"},"finish_reason":"stop"}]}\n\n',
      ]);
    }) as unknown as typeof globalThis.fetch;

    const transport = new UnifiedModelTransport({
      fetch: cfFetch,
      defaultRetryPolicy: { idempotent: true, maxAttempts: 3, baseDelayMs: 5 },
    });
    const ok = await transport.collectTurn({
      model: makeModel(),
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(ok.text).toBe('Recovered');
    expect(calls).toBe(3);

    // Reasoning exhaustion -> non-retryable StreamReasoningExhaustedError (1 attempt only)
    let exhaustCalls = 0;
    const exhaustTransport = new UnifiedModelTransport({
      fetch: vi.fn(async () => {
        exhaustCalls += 1;
        return makeSseResponse([
          'data: {"choices":[{"delta":{"reasoning_content":"deep thoughts..."},"finish_reason":"length"}]}\n\n',
        ]);
      }) as unknown as typeof globalThis.fetch,
      defaultRetryPolicy: { idempotent: true, maxAttempts: 3, baseDelayMs: 5 },
    });
    await expect(
      exhaustTransport.collectTurn({
        model: makeModel(),
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toBeInstanceOf(StreamReasoningExhaustedError);
    expect(exhaustCalls).toBe(1);

    // Silent drop with maxAttempts: 1 -> throws SilentStreamDropError
    const dropTransport = new UnifiedModelTransport({
      fetch: vi.fn(async () => makeSseResponse([])) as unknown as typeof globalThis.fetch,
      defaultRetryPolicy: { idempotent: true, maxAttempts: 1, baseDelayMs: 1 },
    });
    await expect(
      dropTransport.collectTurn({
        model: makeModel(),
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toBeInstanceOf(SilentStreamDropError);

    // Mid-stream drop after text chunk -> StreamInterruptedError, NEVER retried
    let midCalls = 0;
    const midTransport = new UnifiedModelTransport({
      fetch: vi.fn(async () => {
        midCalls += 1;
        return makeSseResponse(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n']);
      }) as unknown as typeof globalThis.fetch,
      defaultRetryPolicy: { idempotent: true, maxAttempts: 3, baseDelayMs: 1 },
    });
    await expect(
      midTransport.collectTurn({ model: makeModel(), messages: [{ role: 'user', content: 'hi' }] }),
    ).rejects.toBeInstanceOf(StreamInterruptedError);
    expect(midCalls).toBe(1);
  });

  it('delegates to registered @earendil-works/pi-ai protocol driver and emits unified TurnEvents', async () => {
    registerPiAiTransportDrivers({
      'anthropic-compatible': async function* () {
        yield { type: 'start' };
        yield { type: 'thinking_delta', delta: 'plan' };
        yield { type: 'text_delta', delta: 'Hello' };
        yield {
          type: 'done',
          reason: 'stop',
          message: {
            content: [
              { type: 'thinking', thinking: 'plan', thinkingSignature: 'sig-9' },
              { type: 'text', text: 'Hello' },
            ],
            usage: { input: 10, output: 5, totalTokens: 15 },
          },
        };
      },
    });

    const transport = new UnifiedModelTransport();
    const events: TurnEvent[] = [];
    for await (const ev of transport.streamTurn({
      model: makeModel({ protocol: 'anthropic-compatible' }),
      messages: [{ role: 'user', content: 'hi' }],
    })) {
      events.push(ev);
    }

    expect(events.map((e) => e.type)).toEqual([
      'start',
      'reasoning-delta',
      'text-delta',
      'usage',
      'done',
    ]);
    const doneEv = events.find((e) => e.type === 'done');
    expect(doneEv).toMatchObject({
      type: 'done',
      text: 'Hello',
      reasoning: 'plan',
      reasoningSignature: 'sig-9',
      finishReason: 'stop',
    });
  });

  it('flushes trailing non-newline-terminated UTF-8 SSE frames on EOF and supports Anthropic & Google tool/usage codecs (#10)', async () => {
    // 1. Trailing non-newline-terminated frame with split multi-byte UTF-8 sequence ("你好")
    const utf8Frame = new TextEncoder().encode(
      'data: {"choices":[{"delta":{"content":"你好"},"finish_reason":"stop"}]}',
    );
    const splitIndex = utf8Frame.length - 27; // deliberately split inside a multi-byte UTF-8 char or mid-frame
    const splitFetch: typeof globalThis.fetch = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          ctrl.enqueue(utf8Frame.subarray(0, splitIndex));
          ctrl.enqueue(utf8Frame.subarray(splitIndex));
          ctrl.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as unknown as typeof globalThis.fetch;

    const eofRes = await new UnifiedModelTransport({ fetch: splitFetch }).collectTurn({
      model: makeModel({ protocol: 'openai-compatible' }),
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(eofRes.text).toBe('你好');
    expect(eofRes.finishReason).toBe('stop');

    // 2. Anthropic assistant.toolCalls encoding + tool_use/input_json_delta/usage decoding
    let capturedAnthropicBody: Record<string, unknown> | undefined;
    const anthropicFetch: typeof globalThis.fetch = vi.fn(async (_u, init) => {
      capturedAnthropicBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return makeSseResponse([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":20,"output_tokens":1}}}\n\n',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"recall_story","input":{}}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"mode\\":\\"search\\"}"}}\n\n',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":14}}\n\n',
      ]);
    }) as unknown as typeof globalThis.fetch;

    const anthRes = await new UnifiedModelTransport({ fetch: anthropicFetch }).collectTurn({
      model: makeModel({
        protocol: 'anthropic-compatible',
        baseUrl: 'https://api.anthropic.invalid',
      }),
      messages: [
        { role: 'user', content: 'search' },
        {
          role: 'assistant',
          content: 'checking',
          toolCalls: [{ id: 'toolu_prev', name: 'read_chapters', arguments: '{"mode":"list"}' }],
        },
        { role: 'tool', toolCallId: 'toolu_prev', toolName: 'read_chapters', content: '["ch-1"]' },
      ],
    });
    const anthMsgs = capturedAnthropicBody?.messages as Array<{ role: string; content: unknown }>;
    expect(anthMsgs[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'checking' },
        { type: 'tool_use', id: 'toolu_prev', name: 'read_chapters', input: { mode: 'list' } },
      ],
    });
    expect(anthRes.toolCalls).toEqual([
      { id: 'toolu_1', name: 'recall_story', arguments: '{"mode":"search"}' },
    ]);
    expect(anthRes.usage).toEqual({
      promptTokens: 120,
      completionTokens: 14,
      totalTokens: 134,
      cacheReadTokens: 20,
    });
    expect(anthRes.finishReason).toBe('tool_use');

    // 3. Google functionCall / functionResponse encoding + functionCall / usageMetadata decoding
    let capturedGoogleBody: Record<string, unknown> | undefined;
    const googleFetch: typeof globalThis.fetch = vi.fn(async (_u, init) => {
      capturedGoogleBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"functionCall":{"id":"gc_1","name":"inspect_plot","args":{"mode":"overview"}},"thoughtSignature":"ts-1"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":50,"candidatesTokenCount":12,"thoughtsTokenCount":8,"totalTokenCount":70,"cachedContentTokenCount":10}}\n\n',
      ]);
    }) as unknown as typeof globalThis.fetch;

    const googleRes = await new UnifiedModelTransport({ fetch: googleFetch }).collectTurn({
      model: makeModel({
        protocol: 'google-generative-ai',
        baseUrl: 'https://generativelanguage.invalid/v1beta',
      }),
      messages: [
        { role: 'user', content: 'plot?' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'gc_prev',
              name: 'inspect_world',
              arguments: '{"mode":"bundle"}',
              thoughtSignature: 'sig-0',
            },
          ],
        },
        { role: 'tool', toolCallId: 'gc_prev', toolName: 'inspect_world', content: '{"ok":true}' },
      ],
    });
    const googleContents = capturedGoogleBody?.contents as Array<{
      role: string;
      parts: unknown[];
    }>;
    expect(googleContents[1]).toEqual({
      role: 'model',
      parts: [
        {
          functionCall: { id: 'gc_prev', name: 'inspect_world', args: { mode: 'bundle' } },
          thoughtSignature: 'sig-0',
        },
      ],
    });
    expect(googleContents[2]).toEqual({
      role: 'user',
      parts: [
        { functionResponse: { name: 'inspect_world', id: 'gc_prev', response: { ok: true } } },
      ],
    });
    expect(googleRes.toolCalls).toEqual([
      {
        id: 'gc_1',
        name: 'inspect_plot',
        arguments: '{"mode":"overview"}',
        thoughtSignature: 'ts-1',
      },
    ]);
    expect(googleRes.usage).toEqual({
      promptTokens: 50,
      completionTokens: 20,
      totalTokens: 70,
      thinkingTokens: 8,
      cacheReadTokens: 10,
    });
  });

  it('merges consecutive parallel tool results into one user turn for Anthropic & Google and passes Google thinkingConfig', async () => {
    // 1. Anthropic parallel tool_result merging into a single role: 'user' content[] array
    let capturedAnthropicBody: Record<string, unknown> | undefined;
    const anthropicFetch: typeof globalThis.fetch = vi.fn(async (_u, init) => {
      capturedAnthropicBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return makeSseResponse([
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Merged OK"}}\n\n',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
      ]);
    }) as unknown as typeof globalThis.fetch;

    await new UnifiedModelTransport({ fetch: anthropicFetch }).collectTurn({
      model: makeModel({
        protocol: 'anthropic-compatible',
        baseUrl: 'https://api.anthropic.invalid',
      }),
      messages: [
        { role: 'user', content: 'check two tools' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'toolu_a', name: 'read_chapters', arguments: '{"mode":"list"}' },
            { id: 'toolu_b', name: 'inspect_plot', arguments: '{"mode":"overview"}' },
          ],
        },
        { role: 'tool', toolCallId: 'toolu_a', toolName: 'read_chapters', content: '["ch-1"]' },
        { role: 'tool', toolCallId: 'toolu_b', toolName: 'inspect_plot', content: '{"arcs":2}' },
      ],
    });

    const anthMsgs = capturedAnthropicBody?.messages as Array<{ role: string; content: unknown }>;
    expect(anthMsgs).toHaveLength(3);
    expect(anthMsgs[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'toolu_a', content: '["ch-1"]' },
        { type: 'tool_result', tool_use_id: 'toolu_b', content: '{"arcs":2}' },
      ],
    });

    // 2. Google parallel functionResponse merging + Gemini 3 thinkingLevel + Gemini 2.5 thinkingBudget + custom + off + auto
    const googleBodies: Array<Record<string, unknown>> = [];
    const googleFetch: typeof globalThis.fetch = vi.fn(async (_u, init) => {
      googleBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n',
      ]);
    }) as unknown as typeof globalThis.fetch;
    const googleTransport = new UnifiedModelTransport({ fetch: googleFetch });

    // Gemini 3 high + parallel tool results
    await googleTransport.collectTurn({
      model: makeModel({
        protocol: 'google-generative-ai',
        modelId: 'gemini-3.1-pro-preview',
        baseUrl: 'https://generativelanguage.invalid/v1beta',
        thinkingKind: 'gemini',
      }),
      thinking: { level: 'high' },
      maxTokens: 4096,
      messages: [
        { role: 'user', content: 'check two tools' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'gc_a', name: 'inspect_world', arguments: '{"mode":"bundle"}' },
            { id: 'gc_b', name: 'inspect_plot', arguments: '{"mode":"overview"}' },
          ],
        },
        { role: 'tool', toolCallId: 'gc_a', toolName: 'inspect_world', content: '{"world":1}' },
        { role: 'tool', toolCallId: 'gc_b', toolName: 'inspect_plot', content: '{"plot":2}' },
      ],
    });

    const g3Contents = googleBodies[0]?.contents as Array<{ role: string; parts: unknown[] }>;
    expect(g3Contents).toHaveLength(3);
    expect(g3Contents[2]).toEqual({
      role: 'user',
      parts: [
        { functionResponse: { name: 'inspect_world', id: 'gc_a', response: { world: 1 } } },
        { functionResponse: { name: 'inspect_plot', id: 'gc_b', response: { plot: 2 } } },
      ],
    });
    expect(googleBodies[0]?.generationConfig).toEqual({
      maxOutputTokens: 4096,
      thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
    });

    // Gemini 2.5 medium -> thinkingBudget 8192
    await googleTransport.collectTurn({
      model: makeModel({
        protocol: 'google-vertex',
        modelId: 'gemini-2.5-flash',
        baseUrl:
          'https://us-central1-aiplatform.invalid/v1/projects/p/locations/us-central1/publishers/google',
        thinkingKind: 'gemini',
      }),
      thinking: { level: 'medium' },
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(googleBodies[1]?.generationConfig).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingBudget: 8192 },
    });

    // Custom numeric budget
    await googleTransport.collectTurn({
      model: makeModel({
        protocol: 'google-generative-ai',
        modelId: 'gemini-2.5-pro',
        baseUrl: 'https://generativelanguage.invalid/v1beta',
        thinkingKind: 'gemini',
      }),
      thinking: { level: 'custom', custom: '4096' },
      maxTokens: 16384,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(googleBodies[2]?.generationConfig).toEqual({
      maxOutputTokens: 16384,
      thinkingConfig: { includeThoughts: true, thinkingBudget: 4096 },
    });

    // Off on Gemini 2.5 -> thinkingBudget 0
    await googleTransport.collectTurn({
      model: makeModel({
        protocol: 'google-generative-ai',
        modelId: 'gemini-2.5-flash',
        baseUrl: 'https://generativelanguage.invalid/v1beta',
        thinkingKind: 'gemini',
      }),
      thinking: { level: 'off' },
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(googleBodies[3]?.generationConfig).toEqual({
      thinkingConfig: { includeThoughts: false, thinkingBudget: 0 },
    });

    // Auto -> leaves generationConfig untouched (zero-regression)
    await googleTransport.collectTurn({
      model: makeModel({
        protocol: 'google-generative-ai',
        modelId: 'gemini-3.1-pro-preview',
        baseUrl: 'https://generativelanguage.invalid/v1beta',
        thinkingKind: 'gemini',
      }),
      thinking: { level: 'auto' },
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(googleBodies[4]?.generationConfig).toBeUndefined();
  });
});
