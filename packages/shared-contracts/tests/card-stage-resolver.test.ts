import { describe, expect, it } from 'vitest';
import { assetCardSchema, type AssetCard } from '../src/contracts/creative-fields';
import { cardSchemaSpecSchema } from '../src/contracts/card-schema';
import { resolveCardAtChapter, resolveCardsAtChapter } from '../src/contracts/card-stage-resolver';

const ORDERED_EPISODES = ['ep_01', 'ep_02', 'ep_03', 'ep_04', 'ep_05'] as const;
const CHAPTER_ORDINAL = {
  ch_01: 0,
  ch_02: 1,
  ch_03: 2,
  ch_04: 3,
  ch_05: 4,
} as const;
const EPISODE_PHASE = {
  ep_01: 'vol_1',
  ep_02: 'vol_1',
  ep_03: 'vol_2',
  ep_04: 'vol_2',
  ep_05: 'vol_3',
} as const;

describe('Wave 7 M4 — card-stage-resolver (resolveCardAtChapter across all 8+ card types)', () => {
  it('resolves soft phase/episode anchors when unlanded and prioritizes hard chapter anchors once landed', () => {
    const propCard = assetCardSchema.parse({
      id: 'prop_mirror',
      type: 'prop',
      name: '昆仑残镜',
      customCategory: 'natal_artifact',
      summary: '布满铜绿的古镜',
      mechanics: { coreFunction: '微弱照影', limitations: '每日仅一次' },
      details: { artifact_grade: '残破法器', hidden_soul: '器灵沉睡' },
      evolutionStages: [
        {
          stageId: 'st_broken',
          label: '残损蒙尘期',
          status: 'retired',
          effectiveFromChapterId: 'ch_01',
          effectiveToChapterId: 'ch_02',
          residualTrace: '镜背留下一道血祭裂纹',
        },
        {
          stageId: 'st_awakened',
          label: '器灵苏醒期',
          status: 'planned',
          phaseOrEpisodeAnchor: { phaseRef: 'vol_2' },
          effectiveFromChapterId: 'ch_03',
          triggerSummary: '吞噬筑基妖丹复苏',
          fieldOverrides: {
            summary: '寒光凛冽的古仙宝镜',
            'mechanics.coreFunction': '定身照魂神光',
          },
          customDetailOverrides: { artifact_grade: '上品灵器' },
          stageTaboos: ['不可在元婴修士神识下暴露真名'],
        },
        {
          stageId: 'st_future_immortal',
          label: '仙器完全体',
          status: 'planned',
          phaseOrEpisodeAnchor: { fromEpisodeId: 'ep_05' },
          customDetailOverrides: { artifact_grade: '通天灵宝' },
        },
      ],
    });

    const atCh03 = resolveCardAtChapter(propCard, {
      pov: 'author',
      targetChapterId: 'ch_03',
      targetOrdinal: 2,
      orderedEpisodeIds: ORDERED_EPISODES,
      chapterOrdinalById: CHAPTER_ORDINAL,
      episodePhaseById: EPISODE_PHASE,
    });

    expect(atCh03.activeStages.map((s) => s.stageId)).toEqual(['st_awakened']);
    expect(atCh03.retiredStagesWithTrace.map((s) => s.stageId)).toEqual(['st_broken']);
    expect(atCh03.strippedFutureStageCount).toBe(1);
    expect(atCh03.card.evolutionStages?.some((s) => s.stageId === 'st_future_immortal')).toBe(
      false,
    );
    expect(atCh03.card.summary).toBe('寒光凛冽的古仙宝镜');
    if (atCh03.card.type === 'prop') {
      expect(atCh03.card.mechanics?.coreFunction).toBe('定身照魂神光');
    }
    expect(atCh03.card.details?.artifact_grade).toBe('上品灵器');
    expect(atCh03.evolutionSummaryLine).toContain('器灵苏醒期');
    expect(atCh03.evolutionSummaryLine).toContain('镜背留下一道血祭裂纹');
    expect(atCh03.evolutionSummaryLine).toContain('不可在元婴修士神识下暴露真名');
    // Input card remains unmutated
    expect(propCard.summary).toBe('布满铜绿的古镜');
  });
  it('bridges golden_finger.suppressionArcs and strips future arcs beyond targetOrdinal', () => {
    const gfCard = assetCardSchema.parse({
      id: 'gf_panel',
      type: 'golden_finger',
      name: '深蓝推演盘',
      suppressionArcs: [
        {
          arcId: 'sup_now',
          title: '天道法则压制',
          fromEpisodeId: 'ep_02',
          toEpisodeId: 'ep_03',
          suppressionMode: 'downgraded_subaccount',
          forbiddenCapabilities: ['跨阶位一键满级', '时间回溯'],
          protagonistFallbackMeans: '纯靠前两卷苦修肉身搏杀',
        },
        {
          arcId: 'sup_future',
          title: '终卷大道剥夺',
          fromEpisodeId: 'ep_05',
          suppressionMode: 'full_seal',
          forbiddenCapabilities: ['全部推演能力'],
        },
      ],
    });

    const resolved = resolveCardAtChapter(gfCard, {
      pov: 'author',
      targetOrdinal: 2,
      targetEpisodeId: 'ep_03',
      orderedEpisodeIds: ORDERED_EPISODES,
    });

    expect(resolved.activeSuppressionArcs.map((a) => a.arcId)).toEqual(['sup_now']);
    expect(resolved.activeStageTaboos).toEqual(['封禁能力：跨阶位一键满级', '封禁能力：时间回溯']);
    expect(resolved.evolutionSummaryLine).toContain('天道法则压制');
    if (resolved.card.type === 'golden_finger') {
      expect(resolved.card.suppressionArcs?.map((a) => a.arcId)).toEqual(['sup_now']);
    }
  });

  it('works across all 8 base card types and strips author_only stages & secrets in non-author POV', () => {
    const schema = cardSchemaSpecSchema.parse({
      customFields: [
        {
          key: 'public_realm',
          label: '明面境界',
          appliesTo: ['*'],
          control: 'text',
          promptTier: 'core',
          secretScope: 'public',
        },
        {
          key: 'true_backhand',
          label: '暗藏底牌',
          appliesTo: ['*'],
          control: 'text',
          promptTier: 'core',
          secretScope: 'author_only',
        },
      ],
    });

    const eightTypes = [
      'character',
      'golden_finger',
      'rule',
      'location',
      'organization',
      'prop',
      'visual_motif',
      'lore',
    ] as const;

    const cards: AssetCard[] = eightTypes.map((type, idx) =>
      assetCardSchema.parse({
        id: `card_${type}`,
        type,
        name: `测试卡_${idx}`,
        secrets: { surface: '表象', truth: '不可告人真相' },
        details: { public_realm: '筑基初期', true_backhand: '混沌神雷珠' },
        evolutionStages: [
          {
            stageId: `st_pub_${type}`,
            label: '第二卷公开蜕变',
            status: 'active',
            visibility: 'public',
            customDetailOverrides: { public_realm: '筑基圆满' },
          },
          {
            stageId: `st_sec_${type}`,
            label: '暗线夺舍伏笔',
            status: 'active',
            visibility: 'author_only',
            customDetailOverrides: { true_backhand: '元婴本源烙印' },
          },
        ],
      }),
    );

    const readerResolved = resolveCardsAtChapter(cards, {
      pov: 'reader',
      cardSchema: schema,
    });
    expect(readerResolved).toHaveLength(8);
    for (const r of readerResolved) {
      expect(r.activeStages).toHaveLength(1);
      expect(r.activeStages[0].visibility).toBe('public');
      expect(r.card.secrets).toBeUndefined();
      expect(r.card.details?.public_realm).toBe('筑基圆满');
      expect(r.card.details?.true_backhand).toBeUndefined();
    }
  });
});
