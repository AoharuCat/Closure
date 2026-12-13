import { describe, expect, it } from 'vitest';
import {
  chapterFrontmatterInner,
  splitChapterFrontmatter,
} from '../src/contracts/chapter-frontmatter';
import {
  preserveChapterFrontmatter,
  stripChapterFrontmatter,
} from '../src/contracts/chapter-integration';
import { countManuscriptWords, stripLeadingFrontmatter } from '../src/utils/wordCount';

describe('Round 25 [Micro P1-1]: shared chapter frontmatter trailing horizontal whitespace', () => {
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
