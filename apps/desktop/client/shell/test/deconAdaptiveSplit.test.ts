import { describe, expect, it, vi } from 'vitest';
import {
  DECON_SUBROLE_STATIC_PREFIXES,
  anonymizeDeconCraftText,
  buildDeconStaticPrefixPrompt,
  findSentenceBoundaryMidpoint,
  isDeconContextRejection,
  runAdaptiveDeconRequests,
  verifyDeconExampleQuotes,
} from '@closure/creative-domains/decon/deconLlmCore';

describe('W3A Phase 3 — Decon Adaptive Sentence-Boundary Bisection, De-Naming, Verbatim Quotes & Prefix Cache', () => {
  it('splits strictly at sentence boundaries (zero mid-sentence cuts) on inputLimit and finishReason=length', async () => {
    const source = [
      '第一句交代主角进城买盐，雨势渐密。',
      '第二句写守城兵丁盘查路引，发现印泥发潮。',
      '第三句描写他借递伞掩住袖中账本，不动声色。',
      '第四句在城门落锁前一刻脱身，留下悬念。',
    ].join('');

    const mid = findSentenceBoundaryMidpoint(source, 0, source.length);
    // Must end right after a sentence delimiter '。'
    expect(source[mid - 1]).toBe('。');

    const seenParts: string[] = [];
    const invoke = vi.fn(async (_messages, selection) => {
      seenParts.push(selection.part);
      // Force first full-source call to simulate length truncation -> triggers sentence-boundary bisection
      if (selection.depth === 0) {
        return { raw: '{"partial":true', finishReason: 'length' };
      }
      return {
        raw: JSON.stringify({ ok: true, range: [selection.start, selection.end] }),
        finishReason: 'stop',
      };
    });

    const completed = await runAdaptiveDeconRequests({
      source,
      inputLimit: null,
      buildMessages: (selection) =>
        buildDeconStaticPrefixPrompt({ subRole: 'craft-analyst', selection }).messages,
      invoke,
    });

    expect(completed).toHaveLength(2);
    // Lossless concatenation matches exact original source
    expect(completed.map((c) => c.selection.part).join('')).toBe(source);
    // Both halves end cleanly at sentence boundary
    expect(completed[0]!.selection.part.endsWith('。')).toBe(true);
    expect(completed[1]!.selection.part.endsWith('。')).toBe(true);
    expect(seenParts).toHaveLength(3);
  });

  it('splits on context-length rejection, resumes from checkpoint, and enforces anti-runaway maxSplitDepth', async () => {
    expect(
      isDeconContextRejection({ status: 400, message: 'maximum context length exceeded' }),
    ).toBe(true);
    expect(isDeconContextRejection(new Error('network timeout'))).toBe(false);

    const source = '甲段完整句子。乙段完整句子。丙段完整句子。丁段完整句子。';
    let callCount = 0;
    const checkpoints: number[] = [];

    const completed = await runAdaptiveDeconRequests({
      source,
      inputLimit: null,
      buildMessages: (selection) =>
        buildDeconStaticPrefixPrompt({ subRole: 'fact-extractor', selection }).messages,
      invoke: async (_msgs, selection) => {
        callCount += 1;
        if (selection.depth === 0) {
          throw Object.assign(new Error('context_length_exceeded: too many tokens'), {
            status: 400,
          });
        }
        return { raw: JSON.stringify({ len: selection.part.length }), finishReason: 'stop' };
      },
      onCheckpoint: (done) => {
        checkpoints.push(done.length);
      },
    });

    expect(callCount).toBe(3);
    expect(checkpoints).toEqual([1, 2]);
    expect(completed.map((c) => c.selection.part).join('')).toBe(source);

    // Resuming from first completed chunk skips the already-done prefix!
    const resumeInvoke = vi.fn(async (_msgs, selection) => ({
      raw: JSON.stringify({ resumed: selection.start }),
      finishReason: 'stop',
    }));
    const resumed = await runAdaptiveDeconRequests({
      source,
      completed: [completed[0]!],
      inputLimit: null,
      buildMessages: (selection) =>
        buildDeconStaticPrefixPrompt({ subRole: 'fact-extractor', selection }).messages,
      invoke: resumeInvoke,
    });
    expect(resumeInvoke).toHaveBeenCalledTimes(1);
    expect(resumed).toHaveLength(2);
    expect(resumed.map((c) => c.selection.part).join('')).toBe(source);

    // Anti-runaway guard: maxSplitDepth = 1 aborts endless length truncations
    await expect(
      runAdaptiveDeconRequests({
        source,
        inputLimit: null,
        maxSplitDepth: 1,
        buildMessages: (selection) =>
          buildDeconStaticPrefixPrompt({ subRole: 'fact-extractor', selection }).messages,
        invoke: async () => ({ raw: '', finishReason: 'length' }),
      }),
    ).rejects.toThrow(/最大深度/);
  });

  it('anonymizes proper nouns longest-first into neutral placeholders without substring corruption', () => {
    const technique =
      '林青衣在青云城暗中压住林青的异议，借玄冥宗长老之手收走碧落剑，再逼林青衣的师兄表态。';
    const result = anonymizeDeconCraftText(technique, [
      { name: '林青', kind: 'character' },
      { name: '林青衣', kind: 'character', aliases: ['师兄'] },
      { name: '青云城', kind: 'location' },
      { name: '玄冥宗', kind: 'faction' },
      { name: '碧落剑', kind: 'item' },
    ]);

    expect(result.anonymizedText).not.toContain('林青');
    expect(result.anonymizedText).not.toContain('青云城');
    expect(result.anonymizedText).not.toContain('玄冥宗');
    expect(result.anonymizedText).not.toContain('碧落剑');
    // Distinct placeholders for 林青 vs 林青衣 (no partial `[角色A]衣` corruption!)
    expect(result.anonymizedText).not.toContain('[角色A]衣');
    expect(result.anonymizedText).toContain('[角色B]');
    expect(result.anonymizedText).toContain('[角色A]');
    expect(result.anonymizedText).toContain('[地点1]');
    expect(result.anonymizedText).toContain('[势力1]');
    expect(result.anonymizedText).toContain('[器物1]');
    expect(result.replacedCount).toBeGreaterThanOrEqual(6);
  });

  it('verifies verbatim example quotes and keeps static sub-role Prefix Cache byte-identical across selections', () => {
    const source = '他把铜钥匙按在柜台裂纹上。\n“今天不赊账。”掌柜头也没抬。';
    const check = verifyDeconExampleQuotes(
      [
        '他把铜钥匙按在柜台裂纹上。',
        '“今天不赊账。” 掌柜头也没抬。', // whitespace-normalized match
        '掌柜微笑着递上一杯热茶。', // fabricated quote -> dropped
      ],
      source,
    );

    expect(check.verifiedQuotes).toHaveLength(2);
    expect(check.droppedQuotes).toEqual(['掌柜微笑着递上一杯热茶。']);
    expect(check.verificationRate).toBeCloseTo(0.667, 2);

    // Prefix Cache layout invariant: system staticPrefix is 100% identical across different selections!
    const promptA = buildDeconStaticPrefixPrompt({
      subRole: 'craft-analyst',
      selection: {
        start: 0,
        end: 13,
        sourceLength: source.length,
        part: source.slice(0, 13),
        depth: 1,
      },
    });
    const promptB = buildDeconStaticPrefixPrompt({
      subRole: 'craft-analyst',
      selection: {
        start: 13,
        end: source.length,
        sourceLength: source.length,
        part: source.slice(13),
        depth: 1,
      },
    });

    expect(promptA.staticPrefix).toBe(DECON_SUBROLE_STATIC_PREFIXES['craft-analyst']);
    expect(promptA.staticPrefix).toBe(promptB.staticPrefix);
    expect(promptA.messages[0]).toEqual(promptB.messages[0]);
    expect(promptA.messages[1]?.content).not.toBe(promptB.messages[1]?.content);
  });

  it('R1 regressions: rejects auth-token 400 as non-context error, single-pass anonymization prevents secondary pollution, and 3-unit surrogate midpoint stays inside range', () => {
    // 1. Auth token 400 error MUST NOT trigger context-length bisection!
    expect(
      isDeconContextRejection({ status: 400, message: 'invalid_api_token: expired token' }),
    ).toBe(false);
    expect(
      isDeconContextRejection({
        status: 400,
        message: 'context_length_exceeded: maximum context length',
      }),
    ).toBe(true);

    // 2. Single-pass anonymization: entity named "角色A" must never pollute already-emitted `[角色A]`
    const singlePass = anonymizeDeconCraftText('李明和角色A同行。', [
      { name: '李明', kind: 'character' },
      { name: '角色A', kind: 'character' },
    ]);
    expect(singlePass.anonymizedText).toBe('[角色A]和[角色B]同行。');

    // 3. 3-unit string starting with a surrogate pair (`😀a`, length=3): midpoint must stay strictly in (start, end)
    const surrogate3 = '😀a';
    expect(surrogate3.length).toBe(3);
    const mid = findSentenceBoundaryMidpoint(surrogate3, 0, surrogate3.length);
    expect(mid).toBe(2);
    expect(surrogate3.slice(0, mid)).toBe('😀');
    expect(surrogate3.slice(mid)).toBe('a');
  });
});
