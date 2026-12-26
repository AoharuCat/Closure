import { describe, expect, it } from 'vitest';
import {
  extractAuthorPulseFromPoint,
  isSceneUnscheduled,
  literaryTimeSpecSchema,
  normalizePromiseCategory,
  parseChineseLiteraryTimeLabel,
  PROMISE_CATEGORY_KEYS,
  promiseEntrySchema,
  promiseRegistrySchema,
  resolveEffectivePromiseRatingScope,
  resolveEmotionCurveMixed,
  resolveEmotionPointsByChapter,
  resolvePacingCurveMixed,
  resolvePacingPointsByChapter,
  resolvePromiseLockedFields,
  resolvePromiseMilestones,
  resolveSceneChapterIndices,
  resolveSceneEpisodeIds,
  resolveSceneLineIds,
  resolveSceneLiteraryTime,
  resolveSceneLocationIds,
  sceneGraphStructureSchema,
  sceneNodeSchema,
  UNSCHEDULED_CHAPTER_SENTINEL,
  type EmotionCurve,
  type PacingCurve,
  type SceneNode,
} from '../src';
import * as browserEntry from '../src/browser-index';
import * as rendererEntry from '../src/renderer';

const sha = 'b'.repeat(64);
const sampleSourceRef = {
  work: { namespace: 'project' as const, workId: 'w1', registryId: '10001' },
  domain: 'chapter-file' as const,
  sourceId: 'chapters/ch-001.md',
  clock: 'chapter-file-sha' as const,
  revision: sha,
  contentHash: sha,
};

function makeNode(overrides: Partial<SceneNode> = {}): SceneNode {
  return sceneNodeSchema.parse({
    id: 's1',
    lineTags: ['line-main'],
    storyTime: 1,
    presentationOrder: { chapter: 0, pos: 0 },
    ...overrides,
  });
}

