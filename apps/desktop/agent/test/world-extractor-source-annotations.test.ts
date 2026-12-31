import { describe, expect, it } from 'vitest';
import { parseAxisExtraction } from '../src/nodes/world-extractor-node';

const SAMPLE_PROSE = [
  '林疏推开潮湿的铁门，听见钟声敲响第三下。',
  '他把青铜钥匙藏进窗台下的暗格，又重复低声念了一句“风起”。',
  '远处的走廊尽头再次传来低语：“风起”。',
].join('\n');

describe('parseAxisExtraction optional sourceAnnotations tolerance and unique realignment', () => {
  it('mechanically realigns a unique verbatim quote off by +-1 UTF-16 char when prose is supplied', () => {
    const quote = '把青铜钥匙藏进窗台下的暗格';
    const exactStart = SAMPLE_PROSE.indexOf(quote);
    expect(exactStart).toBeGreaterThan(0);

    const payload = JSON.stringify({
      storyTime: 12,
      title: '铁门与钥匙',
      subjects: [{ id: 'char_lin', type: 'character', name: '林疏' }],
      patches: [
        {
          subjectId: 'char_lin',
          path: '/inventory/bronze_key',
          op: 'replace',
          value: 'hidden_in_windowsill',
          summary: '将青铜钥匙藏入窗台暗格',
        },
      ],
      sourceAnnotations: [
        {
          id: 'ann-off-by-one',
          source: {
            quote,
            bodyStart: exactStart - 1,
            bodyEnd: exactStart + quote.length, // length mismatch by +1 char
          },
          worldPatch: {
            patchIndex: 0,
            domain: 'world-fact',
          },
        },
      ],
    });

    const parsed = parseAxisExtraction(payload, 'physical', SAMPLE_PROSE);
    expect(parsed.subjects).toHaveLength(1);
    expect(parsed.patches).toHaveLength(1);
    expect(parsed.sourceAnnotations).toHaveLength(1);
    expect(parsed.sourceAnnotations?.[0]?.source).toEqual({
      quote,
      bodyStart: exactStart,
      bodyEnd: exactStart + quote.length,
    });
  });

  it('drops duplicate/missing-quote or malformed annotations individually while keeping valid annotations, subjects, and patches', () => {
    const uniqueQuote = '听见钟声敲响第三下';
    const uniqueStart = SAMPLE_PROSE.indexOf(uniqueQuote);
    const dupQuote = '风起';
    const dupStart = SAMPLE_PROSE.indexOf(dupQuote);

    const payload = JSON.stringify({
      storyTime: 12,
      title: '铁门与钥匙',
      subjects: [{ id: 'char_lin', type: 'character', name: '林疏' }],
      patches: [
        {
          subjectId: 'char_lin',
          path: '/location',
          op: 'replace',
          value: 'iron_gate',
          summary: '推开铁门',
        },
      ],
      sourceAnnotations: [
        // Valid annotation should survive
        {
          id: 'ann-valid',
          source: {
            quote: uniqueQuote,
            bodyStart: uniqueStart,
            bodyEnd: uniqueStart + uniqueQuote.length,
          },
          worldPatch: { patchIndex: 0, domain: 'world-fact' },
        },
        // Duplicate quote with off-by-1 span must NOT be fabricated/guessed -> dropped
        {
          id: 'ann-dup-off-by-one',
          source: {
            quote: dupQuote,
            bodyStart: dupStart,
            bodyEnd: dupStart + dupQuote.length + 1,
          },
          worldPatch: { patchIndex: 0, domain: 'world-fact' },
        },
        // Missing quote not in prose with off-by-1 span -> dropped
        {
          id: 'ann-missing-quote',
          source: {
            quote: '这段文字根本不在正文里',
            bodyStart: 0,
            bodyEnd: 5,
          },
          worldPatch: { patchIndex: 0, domain: 'world-fact' },
        },
        // Malformed cognition missing claim.subjectId -> dropped
        {
          id: 'ann-bad-cognition',
          source: {
            quote: uniqueQuote,
            bodyStart: uniqueStart,
            bodyEnd: uniqueStart + uniqueQuote.length,
          },
          cognition: {
            characterSubjectId: 'char_lin',
            claim: { path: '/knows/bell', value: true },
            acquisition: {
              source: {
                quote: uniqueQuote,
                bodyStart: uniqueStart,
                bodyEnd: uniqueStart + uniqueQuote.length,
              },
            },
          },
        },
      ],
    });

    const parsed = parseAxisExtraction(payload, 'physical', SAMPLE_PROSE);
    expect(parsed.subjects).toHaveLength(1);
    expect(parsed.patches).toHaveLength(1);
    expect(parsed.sourceAnnotations?.map((item) => item.id)).toEqual(['ann-valid']);
  });

  it('keeps the patch-array index-drift guard intact when a valid worldPatch annotation survives', () => {
    const quote = '听见钟声敲响第三下';
    const start = SAMPLE_PROSE.indexOf(quote);
    const payload = JSON.stringify({
      storyTime: 12,
      title: '索引漂移守卫',
      subjects: [],
      patches: [
        { invalid: true },
        {
          subjectId: 'char_lin',
          path: '/location',
          op: 'replace',
          value: 'iron_gate',
          summary: '推开铁门',
        },
      ],
      sourceAnnotations: [
        {
          id: 'ann-patch-0',
          source: { quote, bodyStart: start, bodyEnd: start + quote.length },
          worldPatch: { patchIndex: 0, domain: 'world-fact' },
        },
      ],
    });

    expect(() => parseAxisExtraction(payload, 'physical', SAMPLE_PROSE)).toThrow(
      'source-annotation-patch-array-unqualified',
    );
  });

  it('handles equal-length shifted spans: realigns unique quote, drops duplicate and missing quotes', () => {
    const uniqueQuote = '把青铜钥匙藏进窗台下的暗格';
    const uniqueStart = SAMPLE_PROSE.indexOf(uniqueQuote);
    const dupQuote = '风起';
    const dupStart = SAMPLE_PROSE.indexOf(dupQuote);
    const missingQuote = '不存在的句子';

    const payload = JSON.stringify({
      storyTime: 12,
      title: '等长偏移校验',
      subjects: [{ id: 'char_lin', type: 'character', name: '林疏' }],
      patches: [
        {
          subjectId: 'char_lin',
          path: '/inventory/bronze_key',
          op: 'replace',
          value: 'hidden',
          summary: '藏钥匙',
        },
      ],
      sourceAnnotations: [
        // Equal-length span shifted by +1 char on a unique quote -> realigned & kept
        {
          id: 'ann-shifted-unique',
          source: {
            quote: uniqueQuote,
            bodyStart: uniqueStart + 1,
            bodyEnd: uniqueStart + 1 + uniqueQuote.length,
          },
          worldPatch: { patchIndex: 0, domain: 'world-fact' },
        },
        // Equal-length span shifted by +1 char on a duplicate quote -> dropped (never guessed)
        {
          id: 'ann-shifted-dup',
          source: {
            quote: dupQuote,
            bodyStart: dupStart + 1,
            bodyEnd: dupStart + 1 + dupQuote.length,
          },
          worldPatch: { patchIndex: 0, domain: 'world-fact' },
        },
        // Equal-length span for text not present in prose -> dropped after prose-slice check
        {
          id: 'ann-shifted-missing',
          source: {
            quote: missingQuote,
            bodyStart: 0,
            bodyEnd: missingQuote.length,
          },
          worldPatch: { patchIndex: 0, domain: 'world-fact' },
        },
      ],
    });

    const parsed = parseAxisExtraction(payload, 'physical', SAMPLE_PROSE);
    expect(parsed.subjects).toHaveLength(1);
    expect(parsed.patches).toHaveLength(1);
    expect(parsed.sourceAnnotations).toHaveLength(1);
    expect(parsed.sourceAnnotations?.[0]).toMatchObject({
      id: 'ann-shifted-unique',
      source: {
        quote: uniqueQuote,
        bodyStart: uniqueStart,
        bodyEnd: uniqueStart + uniqueQuote.length,
      },
    });
  });
});
