import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CHARACTER_ARC_TYPES,
  CHARACTER_DESIGN_SCHOOL_IDS,
  recommendCharacterDesignSchools,
} from '@closure/shared-contracts';
import {
  DECON_RENSHE_CONTROLLED_TAG_GUIDE,
  enrichRensheCraftCardTags,
  loadDeconEntityRefsForAnonymization,
  projectDeconCharacterToSoulLens,
  sanitizeRensheCraftTextWithEntityGuard,
} from '@closure/creative-domains/decon/deconCharacterDesignBridge';
import * as p1ScopedStore from '@closure/creative-domains/decon/p1ScopedStore';
import { buildDeconP4SystemPrompt } from '@closure/creative-domains/decon/p4Questionnaires';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('deconCharacterDesignBridge', () => {
  it('scrubs Chinese aliases, locations, factions, items, and mixed-case ASCII proper nouns with zero residual leaks', () => {
    const raw =
      '林青衣（又名青衣客）在天玄宗遭遇叶寒舟，手握霜雪剑，而 kaelen 却与 Kaelen 的影子低语。';
    const result = sanitizeRensheCraftTextWithEntityGuard(raw, [
      { name: '林青衣', kind: 'character', aliases: ['青衣客'] },
      { name: '叶寒舟', kind: 'character' },
      { name: '天玄宗', kind: 'faction' },
      { name: '霜雪剑', kind: 'item' },
      { name: 'Kaelen', kind: 'character' },
    ]);

    expect(result.clean).toBe(true);
    expect(result.remainingLeaks).toEqual([]);
    expect(result.replacedCount).toBeGreaterThanOrEqual(6);
    expect(result.text).not.toContain('林青衣');
    expect(result.text).not.toContain('青衣客');
    expect(result.text).not.toContain('叶寒舟');
    expect(result.text).not.toContain('天玄宗');
    expect(result.text).not.toContain('霜雪剑');
    expect(result.text.toLowerCase()).not.toContain('kaelen');
    expect(result.text).toContain('[角色A]');
    expect(result.text).toContain('[势力1]');
    expect(result.text).toContain('[器物1]');
  });

  it('strips invalid school:/arc: tags, normalizes valid controlled tags, and keeps free craft tags', () => {
    const tags = enrichRensheCraftCardTags({
      dimensionId: 'renshe',
      tags: [
        '反差感',
        'school:BAD_TYPO',
        'school:DAILY_BOND_CHARM',
        'arc:not_real_arc',
        'arc:FLAT_IMPACT',
        'school:daily_bond_charm',
        '  群像张力  ',
      ],
    });

    expect(tags).toEqual(['反差感', 'school:daily_bond_charm', 'arc:flat_impact', '群像张力']);
  });

  it('backfills recommended school:* priors only for renshe cards missing valid school tags', () => {
    const expected = recommendCharacterDesignSchools({ genre: '规则怪谈', genreTags: ['悬疑'] });
    const rensheTags = enrichRensheCraftCardTags({
      dimensionId: 'renshe',
      tags: ['school:unknown_school', '悬疑'],
      genre: '规则怪谈',
    });
    for (const id of expected) {
      expect(rensheTags).toContain(`school:${id}`);
    }
    expect(rensheTags).not.toContain('school:unknown_school');

    const fallbackTags = enrichRensheCraftCardTags({
      dimensionId: 'renshe',
      tags: ['信息差'],
    });
    expect(fallbackTags).toContain('school:classic_dramatic_web');

    const nonRensheTags = enrichRensheCraftCardTags({
      dimensionId: 'huoke',
      tags: ['钩子'],
    });
    expect(nonRensheTags).toEqual(['钩子']);
  });

  it('projects P2 character canon into a frozen de-named read-only soul lens with arc inference', () => {
    const lens = projectDeconCharacterToSoulLens(
      {
        coreTrauma: '沈明月幼年亲眼目睹沧海阁倾覆，从此害怕亏欠任何人。',
        pillars: '哪怕被误解也要独自扛下沈明月视为责任的事。',
        voiceAnchors: '习惯反问并压低声音说“这账我来记”。',
        antiVoice: '绝不会撒娇示弱或高声喊口号。',
        neverDo: '绝不会出卖曾替沈明月挡过刀的同伴。',
        arc: '稳态冲击弧（Flat Arc）：信念不变却持续撼动沧海阁旧规。',
      },
      [
        { name: '沈明月', kind: 'character' },
        { name: '沧海阁', kind: 'faction' },
      ],
    );

    expect(Object.isFrozen(lens)).toBe(true);
    expect(lens.readOnly).toBe(true);
    expect(lens.clean).toBe(true);
    expect(lens.remainingLeaks).toEqual([]);
    expect(lens.inferredArcType).toBe('flat_impact');
    for (const val of [
      lens.coreTrauma,
      lens.pillars,
      lens.voiceAnchors,
      lens.antiVoice,
      lens.neverDo,
      lens.arc,
    ]) {
      expect(val).not.toBeNull();
      expect(val).not.toContain('沈明月');
      expect(val).not.toContain('沧海阁');
    }
  });

  it('includes controlled school:* and arc:* guidance in renshe questionnaire prompt', () => {
    const prompt = buildDeconP4SystemPrompt({ dimensionId: 'renshe', granularity: 'arc' });
    for (const schoolId of CHARACTER_DESIGN_SCHOOL_IDS) {
      expect(prompt).toContain(`school:${schoolId}`);
      expect(DECON_RENSHE_CONTROLLED_TAG_GUIDE).toContain(`school:${schoolId}`);
    }
    for (const arcId of CHARACTER_ARC_TYPES) {
      expect(prompt).toContain(`arc:${arcId}`);
      expect(DECON_RENSHE_CONTROLLED_TAG_GUIDE).toContain(`arc:${arcId}`);
    }
  });

  it('loads effective scoped p1a/p1c entities for partial-scope jobs and scrubs all original names', () => {
    const scopedJob = {
      jobId: 'decon-000000000777',
      materialRef: 'project:00001:mat-000000000777',
      derivedHash: `sha256:${'a'.repeat(64)}`,
      scope: { mode: 'head' as const, count: 12 },
    };
    const dictSpy = vi.spyOn(p1ScopedStore, 'getEffectiveDeconDictionary').mockReturnValue({
      materialRef: scopedJob.materialRef,
      derivedHash: scopedJob.derivedHash,
      entries: [{ name: '顾长风', type: 'person', confidence: 0.95 }],
    });
    const entSpy = vi.spyOn(p1ScopedStore, 'listEffectiveDeconEntities').mockReturnValue([
      {
        materialRef: scopedJob.materialRef,
        derivedHash: scopedJob.derivedHash,
        canonicalName: '陆离',
        type: 'person',
        aliases: ['青灯客'],
        mentions: [],
        audit: { method: 'llm', confidence: 0.9, sources: [] },
      } as never,
    ]);

    const refs = loadDeconEntityRefsForAnonymization(scopedJob);
    expect(dictSpy).toHaveBeenCalledWith(scopedJob.jobId, scopedJob);
    expect(entSpy).toHaveBeenCalledWith(scopedJob.jobId, scopedJob);

    const scrubbed = sanitizeRensheCraftTextWithEntityGuard(
      '顾长风用冷漠外壳遮掩陆离（又称青灯客）留下的旧伤。',
      refs,
    );
    expect(scrubbed.clean).toBe(true);
    expect(scrubbed.remainingLeaks).toEqual([]);
    expect(scrubbed.text).not.toContain('顾长风');
    expect(scrubbed.text).not.toContain('陆离');
    expect(scrubbed.text).not.toContain('青灯客');
  });
});