describe('1A: single-source scene placement, location, line, and 540+ chapter accessors', () => {
  it('supports additive placement/locationIds/literaryTime on sceneNodeSchema & strict structural schema without breaking legacy nodes', () => {
    const legacy = makeNode();
    expect(legacy.placement).toBeUndefined();
    expect(legacy.locationIds).toBeUndefined();
    expect(legacy.literaryTime).toBeUndefined();

    const modern = makeNode({
      placement: {
        status: 'scheduled',
        episodeIds: ['ep-1', 'ep-2'],
        orderInChapter: 2,
        span: 'multi',
      },
      locationIds: ['loc-harbor', 'loc-tower'],
      literaryTime: parseChineseLiteraryTimeLabel('第三日清晨'),
    });
    expect(modern.placement?.status).toBe('scheduled');
    expect(modern.locationIds).toEqual(['loc-harbor', 'loc-tower']);
    expect(modern.literaryTime?.tier).toBe(1);

    const parsedStruct = sceneGraphStructureSchema.parse({ nodes: [modern], edges: [], lines: [] });
    expect(parsedStruct.nodes[0]?.placement).toEqual(modern.placement);
    expect(parsedStruct.nodes[0]?.literaryTime).toEqual(modern.literaryTime);
  });

  it('handles chapter 0 (first chapter), 540+ chapters beyond legacy 512 cap, and 999_999 sentinel', () => {
    const episodes = [
      { id: 'ep-0', index: 0 },
      { id: 'ep-540', index: 540 },
      { id: 'ep-541', index: 541 },
    ];

    const firstChapterNode = makeNode({ id: 's-first', presentationOrder: { chapter: 0, pos: 0 } });
    expect(isSceneUnscheduled(firstChapterNode)).toBe(false);
    expect(resolveSceneChapterIndices(firstChapterNode, episodes)).toEqual([0]);
    expect(resolveSceneEpisodeIds(firstChapterNode, episodes)).toEqual(['ep-0']);

    const ch540Node = makeNode({
      id: 's-540',
      presentationOrder: { chapter: 540, pos: 1 },
    });
    expect(isSceneUnscheduled(ch540Node)).toBe(false);
    expect(resolveSceneChapterIndices(ch540Node, episodes)).toEqual([540]);
    expect(resolveSceneEpisodeIds(ch540Node, episodes)).toEqual(['ep-540']);

    const multiSpan540 = makeNode({
      id: 's-span-540',
      placement: { status: 'scheduled', episodeIds: ['ep-540', 'ep-541'], span: 'multi' },
      presentationOrder: { chapter: 0, pos: 0 },
    });
    expect(resolveSceneEpisodeIds(multiSpan540, episodes)).toEqual(['ep-540', 'ep-541']);
    expect(resolveSceneChapterIndices(multiSpan540, episodes)).toEqual([540, 541]);

    const sentinelNode = makeNode({
      id: 's-sentinel',
      presentationOrder: { chapter: UNSCHEDULED_CHAPTER_SENTINEL, pos: 0 },
    });
    expect(isSceneUnscheduled(sentinelNode)).toBe(true);
    expect(resolveSceneEpisodeIds(sentinelNode, episodes)).toEqual([]);
    expect(resolveSceneChapterIndices(sentinelNode, episodes)).toEqual([]);

    // Explicit placement.status === 'unscheduled' overrides stale legacy pointers.
    const explicitUnscheduled = makeNode({
      id: 's-unsched',
      placement: { status: 'unscheduled' },
      episodeId: 'ep-0',
      presentationOrder: { chapter: 0, pos: 0 },
    });
    expect(isSceneUnscheduled(explicitUnscheduled)).toBe(true);
    expect(resolveSceneEpisodeIds(explicitUnscheduled, episodes)).toEqual([]);
    expect(resolveSceneChapterIndices(explicitUnscheduled, episodes)).toEqual([]);

    // Empty pointers without placement or presentationOrder are unscheduled.
    expect(isSceneUnscheduled({ id: 's-empty' })).toBe(true);
  });

  it('resolves locationIds with fallback merge of location_refs + location assetRefs and unifies lineTags/lineId', () => {
    const withCanonical = makeNode({
      locationIds: ['loc-canon', 'loc-canon'],
      location_refs: ['loc-legacy'],
      assetRefs: ['loc-from-asset', 'char-hero'],
    });
    expect(resolveSceneLocationIds(withCanonical)).toEqual(['loc-canon']);

    const legacyFallback = makeNode({
      location_refs: ['loc-gate', 'loc-market'],
      assetRefs: ['char-hero', 'loc-market', 'loc_tavern', 'prop-sword', 'atlas:dock'],
    });
    expect(resolveSceneLocationIds(legacyFallback)).toEqual([
      'loc-gate',
      'loc-market',
      'loc_tavern',
      'atlas:dock',
    ]);

    expect(
      resolveSceneLocationIds(
        { assetRefs: ['card-1', 'card-2'] },
        {
          assetCards: [
            { id: 'card-1', type: 'character' },
            { id: 'card-2', type: 'location' },
          ],
        },
      ),
    ).toEqual(['card-2']);

    expect(resolveSceneLineIds({ lineTags: ['L1', 'L2', 'L1'], lineId: 'L3' })).toEqual([
      'L1',
      'L2',
      'L3',
    ]);
  });
});

