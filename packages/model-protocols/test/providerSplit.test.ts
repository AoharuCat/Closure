import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel, TextGenerationRequest } from '@closure/shared-contracts';
import { applyThinkingControls, streamWindowMs } from '../src/textControls';
import { generateEmbeddings, generateImage } from '../src/nonTextGeneration';
import {
  generateAntigravityCliText,
  generateAntigravityCliTextStream,
} from '../src/antigravityCli/generate';
import {
  setAntigravityCliGenerateForTest,
  type AntigravityCliGenerateFn,
} from '../src/antigravityCli/driver';
import { setGenerationUsageSink, type GenerationCallRecord } from '../src/usageSink';
import { invokeOnDelta, isDeltaCallbackError } from '../src/deltaCallbackErrors';
import {
  ProtocolCapabilityError,
  ProtocolHttpError,
  ProtocolTimeoutError,
  classifyGenerationFailure,
  errorMessage,
  findTimeoutError,
  isAbortLikeError,
} from '../src/errors';

// These retained entry closures must load without evaluating the old HTTP engine.

const ORIGINAL_FETCH = globalThis.fetch;
const REQUEST: TextGenerationRequest = {
  model: 'fixture',
  messages: [{ role: 'user', content: 'fixture' }],
};

function model(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'fixture-key',
    modelId: 'fixture-model',
    protocol: 'openai-compatible',
    baseUrl: 'https://scripted.invalid',
    apiKey: 'synthetic-fixture-key',
    capability: 'text',
    ...overrides,
  };
}

