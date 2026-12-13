import { describe, expect, it } from 'vitest';
import {
  workbenchDraftContentSchema,
  workbenchDraftSchema,
  workbenchDraftSummarySchema,
  workbenchDraftTypeSchema,
  type WorkbenchDraftType,
} from '../src/contracts/workbench';

describe('workbench draftType schema contract (P1-4)', () => {
  const baseContent = {
    id: 'draft-1',
    title: '暴雨夜交锋草稿',
    body: '雨滴敲在窗棂上。',
    status: 'candidate' as const,
    discussionRefs: [],
    excluded: false,
    deleted: false,
  };

  it('accepts optional draftType and keeps omitted backward compatibility', () => {
    const parsedDefault = workbenchDraftContentSchema.parse(baseContent);
    expect(parsedDefault.draftType).toBeUndefined();
    expect('draftType' in parsedDefault).toBe(false);

    const allowed: readonly WorkbenchDraftType[] = [
      'chapter_prose',
      'episode_outline',
      'setting_card',
      'general',
    ];
    for (const draftType of allowed) {
      expect(workbenchDraftTypeSchema.parse(draftType)).toBe(draftType);
      const withType = workbenchDraftContentSchema.parse({ ...baseContent, draftType });
      expect(withType.draftType).toBe(draftType);

      const full = workbenchDraftSchema.parse({
        ...withType,
        workId: 'work-1',
        sessionId: 'sess-1',
        version: 1,
        updatedAtMs: 1000,
      });
      expect(full.draftType).toBe(draftType);

      const { body: _body, ...summaryInput } = full;
      const summary = workbenchDraftSummarySchema.parse(summaryInput);
      expect(summary.draftType).toBe(draftType);
    }
  });

  it('rejects unknown draftType values under .strict()', () => {
    const res = workbenchDraftContentSchema.safeParse({
      ...baseContent,
      draftType: 'invalid_type',
    });
    expect(res.success).toBe(false);
  });
});
