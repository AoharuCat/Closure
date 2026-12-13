import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REASONING_MASK_TAGS,
  maskDirtyMarkup,
  maskReasoningBlocks,
} from '../src/utils/dirtyMarkupMasker';

describe('dirtyMarkupMasker', () => {
  it('takes O(1) zero-copy fast path when input has no angle brackets or body masks', () => {
    const raw = '{"storyTime":12,"title":"纯洁响应","items":["a","b"]}';
    const res = maskReasoningBlocks(raw);
    expect(res.original).toBe(raw);
    expect(res.masked).toBe(raw);
    expect(res.strippedText).toBe(raw);
    expect(res.hadReasoning).toBe(false);
    expect(res.maskedSpans).toEqual([]);
  });

  it('preserves exact UTF-16 length and newline positions for equal-length slicing', () => {
    const raw = '<think>\n第一行 {"demo":1}\r\n第二行\n</think>\n{"real":2}';
    const res = maskReasoningBlocks(raw);
    expect(res.hadReasoning).toBe(true);
    expect(res.masked.length).toBe(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      if (raw[i] === '\n' || raw[i] === '\r') {
        expect(res.masked[i]).toBe(raw[i]);
      }
    }
    const jsonStart = res.masked.indexOf('{');
    const jsonEnd = res.masked.lastIndexOf('}') + 1;
    expect(res.original.slice(jsonStart, jsonEnd)).toBe('{"real":2}');
    expect(res.strippedText.trim()).toBe('{"real":2}');
  });

  it('masks all default reasoning tags case-insensitively plus attributes and self-closing tags', () => {
    for (const tag of DEFAULT_REASONING_MASK_TAGS) {
      const upper = tag.toUpperCase();
      const raw = `<${upper} mode="a>b">示例 {"fake":1}</${tag}>\n{"ok":true}`;
      const res = maskReasoningBlocks(raw);
      expect(res.hadReasoning).toBe(true);
      expect(res.masked.length).toBe(raw.length);
      expect(JSON.parse(res.strippedText.trim())).toEqual({ ok: true });
    }
    const selfClosed = '<think />{"ok":1}';
    const selfRes = maskReasoningBlocks(selfClosed);
    expect(selfRes.hadReasoning).toBe(true);
    expect(selfRes.strippedText).toBe('{"ok":1}');
    expect(selfRes.masked).toBe('         {"ok":1}');

    const extraRes = maskReasoningBlocks('<plan>草稿</plan>{"ok":2}', { extraTags: ['plan'] });
    expect(extraRes.hadReasoning).toBe(true);
    expect(extraRes.strippedText).toBe('{"ok":2}');
  });

  it('handles nested same-tag, mixed-tag, and unclosed inner reasoning blocks', () => {
    const nestedSame = '<think>外层 <think>内层 {"a":1}</think> 尾部 {"b":2}</think>{"real":3}';
    const res1 = maskReasoningBlocks(nestedSame);
    expect(res1.strippedText).toBe('{"real":3}');
    expect(res1.maskedSpans).toHaveLength(1);
    expect(res1.maskedSpans[0]).toMatchObject({ kind: 'reasoning_tag', tag: 'think' });

    const nestedMixed = '<think>推导 <analysis>细分 {"fake":1}</analysis> 结论</think>\n{"real":4}';
    const res2 = maskReasoningBlocks(nestedMixed);
    expect(res2.strippedText.trim()).toBe('{"real":4}');

    const unclosedInner = '<think>推导 <analysis>未闭合内层</think>{"real":5}';
    const res3 = maskReasoningBlocks(unclosedInner);
    expect(res3.strippedText).toBe('{"real":5}');
  });

  it('protects pseudo reasoning tags inside JSON string literals while handling escaped quotes', () => {
    const raw =
      '{"thought":"角色心想<think>暗想</think>并说\\"<analysis>假</analysis>\\"\\\\","ok":true}';
    const res = maskReasoningBlocks(raw);
    expect(res.hadReasoning).toBe(false);
    expect(res.strippedText).toBe(raw);
    expect(res.masked).toBe(raw);
    expect(JSON.parse(res.strippedText)).toEqual({
      thought: '角色心想<think>暗想</think>并说"<analysis>假</analysis>"\\',
      ok: true,
    });
  });

  it('does not let stray quotes or apostrophes in outer prose swallow real reasoning blocks', () => {
    const raw =
      'It\'s fine and he said "unclosed quote\n<think>示例 {"fake":1}</think>\n{"real":7}';
    const res = maskReasoningBlocks(raw);
    expect(res.hadReasoning).toBe(true);
    expect(res.strippedText).toContain('{"real":7}');
    expect(res.strippedText).not.toContain('"fake"');
  });

  it('supports maskJsonStringBodies while preserving quotes and original strippedText', () => {
    const raw = '{"msg":"<think>内文</think>","n":1}';
    const res = maskDirtyMarkup(raw, { maskJsonStringBodies: true });
    expect(res.hadReasoning).toBe(false);
    expect(res.strippedText).toBe(raw);
    expect(res.masked.length).toBe(raw.length);
    expect(res.masked).not.toContain('<think>');
    expect(res.masked).toBe('{"   ":"                 "," ":1}');
    expect(res.maskedSpans.some((s) => s.kind === 'json_string_literal')).toBe(true);
  });

  it('protects pseudo tags inside YAML block scalars and optionally masks YAML block bodies', () => {
    const raw = [
      'title: 测试',
      'notes: |',
      '  第一段 <think>YAML 块标量内伪标签</think>',
      '',
      '  第二段 <analysis>也应保留</analysis>',
      '<think>真正的外部思考块</think>',
      '{"real": 8}',
    ].join('\n');

    const res = maskReasoningBlocks(raw);
    expect(res.hadReasoning).toBe(true);
    expect(res.strippedText).toContain('YAML 块标量内伪标签');
    expect(res.strippedText).toContain('也应保留');
    expect(res.strippedText).not.toContain('真正的外部思考块');
    expect(res.strippedText).toContain('{"real": 8}');

    const bodyMasked = maskDirtyMarkup(raw, { maskYamlBlockBodies: true });
    expect(bodyMasked.masked.length).toBe(raw.length);
    expect(bodyMasked.masked).not.toContain('YAML 块标量内伪标签');
    expect(bodyMasked.strippedText).toContain('YAML 块标量内伪标签');
    expect(bodyMasked.maskedSpans.some((s) => s.kind === 'yaml_block_scalar')).toBe(true);
  });

  it('masks orphan reasoning-prefill prefixes without wiping legitimate leading JSON', () => {
    const prefill = '先理一下思路，待会儿按格式输出。\n</reasoning>\n{"real": 9}';
    const res1 = maskReasoningBlocks(prefill);
    expect(res1.hadReasoning).toBe(true);
    expect(res1.maskedSpans[0]).toMatchObject({ kind: 'orphan_reasoning_prefix', start: 0 });
    expect(res1.strippedText.trim()).toBe('{"real": 9}');

    const prefillWithExample = '思考参考示例 {"fake": 0}\n</think>\n{"real": 10}';
    const res2 = maskReasoningBlocks(prefillWithExample);
    expect(res2.hadReasoning).toBe(true);
    expect(res2.maskedSpans[0]).toMatchObject({ kind: 'orphan_reasoning_prefix', start: 0 });
    expect(res2.strippedText.trim()).toBe('{"real": 10}');

    const trailingOrphan = '{"real": 11}\n</think>';
    const res3 = maskReasoningBlocks(trailingOrphan);
    expect(res3.hadReasoning).toBe(true);
    expect(JSON.parse(res3.strippedText.trim())).toEqual({ real: 11 });
    expect(res3.maskedSpans.every((s) => s.kind !== 'orphan_reasoning_prefix')).toBe(true);

    const unclosedBracePrefill =
      '思考草稿中途断掉：{ "draft": [1, 2\n</think>\n{"real": 14, "note": "<think>保活</think>"}';
    const res4 = maskReasoningBlocks(unclosedBracePrefill);
    expect(res4.hadReasoning).toBe(true);
    expect(res4.masked.length).toBe(unclosedBracePrefill.length);
    expect(res4.maskedSpans).toHaveLength(1);
    expect(res4.maskedSpans[0]).toMatchObject({ kind: 'orphan_reasoning_prefix', start: 0 });
    expect(JSON.parse(res4.strippedText.trim())).toEqual({
      real: 14,
      note: '<think>保活</think>',
    });
  });

  it('handles unclosed reasoning tails and falls back safely when payload is inside unclosed tag', () => {
    const trailingTail = '{"real": 12}\n<think>模型补充碎碎念未闭合...';
    const res1 = maskReasoningBlocks(trailingTail);
    expect(res1.hadReasoning).toBe(true);
    expect(res1.maskedSpans[0]).toMatchObject({ kind: 'unclosed_reasoning_tail' });
    expect(res1.maskedSpans[0]?.unclosedFallback).toBeUndefined();
    expect(res1.strippedText.trim()).toBe('{"real": 12}');

    const payloadInsideUnclosed = '<think>{"real": 13}';
    const res2 = maskReasoningBlocks(payloadInsideUnclosed);
    expect(res2.hadReasoning).toBe(true);
    expect(res2.maskedSpans[0]).toMatchObject({
      kind: 'unclosed_reasoning_tail',
      unclosedFallback: true,
    });
    expect(res2.strippedText).toBe('{"real": 13}');
  });

  it('leaves non-reasoning XML widget tags untouched', () => {
    const raw = '<scene_status>晴天</scene_status>{"ok":true}';
    const res = maskReasoningBlocks(raw);
    expect(res.hadReasoning).toBe(false);
    expect(res.strippedText).toBe(raw);
  });
});
