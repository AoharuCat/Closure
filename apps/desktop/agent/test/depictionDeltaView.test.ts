import { describe, expect, it } from 'vitest';
import type {
  AssetCard,
  AuthorObsessionItem,
  ProjectStyleExemplarLibrary,
} from '@closure/shared-contracts';
import {
  GRAVITY_INVARIANT_COLD_CONSTRAINT,
  compileDepictionDeltaView,
  computeRecentIndulgenceMetrics,
  extractFoldableDepictionSlots,
} from '../src/nodes/depictionDeltaView';
import type { DepictionExposurePort } from '../src/nodes/depictionExposurePort';
import { compileStyleExemplarPromptBundle } from '../src/writing-rules/styleExemplarCompiler';
import {
  buildStyleYieldAuditNotice,
  isProtectedCoreSlot,
  resolveRelaxedAuditDimensionsFromArtifacts,
  TAVERN_RELAXED_AUDIT_DIMENSIONS_ARTIFACT_KEY,
  TAVERN_SOVEREIGNTY_ARTIFACT_KEY,
} from '../src/runtime/tavernSovereignty';

function makeHeroCard(overrides: Partial<AssetCard> = {}): AssetCard {
  return {
    id: 'char-hero',
    name: '林昭',
    type: 'character',
    summary: '主角自由文本摘要绝不可折叠',
    characterTier: 'S',
    appearance: {
      visualSignature: '左眉微疤、墨色长风衣',
      attireAndDemeanor: '散漫佛系',
      habitualGesture: '指腹摩挲刀柄',
      ironicProp: '缠布长刀',
      idleActions: ['靠门框看天'],
    },
    abilities: { core: '绝密剑技绝不可折叠' },
    voice: { speechStyle: '简短冷幽默' },
    ...overrides,
  } as unknown as AssetCard;
}

function makeMinorCard(): AssetCard {
  return {
    id: 'char-guard',
    name: '门卫老周',
    type: 'character',
    characterTier: 'C',
    appearance: { visualSignature: '独眼铁甲卫' },
  } as unknown as AssetCard;
}

function makePort(
  overrides: Partial<
    Awaited<ReturnType<DepictionExposurePort['queryChapterExposureContext']>>
  > = {},
): DepictionExposurePort {
  return {
    async queryChapterExposureContext() {
      return {
        backfillProgress: { done: 10, total: 10 },
        entries: [],
        indulgenceRecentHits: {},
        ...overrides,
      };
    },
    async scanPostWriteSimilarity() {
      return { semanticChannelDegraded: false, topPairs: [] };
    },
  };
}

