import { describe, expect, it } from 'vitest';
import { chapterSchema, novelSchema, projectDocumentSchema } from '../src/contracts/project';

describe('BLOCKER-2: chapterSchema & projectDocumentSchema dual-track fields', () => {
  it('parses and preserves all 8 dual-track optional fields on chapterSchema without stripping', () => {
    const rawChapter = {
      id: 'ch-0012-5',
      title: '雨夜屏风后',
      sort_order: 125,
      summary: '承接第十二章雨夜密谈后的私密番外',
      status: 'draft' as const,
      word_count: 3200,
      chapter_kind: 'interlude_bonus' as const,
      display_number: '12.5',
      distribution_mode: 'internal_unlocked' as const,
      canon_memory_policy: 'facts_only_sanitized' as const,
      unlocked_rating_ceiling: {
        sex: 'S3' as const,
        violence: 'V1' as const,
      },
      source_mainline_chapter_id: 'ch-0012',
      candidate_titles: ['雨夜屏风后', '红烛映寒窗'],
      sanitized_fact_summary: '两人在雨夜确认彼此同盟心意，并交出双鱼玉佩信物。',
      sections: [
        {
          id: 'sec-1',
          sort_order: 0,
          content_file: 'chapters/ch-0012-5.md',
          word_count: 3200,
        },
      ],
    };

    const parsed = chapterSchema.parse(rawChapter);
    expect(parsed.chapter_kind).toBe('interlude_bonus');
    expect(parsed.display_number).toBe('12.5');
    expect(parsed.distribution_mode).toBe('internal_unlocked');
    expect(parsed.canon_memory_policy).toBe('facts_only_sanitized');
    expect(parsed.unlocked_rating_ceiling).toEqual({ sex: 'S3', violence: 'V1' });
    expect(parsed.source_mainline_chapter_id).toBe('ch-0012');
    expect(parsed.candidate_titles).toEqual(['雨夜屏风后', '红烛映寒窗']);
    expect(parsed.sanitized_fact_summary).toBe('两人在雨夜确认彼此同盟心意，并交出双鱼玉佩信物。');

    const parsedNovel = novelSchema.parse({
      chapters: [
        {
          id: 'ch-0012',
          title: '雨夜密谈',
          sort_order: 120,
          sections: [],
        },
        rawChapter,
      ],
    });
    expect(parsedNovel.chapters[0]?.chapter_kind).toBeUndefined();
    expect(parsedNovel.chapters[1]?.display_number).toBe('12.5');
    expect(parsedNovel.chapters[1]?.sanitized_fact_summary).toBe(
      '两人在雨夜确认彼此同盟心意，并交出双鱼玉佩信物。',
    );
  });

  it('round-trips dual-track chapter metadata through projectDocumentSchema', () => {
    const now = '2026-11-15T00:00:00.000Z';
    const doc = projectDocumentSchema.parse({
      meta: {
        id: 'proj-dual-track',
        name: '双轨契约验证书',
        type: 'novel',
        version: 1,
        created_at: now,
        updated_at: now,
      },
      novel: {
        chapters: [
          {
            id: 'ch-12-5',
            title: '暗香浮动',
            sort_order: 1,
            chapter_kind: 'interlude_bonus',
            display_number: '12.5',
            distribution_mode: 'internal_unlocked',
            canon_memory_policy: 'facts_only_sanitized',
            unlocked_rating_ceiling: { sex: 'S4', violence: 'V2' },
            source_mainline_chapter_id: 'ch-12',
            candidate_titles: ['暗香浮动'],
            sanitized_fact_summary: '主角取得密室暗格钥匙。',
            sections: [],
          },
        ],
      },
      storyboard: {
        shots: [],
      },
    });

    const ch = doc.novel?.chapters[0];
    expect(ch?.chapter_kind).toBe('interlude_bonus');
    expect(ch?.display_number).toBe('12.5');
    expect(ch?.distribution_mode).toBe('internal_unlocked');
    expect(ch?.canon_memory_policy).toBe('facts_only_sanitized');
    expect(ch?.unlocked_rating_ceiling).toEqual({ sex: 'S4', violence: 'V2' });
    expect(ch?.source_mainline_chapter_id).toBe('ch-12');
    expect(ch?.candidate_titles).toEqual(['暗香浮动']);
    expect(ch?.sanitized_fact_summary).toBe('主角取得密室暗格钥匙。');
  });
});
