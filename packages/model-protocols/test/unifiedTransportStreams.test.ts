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

describe('UnifiedModelTransport (Gemini guards, anomaly ordering, bare JSON errors)', () => {
  it('guards non-thinking Gemini models (gemini-2.0-flash / gemini-1.5-pro) and Gemini 3 numeric custom against unsupported thinkingConfig, and merges interleaved tool + user turns', async () => {
    const googleBodies: Array<Record<string, unknown>> = [];
    const googleFetch: typeof globalThis.fetch = vi.fn(async (_u, init) => {
      googleBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return makeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n',
      ]);
    }) as unknown as typeof globalThis.fetch;
    const googleTransport = new UnifiedModelTransport({ fetch: googleFetch });

    // Non-thinking Gemini models MUST NOT receive thinkingConfig (neither custom, preset, nor off — even if thinkingKind === 'gemini')
    for (const modelCase of [
      { modelId: 'gemini-2.0-flash', thinkingKind: undefined },
      { modelId: 'gemini-2.0-flash', thinkingKind: 'gemini' as const },
      { modelId: 'gemini-1.5-pro', thinkingKind: undefined },
      { modelId: 'gemini-1.5-pro', thinkingKind: 'gemini' as const },
      { modelId: 'custom-unverified-model', thinkingKind: undefined },
    ]) {
      await googleTransport.collectTurn({
        model: makeModel({
          protocol: 'google-generative-ai',
          modelId: modelCase.modelId,
          baseUrl: 'https://generativelanguage.invalid/v1beta',
          thinkingKind: modelCase.thinkingKind,
        }),
        thinking: { level: 'custom', custom: '4096' },
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(googleBodies.at(-1)?.generationConfig).toBeUndefined();
    }

    // Gemini 3 MUST NOT receive unsupported numeric thinkingBudget on custom
    await googleTransport.collectTurn({
      model: makeModel({
        protocol: 'google-generative-ai',
        modelId: 'gemini-3.1-pro-preview',
        baseUrl: 'https://generativelanguage.invalid/v1beta',
        thinkingKind: 'gemini',
      }),
      thinking: { level: 'custom', custom: '4096' },
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(googleBodies.at(-1)?.generationConfig).toBeUndefined();

    // Google interleaved [tool1, user("mid"), tool2] merges into ONE role: 'user' turn preserving order
    await googleTransport.collectTurn({
      model: makeModel({
        protocol: 'google-generative-ai',
        modelId: 'gemini-2.5-flash',
        baseUrl: 'https://generativelanguage.invalid/v1beta',
      }),
      messages: [
        { role: 'user', content: 'start' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'gc_1', name: 'inspect_world', arguments: '{}' },
            { id: 'gc_2', name: 'inspect_plot', arguments: '{}' },
          ],
        },
        { role: 'tool', toolCallId: 'gc_1', toolName: 'inspect_world', content: '{"a":1}' },
        { role: 'user', content: 'mid' },
        { role: 'tool', toolCallId: 'gc_2', toolName: 'inspect_plot', content: '{"b":2}' },
      ],
    });
    const interleavedGoogle = googleBodies.at(-1)?.contents as Array<{
      role: string;
      parts: unknown[];
    }>;
    expect(interleavedGoogle).toHaveLength(3);
    expect(interleavedGoogle[2]).toEqual({
      role: 'user',
      parts: [
        { functionResponse: { name: 'inspect_world', id: 'gc_1', response: { a: 1 } } },
        { text: 'mid' },
        { functionResponse: { name: 'inspect_plot', id: 'gc_2', response: { b: 2 } } },
      ],
    });

    // Anthropic interleaved [tool1, user("mid"), tool2] and [tool1, user("follow-up")] merge into ONE role: 'user' turn
    const anthropicBodies: Array<Record<string, unknown>> = [];
    const anthropicFetch: typeof globalThis.fetch = vi.fn(async (_u, init) => {
      anthropicBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return makeSseResponse([
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}\n\n',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
      ]);
    }) as unknown as typeof globalThis.fetch;
    const anthropicTransport = new UnifiedModelTransport({ fetch: anthropicFetch });

    await anthropicTransport.collectTurn({
      model: makeModel({
        protocol: 'anthropic-compatible',
        baseUrl: 'https://api.anthropic.invalid',
      }),
      messages: [
        { role: 'user', content: 'start' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 't1', name: 'read_chapters', arguments: '{}' },
            { id: 't2', name: 'inspect_plot', arguments: '{}' },
          ],
        },
        { role: 'tool', toolCallId: 't1', toolName: 'read_chapters', content: '["ch-1"]' },
        { role: 'user', content: 'mid' },
        { role: 'tool', toolCallId: 't2', toolName: 'inspect_plot', content: '{"arcs":1}' },
      ],
    });
    const anthInterleaved = anthropicBodies[0]?.messages as Array<{
      role: string;
      content: unknown;
    }>;
    expect(anthInterleaved).toHaveLength(3);
    expect(anthInterleaved[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: '["ch-1"]' },
        { type: 'text', text: 'mid' },
        { type: 'tool_result', tool_use_id: 't2', content: '{"arcs":1}' },
      ],
    });

    await anthropicTransport.collectTurn({
      model: makeModel({
        protocol: 'anthropic-compatible',
        baseUrl: 'https://api.anthropic.invalid',
      }),
      messages: [
        { role: 'user', content: 'start' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 't1', name: 'read_chapters', arguments: '{}' }],
        },
        { role: 'tool', toolCallId: 't1', toolName: 'read_chapters', content: '["ch-1"]' },
        { role: 'user', content: 'follow-up' },
      ],
    });
    const anthFollowUp = anthropicBodies[1]?.messages as Array<{ role: string; content: unknown }>;
    expect(anthFollowUp).toHaveLength(3);
    expect(anthFollowUp[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 't1', content: '["ch-1"]' },
        { type: 'text', text: 'follow-up' },
      ],
    });
  });

  it('classifies anomalies BEFORE flushing pending tool-call (allows 0-chunk retry on Anthropic tool_use + overloaded error & never leaks truncated tool-call on EOF)', async () => {
    // Case 1: Anthropic content_block_start(tool_use) immediately followed by HTTP 200 overloaded error.
    // Because 0 content/delta chunks were emitted, tool-call MUST NOT be yielded before anomaly check,
    // keeping emittedChunk=false so withPolicyStreamRetry retries and succeeds on attempt 2.
    let anthropicOverloadCalls = 0;
    const retryEvents: TurnEvent[] = [];
    const overloadFetch: typeof globalThis.fetch = vi.fn(async () => {
      anthropicOverloadCalls += 1;
      if (anthropicOverloadCalls === 1) {
        return makeSseResponse([
          'data: {"type":"message_start","message":{"usage":{"input_tokens":50,"output_tokens":0}}}\n\n',
          'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_retry_1","name":"recall_story","input":{}}}\n\n',
          'data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
        ]);
      }
      return makeSseResponse([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":50,"output_tokens":1}}}\n\n',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_retry_2","name":"recall_story","input":{}}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"mode\\":\\"search\\"}"}}\n\n',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}\n\n',
      ]);
    }) as unknown as typeof globalThis.fetch;

    const retryTransport = new UnifiedModelTransport({
      fetch: overloadFetch,
      defaultRetryPolicy: { idempotent: true, maxAttempts: 2, baseDelayMs: 5 },
    });
    for await (const ev of retryTransport.streamTurn({
      model: makeModel({
        protocol: 'anthropic-compatible',
        baseUrl: 'https://api.anthropic.invalid',
      }),
      messages: [{ role: 'user', content: 'search' }],
    })) {
      retryEvents.push(ev);
    }

    expect(anthropicOverloadCalls).toBe(2);
    const emittedToolCalls = retryEvents.filter((e) => e.type === 'tool-call');
    expect(emittedToolCalls).toHaveLength(1);
    expect(emittedToolCalls[0]).toMatchObject({
      type: 'tool-call',
      toolCall: { id: 'toolu_retry_2', name: 'recall_story', arguments: '{"mode":"search"}' },
    });

    // Case 2: Anthropic tool_use with partial input_json_delta followed by abrupt EOF (no stop_reason).
    // Must throw StreamInterruptedError, MUST NOT retry (delta was emitted), and MUST NOT leak truncated tool-call.
    let anthropicEofCalls = 0;
    const eofEvents: TurnEvent[] = [];
    const anthropicEofFetch: typeof globalThis.fetch = vi.fn(async () => {
      anthropicEofCalls += 1;
      return makeSseResponse([
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_trunc","name":"recall_story","input":{}}}\n\n',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"mode\\":\\"sea"}}\n\n',
      ]);
    }) as unknown as typeof globalThis.fetch;

    const eofTransport = new UnifiedModelTransport({
      fetch: anthropicEofFetch,
      defaultRetryPolicy: { idempotent: true, maxAttempts: 3, baseDelayMs: 5 },
    });
    await expect(async () => {
      for await (const ev of eofTransport.streamTurn({
        model: makeModel({
          protocol: 'anthropic-compatible',
          baseUrl: 'https://api.anthropic.invalid',
        }),
        messages: [{ role: 'user', content: 'search' }],
      })) {
        eofEvents.push(ev);
      }
    }).rejects.toBeInstanceOf(StreamInterruptedError);
    expect(anthropicEofCalls).toBe(1);
    expect(eofEvents.some((e) => e.type === 'tool-call-delta')).toBe(true);
    expect(eofEvents.some((e) => e.type === 'tool-call')).toBe(false);

    // Case 3: OpenAI tool_calls with partial JSON arguments followed by abrupt EOF (no finish_reason).
    // Must throw StreamInterruptedError and MUST NOT leak truncated tool-call.
    const openaiEofEvents: TurnEvent[] = [];
    const openaiEofFetch: typeof globalThis.fetch = vi.fn(async () =>
      makeSseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_trunc","type":"function","function":{"name":"inspect_plot","arguments":"{\\"mode\\":"}}]}}]}\n\n',
      ]),
    ) as unknown as typeof globalThis.fetch;
    await expect(async () => {
      for await (const ev of new UnifiedModelTransport({
        fetch: openaiEofFetch,
        defaultRetryPolicy: { idempotent: true, maxAttempts: 2, baseDelayMs: 5 },
      }).streamTurn({
        model: makeModel({ protocol: 'openai-compatible' }),
        messages: [{ role: 'user', content: 'plot' }],
      })) {
        openaiEofEvents.push(ev);
      }
    }).rejects.toBeInstanceOf(StreamInterruptedError);
    expect(openaiEofEvents.some((e) => e.type === 'tool-call')).toBe(false);

    // Case 4: Normal Anthropic zero-arg tool_use (no input_json_delta, terminal stop_reason=tool_use) still flushes tool-call + done.
    const zeroArgFetch: typeof globalThis.fetch = vi.fn(async () =>
      makeSseResponse([
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_empty","name":"inspect_world","input":{}}}\n\n',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":4}}\n\n',
      ]),
    ) as unknown as typeof globalThis.fetch;
    const zeroArgEvents: TurnEvent[] = [];
    for await (const ev of new UnifiedModelTransport({ fetch: zeroArgFetch }).streamTurn({
      model: makeModel({
        protocol: 'anthropic-compatible',
        baseUrl: 'https://api.anthropic.invalid',
      }),
      messages: [{ role: 'user', content: 'world' }],
    })) {
      zeroArgEvents.push(ev);
    }
    expect(zeroArgEvents.map((e) => e.type)).toEqual(['start', 'usage', 'tool-call', 'done']);

    // Case 5: pi-ai driver emitting toolcall_end without terminal done classifies as non-retryable StreamInterruptedError.
    let piAiCalls = 0;
    registerPiAiTransportDrivers({
      'openai-compatible': async function* () {
        piAiCalls += 1;
        yield { type: 'start' };
        yield {
          type: 'toolcall_end',
          toolCall: { id: 'pi_tc_1', name: 'inspect_plot', arguments: { mode: 'overview' } },
        };
      },
    });
    await expect(
      new UnifiedModelTransport({
        defaultRetryPolicy: { idempotent: true, maxAttempts: 3, baseDelayMs: 5 },
      }).collectTurn({
        model: makeModel({ protocol: 'openai-compatible' }),
        messages: [{ role: 'user', content: 'plot' }],
      }),
    ).rejects.toBeInstanceOf(StreamInterruptedError);
    expect(piAiCalls).toBe(1);
  });

  it('classifies HTTP 200 bare JSON error bodies (no data: prefix) as MaskedHttp200StreamError instead of retryable SilentStreamDropError', async () => {
    // 1. Bare JSON 401 auth error under HTTP 200 -> non-retryable MaskedHttp200StreamError (1 attempt only)
    let authCalls = 0;
    const authFetch: typeof globalThis.fetch = vi.fn(async () => {
      authCalls += 1;
      return new Response('{"error":{"status":401,"message":"Invalid API key"}}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof globalThis.fetch;

    const authTransport = new UnifiedModelTransport({
      fetch: authFetch,
      defaultRetryPolicy: { idempotent: true, maxAttempts: 3, baseDelayMs: 5 },
    });
    let authErr: unknown;
    try {
      await authTransport.collectTurn({
        model: makeModel(),
        messages: [{ role: 'user', content: 'hi' }],
      });
    } catch (err) {
      authErr = err;
    }
    expect(authErr).toBeInstanceOf(MaskedHttp200StreamError);
    expect((authErr as MaskedHttp200StreamError).status).toBe(401);
    expect((authErr as MaskedHttp200StreamError).retryable).toBe(false);
    expect(authCalls).toBe(1);

    // 2. Multi-line pretty-printed bare JSON 403 error under HTTP 200 -> non-retryable MaskedHttp200StreamError (1 attempt)
    let forbiddenCalls = 0;
    const forbiddenFetch: typeof globalThis.fetch = vi.fn(async () => {
      forbiddenCalls += 1;
      return new Response(
        JSON.stringify({ error: { code: 403, message: 'Forbidden model' } }, null, 2),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    }) as unknown as typeof globalThis.fetch;

    const forbiddenTransport = new UnifiedModelTransport({
      fetch: forbiddenFetch,
      defaultRetryPolicy: { idempotent: true, maxAttempts: 3, baseDelayMs: 5 },
    });
    await expect(
      forbiddenTransport.collectTurn({
        model: makeModel(),
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({ name: 'MaskedHttp200StreamError', status: 403, retryable: false });
    expect(forbiddenCalls).toBe(1);

    // 3. Google array bare JSON error `[{"error":...}]` under HTTP 200 -> MaskedHttp200StreamError 401, non-retryable
    let googleArrCalls = 0;
    const googleArrFetch: typeof globalThis.fetch = vi.fn(async () => {
      googleArrCalls += 1;
      return new Response(
        JSON.stringify([
          { error: { code: 401, message: 'API key not valid', status: 'UNAUTHENTICATED' } },
        ]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof globalThis.fetch;
    await expect(
      new UnifiedModelTransport({
        fetch: googleArrFetch,
        defaultRetryPolicy: { idempotent: true, maxAttempts: 3, baseDelayMs: 5 },
      }).collectTurn({
        model: makeModel({
          protocol: 'google-generative-ai',
          baseUrl: 'https://generativelanguage.invalid/v1beta',
        }),
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({ name: 'MaskedHttp200StreamError', status: 401, retryable: false });
    expect(googleArrCalls).toBe(1);

    // 4. Bare JSON 429 rate-limit under HTTP 200 -> retryable MaskedHttp200StreamError, retries and recovers
    let rateLimitCalls = 0;
    const rateLimitFetch: typeof globalThis.fetch = vi.fn(async () => {
      rateLimitCalls += 1;
      if (rateLimitCalls === 1) {
        return new Response('{"error":{"status":429,"message":"Rate limit exceeded"}}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return makeSseResponse([
        'data: {"choices":[{"delta":{"content":"Recovered after 429"},"finish_reason":"stop"}]}\n\n',
      ]);
    }) as unknown as typeof globalThis.fetch;
    const recovered = await new UnifiedModelTransport({
      fetch: rateLimitFetch,
      defaultRetryPolicy: { idempotent: true, maxAttempts: 2, baseDelayMs: 5 },
    }).collectTurn({
      model: makeModel(),
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(recovered.text).toBe('Recovered after 429');
    expect(rateLimitCalls).toBe(2);

    // 5. Large (> 16 KiB) non-JSON HTML body under HTTP 200 is safely capped and falls back to SilentStreamDropError
    const hugeHtml = `<html><body>${'x'.repeat(32 * 1024)}</body></html>`;
    const htmlFetch: typeof globalThis.fetch = vi.fn(
      async () => new Response(hugeHtml, { status: 200, headers: { 'content-type': 'text/html' } }),
    ) as unknown as typeof globalThis.fetch;
    await expect(
      new UnifiedModelTransport({
        fetch: htmlFetch,
        defaultRetryPolicy: { idempotent: true, maxAttempts: 1, baseDelayMs: 1 },
      }).collectTurn({
        model: makeModel(),
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toBeInstanceOf(SilentStreamDropError);
  });
});
