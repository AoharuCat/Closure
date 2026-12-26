import { describe, expect, it } from 'vitest';
import {
  hasAdultPromiseMetaInText,
  isSceneUnscheduled,
  parseChineseLiteraryTimeLabel,
  parseChineseNumeral,
  parseCurveChapterRefId,
  resolveEffectivePromiseRatingScope,
  resolveEmotionCurveMixed,
  resolveEmotionPointsByChapter,
  resolvePacingCurveMixed,
  resolveSceneChapterIndices,
  sceneNodeSchema,
  type EmotionCurve,
  type PacingCurve,
} from '../src';

describe('P0-1: fail-closed promise ratingScope and multi-comment bypass prevention', () => {
  it('blocks multi-comment bypass (valid general + truncated/malformed comment)', () => {
    const bypassText =
      '<!-- closure-foreshadow-meta:{"ratingScope":"general"} -->\n' +
      '<!-- closure-foreshadow-meta:{"ratingScope":"adult_only"';
    expect(hasAdultPromiseMetaInText(bypassText)).toBe(true);
    expect(resolveEffectivePromiseRatingScope({ ratingScope: 'general', notes: bypassText })).toBe(
      'adult_only',
    );
  });

  it('handles case-insensitive tags, spaced colons, adultOnly/r18/illegal scopes, and snake_case', () => {
    expect(
      hasAdultPromiseMetaInText('<!-- CLOSURE-FORESHADOW-META : {"ratingScope":"adult_only"} -->'),
    ).toBe(true);
    expect(hasAdultPromiseMetaInText('<!-- closure-foreshadow-meta:{"adultOnly":true} -->')).toBe(
      true,
    );
    expect(
      hasAdultPromiseMetaInText('<!-- closure-foreshadow-meta:{"ratingScope":"r18"} -->'),
    ).toBe(true);
    expect(
      hasAdultPromiseMetaInText('<!-- closure-foreshadow-meta:{"ratingScope":"unknown"} -->'),
    ).toBe(true);
    expect(hasAdultPromiseMetaInText('<!-- closure-foreshadow-meta:[] -->')).toBe(true);
    expect(
      hasAdultPromiseMetaInText('<!-- closure-foreshadow-meta : {"ratingScope":"general"} -->'),
    ).toBe(false);

    // First-class rating_scope / ratingScope with mixed case or illegal values fail closed
    expect(
      resolveEffectivePromiseRatingScope({ ratingScope: 'general', rating_scope: 'ADULT_ONLY' }),
    ).toBe('adult_only');
    expect(resolveEffectivePromiseRatingScope({ ratingScope: 'r18' })).toBe('adult_only');
    expect(
      resolveEffectivePromiseRatingScope({
        ratingScope: '  GENERAL  ',
        notes: '<!-- closure-foreshadow-meta:{"ratingScope":"general"} -->',
      }),
    ).toBe('general');
  });
});

describe('P1-2: narrativeAccessors empty scheduled placement consistency', () => {
  it('returns [] for scheduled placement with empty episodeIds even without episodes table', () => {
    const emptyScheduled = sceneNodeSchema.parse({
      id: 's-empty-sched',
      lineTags: ['L1'],
      storyTime: 0,
      presentationOrder: { chapter: 3, pos: 0 },
      placement: { status: 'scheduled', episodeIds: [] },
    });
    expect(isSceneUnscheduled(emptyScheduled)).toBe(true);
    expect(resolveSceneChapterIndices(emptyScheduled)).toEqual([]);
  });
});

