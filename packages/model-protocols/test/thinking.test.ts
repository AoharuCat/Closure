import { applyThinkingControls } from '../src/textControls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ResolvedModel,
  TextGenerationRequest,
  ThinkingControl,
} from '@closure/shared-contracts';
import { ProtocolContextOverflowError, ProtocolHttpError, isContextOverflowError } from '../src';

// Thinking adapters task S2 — request-side injection (design §2.1 dispatch
// table), cap three-layers (design §2.2), fault tolerance (design §2.3/§4.1),
// Anthropic signature capture (B block, design §5.1), zen probe (design §2.3).
// Mock patterns mirror protocols.test.ts / streaming.test.ts.

const ORIGINAL_FETCH = globalThis.fetch;

type CapturedCall = { url: string; init?: RequestInit };
type Responder = (call: CapturedCall) => Response;

function model(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'k1',
    modelId: 'gpt-4o',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.test',
    apiKey: 'sk-test',
    capability: 'text',
    ...overrides,
  };
}

function anthropicModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return model({ protocol: 'anthropic-compatible', modelId: 'claude-opus-5', ...overrides });
}

function buildMock(captured: CapturedCall[], body: unknown, status = 200) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    captured.push({ url: String(input), init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  });
}

function queuedFetch(captured: CapturedCall[], responders: Responder[]) {
  let call = 0;
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const entry = { url: String(input), init };
    captured.push(entry);
    const responder = responders[Math.min(call, responders.length - 1)];
    call += 1;
    return responder(entry);
  });
}

function sseResponse(chunks: string[], signal?: AbortSignal | null): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const onAbort = () => controller.error(signal?.reason ?? new TypeError('fetch failed'));
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    },
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index]));
        index += 1;
        return;
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function errorBody(message: string): unknown {
  return { error: { message, type: 'invalid_request_error' } };
}

function anthEvent(type: string, payload: Record<string, unknown> = {}): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`;
}

function openaiChunk(payload: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: 'gpt-4o',
    ...payload,
  })}\n\n`;
}

const OPENAI_DONE = 'data: [DONE]\n\n';