describe('2A: three-tier Chinese literary chronology parser & resolver', () => {
  it('parses real-world Chinese relative expressions with monotonic finite orderKeys and zero bigint', () => {
    const t1 = parseChineseLiteraryTimeLabel('2020年秋·火夜脱逃后第17天清晨');
    expect(t1.tier).toBe(1);
    expect(t1.eraLabel).toBe('2020年秋');
    expect(t1.anchorEvent).toBe('火夜脱逃');
    expect(t1.dayOffset).toBe(17);
    expect(t1.timeOfDay).toBe('清晨');
    expect(typeof t1.orderKey).toBe('number');
    expect(literaryTimeSpecSchema.safeParse(t1).success).toBe(true);

    const t2 = parseChineseLiteraryTimeLabel('同日午后', { prevDayOffset: t1.dayOffset });
    expect(t2.tier).toBe(1);
    expect(t2.dayOffset).toBe(17);
    expect(t2.timeOfDay).toBe('午后');

    const t3 = parseChineseLiteraryTimeLabel('次日傍晚·死线前四小时', {
      prevDayOffset: t2.dayOffset,
    });
    expect(t3.tier).toBe(1);
    expect(t3.dayOffset).toBe(18);
    expect(t3.timeOfDay).toBe('傍晚');

    expect(t1.orderKey).toBeLessThan(t2.orderKey);
    expect(t2.orderKey).toBeLessThan(t3.orderKey);

    const d3Morning = parseChineseLiteraryTimeLabel('第三日清晨');
    const d3LateNight = parseChineseLiteraryTimeLabel('第3天深夜');
    const plus3Days = parseChineseLiteraryTimeLabel('三日后', {
      prevDayOffset: d3LateNight.dayOffset,
    });
    const plus1Week = parseChineseLiteraryTimeLabel('一周后', {
      prevDayOffset: plus3Days.dayOffset,
    });
    const plus23Days = parseChineseLiteraryTimeLabel('二十三日后', { prevDayOffset: 0 });

    expect(d3Morning.dayOffset).toBe(3);
    expect(d3LateNight.dayOffset).toBe(3);
    expect(plus3Days.dayOffset).toBe(6);
    expect(plus1Week.dayOffset).toBe(13);
    expect(plus23Days.dayOffset).toBe(23);
    expect(plus23Days.anchorEvent).toBeUndefined();
    expect(d3Morning.orderKey).toBeLessThan(d3LateNight.orderKey);
    expect(d3LateNight.orderKey).toBeLessThan(plus3Days.orderKey);
    expect(plus3Days.orderKey).toBeLessThan(plus1Week.orderKey);

    // Tier 2 fuzzy era label
    const fuzzy = parseChineseLiteraryTimeLabel('帝国历302年冬', { fallbackOrder: 500 });
    expect(fuzzy.tier).toBe(2);
    expect(fuzzy.eraLabel).toBe('帝国历302年冬');
    expect(fuzzy.orderKey).toBe(500);
  });

  it('resolves scene literary time with precedence: literaryTime > timePlanRef (Tier 3) > storyTimeLabel > storyTime', () => {
    const explicit = parseChineseLiteraryTimeLabel('第5天正午');
    expect(
      resolveSceneLiteraryTime({
        literaryTime: explicit,
        timePlanRef: { planId: 'plan-1' },
        storyTimeLabel: '第一天清晨',
        storyTime: 1,
      }),
    ).toEqual(explicit);

    const tier3 = resolveSceneLiteraryTime({
      timePlanRef: { planId: 'plan-cal-1' },
      storyTimeLabel: '建元三年春',
      storyTime: 2,
    });
    expect(tier3.tier).toBe(3);
    expect(tier3.timePlanRef).toEqual({ planId: 'plan-cal-1' });

    const fromLabel = resolveSceneLiteraryTime({ storyTimeLabel: '第三日清晨', storyTime: 9 });
    expect(fromLabel.tier).toBe(1);
    expect(fromLabel.dayOffset).toBe(3);

    const fromOrdinal = resolveSceneLiteraryTime({ storyTime: 4 });
    expect(fromOrdinal.tier).toBe(1);
    expect(fromOrdinal.dayOffset).toBe(4);
    expect(fromOrdinal.orderKey).toBe(400);
  });
});

