import { describe, expect, it } from 'vitest';
import {
  CHAPTER_AUTHOR_PROVENANCES,
  parseChapterAuthorProvenance,
  splitChapterFrontmatter,
  withChapterAuthorProvenance,
} from '../src/index';

describe('chapter-frontmatter author_provenance contract', () => {
  it('parses all valid provenances with BOM, CRLF, quotes, and inline comments', () => {
    expect(CHAPTER_AUTHOR_PROVENANCES).toEqual(['ai_generated', 'human_edited', 'human_locked']);
    expect(
      parseChapterAuthorProvenance('---\norder: 1\nauthor_provenance: human_locked\n---\n正文'),
    ).toBe('human_locked');
    expect(
      parseChapterAuthorProvenance(
        '\uFEFF---\r\norder: 2\r\nauthor_provenance: "human_edited" # author tweak\r\n---\r\n正文',
      ),
    ).toBe('human_edited');
    expect(
      parseChapterAuthorProvenance(
        "---\nauthor_provenance: 'ai_generated'   # auto\nrating_scope: adult_only\n---\nBody",
      ),
    ).toBe('ai_generated');
  });

  it('returns undefined for missing frontmatter, indented nested keys, or invalid values', () => {
    expect(parseChapterAuthorProvenance('# Pure body\nauthor_provenance: human_locked')).toBe(
      undefined,
    );
    expect(parseChapterAuthorProvenance('---\norder: 0\n---\n正文')).toBe(undefined);
    expect(parseChapterAuthorProvenance('---\nauthor_provenance: invalid_mode\n---\n正文')).toBe(
      undefined,
    );
    expect(
      parseChapterAuthorProvenance('---\nmeta:\n  author_provenance: human_locked\n---\n'),
    ).toBe(undefined);
    expect(parseChapterAuthorProvenance('---\nauthor_provenance: "human_locked" junk\n---\n')).toBe(
      undefined,
    );
  });

  it('preserves order, rating_scope, BOM, CRLF, and body byte-for-byte when inserting or updating', () => {
    const src =
      '\uFEFF---\r\norder: 7\r\nrating_scope: adult_only\r\ncustom_note: keep me\r\n---\r\n\r\n# 第七章\r\n正文第一段。\r\n';
    const inserted = withChapterAuthorProvenance(src, 'human_locked');
    expect(inserted).toBe(
      '\uFEFF---\r\norder: 7\r\nrating_scope: adult_only\r\ncustom_note: keep me\r\nauthor_provenance: human_locked\r\n---\r\n\r\n# 第七章\r\n正文第一段。\r\n',
    );
    expect(parseChapterAuthorProvenance(inserted)).toBe('human_locked');
    expect(withChapterAuthorProvenance(inserted, 'human_locked')).toBe(inserted);

    const updated = withChapterAuthorProvenance(inserted, 'human_edited');
    expect(updated).toBe(
      '\uFEFF---\r\norder: 7\r\nrating_scope: adult_only\r\ncustom_note: keep me\r\nauthor_provenance: human_edited\r\n---\r\n\r\n# 第七章\r\n正文第一段。\r\n',
    );
    expect(splitChapterFrontmatter(updated).body).toBe(splitChapterFrontmatter(src).body);
  });

  it('handles empty frontmatter and body-only chapters cleanly while preserving BOM and EOL', () => {
    const emptyFm = '---\n---\n# 空头章\n';
    const withEmptyFm = withChapterAuthorProvenance(emptyFm, 'ai_generated');
    expect(withEmptyFm).toBe('---\nauthor_provenance: ai_generated\n---\n# 空头章\n');
    expect(parseChapterAuthorProvenance(withEmptyFm)).toBe('ai_generated');

    const bodyOnlyBom = '\uFEFF# 第一章\r\n正文\r\n';
    const added = withChapterAuthorProvenance(bodyOnlyBom, 'human_locked');
    expect(added).toBe(
      '\uFEFF---\r\nauthor_provenance: human_locked\r\n---\r\n# 第一章\r\n正文\r\n',
    );
    expect(parseChapterAuthorProvenance(added)).toBe('human_locked');
    expect(splitChapterFrontmatter(added).body).toBe('# 第一章\r\n正文\r\n');
  });
});