const OPENAI_OK = {
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
};
const ANTHROPIC_OK = { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' };

const ANTHROPIC_STREAM_OK = [
  anthEvent('message_start'),
  anthEvent('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
  anthEvent('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } }),
  anthEvent('content_block_stop', { index: 0 }),
  anthEvent('message_delta', { delta: { stop_reason: 'end_turn' } }),
  anthEvent('message_stop'),
];

const OPENAI_STREAM_OK = [
  openaiChunk({
    choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }],
  }),
  openaiChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
  OPENAI_DONE,
];

const CLAUDE_5_LIMITS = { contextWindow: 1_048_576, maxOutputTokens: 131_072 };

// ── Thinking injection: OpenAI-compatible path (fetch body patch) ──

describe('retained thinking policy (openai-compatible path)', () => {
  let captured: CapturedCall[];
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    captured = [];
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    warnSpy.mockRestore();
  });

  function bodyOf(index = 0): Record<string, unknown> {
    return JSON.parse((captured[index]?.init?.body as string) ?? '{}');
  }

  async function run(
    modelOverride: Partial<ResolvedModel>,
    thinking: ThinkingControl | undefined,
    requestExtra: Partial<TextGenerationRequest> = {},
  ) {
    globalThis.fetch = buildMock(captured, OPENAI_OK);
    const request: TextGenerationRequest = {
      model: 'x',
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.7,
      ...requestExtra,
    };
    if (thinking) request.thinking = thinking;
    const selected = model(modelOverride);
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages,
      temperature: request.temperature,
      max_tokens: request.maxTokens ?? 32_768,
    };
    applyThinkingControls(body, request.thinking, selected.thinkingKind, selected.protocol, {
      skipWarnKey: `${selected.keyId}:${selected.thinkingKind}`,
      limits: selected.limits,
    });
    captured.push({ url: 'pure-policy-no-provider-I/O', init: { body: JSON.stringify(body) } });
  }

  it('glm-forced-effort medium maps to thinking enabled + reasoning_effort high (vendor lacks medium)', async () => {
    await run({ modelId: 'glm-5.3', thinkingKind: 'glm-forced-effort' }, { level: 'medium' });
    expect(bodyOf().thinking).toEqual({ type: 'enabled' });
    expect(bodyOf().reasoning_effort).toBe('high');
    expect(bodyOf().temperature).toBe(0.7); // GLM has no documented temperature lock
  });

  it('glm-forced-effort off is illegal — degraded to enabled + effort low with a warning (UI normally greys it out)', async () => {
    await run({ modelId: 'glm-5.3', thinkingKind: 'glm-forced-effort' }, { level: 'off' });
    expect(bodyOf().thinking).toEqual({ type: 'enabled' });
    expect(bodyOf().reasoning_effort).toBe('low');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('is illegal on glm-forced-effort'),
    );
  });

  it('glm-dynamic-basic low injects the bare switch only — no reasoning_effort key', async () => {
    await run({ modelId: 'glm-4.6', thinkingKind: 'glm-dynamic-basic' }, { level: 'low' });
    expect(bodyOf().thinking).toEqual({ type: 'enabled' });
    expect('reasoning_effort' in bodyOf()).toBe(false);
    expect(bodyOf().temperature).toBe(0.7);
  });

  it('glm-dynamic-basic off injects thinking disabled', async () => {
    await run({ modelId: 'glm-4.6', thinkingKind: 'glm-dynamic-basic' }, { level: 'off' });
    expect(bodyOf().thinking).toEqual({ type: 'disabled' });
  });

  it('glm-dynamic-effort custom xhigh passes the vendor-native tier through', async () => {
    await run(
      { modelId: 'glm-5.2', thinkingKind: 'glm-dynamic-effort' },
      { level: 'custom', custom: 'xhigh' },
    );
    expect(bodyOf().thinking).toEqual({ type: 'enabled' });
    expect(bodyOf().reasoning_effort).toBe('xhigh');
  });

  it('kimi-k2 low: switch enabled + temperature dropped (vendor locks it)', async () => {
    await run({ modelId: 'kimi-k2.6', thinkingKind: 'kimi-k2' }, { level: 'low' });
    expect(bodyOf().thinking).toEqual({ type: 'enabled' });
    expect('temperature' in bodyOf()).toBe(false);
  });

  it('kimi-k2 off: switch disabled + temperature kept (lock applies to thinking mode)', async () => {
    await run({ modelId: 'kimi-k2.6', thinkingKind: 'kimi-k2' }, { level: 'off' });
    expect(bodyOf().thinking).toEqual({ type: 'disabled' });
    expect(bodyOf().temperature).toBe(0.7);
  });

  it('kimi-k27-forced low: switch enabled + temperature dropped; no effort field (CR-009 split from kimi-k2)', async () => {
    await run({ modelId: 'kimi-k2.7-code', thinkingKind: 'kimi-k27-forced' }, { level: 'low' });
    expect(bodyOf().thinking).toEqual({ type: 'enabled' });
    expect('reasoning_effort' in bodyOf()).toBe(false);
    expect('temperature' in bodyOf()).toBe(false);
  });

  it('kimi-k27-forced off is illegal (disabled errors at the vendor) — degraded to enabled with a warning', async () => {
    await run({ modelId: 'kimi-k2.7-code', thinkingKind: 'kimi-k27-forced' }, { level: 'off' });
    expect(bodyOf().thinking).toEqual({ type: 'enabled' });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('is illegal on kimi-k27-forced'));
  });

  it('CR-006: a claude kind at an openai-compatible relay is a kind×protocol mismatch — warned once per (keyId, kind), body carries no thinking fields', async () => {
    const relayModel = {
      modelId: 'claude-opus-5',
      thinkingKind: 'claude-5',
    } satisfies Partial<ResolvedModel>;
    await run(relayModel, { level: 'high' });
    await run(relayModel, { level: 'high' });
    const body = bodyOf(1);
    expect('thinking' in body).toBe(false);
    expect('reasoning_effort' in body).toBe(false);
    expect('output_config' in body).toBe(false);
    const skipWarns = warnSpy.mock.calls.filter((c: unknown[]) =>
      String(c[0]).includes('not injectable'),
    );
    expect(skipWarns.length).toBe(1); // once per (keyId, kind), not per request
  });

  it('kimi-k3 high: no thinking object (official guidance), effort set, max_tokens renamed, temperature dropped', async () => {
    await run({ modelId: 'kimi-k3', thinkingKind: 'kimi-k3' }, { level: 'high' });
    const body = bodyOf();
    expect('thinking' in body).toBe(false);
    expect(body.reasoning_effort).toBe('high');
    expect(body.max_tokens).toBe(32_768); // default guardrail cap, renamed
    expect('max_completion_tokens' in body).toBe(false);
    expect('temperature' in body).toBe(false);
  });

  it('kimi-k3 with explicit maxTokens keeps the cap under its new name (no k3 default clamp on explicit values)', async () => {
    await run(
      {
        modelId: 'kimi-k3',
        thinkingKind: 'kimi-k3',
        limits: { contextWindow: 1_048_576, maxOutputTokens: 1_048_576 },
      },
      { level: 'low' },
      { maxTokens: 500_000 },
    );
    expect(bodyOf().max_tokens).toBe(500_000);
  });

  it('deepseek-v4 low: switch enabled + effort + temperature dropped; off: disabled, no effort, temperature kept', async () => {
    await run({ modelId: 'deepseek-v4-flash', thinkingKind: 'deepseek-v4' }, { level: 'low' });
    expect(bodyOf().thinking).toEqual({ type: 'enabled' });
    expect(bodyOf().reasoning_effort).toBe('low');
    expect('temperature' in bodyOf()).toBe(false);

    captured = [];
    await run({ modelId: 'deepseek-v4-flash', thinkingKind: 'deepseek-v4' }, { level: 'off' });
    expect(bodyOf().thinking).toEqual({ type: 'disabled' });
    expect('reasoning_effort' in bodyOf()).toBe(false);
    expect(bodyOf().temperature).toBe(0.7);
  });

  it('openai-o max pre-maps down to high; no switch parameter exists', async () => {
    await run({ modelId: 'o3', thinkingKind: 'openai-o' }, { level: 'max' });
    expect('thinking' in bodyOf()).toBe(false);
    expect(bodyOf().reasoning_effort).toBe('high');
  });

  it('gpt5 off is expressed as reasoning_effort none', async () => {
    await run({ modelId: 'gpt-5.1', thinkingKind: 'gpt5' }, { level: 'off' });
    expect(bodyOf().reasoning_effort).toBe('none');
  });

  it('gemini kind injects nothing (compat passthrough unverified — v1 expectation management only)', async () => {
    await run({ modelId: 'gemini-3-pro', thinkingKind: 'gemini' }, { level: 'high' });
    const body = bodyOf();
    expect('thinking' in body).toBe(false);
    expect('reasoning_effort' in body).toBe(false);
  });

  it('an invalid custom value is re-validated here and skipped with a warning (runtime defense)', async () => {
    await run(
      { modelId: 'glm-4.6', thinkingKind: 'glm-dynamic-basic' },
      { level: 'custom', custom: 'bogus' },
    );
    const body = bodyOf();
    expect('thinking' in body).toBe(false);
    expect('reasoning_effort' in body).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('not valid'));
  });
});

