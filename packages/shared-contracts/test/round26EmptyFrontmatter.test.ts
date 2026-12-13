import { describe, expect, it } from 'vitest';
import {
  chapterFrontmatterInner,
  splitChapterFrontmatter,
} from '../src/contracts/chapter-frontmatter';
import {
  preserveChapterFrontmatter,
  stripChapterFrontmatter,
} from '../src/contracts/chapter-integration';
import { parseChapterFrontmatterOrder } from '../src/contracts/chapter-ordering';
import { countManuscriptWords, stripLeadingFrontmatter } from '../src/utils/wordCount';

describe('Round 26 [Micro P1-3]: empty frontmatter (---\\n---\\n) + prose divider --- handling', () => {
  describe('chapter-frontmatter (splitChapterFrontmatter & chapterFrontmatterInner)', () => {
    it('closes empty frontmatter immediately on line 2 and never swallows prose up to a later --- divider', () => {
      const doc = '---\n---\n正文第一段\n---\n后文第二段';
      const split = splitChapterFrontmatter(doc);
      expect(split.frontmatter).toBe('---\n---\n');
      expect(split.body).toBe('正文第一段\n---\n后文第二段');
      expect(chapterFrontmatterInner(doc)).toBe('');
    });

    it('handles empty frontmatter with UTF-8 BOM, trailing horizontal whitespace, CRLF, and prose divider', () => {
      const doc = '\uFEFF---  \t\r\n--- \t \r\n正文第一段\r\n---\r\n后文第二段';
      const split = splitChapterFrontmatter(doc);
      expect(split.frontmatter).toBe('\uFEFF---  \t\r\n--- \t \r\n');
      expect(split.body).toBe('正文第一段\r\n---\r\n后文第二段');
      expect(chapterFrontmatterInner(doc)).toBe('');
    });

    it('handles empty frontmatter closed at EOF without trailing newline', () => {
      expect(splitChapterFrontmatter('---\n---')).toEqual({
        frontmatter: '---\n---',
        body: '',
      });
      expect(chapterFrontmatterInner('---\n---')).toBe('');

      const bomEof = '\uFEFF--- \t\r\n---  \t';
      expect(splitChapterFrontmatter(bomEof)).toEqual({
        frontmatter: bomEof,
        body: '',
      });
      expect(chapterFrontmatterInner(bomEof)).toBe('');
    });

    it('handles blank-line-only and non-empty frontmatter followed by prose --- divider', () => {
      const blankLineDoc = '---\n\n---\n第一段\n---\n第二段';
      expect(splitChapterFrontmatter(blankLineDoc)).toEqual({
        frontmatter: '---\n\n---\n',
        body: '第一段\n---\n第二段',
      });
      expect(chapterFrontmatterInner(blankLineDoc)).toBe('');

      const nonEmptyDoc = '---\norder: 2\n---\n第一段\n---\n第二段';
      expect(splitChapterFrontmatter(nonEmptyDoc)).toEqual({
        frontmatter: '---\norder: 2\n---\n',
        body: '第一段\n---\n第二段',
      });
      expect(chapterFrontmatterInner(nonEmptyDoc)).toBe('order: 2');
    });

    it('never reads order metadata from prose after an empty frontmatter block', () => {
      const doc = '---\n---\norder: 99\n---\n正文';
      expect(parseChapterFrontmatterOrder(doc)).toBeNull();
    });

    it('preserves existing null behavior for unclosed leading --- or malformed fences', () => {
      expect(splitChapterFrontmatter('---\n普通正文没有闭合分隔线')).toEqual({
        frontmatter: null,
        body: '---\n普通正文没有闭合分隔线',
      });
      expect(chapterFrontmatterInner('---\n普通正文没有闭合分隔线')).toBeNull();

      expect(splitChapterFrontmatter('---')).toEqual({ frontmatter: null, body: '---' });
      expect(splitChapterFrontmatter('---extra\n---\n正文').frontmatter).toBeNull();
      expect(splitChapterFrontmatter('---\n---not-a-fence\n正文').frontmatter).toBeNull();
      expect(splitChapterFrontmatter('\n---\n---\n正文').frontmatter).toBeNull();
    });
  });

  describe('chapter-integration (preserveChapterFrontmatter & stripChapterFrontmatter)', () => {
    it('preserveChapterFrontmatter preserves only the empty frontmatter fence, not prose before a --- divider', () => {
      const existing = '---\n---\n旧第一段\n---\n旧第二段';
      expect(preserveChapterFrontmatter(existing, '新正文')).toBe('---\n---\n新正文');

      const existingBomCrlf = '\uFEFF---  \r\n--- \t\r\n旧第一段\r\n---\r\n旧第二段';
      expect(preserveChapterFrontmatter(existingBomCrlf, '新正文')).toBe(
        '\uFEFF---  \r\n--- \t\r\n新正文',
      );
    });

    it('preserveChapterFrontmatter does not double-prepend when new content starts with empty frontmatter', () => {
      const existing = '---\norder: 4\n---\n旧正文';
      const next = '---\n---\n新第一段\n---\n新第二段';
      expect(preserveChapterFrontmatter(existing, next)).toBe(next);
    });

    it('preserveChapterFrontmatter handles EOF-closed empty frontmatter cleanly', () => {
      expect(preserveChapterFrontmatter('---\n---', '新正文')).toBe('---\n---\n新正文');
      expect(preserveChapterFrontmatter('---\n---', '')).toBe('---\n---');
    });

    it('stripChapterFrontmatter strips empty frontmatter without swallowing prose before a --- divider', () => {
      expect(stripChapterFrontmatter('---\n---\n第一段正文\n---\n第二段后文')).toBe(
        '第一段正文\n---\n第二段后文',
      );
      expect(
        stripChapterFrontmatter('\uFEFF---  \t\r\n--- \t \r\n第一段正文\r\n---\r\n第二段后文'),
      ).toBe('第一段正文\r\n---\r\n第二段后文');
      expect(stripChapterFrontmatter('---\n---')).toBe('');
      expect(stripChapterFrontmatter('\uFEFF--- \r\n---  ')).toBe('');
      expect(stripChapterFrontmatter('\uFEFF---\n无闭合分隔线的普通文本')).toBe(
        '---\n无闭合分隔线的普通文本',
      );
    });
  });

  describe('wordCount downstream consistency (stripLeadingFrontmatter & countManuscriptWords)', () => {
    it('retains prose between empty frontmatter and a prose --- divider when counting words', () => {
      const doc = '---\n---\n四字正文\n---\n后四文字';
      expect(stripLeadingFrontmatter(doc)).toBe('四字正文\n---\n后四文字');
      expect(countManuscriptWords(doc)).toBe(8);
    });
  });
});