describe('3A: PromiseThread fail-closed ratingScope, closed 10-key categories, and dual-track milestones', () => {
  it('enforces first-class ratingScope priority and fail-closed legacy HTML comment parsing (never silently downgrading adult_only)', () => {
    // First-class adult_only overrides general comment
    expect(
      resolveEffectivePromiseRatingScope({
        ratingScope: 'adult_only',
        notes: '<!-- closure-foreshadow-meta:{"ratingScope":"general"} -->',
      }),
    ).toBe('adult_only');

    // Residual adult_only comment in notes fails closed even if first-class ratingScope is general
    expect(
      resolveEffectivePromiseRatingScope({
        ratingScope: 'general',
        notes: '<!-- closure-foreshadow-meta:{"ratingScope":"adult_only"} -->',
      }),
    ).toBe('adult_only');

    // Legacy colon format and space format fallback when first-class ratingScope is absent
    expect(
      resolveEffectivePromiseRatingScope({
        notes:
          '暗线\n<!-- closure-foreshadow-meta:{"ratingScope":"adult_only","lockedFields":["title","summary"]} -->',
      }),
    ).toBe('adult_only');
    expect(
      resolveEffectivePromiseRatingScope({
        notes: '<!-- closure-foreshadow-meta {"ratingScope":"adult_only"} -->',
      }),
    ).toBe('adult_only');

    // Malformed or truncated meta comments FAIL CLOSED to adult_only
    expect(
      resolveEffectivePromiseRatingScope({
        notes: '<!-- closure-foreshadow-meta:{"ratingScope":"adult_only" -->',
      }),
    ).toBe('adult_only');
    expect(
      resolveEffectivePromiseRatingScope({
        notes: '<!-- closure-foreshadow-meta:{"ratingScope":"adult_only"',
      }),
    ).toBe('adult_only');

    // Clean general legacy comment resolves to general
    expect(
      resolveEffectivePromiseRatingScope({
        notes:
          '<!-- closure-foreshadow-meta:{"ratingScope":"general","lockedFields":["status"]} -->',
      }),
    ).toBe('general');

    // lockedFields prefers first-class array, falls back to HTML comment
    expect(
      resolvePromiseLockedFields({
        lockedFields: ['title', 'title'],
        notes: '<!-- closure-foreshadow-meta:{"lockedFields":["status"]} -->',
      }),
    ).toEqual(['title']);
    expect(
      resolvePromiseLockedFields({
        notes: '<!-- closure-foreshadow-meta:{"lockedFields":["status","summary"]} -->',
      }),
    ).toEqual(['status', 'summary']);
  });

  it('normalizes legacy English snake_case and Chinese free-text categories into closed 10-key set while preserving customTag', () => {
    expect(PROMISE_CATEGORY_KEYS).toHaveLength(10);
    expect(normalizePromiseCategory('mystery')).toEqual({ category: 'mystery' });
    expect(normalizePromiseCategory('setup_payoff')).toEqual({
      category: 'plot_hook',
      customTag: 'setup_payoff',
    });
    expect(normalizePromiseCategory('power_showcase')).toEqual({
      category: 'power_system',
      customTag: 'power_showcase',
    });
    expect(normalizePromiseCategory('身世之谜')).toEqual({
      category: 'mystery',
      customTag: '身世之谜',
    });
    expect(normalizePromiseCategory('宗门权谋暗斗')).toEqual({
      category: 'faction_conflict',
      customTag: '宗门权谋暗斗',
    });
    expect(normalizePromiseCategory('古董拍卖暗标')).toEqual({
      category: 'other',
      customTag: '古董拍卖暗标',
    });
  });

  it('merges entry.milestones, arrangements, occurrences, and legacy beats with deduplication and accurate track assignment', () => {
    const registry = promiseRegistrySchema.parse({
      promises: [
        promiseEntrySchema.parse({
          id: 'p-blade',
          title: '断刃来历',
          summary: '主角腰间断刃隐含旧朝密纹',
          ratingScope: 'adult_only',
          lockedFields: ['title'],
          volumeId: 'vol-1',
          customTag: '神兵暗纹',
          milestones: [
            {
              id: 'ms-explicit-hint',
              track: 'planned',
              beat: 'hint',
              episodeId: 'ep-2',
              chapterIndex: 1,
              summary: '铁匠铺辨认纹路',
            },
          ],
        }),
      ],
      arrangements: [
        {
          id: 'arr-1',
          promiseId: 'p-blade',
          episodeId: 'ep-1',
          sceneRef: 's1',
          kind: 'plant',
          note: '首章亮相断刃',
          legacyBeatId: 'beat-legacy-dup',
        },
      ],
      occurrences: [
        {
          id: 'occ-verified',
          promiseId: 'p-blade',
          episodeId: 'ep-10',
          sceneRef: 's10',
          kind: 'payoff',
          note: '断刃合璧揭晓身份',
          groundingRef: {
            kind: 'published-source-span',
            version: 1,
            sourceRef: sampleSourceRef,
            episodeId: 'ep-10',
            span: {
              coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
              bodyStart: 0,
              bodyEnd: 24,
              fullStart: 0,
              fullEnd: 24,
              spanSha256: sha,
            },
          },
          semanticClaim: { conclusion: 'fulfills', basisRefs: [sampleSourceRef] },
          publicationSetId: 'pub-1',
        },
        {
          id: 'occ-claimed',
          promiseId: 'p-blade',
          episodeId: 'ep-5',
          kind: 'advance',
          groundingRef: {
            kind: 'published-source-span',
            version: 1,
            sourceRef: sampleSourceRef,
            episodeId: 'ep-5',
            span: {
              coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
              bodyStart: 10,
              bodyEnd: 30,
              fullStart: 10,
              fullEnd: 30,
              spanSha256: sha,
            },
          },
          semanticClaim: { conclusion: 'partial', basisRefs: [] },
          publicationSetId: 'pub-1',
        },
      ],
      beats: [
        // Superseded by arr-1 via legacyBeatId -> must be deduplicated
        {
          id: 'beat-legacy-dup',
          promiseId: 'p-blade',
          sceneRef: 's1',
          episodeId: 'ep-1',
          kind: 'plant',
        },
        // Plain-text grounding -> manuscript_claimed, setback -> twist
        {
          id: 'beat-claimed',
          promiseId: 'p-blade',
          sceneRef: 's6',
          episodeId: 'ep-6',
          kind: 'setback',
          grounding: '刀身突然崩裂',
        },
        // Unverified legacy beat -> planned
        {
          id: 'beat-planned',
          promiseId: 'p-blade',
          sceneRef: 's8',
          episodeId: 'ep-8',
          kind: 'advance',
        },
      ],
    });

    const milestones = resolvePromiseMilestones(registry, 'p-blade');
    const byId = new Map(milestones.map((m) => [m.id, m]));

    expect(byId.has('beat-legacy-dup')).toBe(false);
    expect(byId.get('ms-explicit-hint')?.track).toBe('planned');
    expect(byId.get('arr-1')?.track).toBe('planned');
    expect(byId.get('occ-verified')?.track).toBe('manuscript_verified');
    expect(byId.get('occ-claimed')?.track).toBe('manuscript_claimed');
    expect(byId.get('beat-claimed')).toMatchObject({ track: 'manuscript_claimed', beat: 'twist' });
    expect(byId.get('beat-planned')?.track).toBe('planned');
  });
});