// ── Thinking injection: Anthropic-compatible path (buildAnthropicBody tail) ──

describe('retained thinking policy (anthropic-compatible path)', () => {
  let captured: CapturedCall[];
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    captured = [];
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    warnSpy.mockRestore();
  });

  function bodyOf(index = 0): Record<string, unknown> {
    return JSON.parse((captured[index]?.init?.body as string) ?? '{}');
  }

  async function run(
    modelOverride: Partial<ResolvedModel>,
    thinking: ThinkingControl | undefined,
    requestExtra: Partial<TextGenerationRequest> = {},
  ) {
    globalThis.fetch = buildMock(captured, ANTHROPIC_OK);
    const request: TextGenerationRequest = {
      model: 'x',
      messages: [{ role: 'user', content: 'hi' }],
      temperature: 0.5,
      ...requestExtra,
    };
    if (thinking) request.thinking = thinking;
    const selected = anthropicModel(modelOverride);
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages,
      temperature: request.temperature,
      max_tokens: request.maxTokens ?? 32_768,
    };
    applyThinkingControls(body, request.thinking, selected.thinkingKind, selected.protocol, {
      skipWarnKey: `${selected.keyId}:${selected.thinkingKind}`,
      limits: selected.limits,
    });
    captured.push({ url: 'pure-policy-no-provider-I/O', init: { body: JSON.stringify(body) } });
  }

  it('claude-5 high: adaptive + display summarized + output_config effort + temperature dropped', async () => {
    await run({ thinkingKind: 'claude-5' }, { level: 'high' });
    expect(bodyOf().thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(bodyOf().output_config).toEqual({ effort: 'high' });
    expect('temperature' in bodyOf()).toBe(false);
  });

  it('claude-5 off: thinking disabled, no output_config', async () => {
    await run({ thinkingKind: 'claude-5' }, { level: 'off' });
    expect(bodyOf().thinking).toEqual({ type: 'disabled' });
    expect('output_config' in bodyOf()).toBe(false);
  });

  it('claude-forced off is illegal — degraded to adaptive + low with a warning', async () => {
    await run({ modelId: 'claude-fable-5', thinkingKind: 'claude-forced' }, { level: 'off' });
    expect(bodyOf().thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(bodyOf().output_config).toEqual({ effort: 'low' });
    // The degraded ON-state + zero-thinking mock response also arms the zen
    // probe — expected; the assertion only pins the degradation warning.
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('is illegal on claude-forced'));
  });

  it('claude-budget high: budget_tokens 16384 and max_tokens lifted to budget + 8192 above the caller cap', async () => {
    await run(
      { modelId: 'claude-opus-4-5', thinkingKind: 'claude-budget' },
      { level: 'high' },
      { maxTokens: 4096 },
    );
    expect(bodyOf().thinking).toEqual({ type: 'enabled', budget_tokens: 16_384 });
    expect(bodyOf().max_tokens).toBe(16_384 + 8_192); // caller cap 4096 < floor → lifted
  });

  it('claude-budget custom 8192: budget parsed numerically, max_tokens lifted to 16384', async () => {
    await run(
      { modelId: 'claude-opus-4-5', thinkingKind: 'claude-budget' },
      { level: 'custom', custom: '8192' },
      { maxTokens: 4096 },
    );
    expect(bodyOf().thinking).toEqual({ type: 'enabled', budget_tokens: 8_192 });
    expect(bodyOf().max_tokens).toBe(8_192 + 8_192);
  });

  it('claude-budget off: thinking disabled', async () => {
    await run(
      { modelId: 'claude-opus-4-5', thinkingKind: 'claude-budget' },
      { level: 'off' },
      { maxTokens: 4096 },
    );
    expect(bodyOf().thinking).toEqual({ type: 'disabled' });
    expect(bodyOf().max_tokens).toBe(4096); // no lift when off
  });

  it('deepseek-v4 on the Anthropic endpoint speaks its OWN field names: reasoning.effort + output_config', async () => {
    await run({ modelId: 'deepseek-v4-pro', thinkingKind: 'deepseek-v4' }, { level: 'low' });
    expect(bodyOf().reasoning).toEqual({ effort: 'low' });
    expect(bodyOf().output_config).toEqual({ effort: 'low' });
    expect('thinking' in bodyOf()).toBe(false); // NOT Claude's thinking object
  });

  it('deepseek-v4 off on the Anthropic endpoint: reasoning.effort none, no output_config, temperature kept', async () => {
    await run({ modelId: 'deepseek-v4-pro', thinkingKind: 'deepseek-v4' }, { level: 'off' });
    expect(bodyOf().reasoning).toEqual({ effort: 'none' });
    expect('output_config' in bodyOf()).toBe(false);
    expect(bodyOf().temperature).toBe(0.5);
  });

  it('gemini kind at an Anthropic endpoint injects nothing', async () => {
    await run({ modelId: 'gemini-3-pro', thinkingKind: 'gemini' }, { level: 'high' });
    const body = bodyOf();
    expect('thinking' in body).toBe(false);
    expect('reasoning' in body).toBe(false);
    expect('output_config' in body).toBe(false);
  });
});

// ── Zero-regression: auto/absent controls keep the wire body byte-identical ──

// ── Cap resolution (design §2.2) ──

// ── Thinking-param rejection retry (design §2.3 backstop) ──

// ── Context overflow marker (design §4.1) ──

describe('context overflow marker (design §4.1)', () => {
  let captured: CapturedCall[];

  beforeEach(() => {
    captured = [];
  });
  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
  });

  it('the predicate also recognizes snake_case codes and raw (unmarked) shapes', () => {
    expect(isContextOverflowError(new ProtocolHttpError('context_length_exceeded', 400))).toBe(
      true,
    );
    expect(
      isContextOverflowError(
        new ProtocolHttpError('input is too long for the context window', 400),
      ),
    ).toBe(true);
    expect(isContextOverflowError(new ProtocolHttpError('bad key', 401))).toBe(false);
    expect(isContextOverflowError(new Error('not an http error'))).toBe(false);
  });
});

// ── Anthropic signature capture (B block, design §5.1) ──

// ── zen probe (design §2.3) ──
