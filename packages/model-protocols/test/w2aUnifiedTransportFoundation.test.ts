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

describe('W2A · withPolicyRetry (non-idempotent compile-time lock, 0-chunk-only, abort hygiene)', () => {
  it('compile-time locks non-idempotent maxAttempts to 1 and never retries transient 5xx/524', async () => {
    // Compile-time guard proof:
    // @ts-expect-error non-idempotent policy MUST reject maxAttempts > 1 at compile time
    const _illegalPolicy: NonIdempotentRetryPolicy = { idempotent: false, maxAttempts: 2 };
    void _illegalPolicy;

    let attempts = 0;
    await expect(
      withPolicyRetry(async () => {
        attempts += 1;
        throw new ProtocolHttpError('Cloudflare timeout', 524);
      }, NON_IDEMPOTENT_SINGLE_DISPATCH_POLICY),
    ).rejects.toBeInstanceOf(ProtocolHttpError);
    expect(attempts).toBe(1);
  });

  it('retries idempotent 0-chunk Cloudflare 520-524 / 503 failures and succeeds on retry', async () => {
    let attempts = 0;
    const result = await withPolicyRetry(
      async () => {
        attempts += 1;
        if (attempts === 1) throw new ProtocolHttpError('Cloudflare 522', 522);
        return 'recovered';
      },
      { idempotent: true, maxAttempts: 3, baseDelayMs: 5 },
    );
    expect(result).toBe('recovered');
    expect(attempts).toBe(2);
  });

  it('strictly enforces 0-chunk-only invariant: NEVER retries once any chunk has been emitted', async () => {
    let attempts = 0;
    const emitted: string[] = [];

    const stream = withPolicyStreamRetry(
      () =>
        (async function* () {
          attempts += 1;
          yield 'chunk-1';
          throw new ProtocolHttpError('mid-stream 502', 502);
        })(),
      { idempotent: true, maxAttempts: 3, baseDelayMs: 5 },
    );

    await expect(async () => {
      for await (const chunk of stream) emitted.push(chunk);
    }).rejects.toThrow('mid-stream 502');

    expect(emitted).toEqual(['chunk-1']);
    expect(attempts).toBe(1);
  });

  it('re-checks signal.aborted after backoff sleep and unregisters abort listeners (zero leak)', async () => {
    const ac = new AbortController();
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
    let attempts = 0;

    const pending = withPolicyRetry(
      async () => {
        attempts += 1;
        throw new ProtocolHttpError('transient 503', 503);
      },
      { idempotent: true, maxAttempts: 3, baseDelayMs: 400, signal: ac.signal },
    );

    await new Promise((r) => setTimeout(r, 20));
    ac.abort(new DOMException('cancelled by author', 'AbortError'));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(attempts).toBe(1);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('Micro P1-5: honors explicit boolean retryable on MaskedHttp200StreamError ahead of ProtocolHttpError status fallback', async () => {
    // Case 1: MaskedHttp200StreamError with no embedded HTTP status defaults status=502,
    // but computed retryable=false (non-retryable client error). Must NOT retry.
    const nonRetryableMasked = new MaskedHttp200StreamError(
      { message: 'Invalid parameter value', retryable: false, isCloudflare: false },
      0,
    );
    expect(nonRetryableMasked).toBeInstanceOf(ProtocolHttpError);
    expect(nonRetryableMasked.status).toBe(502);
    expect(nonRetryableMasked.retryable).toBe(false);
    expect(isPolicyRetryableError(nonRetryableMasked)).toBe(false);

    let nonRetryableAttempts = 0;
    await expect(
      withPolicyRetry(
        async () => {
          nonRetryableAttempts += 1;
          throw nonRetryableMasked;
        },
        { idempotent: true, maxAttempts: 3, baseDelayMs: 5 },
      ),
    ).rejects.toBe(nonRetryableMasked);
    expect(nonRetryableAttempts).toBe(1);

    // Case 2: MaskedHttp200StreamError with status=200 and 0-chunk retryable overload.
    // Must retry even though 200 is not in POLICY_RETRYABLE_HTTP_STATUS_CODES.
    const retryableOverload200 = new MaskedHttp200StreamError(
      {
        message: 'Upstream model overloaded, please retry',
        status: 200,
        code: 'overloaded',
        retryable: true,
        isCloudflare: false,
      },
      0,
    );
    expect(retryableOverload200).toBeInstanceOf(ProtocolHttpError);
    expect(retryableOverload200.status).toBe(200);
    expect(retryableOverload200.retryable).toBe(true);
    expect(isPolicyRetryableError(retryableOverload200)).toBe(true);

    let overloadAttempts = 0;
    const recovered = await withPolicyRetry(
      async () => {
        overloadAttempts += 1;
        if (overloadAttempts === 1) throw retryableOverload200;
        return 'ok-after-200-overload-retry';
      },
      { idempotent: true, maxAttempts: 3, baseDelayMs: 5 },
    );
    expect(recovered).toBe('ok-after-200-overload-retry');
    expect(overloadAttempts).toBe(2);

    // Case 3: MaskedHttp200StreamError after >=1 chunk emitted has retryable=false despite status=524.
    const midStreamMasked524 = new MaskedHttp200StreamError(
      { message: 'Cloudflare 524 mid-stream', status: 524, retryable: true, isCloudflare: true },
      1,
    );
    expect(midStreamMasked524.status).toBe(524);
    expect(midStreamMasked524.retryable).toBe(false);
    expect(isPolicyRetryableError(midStreamMasked524)).toBe(false);

    // Case 4: Standard ProtocolHttpError (no explicit retryable boolean) continues using status set,
    // and StreamInterruptedError remains strictly non-retryable.
    expect(isPolicyRetryableError(new ProtocolHttpError('rate limit', 429))).toBe(true);
    expect(isPolicyRetryableError(new ProtocolHttpError('bad gateway', 502))).toBe(true);
    expect(isPolicyRetryableError(new ProtocolHttpError('cloudflare timeout', 524))).toBe(true);
    expect(isPolicyRetryableError(new ProtocolHttpError('bad request', 400))).toBe(false);
    expect(isPolicyRetryableError(new ProtocolHttpError('unauthorized', 401))).toBe(false);
    expect(isPolicyRetryableError(new ProtocolHttpError('ok wrapper', 200))).toBe(false);
    expect(
      isPolicyRetryableError(
        new StreamInterruptedError({
          message: 'interrupted',
          accumulatedText: 'partial',
          status: 502,
        }),
      ),
    ).toBe(false);
  });
});

describe('W2A · streamErrorClassifier (3-state anomalies + success-first isToolResultError)', () => {
  it('State 1: classifies finish_reason=length with 0 visible body as non-retryable reasoning exhaustion', () => {
    const res = classifyStreamOutcome({
      finishReason: 'length',
      chunkCount: 12,
      visibleTextLength: 0,
      reasoningLength: 4096,
      toolCallCount: 0,
    });
    expect(res).toMatchObject({
      state: 'reasoning-exhausted-max-tokens',
      retryable: false,
    });
    expect(res?.diagnostic).toContain('max_tokens');
  });

  it('State 2: classifies missing finish_reason + 0 chunks as retryable silent drop, and >0 chunks as non-retryable interruption', () => {
    const drop = classifyStreamOutcome({
      finishReason: null,
      chunkCount: 0,
      visibleTextLength: 0,
    });
    expect(drop).toMatchObject({ state: 'silent-stream-drop', retryable: true });

    const mid = classifyStreamOutcome({
      finishReason: undefined,
      chunkCount: 3,
      visibleTextLength: 18,
    });
    expect(mid).toMatchObject({ state: 'mid-stream-interrupted', retryable: false });
  });

  it('State 3: unwraps HTTP 200 masked SSE error frames including Cloudflare 520-524 and respects 0-chunk gate', () => {
    const cf524 = parseEmbeddedStreamErrorPayload(
      '{"error":{"status":524,"message":"Cloudflare origin timeout"}}',
    );
    expect(cf524).toMatchObject({ status: 524, isCloudflare: true, retryable: true });

    const atZeroChunks = classifyStreamOutcome({
      finishReason: null,
      chunkCount: 0,
      visibleTextLength: 0,
      embeddedError: cf524,
    });
    expect(atZeroChunks).toMatchObject({
      state: 'http-200-masked-error',
      retryable: true,
      isCloudflare: true,
    });

    const afterChunk = classifyStreamOutcome({
      finishReason: null,
      chunkCount: 2,
      visibleTextLength: 10,
      embeddedError: cf524,
    });
    expect(afterChunk).toMatchObject({ state: 'http-200-masked-error', retryable: false });

    const auth401 = parseEmbeddedStreamErrorPayload(
      '{"error":{"status":401,"message":"Invalid API key"}}',
    );
    expect(auth401).toMatchObject({ status: 401, retryable: false, isCloudflare: false });
  });

  it('isToolResultError evaluates success markers first and never false-positives on novel prose mentioning error', () => {
    expect(
      isToolResultError({
        ok: true,
        output: 'Error: the villain whispered "fatal error" in chapter 3',
      }),
    ).toBe(false);
    expect(
      isToolResultError({ success: true, content: 'error: failed to escape the dungeon' }),
    ).toBe(false);
    expect(
      isToolResultError({ status: 'ok', text: 'System error occurred in the sci-fi story.' }),
    ).toBe(false);
    expect(isToolResultError({ isError: false, error: 'ignored-when-explicitly-not-error' })).toBe(
      false,
    );
    expect(isToolResultError('Plain story prose mentioning error and failed and exception')).toBe(
      false,
    );
    expect(isToolResultError('{"ok": true, "text": "error in chapter"}')).toBe(false);

    expect(isToolResultError({ ok: false, error: 'permission denied' })).toBe(true);
    expect(isToolResultError({ isError: true, output: 'boom' })).toBe(true);
    expect(isToolResultError({ status: 'failed', reason: 'timeout' })).toBe(true);
    expect(isToolResultError({ error: { code: 'E_BROKEN', message: 'broken' } })).toBe(true);
    expect(isToolResultError('{"ok": false, "error": "blocked"}')).toBe(true);
  });
});

describe('W2A · reasoningStripper (depth-aware, fence/inline code protection, headless leak)', () => {
  it('strips normal & nested reasoning blocks while preserving fenced and inline code at depth 0', () => {
    const input = [
      '<think>internal <think>nested</think> notes</think>',
      'Visible intro with `<think>inline code preserved</think>` and ``</think>``.',
      '```xml',
      '<think>fenced code preserved</think>',
      '</think>',
      '```',
      '~~~md',
      '<thinking>tilde fence preserved</thinking>',
      '~~~',
      'Final line.',
    ].join('\n');

    const res = stripReasoningBlocksWithDetails(input);
    expect(res.stripped).toBe(true);
    expect(res.hadHeadlessLeak).toBe(false);
    expect(res.text).toContain('`<think>inline code preserved</think>`');
    expect(res.text).toContain('``</think>``');
    expect(res.text).toContain('<think>fenced code preserved</think>');
    expect(res.text).toContain('<thinking>tilde fence preserved</thinking>');
    expect(res.text).toContain('Final line.');
    expect(res.text).not.toContain('internal');
    expect(res.reasoning).toContain('internal');
  });

  it('eliminates headless reasoning leaks before stray closing tags outside code', () => {
    const leaked =
      'Step 1: analyze protagonist motives...\nStep 2: outline scene.\n</think>\nChapter 1: The rain fell softly.';
    const res = stripReasoningBlocksWithDetails(leaked);
    expect(res.hadHeadlessLeak).toBe(true);
    expect(res.stripped).toBe(true);
    expect(res.text).toBe('Chapter 1: The rain fell softly.');
    expect(res.reasoning).toContain('Step 1: analyze protagonist motives');
    expect(stripReasoningBlocks(leaked)).toBe('Chapter 1: The rain fell softly.');
  });

  it('matches nesting strictly by active opening tag name and trims leading whitespace ONLY when stripped at start (#9)', () => {
    // Heterogeneous `<thought>` inside `<think>` must NOT bump depth or swallow visible body text.
    const hetero = '<think>I had a <thought> about pacing</think>Visible story continues.';
    const heteroRes = stripReasoningBlocksWithDetails(hetero);
    expect(heteroRes.text).toBe('Visible story continues.');
    expect(heteroRes.reasoning).toBe('I had a <thought> about pacing');

    // Mid-text stripped block must preserve leading indentation on the preceding text.
    const midBlock = '  Indented intro\n<think>side note</think>tail.';
    expect(stripReasoningBlocks(midBlock)).toBe('  Indented intro\ntail.');

    // Leading stripped block still cleans leading blank lines cleanly.
    const leadingBlock = '<think>plan</think>\n\nChapter 1';
    expect(stripReasoningBlocks(leadingBlock)).toBe('Chapter 1');
  });
});

describe('W2A · portableToolSchema (immutable outbound clone sanitization for weak engines)', () => {
  it('strips maxLength, maxItems, pattern, uniqueItems on outbound copy without mutating original schema', () => {
    const localStrongSchema = {
      type: 'object',
      properties: {
        chapterId: { type: 'string', maxLength: 64, pattern: '^ch-[0-9]+$' },
        tags: {
          type: 'array',
          maxItems: 10,
          uniqueItems: true,
          items: { type: 'string', maxLength: 32, pattern: '^[a-z]+$' },
        },
        nested: {
          anyOf: [{ type: 'string', maxLength: 100 }, { type: 'null' }],
        },
      },
      required: ['chapterId'],
    };
    const snapshotBefore = JSON.stringify(localStrongSchema);

    const sanitized = sanitizePortableToolSchema(localStrongSchema);
    expect(sanitized).not.toBe(localStrongSchema);
    expect(JSON.stringify(localStrongSchema)).toBe(snapshotBefore);

    expect(sanitized.properties.chapterId).toEqual({ type: 'string' });
    expect(sanitized.properties.tags).toEqual({ type: 'array', items: { type: 'string' } });
    expect(sanitized.properties.nested).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
    expect(sanitized.required).toEqual(['chapterId']);

    expect(isWeakSchemaEngine({ baseUrl: 'http://127.0.0.1:11434/v1' })).toBe(true);
    expect(isWeakSchemaEngine({ engineKind: 'llama.cpp' })).toBe(true);
    expect(isWeakSchemaEngine({ baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-4o' })).toBe(
      false,
    );

    const tools = [{ name: 'write_note', description: 'note', parameters: localStrongSchema }];
    const outboundWeak = sanitizePortableToolsForEngine(tools, {
      baseUrl: 'http://127.0.0.1:11434/v1',
    });
    expect(outboundWeak[0]!.parameters).toEqual(sanitized);
    expect(JSON.stringify(tools[0]!.parameters)).toBe(snapshotBefore);
  });
});

describe('W2A · handoffGate (monotonic versioned idempotent handoff)', () => {
  it('accepts current version once, rejects duplicates and superseded versions deterministically', () => {
    const gate = createHandoffGate<string>();
    const t1 = gate.begin();
    expect(t1.version).toBe(1);
    expect(t1.isActive()).toBe(true);

    const t2 = gate.begin();
    expect(t2.version).toBe(2);
    expect(t1.isActive()).toBe(false);
    expect(t1.tryCommit('stale')).toMatchObject({
      accepted: false,
      reason: 'superseded',
      currentVersion: 2,
    });

    expect(t2.tryCommit('winner')).toEqual({ accepted: true, version: 2, value: 'winner' });
    expect(t2.tryCommit('duplicate')).toMatchObject({
      accepted: false,
      reason: 'already-committed',
    });

    const t3 = gate.begin();
    const invalidatedVersion = gate.invalidate();
    expect(invalidatedVersion).toBe(4);
    expect(t3.commitWith(() => 'should-not-run')).toMatchObject({
      accepted: false,
      reason: 'superseded',
    });
  });
});

describe('W2A · UnifiedModelTransport (LIFO keep-alive, developer downgrade, 3-state SSE, pi-ai drivers)', () => {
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

  it('Round 22 Micro P1-2: classifies anomalies BEFORE flushing pending tool-call (allows 0-chunk retry on Anthropic tool_use + overloaded error & never leaks truncated tool-call on EOF)', async () => {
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

  it('Round 24 Micro P2-1: classifies HTTP 200 bare JSON error bodies (no data: prefix) as MaskedHttp200StreamError instead of retryable SilentStreamDropError', async () => {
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
