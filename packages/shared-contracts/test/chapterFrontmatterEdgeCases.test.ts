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

describe('shared chapter frontmatter trailing horizontal whitespace', () => {
  describe('chapter-frontmatter (FRONTMATTER_RE)', () => {
    it('recognizes closing --- with trailing spaces/tabs under LF, CRLF, BOM, and EOF', () => {
      const adultLf =
        '---  \norder: 12\ndistribution_mode: internal_unlocked\nrating_scope: adult_only\n---   \t \n正文开始';
      const splitLf = splitChapterFrontmatter(adultLf);
      expect(splitLf.frontmatter).toBe(
        '---  \norder: 12\ndistribution_mode: internal_unlocked\nrating_scope: adult_only\n---   \t \n',
      );
      expect(splitLf.body).toBe('正文开始');
      expect(chapterFrontmatterInner(adultLf)).toContain('distribution_mode: internal_unlocked');
      expect(chapterFrontmatterInner(adultLf)).toContain('rating_scope: adult_only');

      const adultCrlfBom =
        '\uFEFF---\t\r\norder: 5\r\nrating_scope: adult_only\r\n---  \t\r\n成人章正文';
      const splitCrlf = splitChapterFrontmatter(adultCrlfBom);
      expect(splitCrlf.frontmatter).not.toBeNull();
      expect(splitCrlf.body).toBe('成人章正文');
      expect(chapterFrontmatterInner(adultCrlfBom)).toContain('rating_scope: adult_only');

      const eofClosing = '---\norder: 3\n---   ';
      const splitEof = splitChapterFrontmatter(eofClosing);
      expect(splitEof.frontmatter).toBe(eofClosing);
      expect(splitEof.body).toBe('');
    });

    it('rejects malformed delimiters with trailing non-whitespace characters', () => {
      const badClosing = '---\norder: 1\n---not-a-fence\n正文';
      expect(splitChapterFrontmatter(badClosing).frontmatter).toBeNull();
      expect(chapterFrontmatterInner(badClosing)).toBeNull();

      const badOpening = '---extra\norder: 1\n---\n正文';
      expect(splitChapterFrontmatter(badOpening).frontmatter).toBeNull();
    });
  });

  describe('chapter-integration (CHAPTER_FILE_FRONTMATTER_RE)', () => {
    it('preserves existing YAML frontmatter verbatim when closing --- has trailing spaces/tabs', () => {
      const existing = '--- \norder: 7\ndistribution_mode: internal_unlocked\n---  \t\n旧正文';
      const rewritten = preserveChapterFrontmatter(existing, '# 第七章\n\n新正文');
      expect(rewritten).toBe(
        '--- \norder: 7\ndistribution_mode: internal_unlocked\n---  \t\n# 第七章\n\n新正文',
      );
    });

    it('does not double-prepend frontmatter when new content also has trailing spaces on closing ---', () => {
      const existing = '---\norder: 7\n--- \n旧正文';
      const next = '---\norder: 7\n---\t \n新正文';
      expect(preserveChapterFrontmatter(existing, next)).toBe(next);
    });

    it('strips frontmatter cleanly when opening/closing --- carry trailing horizontal whitespace', () => {
      const raw = '\uFEFF---  \r\norder: 9\r\n--- \t \r\n纯粹正文内容';
      expect(stripChapterFrontmatter(raw)).toBe('纯粹正文内容');
    });
  });

  describe('wordCount (EMPTY_FRONTMATTER_RE & stripLeadingFrontmatter)', () => {
    it('strips empty frontmatter with BOM and trailing spaces/tabs on both fences', () => {
      expect(stripLeadingFrontmatter('---  \n--- \t \n你好世界')).toBe('你好世界');
      expect(countManuscriptWords('---  \n--- \t \n你好世界')).toBe(4);

      expect(stripLeadingFrontmatter('\uFEFF---\t\r\n---  \r\n四字正文')).toBe('四字正文');
      expect(countManuscriptWords('\uFEFF---\t\r\n---  \r\n四字正文')).toBe(4);

      expect(stripLeadingFrontmatter('--- \n---   ')).toBe('');
      expect(countManuscriptWords('--- \n---   ')).toBe(0);
    });

    it('strips non-empty frontmatter with trailing horizontal whitespace before counting', () => {
      const doc = '---\t\norder: 1\ndistribution_mode: internal_unlocked\n---   \n五字测试文';
      expect(stripLeadingFrontmatter(doc)).toBe('五字测试文');
      expect(countManuscriptWords(doc)).toBe(5);
    });
  });
});

describe('empty frontmatter (---\\n---\\n) + prose divider --- handling', () => {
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
