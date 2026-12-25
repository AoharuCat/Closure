import { describe, expect, it } from 'vitest';
import {
  createSisterStreamSanitizer,
  parseSisterToolCalls,
  stripSisterToolCallMarkup,
} from '@closure/creative-domains/runtime/deepInquiry/sisterStreamSanitizer';

function streamInChunks(text: string, chunkSize: number): string {
  const sanitizer = createSisterStreamSanitizer();
  let out = '';
  for (let i = 0; i < text.length; i += chunkSize) {
    out += sanitizer.push(text.slice(i, i + chunkSize));
  }
  out += sanitizer.flush();
  return out;
}

describe('sisterStreamSanitizer', () => {
  it('strips closed <sister_tool_call> tags across arbitrary chunk boundaries (including 1-char streaming)', () => {
    const raw =
      '前置正文。\n<sister_tool_call>{"tool":"doc_find","args":{"query":"a > b"}}</sister_tool_call>\n后续正文。';
    for (const size of [1, 2, 3, 5, 7, 13, 64]) {
      const streamed = streamInChunks(raw, size);
      expect(streamed).not.toContain('sister_tool_call');
      expect(streamed).not.toContain('doc_find');
      expect(streamed).toContain('前置正文。');
      expect(streamed).toContain('后续正文。');
    }
    expect(stripSisterToolCallMarkup(raw)).toBe('前置正文。\n\n后续正文。');
  });

  it('handles attribute, whitespace, mixed-case, and self-closing <sister_tool_call> variants', () => {
    const raw = [
      '段落一。',
      '<SISTER_TOOL_CALL id="1" data-note="x>y">{"tool":"web_search","args":{"query":"TFR WEF"}}</sister_tool_call   >',
      '<sister_tool_call   />',
      '段落二。',
    ].join('\n');
    expect(streamInChunks(raw, 3)).not.toContain('SISTER_TOOL_CALL');
    expect(stripSisterToolCallMarkup(raw)).toBe('段落一。\n\n段落二。');
  });

  it('suppresses unclosed streaming <sister_tool_call prefixes without leaking XML', () => {
    const sanitizer = createSisterStreamSanitizer();
    const out1 = sanitizer.push('正在分析……<sis');
    expect(out1).toBe('正在分析……');
    const out2 = sanitizer.push('ter_tool_call>{"tool":"request_help","args":{"reason":"缺口"}}');
    expect(out2).toBe('');
    expect(sanitizer.flush()).toBe('');

    expect(
      stripSisterToolCallMarkup('结论草稿。\n<sister_tool_call>{"tool":"doc_list","args":{}}'),
    ).toBe('结论草稿。');
    expect(stripSisterToolCallMarkup('纯前缀<sister_tool_call')).toBe('纯前缀');
    expect(stripSisterToolCallMarkup('<sister_tool_call>{"tool":"doc_list"}')).toBe('');
  });

  it('strips bare and fenced pure protocol JSON tool-call blocks while keeping normal JSON code blocks', () => {
    const bare =
      '正文开始。\n{"sisterToolCalls":[{"tool":"wiki_search","args":{"query":"foo } \\"bar\\""}}]}\n正文结束。';
    for (const size of [1, 4, 11]) {
      const streamed = streamInChunks(bare, size);
      expect(streamed).not.toContain('sisterToolCalls');
      expect(streamed).toContain('正文开始。');
      expect(streamed).toContain('正文结束。');
    }

    const fenced = [
      '说明段落。',
      '```json',
      '{',
      '  "sisterToolCalls": [{"tool": "web_search", "args": {"query": "WEF TFR"}}]',
      '}',
      '```',
      '正常收尾。',
    ].join('\n');
    expect(streamInChunks(fenced, 2)).not.toContain('sisterToolCalls');
    expect(stripSisterToolCallMarkup(fenced)).toBe('说明段落。\n正常收尾。');

    const singleToolCall = '前文\n{"toolCall":{"tool":"doc_list","args":{}}}\n后文';
    expect(stripSisterToolCallMarkup(singleToolCall)).toBe('前文\n\n后文');

    const normalCardJson = [
      '## 结论',
      '比较条件满足 `a < b` 且 `<details>折叠</details>` 正常显示。',
      '```json',
      '{"summary":"正常结论","citations":[{"docId":"d1","quote":"原文"}]}',
      '```',
    ].join('\n');
    expect(streamInChunks(normalCardJson, 3)).toBe(normalCardJson);
    expect(stripSisterToolCallMarkup(normalCardJson)).toBe(normalCardJson);
  });

  it('preserves non-matching tags like <sister_tool_caller> and double-angle <<sister_tool_call>', () => {
    expect(stripSisterToolCallMarkup('保留 <sister_tool_caller>ok</sister_tool_caller> 标签')).toBe(
      '保留 <sister_tool_caller>ok</sister_tool_caller> 标签',
    );
    expect(
      stripSisterToolCallMarkup(
        '前缀<<sister_tool_call>{"tool":"doc_list"}</sister_tool_call>后缀',
      ),
    ).toBe('前缀<后缀');
  });

  it('supports reset() between rounds and parseSisterToolCalls for XML & JSON variants', () => {
    const sanitizer = createSisterStreamSanitizer();
    expect(sanitizer.push('第1轮<sister_tool_call>{"tool":"doc_list"}')).toBe('第1轮');
    sanitizer.reset();
    expect(sanitizer.push('第2轮定稿。') + sanitizer.flush()).toBe('第2轮定稿。');

    const parsedXml = parseSisterToolCalls(
      '<sister_tool_call id="x">{"tool":"web_search","args":{"query":"TFR EADI"}}</sister_tool_call >',
    );
    expect(parsedXml).toEqual([{ tool: 'web_search', args: { query: 'TFR EADI' } }]);

    const parsedJson = parseSisterToolCalls(
      '```json\n{"sisterToolCalls":[{"tool":"wiki_read","args":{"title":"WEF","site":"enwiki"}}]}\n```',
    );
    expect(parsedJson).toEqual([{ tool: 'wiki_read', args: { title: 'WEF', site: 'enwiki' } }]);
  });

  it('strips orphan </sister_tool_call>, parses attributes containing >, suppresses truncated JSON key tails on flush, and parses prose-prefixed bare protocol JSON', () => {
    // 1. Orphan closing tags stripped across chunks while preserving ordinary closing HTML tags
    const orphan = '前段正文</sister_tool_call>中间</SISTER_TOOL_CALL  >保留</p>尾段';
    expect(streamInChunks(orphan, 1)).toBe('前段正文中间保留</p>尾段');
    expect(stripSisterToolCallMarkup(orphan)).toBe('前段正文中间保留</p>尾段');

    // 2. Quoted `>` inside tag attribute is parsed cleanly by parseSisterToolCalls
    const attrGt =
      '<sister_tool_call id="1" data-note="x>y">{"tool":"web_search","args":{"query":"TFR WEF"}}</sister_tool_call>';
    expect(parseSisterToolCalls(attrGt)).toEqual([
      { tool: 'web_search', args: { query: 'TFR WEF' } },
    ]);
    expect(stripSisterToolCallMarkup(attrGt)).toBe('');

    // 3. Truncated protocol JSON key tail suppressed on flush (both bare and fenced)
    expect(streamInChunks('正文开始{"sisterTool', 3)).toBe('正文开始');
    expect(streamInChunks('正文开始\n```json\n{"sisterTool', 4)).toBe('正文开始\n');
    expect(streamInChunks('正文开始{"toolCa', 2)).toBe('正文开始');
    expect(streamInChunks('孤立花括号{', 2)).toBe('孤立花括号{');

    // 4. Prose-prefixed bare protocol JSON is both parsed and stripped consistently
    const proseBareJson =
      '先检索相关资料。\n{"sisterToolCalls":[{"tool":"doc_find","args":{"query":"蒸汽税改"}}]}';
    expect(parseSisterToolCalls(proseBareJson)).toEqual([
      { tool: 'doc_find', args: { query: '蒸汽税改' } },
    ]);
    expect(stripSisterToolCallMarkup(proseBareJson)).toBe('先检索相关资料。');
  });
});