describe('P1-3: curveResolver sentinel guard, 1-based ch-0, sibling isolation, and pulse priority', () => {
  it('rejects sentinel ordinals before subtracting 1 and prevents ch-0/ch-1 collision', () => {
    expect(parseCurveChapterRefId('999999')).toBeNull();
    expect(parseCurveChapterRefId('ch-999999')).toBeNull();
    expect(parseCurveChapterRefId('第999999章')).toBeNull();
    expect(parseCurveChapterRefId('ch-0')).toBeNull();
    expect(parseCurveChapterRefId('ep-0')).toBeNull();
    expect(parseCurveChapterRefId('第0章')).toBeNull();
    expect(parseCurveChapterRefId('ch-1')).toBe(0);
    expect(parseCurveChapterRefId('e0', undefined, true)).toBe(0);
  });

  it('never contaminates unannotated sibling scenes from scene-level points while still inheriting chapter-level points', () => {
    const episodes = [
      { id: 'ep-0', index: 0 },
      { id: 'ep-1', index: 1 },
    ];
    const nodes = [
      sceneNodeSchema.parse({
        id: 's-0-marked',
        lineTags: ['L1'],
        storyTime: 0,
        presentationOrder: { chapter: 0, pos: 0 },
        placement: { status: 'scheduled', episodeIds: ['ep-0'] },
      }),
      sceneNodeSchema.parse({
        id: 's-0-plain',
        lineTags: ['L1'],
        storyTime: 1,
        presentationOrder: { chapter: 0, pos: 1 },
        placement: { status: 'scheduled', episodeIds: ['ep-0'] },
      }),
      sceneNodeSchema.parse({
        id: 's-1-plain',
        lineTags: ['L1'],
        storyTime: 2,
        presentationOrder: { chapter: 1, pos: 0 },
        placement: { status: 'scheduled', episodeIds: ['ep-1'] },
      }),
    ];

    const emotionCurve: EmotionCurve = {
      unit: 'scene',
      points: [
        { refId: 's-0-marked', sceneMood: '单场高燃', characters: [], authorPulse: 'obsessed' },
        { refId: 'ep-1', sceneMood: '整章氛围', characters: [], authorPulse: 'fond' },
      ],
      emotional_promises: [],
      catharsis_points: [],
    };
    const res = resolveEmotionCurveMixed(emotionCurve, { nodes }, episodes);
    expect(res.byChapter.get(0)?.sceneMood).toBe('单场高燃');
    expect(res.byNode.get('s-0-marked')?.sceneMood).toBe('单场高燃');
    expect(res.byNode.get('s-0-plain')).toBeUndefined();
    expect(res.byNode.get('s-1-plain')?.sceneMood).toBe('整章氛围');

    const pacing: PacingCurve = {
      unit: 'scene',
      points: [{ refId: 's-0-marked', intensity: 9 }],
      risks: [],
    };
    const pRes = resolvePacingCurveMixed(pacing, { nodes }, episodes);
    expect(pRes.byChapter.get(0)?.intensity).toBe(9);
    expect(pRes.byNode.get('s-0-marked')?.intensity).toBe(9);
    expect(pRes.byNode.get('s-0-plain')).toBeUndefined();
  });

  it('ranks explicit craft above explicit skip when aggregating multiple scenes in one chapter', () => {
    const episodes = [{ id: 'ep-0', index: 0 }];
    const nodes = [
      sceneNodeSchema.parse({
        id: 's-skip',
        lineTags: ['L1'],
        storyTime: 0,
        presentationOrder: { chapter: 0, pos: 0 },
        placement: { status: 'scheduled', episodeIds: ['ep-0'] },
      }),
      sceneNodeSchema.parse({
        id: 's-craft',
        lineTags: ['L1'],
        storyTime: 1,
        presentationOrder: { chapter: 0, pos: 1 },
        placement: { status: 'scheduled', episodeIds: ['ep-0'] },
      }),
    ];
    const curve: EmotionCurve = {
      unit: 'scene',
      points: [
        { refId: 's-skip', characters: [], authorPulse: 'skip' },
        { refId: 's-craft', characters: [], authorPulse: 'craft' },
      ],
      emotional_promises: [],
      catharsis_points: [],
    };
    expect(resolveEmotionPointsByChapter(curve, { nodes }, episodes).get(0)?.authorPulse).toBe(
      'craft',
    );
  });
});

describe('P1-4: literaryTime wan-multipliers and anchor/era time-of-day scoping', () => {
  it('parses 十万/二十万/一百万 accurately and guarantees safe finite orderKeys', () => {
    expect(parseChineseNumeral('十万')).toBe(100_000);
    expect(parseChineseNumeral('二十万')).toBe(200_000);
    expect(parseChineseNumeral('一百万')).toBe(1_000_000);
    expect(parseChineseNumeral('十二万三千四百五十六')).toBe(123_456);
    expect(parseChineseNumeral('万')).toBe(10_000);

    const parsed = parseChineseLiteraryTimeLabel('十万日后', { prevDayOffset: 0 });
    expect(parsed.dayOffset).toBe(100_000);
    expect(Number.isSafeInteger(parsed.orderKey)).toBe(true);
  });

  it('excludes era prefix and anchor event from timeOfDay extraction and prefers rightmost match', () => {
    const anchoredLate = parseChineseLiteraryTimeLabel('清晨起义后第3天深夜');
    expect(anchoredLate.anchorEvent).toBe('清晨起义');
    expect(anchoredLate.dayOffset).toBe(3);
    expect(anchoredLate.timeOfDay).toBe('深夜');

    const anchoredNoTod = parseChineseLiteraryTimeLabel('清晨起义后第3天');
    expect(anchoredNoTod.anchorEvent).toBe('清晨起义');
    expect(anchoredNoTod.dayOffset).toBe(3);
    expect(anchoredNoTod.timeOfDay).toBeUndefined();

    const eraNightNoTod = parseChineseLiteraryTimeLabel('秋夜·第17天');
    expect(eraNightNoTod.eraLabel).toBe('秋夜');
    expect(eraNightNoTod.dayOffset).toBe(17);
    expect(eraNightNoTod.timeOfDay).toBeUndefined();

    const multiTod = parseChineseLiteraryTimeLabel('第5天从清晨到傍晚');
    expect(multiTod.dayOffset).toBe(5);
    expect(multiTod.timeOfDay).toBe('傍晚');
  });
});
