import { describe, expect, it } from 'vitest';
import {
  countManuscriptStats,
  countManuscriptWords,
  countMarkup,
  countTextStats,
  stripFrontmatterAndMarkup,
  stripLeadingFrontmatter,
} from '../src/utils/wordCount';

describe('shared-contracts wordCount utilities', () => {
  it('strips leading YAML frontmatter (including BOM and CRLF) before counting', () => {
    const raw =
      '\uFEFF---\r\norder: 1\r\nchapter_kind: interlude_bonus\r\ndisplay_number: "12.5"\r\n---\r\n正文十个字测试一下吧';
    expect(stripLeadingFrontmatter(raw)).toBe('正文十个字测试一下吧');
    expect(countManuscriptWords(raw)).toBe(10);
    expect(countManuscriptStats(raw).chars).toBe(10);
  });

  it('handles empty frontmatter block without leaking delimiters', () => {
    const raw = '---\n---\n你好世界';
    expect(stripLeadingFrontmatter(raw)).toBe('你好世界');
    expect(countManuscriptWords(raw)).toBe(4);
  });

  it('strips real HTML tags and comments while preserving web-novel angle-bracket prose', () => {
    const webNovel = '<p>他抬头看见<系统提示：获得经验值 100>！</p><!-- hidden comment -->';
    const cleaned = stripFrontmatterAndMarkup(webNovel);
    expect(cleaned).toContain('<系统提示：获得经验值 100>');
    expect(cleaned).not.toContain('<p>');
    expect(cleaned).not.toContain('hidden comment');
    // CJK: 他抬头看见系统提示获得经验值 (14) + 100 (1) = 15
    expect(countManuscriptWords(webNovel)).toBe(15);
  });

  it('preserves math/comparison angle brackets and non-HTML tags', () => {
    const text = 'x < y and y > z, <Boss> appeared';
    expect(countManuscriptWords(text)).toBe(7); // x, y, and, y, z, Boss, appeared
  });

  it('counts English, European accented Latin, Russian Cyrillic, Japanese, and Korean accurately', () => {
    expect(countManuscriptWords("Hello, world! Don't stop state-of-the-art.")).toBe(5);
    expect(countManuscriptWords("L'été à São Paulo, über-gut!")).toBe(5);
    expect(countManuscriptWords('Привет, мир! Это из-за теста.')).toBe(5);
    expect(countManuscriptWords('吾輩は猫である。名前はまだ無い。')).toBe(14);
    expect(countManuscriptWords('안녕하세요 세계 123')).toBe(8);
  });

  it('strips Markdown headings, links, images, bold, and code markers without counting URLs', () => {
    const md =
      '# 第一章 起始\n\n**加粗**与[链接](https://example.com/very/long/url)和![图](a/b.png)';
    // 第一章(3) 起始(2) 加粗(2) 与(1) 链接(2) 和(1) 图(1) = 12
    expect(countManuscriptWords(md)).toBe(12);
    expect(countMarkup(md)).toEqual(countManuscriptStats(md));
  });

  it('returns zeroed stats for empty or whitespace-only text', () => {
    expect(countTextStats('')).toEqual({
      chars: 0,
      totalChars: 0,
      cjkChars: 0,
      words: 0,
      lines: 0,
      paragraphs: 0,
    });
    expect(countManuscriptStats('---\norder: 0\n---\n   \n  ').words).toBe(0);
  });
});
