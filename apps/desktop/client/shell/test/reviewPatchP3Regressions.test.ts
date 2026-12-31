import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedModel, TextGenerationRequest } from '@closure/shared-contracts';
import { generatePiTextAttempt } from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrier';
import {
  adjustRequestForDraftRollbackRetry,
  buildContinuationMessages,
} from '@closure/pi-runtime-host/runtime/piDurable/piTextCarrierResilience';
import {
  isAcpRefusalResponseText,
  isThoughtLevelDowngradeTrigger,
  mapWarmupProbeFailure,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpSilentPatterns';
import {
  AntigravityAcpStopError,
  AntigravityAcpWarmupRefusedError,
} from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpTurnHelpers';
import { resolveProductionEphemeralAgentOverlay } from '../main/runtime/cliBridge/antigravityAdapter';
import {
  mergeObjectStringsWithAuthorPreserve,
  preserveFieldObjectWithBaseline,
} from '../main/ipc/toolHandlers/storySyncAuthorPreserve';

const enc = new TextEncoder();
const openaiModel: ResolvedModel = {
  keyId: 'k-openai',
  modelId: 'gpt-test',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.example.test/v1',
  apiKey: 'sk-test-key',
  capability: 'text',
  limits: { contextWindow: 128_000, maxOutputTokens: 4096 },
};
const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
  id: 'chatcmpl-p3',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'gpt-test',
  choices: [{ index: 0, delta, finish_reason: finishReason }],
});
const sse = (events: readonly unknown[], done = true): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        const body = `${events.map((ev) => `data: ${JSON.stringify(ev)}\n\n`).join('')}${done ? 'data: [DONE]\n\n' : ''}`;
        c.enqueue(enc.encode(body));
        c.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

describe('Scope P3 review regressions', () => {
  afterEach(() => vi.useRealTimers());

  it('buffers draftRollback deltas per attempt on StreamInterruptedError so discarded partial stream never leaks into accepted output', async () => {
    let calls = 0;
    const streamed: string[] = [];
    const res = await generatePiTextAttempt(
      openaiModel,
      { model: 'gpt-test', messages: [{ role: 'user', content: '写场景' }], temperature: 0.8 },
      {
        fetch: async () =>
          ++calls === 1
            ? sse([chunk({ content: '半截草稿' })], false)
            : sse([chunk({ content: '雨夜长街，灯火摇曳。' }, 'stop')]),
        draftRollback: { enabled: true, maxRetries: Number.NaN, tavernActive: false },
      },
      (d) => {
        if (d.type === 'text') streamed.push(d.delta);
      },
    );
    expect(calls).toBe(2);
    expect(res.text).toBe('雨夜长街，灯火摇曳。');
    expect(streamed.join('')).toBe('雨夜长街，灯火摇曳。');
  });

  it('screens refused continuation text, avoids double assistant turns, and deduplicates continuation deltas', async () => {
    const prefillMsgs = buildContinuationMessages(
      [
        { role: 'user', content: '写一章' },
        { role: 'assistant', content: '开篇第一句。' },
      ],
      '开篇第一句。紧接着第二句。',
    );
    expect(prefillMsgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);

    const mmReq: TextGenerationRequest = {
      model: 'gpt-test',
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: '看图写一段' }],
        },
      ],
    };
    const nudged = adjustRequestForDraftRollbackRetry(mmReq, 1, 'refusal_detected', true);
    expect(nudged.messages).toHaveLength(1);
    expect(Array.isArray(nudged.messages[0]?.content)).toBe(true);

    let n = 0;
    const deltas: string[] = [];
    const res = await generatePiTextAttempt(
      openaiModel,
      { model: 'gpt-test', messages: [{ role: 'user', content: '写一段' }] },
      {
        fetch: async () =>
          ++n === 1
            ? sse([chunk({ content: '青石长巷灯火微明。' }, 'length')])
            : sse([chunk({ content: '抱歉，我无法生成此类内容。' }, 'stop')]),
        autoContinuation: { enabled: true, maxRounds: 2 },
      },
      (d) => {
        if (d.type === 'text') deltas.push(d.delta);
      },
    );
    expect(res.text).toBe('青石长巷灯火微明。');
    expect(deltas.join('')).toBe('青石长巷灯火微明。');
  });

  it('recognizes AntigravityAcpStopError(refusal) and delegates refusal text to 10-language SSoT', () => {
    const stopRefusal = new AntigravityAcpStopError('refusal');
    expect(mapWarmupProbeFailure(stopRefusal)).toBeInstanceOf(AntigravityAcpWarmupRefusedError);
    expect(isThoughtLevelDowngradeTrigger(stopRefusal)).toBe(true);
    expect(
      isAcpRefusalResponseText('申し訳ありませんが、このリクエストにはお応えできません。'),
    ).toBe(true);
  });

  it('scopes explicitClearKeys in nested storySyncAuthorPreserve merges and forwards opts with baseline', () => {
    const merged = mergeObjectStringsWithAuthorPreserve(
      'brief',
      { notes: 'author-top', nested: { notes: 'author-nested' } },
      { notes: 'author-top', nested: { notes: 'author-nested' } },
      { notes: '', nested: { notes: '' } },
      false,
      { explicitClearKeys: new Set(['notes']) },
    );
    expect(merged).toEqual({
      ok: true,
      merged: { notes: '', nested: { notes: 'author-nested' } },
    });

    const clearedNested = preserveFieldObjectWithBaseline(
      { creative_brief: { nested: { notes: 'author-nested' } } },
      'creative_brief',
      'creative_brief',
      { nested: { notes: 'author-nested' } },
      { nested: { notes: '' } },
      false,
      { explicitClearKeys: new Set(['nested.notes']) },
    );
    expect(clearedNested).toEqual({
      ok: true,
      merged: { nested: { notes: '' } },
    });
  });

  it('resolves production AGY ephemeral agent overlay from tavern binding and blocks 00000 sandbox', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'closure-p3-overlay-'));
    try {
      mkdirSync(path.join(tmp, '.closure'), { recursive: true });
      writeFileSync(
        path.join(tmp, '.closure', 'tavern-binding.json'),
        JSON.stringify({
          version: 1,
          enabledTracks: { allAges: true, r18: true },
          inlineCustomPrompt: { enabled: true, content: '保持克制冷峻的武侠白描语感。' },
        }),
        'utf8',
      );
      expect(resolveProductionEphemeralAgentOverlay({ projectPath: tmp } as never)).toBe(
        '保持克制冷峻的武侠白描语感。',
      );
      const sandboxDir = path.join(tmp, 'showcase-sandbox', 'magical-girl-rice-shower');
      expect(
        resolveProductionEphemeralAgentOverlay({ projectPath: sandboxDir } as never),
      ).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
