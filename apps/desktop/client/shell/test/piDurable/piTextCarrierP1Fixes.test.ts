import { afterEach, describe, expect, it } from 'vitest';
import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import type { ResolvedModel, TextGenerationRequest } from '@closure/shared-contracts';
import {
  ProtocolHttpError,
  setGenerationUsageSink,
  type GenerationCallRecord,
} from '@closure/model-protocols';
import { generatePiTextAttempt } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';

const baseModel: ResolvedModel = {
  keyId: 'k-test',
  modelId: 'claude-opus-4-5',
  protocol: 'anthropic-compatible',
  baseUrl: 'https://scripted.invalid',
  apiKey: 'sk-ant-secret-key-999999',
  capability: 'text',
};

function scriptedFetch(responder: (body: Record<string, unknown>, init?: RequestInit) => Response) {
  const calls: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    calls.push({ url: String(input), body, headers: new Headers(init?.headers) });
    return responder(body, init);
  };
  return { calls, fetch: fetchImpl };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('P1 Batch 1 — piTextCarrier fixes (#1, #2, #3, #7)', () => {
  afterEach(() => {
    setGenerationUsageSink(undefined);
  });

  it('#1: preserves model.id when responseModel differs on same physical model so transformMessages keeps thinking signatures', async () => {
    const prevAssistant: AssistantMessage = {
      role: 'assistant',
      api: 'anthropic-messages',
      provider: baseModel.keyId,
      model: baseModel.modelId,
      responseModel: 'claude-opus-4-5-20251101',
      content: [
        { type: 'thinking', thinking: 'deep thought', thinkingSignature: 'sig-keep-me' },
        { type: 'toolCall', id: 'call-1', name: 'lookup', arguments: { q: 'hi' } },
      ],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: 0,
    };
    const context: Context = {
      messages: [
        {
          role: 'system',
          content: 'sys',
          toolsAdded: [
            {
              name: 'lookup',
              description: 'd',
              parameters: { type: 'object', properties: { q: { type: 'string' } } } as never,
            },
          ],
          timestamp: 0,
        },
        { role: 'user', content: 'go', timestamp: 0 },
        prevAssistant,
        {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'lookup',
          content: [{ type: 'text', text: 'ok' }],
          isError: false,
          timestamp: 0,
        },
      ],
    };
    const fixture = scriptedFetch(() =>
      jsonResponse({
        type: 'message',
        id: 'msg-2',
        role: 'assistant',
        model: 'claude-opus-4-5-20251101',
        content: [{ type: 'text', text: 'final answer' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      }),
    );

    const res = await generatePiTextAttempt(
      baseModel,
      { model: baseModel.modelId, messages: [{ role: 'user', content: 'go' }] },
      { fetch: fixture.fetch, native: { context } },
    );
    expect(res.text).toBe('final answer');
    expect(res.model).toBe('claude-opus-4-5-20251101');
    const wireMessages = fixture.calls[0]!.body.messages as Array<{
      role: string;
      content: Array<Record<string, unknown>>;
    }>;
    const assistantMsg = wireMessages.find((m) => m.role === 'assistant');
    expect(assistantMsg?.content).toEqual([
      { type: 'thinking', thinking: 'deep thought', signature: 'sig-keep-me' },
      { type: 'tool_use', id: 'call-1', name: 'lookup', input: { q: 'hi' } },
    ]);
  });

  it('#2: claude-budget max level, large custom budget, and short maxTokens clamp safely instead of throwing ProtocolCapabilityError', async () => {
    const claudeModel: ResolvedModel = {
      ...baseModel,
      thinkingKind: 'claude-budget',
      limits: { contextWindow: 200_000, maxOutputTokens: 64_000 },
    };
    const okMsg = () =>
      jsonResponse({
        type: 'message',
        id: 'msg-ok',
        role: 'assistant',
        model: claudeModel.modelId,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 5, output_tokens: 2 },
      });
    const fixture = scriptedFetch(okMsg);
    const reqBase: TextGenerationRequest = {
      model: claudeModel.modelId,
      messages: [{ role: 'user', content: 'hi' }],
    };

    // Non-streaming default cap (32768) + level max (32768)
    await generatePiTextAttempt(
      claudeModel,
      { ...reqBase, thinking: { level: 'max' } },
      { fetch: fixture.fetch },
    );
    expect(fixture.calls[0]!.body.max_tokens).toBe(32_768);
    expect(
      (fixture.calls[0]!.body.thinking as { budget_tokens: number }).budget_tokens,
    ).toBeLessThan(32_768);

    // Explicit 64000 + custom 60000
    await generatePiTextAttempt(
      claudeModel,
      { ...reqBase, maxTokens: 64_000, thinking: { level: 'custom', custom: '60000' } },
      { fetch: fixture.fetch },
    );
    expect(fixture.calls[1]!.body.max_tokens).toBe(64_000);
    expect(fixture.calls[1]!.body.thinking).toEqual({ type: 'enabled', budget_tokens: 60_000 });

    // Short maxTokens 4096 + level high (16384)
    await generatePiTextAttempt(
      claudeModel,
      { ...reqBase, maxTokens: 4096, thinking: { level: 'high' } },
      { fetch: fixture.fetch },
    );
    expect(fixture.calls[2]!.body.max_tokens).toBe(4096);
    expect(
      (fixture.calls[2]!.body.thinking as { budget_tokens: number }).budget_tokens,
    ).toBeGreaterThanOrEqual(1024);
    expect(
      (fixture.calls[2]!.body.thinking as { budget_tokens: number }).budget_tokens,
    ).toBeLessThan(4096);
  });

  it('#3: openai-o and gpt5 on openai-compatible emit max_completion_tokens and strip max_tokens', async () => {
    const fixture = scriptedFetch(() =>
      jsonResponse({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        model: 'o3',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    );
    const req: TextGenerationRequest = {
      model: 'o3',
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 2048,
    };

    await generatePiTextAttempt(
      { ...baseModel, protocol: 'openai-compatible', modelId: 'o3', thinkingKind: 'openai-o' },
      req,
      { fetch: fixture.fetch },
    );
    expect(fixture.calls[0]!.body.max_completion_tokens).toBe(2048);
    expect('max_tokens' in fixture.calls[0]!.body).toBe(false);

    await generatePiTextAttempt(
      { ...baseModel, protocol: 'openai-compatible', modelId: 'gpt-5.1', thinkingKind: 'gpt5' },
      { ...req, model: 'gpt-5.1' },
      { fetch: fixture.fetch },
    );
    expect(fixture.calls[1]!.body.max_completion_tokens).toBe(2048);
    expect('max_tokens' in fixture.calls[1]!.body).toBe(false);
  });

  it('#7: scrubs apiKey and sensitive customHeaders from non-Google HTTP errors and usage ledger', async () => {
    const records: GenerationCallRecord[] = [];
    setGenerationUsageSink((r) => records.push(r));
    const secretApiKey = 'sk-openai-super-secret-xyz';
    const bareToken = 'gw+secret/token=777';
    const encodedBareToken = encodeURIComponent(bareToken);
    const secretHeaderVal = `Bearer ${bareToken}`;
    const fixture = scriptedFetch(
      () =>
        new Response(
          JSON.stringify({
            error: {
              message: `Rejected key ${secretApiKey} and header ${secretHeaderVal} and bare ${bareToken} and url-encoded Bearer ${encodedBareToken}`,
            },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
    );

    let caught: unknown;
    try {
      await generatePiTextAttempt(
        {
          ...baseModel,
          protocol: 'openai-compatible',
          modelId: 'gpt-4o',
          apiKey: secretApiKey,
          customHeaders: { 'X-Gateway-Auth': secretHeaderVal },
        },
        { model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] },
        { fetch: fixture.fetch },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ProtocolHttpError);
    const errText = (caught as Error).message;
    expect(errText).not.toContain(secretApiKey);
    expect(errText).not.toContain(bareToken);
    expect(errText).not.toContain(encodedBareToken);
    expect(errText).toContain('[redacted]');
    expect(records).toHaveLength(1);
    expect(records[0]!.errorMessage).not.toContain(secretApiKey);
    expect(records[0]!.errorMessage).not.toContain(bareToken);
    expect(records[0]!.errorMessage).not.toContain(encodedBareToken);
  });
});