function cliModel(): ResolvedModel {
  return model({
    protocol: 'antigravity-cli',
    baseUrl: '',
    apiKey: '',
    cliExecutable: 'never-spawn-fixture.exe',
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('retained provider entry split', () => {
  let records: GenerationCallRecord[];

  beforeEach(() => {
    records = [];
    setGenerationUsageSink((record) => records.push(record));
    globalThis.fetch = vi.fn(async () => {
      throw new Error('unscripted fetch');
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    setGenerationUsageSink(undefined);
    setAntigravityCliGenerateForTest(undefined);
    vi.restoreAllMocks();
  });

  it('retains lane windows and per-key replacement', () => {
    expect(streamWindowMs(model(), undefined)).toBe(180_000);
    expect(streamWindowMs(model(), { lane: 'background' })).toBe(360_000);
    expect(streamWindowMs(model({ timeoutSeconds: 19 }), { lane: 'background' })).toBe(19_000);
  });

  it('retains thinking profile guards, headroom and configured limits', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const forced: Record<string, unknown> = { temperature: 0.8 };
    expect(
      applyThinkingControls(forced, { level: 'off' }, 'glm-forced-effort', 'openai-compatible'),
    ).toBe(true);
    expect(forced).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'low' });
    const budget: Record<string, unknown> = { max_tokens: 1024 };
    expect(
      applyThinkingControls(
        budget,
        { level: 'custom', custom: '4096' },
        'claude-budget',
        'anthropic-compatible',
      ),
    ).toBe(true);
    expect(budget).toMatchObject({
      thinking: { type: 'enabled', budget_tokens: 4096 },
      max_tokens: 12_288,
    });
    const limited: Record<string, unknown> = { max_tokens: 1024 };
    expect(
      applyThinkingControls(
        limited,
        { level: 'custom', custom: '999999' },
        'claude-budget',
        'anthropic-compatible',
        {
          limits: { contextWindow: 32_768, maxOutputTokens: 16_384 },
        },
      ),
    ).toBe(false);
    expect(limited).toEqual({ max_tokens: 1024 });
  });

  it('preserves embedding auth/header/TLS/signal, order and explicit zero counters', async () => {
    const signal = new AbortController().signal;
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        model: 'returned-model',
        data: [{ embedding: [1, 2] }, { embedding: [3, 4] }],
        usage: { prompt_tokens: 0, total_tokens: 0 },
      }),
    );
    globalThis.fetch = fetchMock as typeof fetch;
    const response = await generateEmbeddings(
      model({
        protocol: 'anthropic-compatible',
        verifySsl: true,
        clientUserAgent: 'injected-agent',
        customHeaders: { 'user-agent': 'explicit-agent', 'x-fixture': 'retained' },
      }),
      { input: ['first', 'second'] },
      { signal, taskType: 'kb-query-embed' },
    );
    const call = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit & { dispatcher?: unknown },
    ];
    expect(call[0]).toBe('https://scripted.invalid/v1/embeddings');
    expect(call[1].headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer synthetic-fixture-key',
      'user-agent': 'explicit-agent',
      'x-fixture': 'retained',
    });
    expect(call[1].signal).toBe(signal);
    expect(call[1].dispatcher).toBeDefined();
    expect(JSON.parse(String(call[1].body))).toEqual({
      model: 'fixture-model',
      input: ['first', 'second'],
    });
    expect(response).toEqual({
      model: 'returned-model',
      embeddings: [
        [1, 2],
        [3, 4],
      ],
      usage: { promptTokens: 0, totalTokens: 0 },
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      success: true,
      inputTokens: 0,
      totalTokens: 0,
      taskType: 'kb-query-embed',
    });
    expect(records[0]).not.toHaveProperty('outputTokens');
  });

  it('keeps unknown embedding counters absent without synthesizing totals', async () => {
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ data: [{ embedding: [2] }], usage: { prompt_tokens: 3 } }),
    ) as typeof fetch;
    await generateEmbeddings(model(), { input: ['fixture'] });
    expect(records[0]).toMatchObject({ inputTokens: 3 });
    expect(records[0]).not.toHaveProperty('totalTokens');
    expect(records[0]).not.toHaveProperty('outputTokens');
    globalThis.fetch = vi.fn(async () => jsonResponse({ data: [] })) as typeof fetch;
    await generateEmbeddings(model(), { input: ['fixture'] });
    expect(records[1]).not.toHaveProperty('inputTokens');
  });

  it('retains image generation and edit normalization with one image-count row each', async () => {
    const captured: Array<[string, RequestInit | undefined]> = [];
    globalThis.fetch = vi.fn(async (input, init) => {
      captured.push([String(input), init]);
      return jsonResponse({ data: [{ b64_json: 'aGVsbG8=' }] });
    }) as typeof fetch;
    const configured = model({ clientUserAgent: 'fixture-agent' });
    const generated = await generateImage(configured, {
      model: 'fixture-model',
      prompt: 'fixture',
      n: 2,
    });
    expect(captured[0][0]).toBe('https://scripted.invalid/v1/images/generations');
    expect(captured[0][1]?.headers).toMatchObject({ 'User-Agent': 'fixture-agent' });
    expect(generated.images[0]).toMatchObject({ b64Json: 'aGVsbG8=' });
    await generateImage(configured, {
      model: 'fixture-model',
      prompt: 'edit',
      image: { b64Json: 'aGVsbG8=', mimeType: 'image/png' },
      mask: { b64Json: 'bWFzaw==', mimeType: 'image/png' },
      n: 1,
    });
    expect(captured[1][0]).toBe('https://scripted.invalid/v1/images/edits');
    const form = captured[1][1]?.body as FormData;
    expect(form.get('image')).toBeInstanceOf(Blob);
    expect(form.get('mask')).toBeInstanceOf(Blob);
    expect(form.get('n')).toBe('1');
    expect(records.map((record) => record.imageCount)).toEqual([2, 1]);
    for (const record of records) expect(record).not.toHaveProperty('totalTokens');
  });

  it('preserves typed nontext failures and one failure row', async () => {
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ error: { message: 'fixture-denied' } }, 401),
    ) as typeof fetch;
    await expect(generateEmbeddings(model(), { input: ['fixture'] })).rejects.toBeInstanceOf(
      ProtocolHttpError,
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ success: false, errorKind: 'auth' });
    expect(records[0]).not.toHaveProperty('inputTokens');
  });

  it('rejects non-CLI models without falling into an HTTP engine', async () => {
    const driver = vi.fn(async () => ({ model: 'fixture', text: 'unused' }));
    setAntigravityCliGenerateForTest(driver);
    await expect(generateAntigravityCliText(model(), REQUEST)).rejects.toBeInstanceOf(
      ProtocolCapabilityError,
    );
    await expect(
      generateAntigravityCliTextStream(model(), REQUEST, undefined, () => {}),
    ).rejects.toBeInstanceOf(ProtocolCapabilityError);
    expect(driver).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('dispatches paid image generation strictly once even on retryable 502 without ctx.imageAttemptPolicy', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({ error: { message: 'upstream gateway timeout' } }, 502),
    );
    globalThis.fetch = fetchMock as typeof fetch;
    await expect(
      generateImage(model(), { model: 'fixture-model', prompt: 'fixture' }),
    ).rejects.toBeInstanceOf(ProtocolHttpError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ success: false, errorKind: 'server', imageCount: 1 });
  });

  it('shares call/session identity across streamed attempts and the single final row', async () => {
    const observed = vi.fn();
    setAntigravityCliGenerateForTest(async (_model, _request, ctx, onDelta) => {
      expect(ctx?.sessionId).toBe('context-session');
      expect(ctx?.signal).toBe(signal);
      ctx?.onMeteringAttempt?.({
        success: false,
        errorKind: 'server',
        usage: { promptTokens: 0 },
        latencyMs: 5,
      });
      onDelta?.({ type: 'text', delta: 'fixture' });
      return { model: 'fixture', text: 'fixture', usage: { completionTokens: 2 } };
    });
    const signal = new AbortController().signal;
    await generateAntigravityCliTextStream(
      cliModel(),
      { ...REQUEST, sessionId: ' wire-session ' },
      {
        signal,
        callId: 'fixture-call',
        sessionId: ' context-session ',
        lane: 'background',
      },
      observed,
    );
    expect(observed).toHaveBeenCalledWith({ type: 'text', delta: 'fixture' });
    expect(records).toHaveLength(2);
    expect(records.map((record) => [record.callId, record.sessionId, record.stream])).toEqual([
      ['fixture-call', 'context-session', true],
      ['fixture-call', 'context-session', true],
    ]);
    expect(records[0]).toMatchObject({ success: false, inputTokens: 0 });
    expect(records[0]).not.toHaveProperty('totalTokens');
    expect(records[1]).toMatchObject({
      success: true,
      outputTokens: 2,
      firstDeltaMs: expect.any(Number),
    });
    expect(records[1]).not.toHaveProperty('inputTokens');
  });

  it('rethrows CLI failures after collected attempt rows without a second call', async () => {
    const failure = new ProtocolHttpError('fixture failure', 502);
    const driver = vi.fn<AntigravityCliGenerateFn>(async (_model, _request, ctx) => {
      ctx?.onMeteringAttempt?.({
        success: false,
        errorKind: 'server',
        usage: { promptTokens: 4 },
        latencyMs: 3,
      });
      throw failure;
    });
    setAntigravityCliGenerateForTest(driver);
    await expect(
      generateAntigravityCliText(cliModel(), { ...REQUEST, sessionId: ' trimmed ' }),
    ).rejects.toBe(failure);
    expect(driver).toHaveBeenCalledTimes(1);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ inputTokens: 4, sessionId: 'trimmed' });
    expect(records[1]).toMatchObject({ errorKind: 'server', sessionId: 'trimmed' });
    expect(records[0].callId).toBe(records[1].callId);
    expect(records[1]).not.toHaveProperty('inputTokens');
  });

  it('retains one delta callback error identity and error-only predicates', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new ProtocolHttpError('consumer failure', 502);
    expect(() =>
      invokeOnDelta(
        () => {
          throw failure;
        },
        { type: 'text', delta: 'fixture' },
      ),
    ).toThrow(failure);
    expect(isDeltaCallbackError(failure)).toBe(true);
    expect(classifyGenerationFailure(failure)).toMatchObject({ kind: 'program', eligible: false });
    const timeout = new ProtocolTimeoutError('fixture timeout');
    expect(findTimeoutError(new Error('wrapped', { cause: timeout }))).toBe(timeout);
    expect(classifyGenerationFailure(timeout).kind).toBe('timeout');
    const controller = new AbortController();
    controller.abort('fixture reason');
    expect(isAbortLikeError(controller.signal.reason, controller.signal)).toBe(true);
    expect(errorMessage('fixture value')).toBe('fixture value');
  });
});