describe('4: mixed-granularity emotion_curve / pacing_curve / authorPulse resolver', () => {
  const episodes = [
    { id: 'ep-0', index: 0, phase_ref: 'vol-1' },
    { id: 'ep-1', index: 1, phase_ref: 'vol-1' },
    { id: 'ep-540', index: 540, phase_ref: 'vol-9' },
  ];
  const sceneGraph = {
    nodes: [
      makeNode({ id: 's-0a', placement: { status: 'scheduled', episodeIds: ['ep-0'] } }),
      makeNode({ id: 's-0b', placement: { status: 'scheduled', episodeIds: ['ep-0'] } }),
      makeNode({ id: 's-540', placement: { status: 'scheduled', episodeIds: ['ep-540'] } }),
    ],
  };

  it('resolves byChapter even when curve.unit is "scene" (eliminates unit poison-pill bug) and handles chapters > 512', () => {
    const curve: EmotionCurve = {
      unit: 'scene',
      points: [
        {
          refId: 's-0a',
          sceneMood: '压抑蓄势',
          sceneVad: { v: -0.4, a: 0.2, d: -0.1 },
          characters: [],
          authorPulse: 'fond',
          plotSignificance: 'backbone',
        },
        {
          refId: 's-0b',
          sceneMood: '破局反转',
          sceneVad: { v: 0.8, a: 0.9, d: 0.7 },
          characters: [],
          authorPulse: 'obsessed',
          authorImpulseNote: '高燃打脸名场面',
          plotSignificance: 'turning_point',
          dualClimaxInChapterMode: 'intertwined',
          expandWordBudget: true,
        },
        // Mixed-granularity episode point inside a `unit: 'scene'` curve
        {
          refId: 'ch-2',
          sceneMood: '余波喘息',
          characters: [],
          authorPulse: 'skip',
        },
        // Scene point in chapter 540 (> 512)
        {
          refId: 's-540',
          sceneMood: '终卷决战',
          sceneVad: { v: 0.9, a: 1, d: 0.9 },
          characters: [],
        },
      ],
      emotional_promises: [],
      catharsis_points: [],
    };

    const byChapter = resolveEmotionPointsByChapter(curve, sceneGraph, episodes);
    expect(byChapter.size).toBe(3);

    const ch0 = byChapter.get(0);
    expect(ch0?.sceneMood).toBe('压抑蓄势 / 破局反转');
    expect(ch0?.sceneVad).toEqual({ v: 0.2, a: 0.55, d: 0.3 });
    expect(ch0?.authorPulse).toBe('obsessed');
    expect(ch0?.authorImpulseNote).toBe('高燃打脸名场面');
    expect(ch0?.plotSignificance).toBe('turning_point');
    expect(ch0?.dualClimaxInChapterMode).toBe('intertwined');
    expect(ch0?.expandWordBudget).toBe(true);

    expect(byChapter.get(1)?.authorPulse).toBe('skip');
    expect(byChapter.get(540)?.sceneMood).toBe('终卷决战');

    const mixed = resolveEmotionCurveMixed(curve, sceneGraph, episodes);
    expect(mixed.byNode.get('s-0a')?.sceneMood).toBe('压抑蓄势');
    expect(mixed.byNode.get('s-0b')?.sceneMood).toBe('破局反转');
  });

  it('resolves pacing_curve across scene, episode, and chapter granularities into both byChapter and byNode', () => {
    const pacing: PacingCurve = {
      unit: 'episode',
      points: [
        { refId: 'ep-0', intensity: 7, actionLevel: 8, recoveryLevel: 2 },
        { refId: 's-540', intensity: 9.5, informationDensity: 8.5 },
      ],
      risks: [],
    };

    const byChapter = resolvePacingPointsByChapter(pacing, sceneGraph, episodes);
    expect(byChapter.get(0)?.intensity).toBe(7);
    expect(byChapter.get(540)?.intensity).toBe(9.5);

    const mixed = resolvePacingCurveMixed(pacing, sceneGraph, episodes);
    expect(mixed.byNode.get('s-0a')?.intensity).toBe(7);
    expect(mixed.byNode.get('s-540')?.intensity).toBe(9.5);
  });

  it('extracts authorPulse and all authorial governance fields across camelCase, snake_case, and Chinese aliases', () => {
    expect(
      extractAuthorPulseFromPoint({
        author_pulse: '执念',
        author_impulse_note: '  雨夜独白  ',
        plot_significance: 'turning_point',
        dual_climax_in_chapter_mode: 'split_beats',
        expand_word_budget: true,
      }),
    ).toEqual({
      authorPulse: 'obsessed',
      isExplicit: true,
      authorImpulseNote: '雨夜独白',
      plotSignificance: 'turning_point',
      dualClimaxInChapterMode: 'split_beats',
      expandWordBudget: true,
    });

    expect(extractAuthorPulseFromPoint(undefined)).toEqual({
      authorPulse: 'craft',
      isExplicit: false,
    });
  });

  it('exposes pure accessors from browser-index and zero-Zod renderer entrypoints', () => {
    expect(typeof browserEntry.resolveSceneEpisodeIds).toBe('function');
    expect(typeof browserEntry.parseChineseLiteraryTimeLabel).toBe('function');
    expect(typeof browserEntry.resolveEffectivePromiseRatingScope).toBe('function');
    expect(typeof browserEntry.resolveEmotionPointsByChapter).toBe('function');
    expect(typeof rendererEntry.resolveSceneEpisodeIds).toBe('function');
    expect(typeof rendererEntry.resolveEmotionPointsByChapter).toBe('function');
  });
});
