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

describe('withPolicyRetry (non-idempotent compile-time lock, 0-chunk-only, abort hygiene)', () => {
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

describe('streamErrorClassifier (3-state anomalies + success-first isToolResultError)', () => {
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

describe('reasoningStripper (depth-aware, fence/inline code protection, headless leak)', () => {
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

describe('portableToolSchema (immutable outbound clone sanitization for weak engines)', () => {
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

describe('handoffGate (monotonic versioned idempotent handoff)', () => {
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
