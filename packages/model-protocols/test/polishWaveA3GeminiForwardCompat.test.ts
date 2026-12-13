import { describe, expect, it, vi } from 'vitest';
import {
  classifyGeminiThinkingFamily,
  resolveGoogleThinkingConfig,
  type ResolvedModel,
} from '@closure/shared-contracts';
import { applyGoogleThinkingControls } from '../src/textControls';
import { UnifiedModelTransport } from '../src/unifiedTransport';

function makeGoogleModel(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    keyId: 'k-google',
    modelId: 'gemini-3.1-pro-preview',
    protocol: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.invalid/v1beta',
    apiKey: 'test-key',
    capability: 'text',
    thinkingKind: 'gemini',
    ...overrides,
  };
}

function makeSseOk(): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          'data: {"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}\n\n',
        ),
      );
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('Wave A3 · 8A Gemini thinking 2.5-pro clamp & forward-compatibility for future Gemini model IDs', () => {
  it('classifies legacy, 2.5-pro, 2.5-flash, 3+/latest, and unknown future Gemini families cleanly', () => {
    expect(classifyGeminiThinkingFamily('gemini-1.5-pro')).toBe('legacy-no-thinking');
    expect(classifyGeminiThinkingFamily('gemini-1.0-pro')).toBe('legacy-no-thinking');
    expect(classifyGeminiThinkingFamily('gemini-2.0-flash')).toBe('legacy-no-thinking');
    expect(classifyGeminiThinkingFamily('gemini-2.0-pro-exp')).toBe('legacy-no-thinking');

    expect(classifyGeminiThinkingFamily('gemini-2.5-pro')).toBe('budget-25-pro');
    expect(classifyGeminiThinkingFamily('models/gemini-2.5-pro-preview-06-05')).toBe(
      'budget-25-pro',
    );
    expect(classifyGeminiThinkingFamily('gemini-2.5-flash')).toBe('budget-25-flash');
    expect(classifyGeminiThinkingFamily('gemini-2.5-flash-lite')).toBe('budget-25-flash');

    expect(classifyGeminiThinkingFamily('gemini-3.1-pro-preview')).toBe('level-3plus');
    expect(classifyGeminiThinkingFamily('gemini-4-pro')).toBe('level-3plus');
    expect(classifyGeminiThinkingFamily('gemini-4-neon-xhigh')).toBe('level-3plus');
    expect(classifyGeminiThinkingFamily('gemini-5-flash')).toBe('level-3plus');
    expect(classifyGeminiThinkingFamily('gemini-pro-latest')).toBe('level-3plus');
    expect(classifyGeminiThinkingFamily('gemini-flash-latest')).toBe('level-3plus');

    expect(classifyGeminiThinkingFamily('gemini-exp-202611')).toBe('unknown-future');
    expect(classifyGeminiThinkingFamily('gemini-ultra-next')).toBe('unknown-future');
  });

  it('clamps gemini-2.5-pro off to thinkingBudget=128 while keeping 2.5-flash/lite at 0', () => {
    expect(resolveGoogleThinkingConfig({ level: 'off' }, 'gemini-2.5-pro')).toEqual({
      includeThoughts: false,
      thinkingBudget: 128,
    });
    expect(
      resolveGoogleThinkingConfig({ level: 'off' }, 'gemini-2.5-pro', { maxTokens: 64 }),
    ).toEqual({
      includeThoughts: false,
      thinkingBudget: 64,
    });
    expect(resolveGoogleThinkingConfig({ level: 'off' }, 'gemini-2.5-flash')).toEqual({
      includeThoughts: false,
      thinkingBudget: 0,
    });
    expect(resolveGoogleThinkingConfig({ level: 'off' }, 'gemini-2.5-flash-lite')).toEqual({
      includeThoughts: false,
      thinkingBudget: 0,
    });
  });

  it('excludes legacy gemini-1.x and gemini-2.0 from thinkingConfig across all levels', () => {
    for (const modelId of [
      'gemini-1.5-pro',
      'gemini-1.5-flash',
      'gemini-2.0-flash',
      'gemini-2.0-pro-exp',
    ]) {
      expect(
        resolveGoogleThinkingConfig({ level: 'off' }, modelId, { thinkingKind: 'gemini' }),
      ).toBeUndefined();
      expect(
        resolveGoogleThinkingConfig({ level: 'high' }, modelId, { thinkingKind: 'gemini' }),
      ).toBeUndefined();
      expect(
        resolveGoogleThinkingConfig({ level: 'custom', custom: '4096' }, modelId, {
          thinkingKind: 'gemini',
        }),
      ).toBeUndefined();
    }
  });

  it('supports Gemini 3+, 4+, 5+, *-latest with thinkingLevel and safely omits uncertain fields on unknown future Gemini IDs', async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    const fetchMock: typeof globalThis.fetch = vi.fn(async (_url, init) => {
      capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return makeSseOk();
    }) as unknown as typeof globalThis.fetch;
    const transport = new UnifiedModelTransport({ fetch: fetchMock });

    // 1. gemini-2.5-pro + off -> budget 128 (never 0)
    await transport.collectTurn({
      model: makeGoogleModel({ modelId: 'gemini-2.5-pro' }),
      thinking: { level: 'off' },
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(capturedBodies.at(-1)?.generationConfig).toEqual({
      thinkingConfig: { includeThoughts: false, thinkingBudget: 128 },
    });

    // 2. Future Gemini 4 / 5 / pro-latest -> thinkingLevel without throwing
    for (const futureLevelId of ['gemini-4-pro', 'gemini-5-flash', 'gemini-pro-latest']) {
      await transport.collectTurn({
        model: makeGoogleModel({ modelId: futureLevelId }),
        thinking: { level: 'high' },
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(capturedBodies.at(-1)?.generationConfig).toEqual({
        thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
      });
    }

    // 3. Future Gemini 4 flash + off -> MINIMAL; Gemini 4 pro + off -> LOW
    await transport.collectTurn({
      model: makeGoogleModel({ modelId: 'gemini-4-flash' }),
      thinking: { level: 'off' },
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(capturedBodies.at(-1)?.generationConfig).toEqual({
      thinkingConfig: { includeThoughts: false, thinkingLevel: 'MINIMAL' },
    });

    await transport.collectTurn({
      model: makeGoogleModel({ modelId: 'gemini-4-pro' }),
      thinking: { level: 'off' },
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(capturedBodies.at(-1)?.generationConfig).toEqual({
      thinkingConfig: { includeThoughts: false, thinkingLevel: 'LOW' },
    });

    // 4. Completely unknown future Gemini ID (gemini-exp-*) -> zero crash, omits uncertain proprietary fields
    await transport.collectTurn({
      model: makeGoogleModel({ modelId: 'gemini-exp-202611' }),
      thinking: { level: 'high' },
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(capturedBodies.at(-1)?.generationConfig).toBeUndefined();

    // 5. Explicit valid custom thinkingLevel on unknown gemini-* model passes through safely
    const genCfg: Record<string, unknown> = {};
    const applied = applyGoogleThinkingControls(
      genCfg,
      { level: 'custom', custom: 'medium' },
      makeGoogleModel({ modelId: 'gemini-exp-202611' }),
      8192,
    );
    expect(applied).toBe(true);
    expect(genCfg.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'MEDIUM' });
  });
});
