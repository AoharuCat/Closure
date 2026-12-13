import { describe, expect, it } from 'vitest';
import {
  escapeObviouslyInternalJsonQuotes,
  extractFirstBalancedJson,
  extractJsonCandidate,
  findBalancedJsonEnd,
  insertMissingArrayStringCommas,
  parseJsonLoose,
  stripTrailingCommasOutsideStrings,
} from '../src/utils/llmJsonExtractor';

describe('llmJsonExtractor — reasoning blocks, fences, roots, repair, and fuzz', () => {
  it('masks reasoning blocks with fake JSON while preserving tags inside real JSON strings', () => {
    const raw =
      '<think>思考含 { 假对象 } 与 {"fake": 1}</think>\n{"real": 1, "note": "心想<think>真字面</think>"}';
    expect(parseJsonLoose(raw, { root: 'object' })).toEqual({
      real: 1,
      note: '心想<think>真字面</think>',
    });

    const nested =
      '<think>外层 <analysis>{"bad": 1}</analysis> 尾部 {"bad2": 2}</think>\n[{"id": "a"}]';
    expect(parseJsonLoose(nested, { root: 'array' })).toEqual([{ id: 'a' }]);

    const orphan = '推理草稿 {"fake": 0}\n</think>\n{"real": 10}';
    expect(parseJsonLoose(orphan, { root: 'object' })).toEqual({ real: 10 });

    const unclosed = '<think>{"real": 13}';
    expect(parseJsonLoose(unclosed, { root: 'object' })).toEqual({ real: 13 });
  });

  it('prioritizes json/jsonc fences over non-json fences and supports accept predicate across multi-fences', () => {
    const multiFence = [
      '先看一个非 JSON 围栏：',
      '```text',
      '{"from": "text-fence"}',
      '```',
      '再看正式输出：',
      '```json',
      '{"from": "json-fence", "ok": true}',
      '```',
    ].join('\n');
    expect(parseJsonLoose(multiFence, { root: 'object' })).toEqual({
      from: 'json-fence',
      ok: true,
    });

    const multiJsonFences = [
      '```json\n{"example": true}\n```',
      '```jsonc\n{"decision": "accept", "reason": "matched"}\n```',
    ].join('\n');
    expect(
      parseJsonLoose<{ decision: string; reason: string }>(multiJsonFences, {
        root: 'object',
        accept: (val) =>
          typeof val === 'object' && val !== null && 'decision' in (val as Record<string, unknown>),
      }),
    ).toEqual({ decision: 'accept', reason: 'matched' });
  });

  it('respects root filters (object | array | any) and skips prose braces or DashScope empty prefix', () => {
    const mixed = '前言 [1, 2] 与 {非JSON} 后给出对象：{"ok": true} 与尾注 {结束}';
    expect(parseJsonLoose(mixed, { root: 'object' })).toEqual({ ok: true });
    expect(parseJsonLoose(mixed, { root: 'array' })).toEqual([1, 2]);
    expect(parseJsonLoose(mixed, { root: 'any' })).toEqual([1, 2]);

    const dashScope = '<think>{"draft":1}</think>\n{}{"title":"第二章","text":"正文"}';
    expect(parseJsonLoose(dashScope, { root: 'object' })).toEqual({
      title: '第二章',
      text: '正文',
    });

    expect(parseJsonLoose('{}', { root: 'object' })).toEqual({});
    expect(parseJsonLoose('{}{not valid json', { root: 'object' })).toEqual({});
  });

  it('strips trailing commas outside strings without corrupting commas inside string literals', () => {
    const raw = '{"msg": "keep,},]", "items": [1, 2,], "nested": {"a": 1,},}';
    const stripped = stripTrailingCommasOutsideStrings(raw);
    expect(JSON.parse(stripped)).toEqual({
      msg: 'keep,},]',
      items: [1, 2],
      nested: { a: 1 },
    });

    const noisy = '说明：\n```json\n{\n  "list": [\n    {"k": "v",},\n  ],\n}\n```\n结束';
    expect(parseJsonLoose(noisy, { root: 'object' })).toEqual({ list: [{ k: 'v' }] });
  });

  it('performs lossless safe repair for unescaped quotes and missing array commas while rejecting truncation', () => {
    const unescaped = '{"title":"第三章","text":"他说"别动"后转身离去"}';
    expect(escapeObviouslyInternalJsonQuotes(unescaped)).not.toBeNull();
    expect(parseJsonLoose(unescaped, { root: 'object' })).toEqual({
      title: '第三章',
      text: '他说"别动"后转身离去',
    });

    const missingCommas = '{"tags":["悬疑""日常"\n"成长",]}';
    expect(insertMissingArrayStringCommas('["a""b"]')).toBe('["a","b"]');
    expect(parseJsonLoose(missingCommas, { root: 'object' })).toEqual({
      tags: ['悬疑', '日常', '成长'],
    });

    expect(extractJsonCandidate('{"truncated": "value"')).toBeNull();
    expect(parseJsonLoose('{"truncated": "value"')).toBeUndefined();
    expect(extractJsonCandidate('纯自然语言，没有 JSON')).toBeNull();
  });

  it('exposes balanced scan primitives for downstream safe repair modules', () => {
    const sample = 'prefix {"a":"x}y","b":[1,2]} suffix';
    const start = sample.indexOf('{');
    const end = findBalancedJsonEnd(sample, start);
    expect(sample.slice(start, end)).toBe('{"a":"x}y","b":[1,2]}');
    expect(extractFirstBalancedJson(sample, 'object')).toBe('{"a":"x}y","b":[1,2]}');
    expect(extractFirstBalancedJson(sample, 'array')).toBe('[1,2]');
    expect(extractFirstBalancedJson('no braces here', 'object')).toBeNull();
  });

  it('passes deterministic fuzz matrix across noisy reasoning, fences, trailing commas, and Unicode payloads', () => {
    const reasoningWrappers = [
      (body: string) => `<think>草稿 {"fake":1} [0]</think>\n${body}`,
      (body: string) => `预填推理 {"fake":2}\n</reasoning>\n${body}`,
      (body: string) => `<thought>外层 <analysis>{bad}</analysis></thought>\n${body}`,
      (body: string) => `${body}\n<think>未闭合尾巴...`,
    ];
    const fenceWrappers = [
      (body: string) => body,
      (body: string) => `好的：\n\`\`\`json\n${body}\n\`\`\`\n完毕`,
      (body: string) => `\`\`\`text\n示例\n\`\`\`\n\`\`\`json\n${body}\n\`\`\``,
      (body: string) => `前置 {注释} 与 [1]\n${body}\n后置 {附注}`,
    ];
    const payloads = [
      { id: 'c1', text: '含<think>字面</think>与"引号"与,},]', nums: [1, 2, 3] },
      { nested: { a: '{braces}', b: '[brackets]' }, empty: {} },
    ];

    for (const payload of payloads) {
      const strict = JSON.stringify(payload);
      const withTrailingComma = strict.replace(/\}$/, ',}');
      for (const jsonText of [strict, withTrailingComma]) {
        for (const wrapFence of fenceWrappers) {
          for (const wrapThink of reasoningWrappers) {
            const raw = wrapThink(wrapFence(jsonText));
            expect(parseJsonLoose(raw, { root: 'object' })).toEqual(payload);
          }
        }
      }
    }
  });
});