describe('depictionDeltaView (RFC v6 §1.1–1.2)', () => {
  it('extracts ONLY the 5 foldable character slots or prop appearance, never summary/abilities/secrets/localRules', () => {
    const slots = extractFoldableDepictionSlots(makeHeroCard());
    expect(slots.map((s) => s.slot)).toEqual([
      'visualSignature',
      'attireAndDemeanor',
      'habitualGesture',
      'ironicProp',
      'idleActions',
    ]);
    const joined = slots.map((s) => s.text).join(' ');
    expect(joined).not.toContain('绝不可折叠');
  });

  it('folds fresh entities with gravity invariant cold constraint, voice anchor, and clipped excerpt', async () => {
    const longExcerpt = '她斜倚廊柱，墨色风衣垂地，眼神懒散却盯着门缝里每一步落脚声。'.repeat(4);
    const res = await compileDepictionDeltaView({
      projectDir: '/tmp/proj',
      chapterId: 'ch-05',
      onStageEntities: [makeHeroCard()],
      ratingScope: 'general',
      povKind: 'author',
      port: makePort({
        entries: [
          {
            entityId: 'char-hero',
            facetId: 'f1',
            facetKind: 'visualSignature',
            state: 'fresh',
            narrativeDistance: 2,
            lastChapterId: 'ch-03',
            lastExcerpt: longExcerpt,
          },
        ],
      }),
    });

    expect(res.entities[0]?.folded).toBe(true);
    expect(res.entities[0]?.reason).toBe('folded_fresh');
    expect(res.entities[0]?.lastExcerpt?.length).toBeLessThanOrEqual(100);
    expect(res.markdown).toContain(GRAVITY_INVARIANT_COLD_CONSTRAINT);
    expect(res.markdown).toContain('声线锚=简短冷幽默');
    expect(res.markdown).toContain('最近描写=ch-03');
  });

  it('enforces all 4 never-fold exemptions and fail-closed adult_only obsession filtering', async () => {
    const confirmedObs: AuthorObsessionItem = {
      id: 'obs-1',
      kind: 'sensory_object_gaze',
      title: '风衣特写偏爱',
      motive: '喜欢写光影落在大衣下摆',
      cadence: 'opportunistic_treat',
      confidence: 'author_confirmed',
      ratingScope: 'general',
      targetEntityIds: ['char-hero'],
    };
    const adultObs: AuthorObsessionItem = {
      ...confirmedObs,
      id: 'obs-r18',
      title: '成人私密偏爱',
      ratingScope: 'adult_only',
    };
    const freshPort = makePort({
      entries: [
        {
          entityId: 'char-hero',
          facetId: 'f1',
          facetKind: 'visualSignature',
          state: 'fresh',
          narrativeDistance: 1,
          lastChapterId: 'ch-04',
          lastExcerpt: '月色擦过墨色风衣肩线。',
        },
        {
          entityId: 'char-guard',
          facetId: 'f2',
          facetKind: 'visualSignature',
          state: 'fresh',
          narrativeDistance: 10,
          lastChapterId: 'ch-01',
        },
      ],
      indulgenceRecentHits: { 'obs-1': [3, 4] },
      referenceOrdinal: 5,
    });

    // 1) Author-confirmed obsession exempts and guides progression with prior excerpt + indulgence hint
    const obsRes = await compileDepictionDeltaView({
      projectDir: '/tmp/proj',
      chapterId: 'ch-05',
      currentChapterOrdinal: 5,
      onStageEntities: [makeHeroCard(), makeMinorCard()],
      ratingScope: 'general',
      povKind: 'author',
      obsessions: [confirmedObs],
      port: freshPort,
    });
    expect(obsRes.entities[0]?.folded).toBe(false);
    expect(obsRes.entities[0]?.reason).toBe('exempt_author_obsession');
    expect(obsRes.markdown).toContain('月色擦过墨色风衣肩线');
    expect(obsRes.indulgenceHints[0]?.obsessionId).toBe('obs-1');
    // Minor character at distance 10 hits minor fading threshold (10) -> exempt_fading
    expect(obsRes.entities[1]?.folded).toBe(false);
    expect(obsRes.entities[1]?.reason).toBe('exempt_fading');

    // 2) adult_only obsession MUST NOT exempt or leak under general ratingScope
    const adultLeakRes = await compileDepictionDeltaView({
      projectDir: '/tmp/proj',
      chapterId: 'ch-05',
      onStageEntities: [makeHeroCard()],
      ratingScope: 'general',
      povKind: 'author',
      obsessions: [adultObs],
      port: freshPort,
    });
    expect(adultLeakRes.entities[0]?.folded).toBe(true);
    expect(adultLeakRes.markdown).not.toContain('成人私密偏爱');

    // 3) Outline named, state changed, flashback exemptions
    const outlineRes = await compileDepictionDeltaView({
      projectDir: '/tmp/proj',
      chapterId: 'ch-05',
      onStageEntities: [makeHeroCard()],
      ratingScope: 'general',
      povKind: 'author',
      outlineText: '本章林昭潜入军营',
      port: freshPort,
    });
    expect(outlineRes.entities[0]?.reason).toBe('exempt_outline_named');

    const changedRes = await compileDepictionDeltaView({
      projectDir: '/tmp/proj',
      chapterId: 'ch-05',
      onStageEntities: [makeHeroCard()],
      ratingScope: 'general',
      povKind: 'author',
      changedStateEntityIds: ['char-hero'],
      port: freshPort,
    });
    expect(changedRes.entities[0]?.reason).toBe('exempt_state_changed');

    const flashRes = await compileDepictionDeltaView({
      projectDir: '/tmp/proj',
      chapterId: 'ch-05',
      onStageEntities: [makeHeroCard()],
      ratingScope: 'general',
      povKind: 'author',
      isFlashback: true,
      port: freshPort,
    });
    expect(flashRes.entities[0]?.reason).toBe('exempt_flashback');
  });

  it('treats missing entries as backfill_pending while old-book backfill is incomplete', async () => {
    const res = await compileDepictionDeltaView({
      projectDir: '/tmp/proj',
      chapterId: 'ch-120',
      onStageEntities: [makeHeroCard()],
      ratingScope: 'general',
      povKind: 'author',
      port: makePort({ backfillProgress: { done: 30, total: 120 }, entries: [] }),
    });
    expect(res.backfillIncomplete).toBe(true);
    expect(res.entities[0]?.state).toBe('backfill_pending');
    expect(res.entities[0]?.reason).toBe('backfill_pending');
    expect(res.markdown).toContain('30/120');
  });

  it('selects author_taste_highlight exemplars with authorNote under dual-track filtering', () => {
    const excerpt = '雨夜青石巷灯影微晃，铁门半掩，他收紧指节听着屋檐滴水声落进瓦盆。'.repeat(6);
    const lib: ProjectStyleExemplarLibrary = {
      schemaVersion: 1,
      enabled: true,
      muteAbstractStyleRules: true,
      densityTier: 'deep',
      ratingScope: 'general',
      updatedAt: '2026-12-26T00:00:00Z',
      sourceProperNouns: [],
      prohibitions: [],
      exemplars: [
        {
          id: 'ex-p1',
          sceneType: 'opening_hook',
          secondarySceneTypes: [],
          moodTags: [],
          title: '常驻锚',
          excerptText: excerpt,
          charCount: excerpt.length,
          score: 95,
          pinned: true,
          excluded: false,
          origin: 'decon_auto',
          ratingScope: 'general',
        },
        {
          id: 'hl-1',
          sceneType: 'inner_turn',
          secondarySceneTypes: [],
          moodTags: ['克制'],
          title: '高光雨夜',
          excerptText: excerpt,
          charCount: excerpt.length,
          score: 88,
          pinned: false,
          excluded: false,
          origin: 'author_taste_highlight',
          tasteItemIds: ['obs-1'],
          authorNote: '留住这股微冷余韵',
          ratingScope: 'general',
        },
        {
          id: 'hl-r18',
          sceneType: 'inner_turn',
          secondarySceneTypes: [],
          moodTags: ['克制'],
          title: '成人高光',
          excerptText: excerpt,
          charCount: excerpt.length,
          score: 99,
          pinned: false,
          excluded: false,
          origin: 'author_taste_highlight',
          tasteItemIds: ['obs-1'],
          authorNote: '成人批注不应泄露',
          ratingScope: 'adult_only',
        },
      ],
    };
    const bundle = compileStyleExemplarPromptBundle({
      library: lib,
      allowAdult: false,
      artifacts: { active_taste_item_ids: ['obs-1'] },
      chapterBrief: { goal: '克制对峙' },
    });
    expect(bundle.dynamicBlock).toContain('作者批注：留住这股微冷余韵');
    expect(bundle.dynamicBlock).not.toContain('成人批注不应泄露');
  });

  it('protects author taste/pulse/memory coordinates and merges standalone relaxedAuditDimensions', () => {
    expect(isProtectedCoreSlot('author_taste_profile')).toBe(true);
    expect(isProtectedCoreSlot('author_pulse')).toBe(true);
    expect(isProtectedCoreSlot('depiction_memory_coordinates')).toBe(true);
    const merged = resolveRelaxedAuditDimensionsFromArtifacts({
      [TAVERN_SOVEREIGNTY_ARTIFACT_KEY]: {
        enabled: true,
        styleSovereignty: 'closure_sovereign',
        replacedSlots: ['camera.D1'],
        relaxedAuditDimensions: ['camera.D1'],
        pureProsePhase2: false,
      },
      [TAVERN_RELAXED_AUDIT_DIMENSIONS_ARTIFACT_KEY]: ['drama-quality', 'pacing', 'author_pulse'],
    });
    expect(merged).toEqual(['drama-quality', 'pacing']);
    const notice = buildStyleYieldAuditNotice(['drama-quality', 'pacing', 'author_taste_profile']);
    expect(notice).toContain('drama-quality');
    expect(notice).toContain('pacing');
    expect(notice).not.toContain('author_taste_profile');
  });

  it('regresses P0-5: unestablished with Infinity distance stays unestablished, idleActions object renders, basics.aliases matches, and indulgenceRecentHits uses relative distance', async () => {
    const heroWithObjIdle = makeHeroCard({
      basics: { aliases: ['阿昭'] },
      appearance: {
        visualSignature: '左眉微疤',
        idleActions: { relaxed: '倚门转笔', tenseOrLying: '指节扣桌', combatResolve: '反手按刀' },
      },
    } as Partial<AssetCard>);
    const slots = extractFoldableDepictionSlots(heroWithObjIdle);
    const idleSlot = slots.find((s) => s.slot === 'idleActions');
    expect(idleSlot?.text).toContain('倚门转笔');
    expect(idleSlot?.text).toContain('指节扣桌');
    expect(idleSlot?.text).toContain('反手按刀');

    const obs: AuthorObsessionItem = {
      id: 'obs-treat',
      kind: 'sensory_object_gaze',
      title: '风衣特写',
      motive: '偏爱质感',
      cadence: 'opportunistic_treat',
      confidence: 'author_confirmed',
      ratingScope: 'general',
    };

    // Unestablished entry with narrativeDistance: Infinity MUST NOT be classified as fading
    const unestRes = await compileDepictionDeltaView({
      projectDir: '/tmp/proj',
      chapterId: 'ch-22',
      horizonMaxOrdinal: 22,
      onStageEntities: [heroWithObjIdle],
      ratingScope: 'general',
      povKind: 'author',
      obsessions: [obs],
      port: makePort({
        backfillProgress: { done: 22, total: 22 },
        entries: [
          {
            entityId: 'char-hero',
            facetId: 'f1',
            facetKind: 'visualSignature',
            state: 'unestablished',
            narrativeDistance: Number.POSITIVE_INFINITY,
          },
        ],
        // Early hits [0, 1] at chapter ordinal 22 are far outside [19..21] -> zero hint!
        indulgenceRecentHits: { 'obs-treat': [0, 1] },
      }),
    });
    expect(unestRes.entities[0]?.state).toBe('unestablished');
    expect(unestRes.entities[0]?.reason).toBe('unestablished');
    expect(unestRes.entities[0]?.folded).toBe(false);
    expect(unestRes.entities[0]?.narrativeDistance).toBeUndefined();
    expect(unestRes.indulgenceHints).toEqual([]);

    // Recent hits [20, 21] at chapter ordinal 22 trigger hint; basics.aliases matches outline
    const recentRes = await compileDepictionDeltaView({
      projectDir: '/tmp/proj',
      chapterId: 'ch-22',
      horizonMaxOrdinal: 22,
      onStageEntities: [heroWithObjIdle],
      outlineText: '本章阿昭夜探渡口',
      ratingScope: 'general',
      povKind: 'author',
      obsessions: [obs],
      port: makePort({
        backfillProgress: { done: 22, total: 22 },
        entries: [
          {
            entityId: 'char-hero',
            facetId: 'f1',
            facetKind: 'visualSignature',
            state: 'fresh',
            narrativeDistance: 1,
            lastChapterId: 'ch-21',
          },
        ],
        indulgenceRecentHits: { 'obs-treat': [20, 21] },
      }),
    });
    expect(recentRes.entities[0]?.reason).toBe('exempt_outline_named');
    expect(recentRes.indulgenceHints).toHaveLength(1);
    expect(recentRes.indulgenceHints[0]?.recentHitCount).toBe(2);

    // Prop extraction must never touch summary
    const propSlots = extractFoldableDepictionSlots({
      id: 'prop-1',
      name: '残剑',
      type: 'prop',
      summary: '道具摘要绝不进入外观槽',
      appearance: '剑柄缠着发黑布条',
    } as unknown as AssetCard);
    expect(propSlots).toEqual([
      { slot: 'prop_appearance', label: '外观细节', text: '剑柄缠着发黑布条' },
    ]);

    // Missing or invalid 1-based currentChapterOrdinal must fail closed (never fabricate valid[last] + 1)
    expect(computeRecentIndulgenceMetrics([20, 21], undefined)).toEqual({
      hitCount: 0,
      maxStreak: 0,
    });
    expect(computeRecentIndulgenceMetrics([20, 21], 0)).toEqual({ hitCount: 0, maxStreak: 0 });
    expect(computeRecentIndulgenceMetrics([20, 21], -1)).toEqual({ hitCount: 0, maxStreak: 0 });
    expect(computeRecentIndulgenceMetrics([20, 21], 22)).toEqual({ hitCount: 2, maxStreak: 2 });
  });
});
