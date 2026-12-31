import { describe, expect, it } from 'vitest';
import { chapterChunkSchema } from '../src';
import { buildChunkIndexText } from '../src/server';

describe('buildChunkIndexText — 索引组料 contextual prefix（零编造）', () => {
  it('synopsis 非空：前缀格式钉死 [梗概：…] + 换行 + 原文', () => {
    expect(buildChunkIndexText('正文段。', '他回到了当铺。')).toBe(
      '[梗概：他回到了当铺。]\n正文段。',
    );
  });

  it('synopsis 首尾空白 trim 后使用（组料规范化，chunkText 原文不动）', () => {
    expect(buildChunkIndexText('正文段。', '  前后带空白。\n ')).toBe(
      '[梗概：前后带空白。]\n正文段。',
    );
  });

  it.each([
    ['undefined', undefined],
    ['空串', ''],
    ['纯空白', '   \n\t '],
  ])('synopsis %s → chunkText 原样（退化空前缀，不造章号章名）', (_label, synopsis) => {
    expect(buildChunkIndexText('正文段。', synopsis)).toBe('正文段。');
  });
});

describe('chapterChunkSchema — degenerate additive（二态纪律）', () => {
  it('正常 chunk 无 degenerate 键（parse 后 undefined）；硬切 chunk 标 true', () => {
    const base = { index: 0, paraStart: 0, paraEnd: 1, charStart: 0, charEnd: 10, text: 'x' };
    expect(chapterChunkSchema.parse(base).degenerate).toBeUndefined();
    expect(chapterChunkSchema.parse({ ...base, degenerate: true }).degenerate).toBe(true);
  });
});
