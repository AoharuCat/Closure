import { describe, expect, it } from 'vitest';
import { parseStorySyncResponse } from '../src/parser';

const BASE_OPTIONS = {
  runId: 'run_r14',
  chapterId: 'ch_14',
  fieldVersions: { asset_cards: 1 },
} as const;

describe('Round 14 · parseStorySyncResponse multi-fence JSON validation', () => {
  it('skips a leading non-JSON ```text``` fence and parses the subsequent ```json``` fence', () => {
    const text = [
      '以下是参考示例：',
      '```text',
      '示例：请勿直接解析此段纯文本',
      '```',
      '正式增量结果如下：',
      '```json',
      '{"summary":"skip text fence","patches":[]}',
      '```',
    ].join('\n');

    const res = parseStorySyncResponse(text, BASE_OPTIONS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.payload.summary).toBe('skip text fence');
    expect(res.payload.patches).toEqual([]);
  });

  it('prioritizes ```json``` / ```jsonc``` fences over earlier non-json fences even if the earlier fence looks like JSON', () => {
    const text = [
      '```text',
      '{"summary":"illustrative example","patches":[]}',
      '```',
      '```jsonc',
      '{"summary":"authoritative jsonc output","patches":[]}',
      '```',
    ].join('\n');

    const res = parseStorySyncResponse(text, BASE_OPTIONS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.payload.summary).toBe('authoritative jsonc output');
  });

  it('skips malformed ```json``` fence and accepts a later valid ```json``` or untagged fence', () => {
    const text = [
      '```json',
      '{not valid json at all}',
      '```',
      '```',
      '{"summary":"recovered from second fence","patches":[]}',
      '```',
    ].join('\n');

    const res = parseStorySyncResponse(text, BASE_OPTIONS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.payload.summary).toBe('recovered from second fence');
  });

  it('falls back to balanced-brace extraction in prose when all fenced blocks are non-JSON', () => {
    const text = [
      '```text',
      '示例章节摘录',
      '```',
      '真实输出如下：{"summary":"bare fallback ok","patches":[]}（结束）',
    ].join('\n');

    const res = parseStorySyncResponse(text, BASE_OPTIONS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.payload.summary).toBe('bare fallback ok');
  });

  it('returns ok=false cleanly when fenced blocks contain no valid JSON anywhere', () => {
    const text = '```text\n这里没有任何 JSON\n```';
    const res = parseStorySyncResponse(text, BASE_OPTIONS);
    expect(res.ok).toBe(false);
  });

  it('skips a fenced JSON array so it never shadows a valid JSON object in the prose body, and rejects array-only responses', () => {
    const arrayFenceThenObject = [
      '```json',
      '["note-a", "note-b"]',
      '```',
      '正式同步结果：{"summary":"object after array fence","patches":[]}',
    ].join('\n');
    const okRes = parseStorySyncResponse(arrayFenceThenObject, BASE_OPTIONS);
    expect(okRes.ok).toBe(true);
    if (!okRes.ok) return;
    expect(okRes.payload.summary).toBe('object after array fence');

    const arrayOnly = '```json\n["only-an-array"]\n```';
    const failRes = parseStorySyncResponse(arrayOnly, BASE_OPTIONS);
    expect(failRes.ok).toBe(false);
  });
});
