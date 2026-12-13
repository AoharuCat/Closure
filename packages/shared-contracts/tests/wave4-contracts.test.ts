import { describe, expect, it } from 'vitest';
import {
  assembleChapterChainArtifacts,
  auditRescueRequestSchema,
  compileSettingPrefix,
  isSceneInEpisode,
  projectGrowthCurvesForReadContext,
  projectPacingCurveForReadContext,
  resolveTier,
  sanitizeAssetCardForPov,
  selectScenesForEpisode,
  type EntryHit,
  type NativeReadContext,
  type SceneGraph,
  type SettingPrefixInput,
} from '../src/index';
import { compileSettingContext } from '../src/agent-tools';

function makeBoundedReadContext(
  targetOrdinal: number,
  povKind: 'author' | 'reader' | 'character' = 'author',
): NativeReadContext {
  return {
    workId: 'work-1',
    sessionId: 'sess-1',
    contextSha256: 'a'.repeat(64),
    presentationOrder: {
      orderedEpisodeIds: ['ep-0', 'ep-1', 'ep-2', 'ep-3'],
    },
    h: {
      kind: 'chapter-bounded',
      targetOrdinal,
      includeTargetPreEdit: true,
      includeTargetPublished: false,
    },
    t: {
      kind: 'ordinal-bound',
      ceiling: targetOrdinal,
    },
    pov: povKind === 'character' ? { kind: 'character', characterId: 'char-1' } : { kind: povKind },
  } as unknown as NativeReadContext;
}

describe('P0-1: isSceneInEpisode / selectScenesForEpisode 与纯章序场景兼容', () => {
  const episodes = [
    { id: 'ep-0', index: 0, title: '序章' },
    { id: 'ep-1', index: 1, title: '第一章' },
    { id: 'ep-2', index: 2, title: '第二章' },
  ];

  const graph = {
    version: 1,
    updatedBy: 'user',
    lines: [{ id: 'main', name: '主线', type: 'main' }],
    edges: [],
    art_overrides: [],
    nodes: [
      {
        id: 's-explicit',
        storyTime: 0,
        role: 'normal',
        lineTags: ['main'],
        episodeId: 'ep-1',
        presentationOrder: { chapter: 1, pos: 0 },
      },
      {
        id: 's-chapter-only',
        storyTime: 1,
        role: 'normal',
        lineTags: ['main'],
        presentationOrder: { chapter: 1, pos: 1 },
      },
      {
        id: 's-mismatched-explicit',
        storyTime: 2,
        role: 'normal',
        lineTags: ['main'],
        episodeId: 'ep-2',
        presentationOrder: { chapter: 1, pos: 2 },
      },
      {
        id: 's-spans',
        storyTime: 3,
        role: 'normal',
        lineTags: ['main'],
        presentationOrder: { chapter: 0, pos: 0 },
        presentationSpans: [{ episodeId: 'ep-1', pos: 2 }],
      },
    ],
  } as unknown as SceneGraph;

  it('不传 episodeContext 时严格保留既有纯 episodeId/presentationSpans 精确匹配语义', () => {
    expect(isSceneInEpisode(graph.nodes[1]!, 'ep-1')).toBe(false);
    expect(selectScenesForEpisode(graph, 'ep-1').map((s) => s.id)).toEqual([
      's-explicit',
      's-spans',
    ]);
  });

  it('传入 episodeContext 时兼容仅有 presentationOrder.chapter 的新建/拖拽场景', () => {
    expect(isSceneInEpisode(graph.nodes[1]!, 'ep-1', { episodes })).toBe(true);
    // 已有明确 episodeId === 'ep-2' 的场景不会被 chapter=1 回落误匹配到 ep-1
    expect(isSceneInEpisode(graph.nodes[2]!, 'ep-1', { episodes })).toBe(false);
    expect(
      selectScenesForEpisode(graph, 'ep-1', { episodeContext: { episodes } }).map((s) => s.id),
    ).toEqual(['s-explicit', 's-chapter-only', 's-spans']);
  });
});

describe('P1-6: location 在场激活与非 author POV 设定脱敏', () => {
  const input: SettingPrefixInput = {
    asset_cards: [
      {
        id: 'loc-active',
        type: 'location',
        name: '黑石堡垒',
        tier: 'micro',
        basics: { type: '要塞', scale: '千人驻守', region: '北境裂谷' },
        environment: {
          terrain: '玄武岩悬崖',
          climate: '终年暴雪',
          lighting: '火把昏暗摇曳',
          sound: '寒风啸叫',
          smell: '硫磺与铁锈',
          moodKeywords: ['压抑', '凛冽'],
        },
        history: { currentSituation: '北境防线刚遭遇夜袭' },
        worldAndCanon: { localRules: ['夜间禁止在城墙点火把超过三盏'] },
        landmarks: ['北望塔'],
        secrets: { surface: '普通边境要塞', truth: '地底镇压着古神心脏' },
      },
      {
        id: 'loc-idle',
        type: 'location',
        name: '王都港口',
        environment: { terrain: '天然深水湾' },
      },
      {
        id: 'char-hero',
        type: 'character',
        name: '林夜',
        tier: 'core',
        personality: { coreTraits: ['冷静'], innerTruth: '实为帝国亡储刺客' },
        masqueradeIdentities: [
          { layer: 'hidden_mastermind', alias: '夜枭首领', identityNote: '地下情报网主理人' },
        ],
        secrets: { surface: '普通流民', truth: '王室遗孤' },
      },
      {
        id: 'org-shadow',
        type: 'organization',
        name: '灰衣会',
        tier: 'core',
        ideology: {
          coreBelief: '以暗止乱',
          publicImage: '慈善商行联盟',
          hiddenFace: '暗杀王室派系',
        },
      },
      {
        id: 'card-hidden',
        type: 'character',
        name: '幕后真凶',
        tier: 'core',
        visibility: 'hidden',
        summary: '第三卷才会揭晓的黑手',
      },
    ] as NonNullable<SettingPrefixInput['asset_cards']>,
  };

  it('静态默认下 location 保持 micro，传入 activeCardIds 后激活完整环境与边界摘要', () => {
    expect(resolveTier(input.asset_cards![0]!)).toBe('micro');
    expect(resolveTier(input.asset_cards![0]!, ['loc-active'])).toBe('core');

    const defaultItems = compileSettingPrefix(input);
    expect(defaultItems.some((item) => item.label.includes('黑石堡垒'))).toBe(false);

    const activeItems = compileSettingPrefix(input, {
      activeCardIds: ['loc-active'],
      pov: 'author',
    });
    const locItem = activeItems.find((item) => item.label.includes('黑石堡垒'));
    expect(locItem).toBeDefined();
    expect(locItem!.content).toContain('玄武岩悬崖');
    expect(locItem!.content).toContain('火把昏暗摇曳');
    expect(locItem!.content).toContain('夜间禁止在城墙点火把超过三盏');
    expect(activeItems.some((item) => item.label.includes('王都港口'))).toBe(false);
  });

  it('非 author 视角彻底剔除 visibility !== known 卡与 secrets / innerTruth / hiddenFace / masqueradeIdentities', () => {
    const readerItems = compileSettingPrefix(input, {
      activeCardIds: ['loc-active'],
      pov: 'reader',
    });
    const combined = readerItems.map((i) => `${i.label}\n${i.content}`).join('\n');
    expect(combined).not.toContain('幕后真凶');
    expect(combined).not.toContain('暗杀王室派系');
    expect(combined).toContain('慈善商行联盟');
    expect(combined).not.toContain('表层 vs 内在真相');

    const sanitizedChar = sanitizeAssetCardForPov(input.asset_cards![2]!, 'character');
    expect(sanitizedChar).not.toBeNull();
    expect(JSON.stringify(sanitizedChar)).not.toContain('王室遗孤');
    expect(JSON.stringify(sanitizedChar)).not.toContain('夜枭首领');
    expect(JSON.stringify(sanitizedChar)).not.toContain('帝国亡储刺客');
    expect(sanitizeAssetCardForPov(input.asset_cards![4]!, 'reader')).toBeNull();
  });

  it('compileSettingContext 在非 author 视角对动态检索命中同步脱敏与过滤', () => {
    const hits: EntryHit[] = [
      {
        entryId: 'char-hero',
        projectId: '00001',
        entryType: 'character',
        sourceKind: 'setting_card',
        name: '林夜',
        bodyText: JSON.stringify(input.asset_cards![2]),
        visibility: 'known',
        score: 0.9,
      },
      {
        entryId: 'card-hidden',
        projectId: '00001',
        entryType: 'character',
        sourceKind: 'setting_card',
        name: '幕后真凶',
        bodyText: JSON.stringify(input.asset_cards![4]),
        visibility: 'hidden',
        score: 0.8,
      },
    ];
    const ctx = compileSettingContext(input, hits, undefined, {
      activeCardIds: ['loc-active'],
      pov: 'reader',
    });
    expect(ctx.dynamicSuffix).toContain('冷静');
    expect(ctx.dynamicSuffix).not.toContain('王室遗孤');
    expect(ctx.dynamicSuffix).not.toContain('幕后真凶');
  });
});

describe('L3/P1-5: GrowthCurve & PacingCurve 按 readContext.h/pov 安全裁剪', () => {
  it('chapter-bounded 裁剪未解锁转折点/结局与未来节奏点，author 全书视野完整保留', () => {
    const curves = [
      {
        character_id: 'char-hero',
        start_state: '流亡孤儿',
        end_state: '登基称帝',
        linked_episode_ids: ['ep-0', 'ep-1', 'ep-3'],
        turning_points: [
          { turning_point: '第1章拜师', linked_episode_ids: ['ep-1'] },
          { turning_point: '第3章弑师复仇', linked_episode_ids: ['ep-3'] },
        ],
        regressions: ['怀疑自我'],
      },
      {
        character_id: 'char-late',
        start_state: '第3章才登场',
        end_state: '退隐',
        linked_episode_ids: ['ep-3'],
        turning_points: [{ turning_point: '终章决战', linked_episode_ids: ['ep-3'] }],
        regressions: [],
      },
    ];
    const boundedReader = projectGrowthCurvesForReadContext(curves, {
      readContext: makeBoundedReadContext(1, 'reader'),
    });
    expect(boundedReader.ok).toBe(true);
    expect(boundedReader.clipped).toBe(true);
    expect(boundedReader.data).toHaveLength(1);
    expect(boundedReader.data![0]!.linked_episode_ids).toEqual(['ep-0', 'ep-1']);
    expect(boundedReader.data![0]!.turning_points.map((t) => t.turning_point)).toEqual([
      '第1章拜师',
    ]);
    expect(boundedReader.data![0]!.end_state).toBeUndefined();

    const pacing = {
      unit: 'episode' as const,
      target_shape: '终章大高潮',
      risks: ['全书后期节奏可能塌陷'],
      points: [
        { refId: 'ep-0', intensity: 4 },
        { refId: 'ep-1', intensity: 6 },
        { refId: 'ep-3', intensity: 10 },
      ],
    };
    const boundedPacing = projectPacingCurveForReadContext(pacing, {
      readContext: makeBoundedReadContext(1, 'reader'),
    });
    expect(boundedPacing.ok).toBe(true);
    expect(boundedPacing.data!.points.map((p) => p.refId)).toEqual(['ep-0', 'ep-1']);
    expect(boundedPacing.data!.target_shape).toBeUndefined();
    expect(boundedPacing.data!.risks).toEqual([]);
  });
});

describe('CR-wave4-2 & CR-wave4-6: 设定前缀脱敏 / read-tools 缺省 fail-closed / chapter 1-based 对齐 / rescue schema', () => {
  it('CR-wave4-2：compileSettingPrefix 非 author POV 剥除 npcAutonomy.flipPrerequisites 与 suppressionArcs 剧透字段；assembleChapterChainArtifacts 默认 reader POV + episode activeCardIds', () => {
    const project = {
      asset_cards: [
        {
          id: 'char-hero',
          type: 'character' as const,
          name: '林昭',
          summary: '主角',
          npcAutonomy: {
            independentAgenda: '追查师门灭门案',
            localSuperiority: '剑术同境无敌',
            resourceCeiling: '最多调动三名死士',
            flipPrerequisites: '第五十章得知养父实为凶手后黑化反水',
          },
        },
        {
          id: 'gf-seal',
          type: 'golden_finger' as const,
          name: '残缺星盘',
          summary: '推演古阵',
          suppressionArcs: [
            {
              arcId: 'arc-future',
              title: '北境封印期',
              currentlyActive: false,
              volumeIndex: 3,
              fromEpisodeId: 'ep-5',
              toEpisodeId: 'ep-8',
              triggerCondition: '触发天劫后休眠',
              suppressionMode: 'full_seal' as const,
              forbiddenCapabilities: ['推演天机'],
              postEvolutionNote: '解封后直接升阶至太古星图',
            },
            {
              arcId: 'arc-active',
              title: '当前灵脉受限',
              currentlyActive: true,
              volumeIndex: 1,
              fromEpisodeId: 'ep-1',
              toEpisodeId: 'ep-2',
              triggerCondition: '剧透触发条件不应外泄',
              suppressionMode: 'downgraded_subaccount' as const,
              forbiddenCapabilities: ['跨境传讯'],
              protagonistFallbackMeans: '手绘符阵替代',
              postEvolutionNote: '剧透演化注记不应外泄',
            },
          ],
        },
        {
          id: 'char-hidden',
          type: 'character' as const,
          name: '幕后反派',
          summary: '第10章出场',
          npcAutonomy: {
            independentAgenda: '密谋篡位',
            flipPrerequisites: '反派密辛前提',
          },
        },
        {
          id: 'char-secret',
          type: 'character' as const,
          name: '暗桩密使',
          visibility: 'hidden' as const,
          summary: '读者尚未获知的真凶身份',
        },
        {
          id: 'loc-stone-room',
          type: 'location' as const,
          name: '古石室',
          tier: 'micro' as const,
          summary: '本章在场激活的地点',
          environment: { climate: '潮湿阴冷' },
        },
        {
          id: 'loc-final-palace',
          type: 'location' as const,
          name: '终局神殿',
          tier: 'micro' as const,
          summary: '未在本章登场的终局地点细节',
          environment: { climate: '终局雷暴永夜' },
        },
      ],
      scene_graph: {
        version: 1,
        updatedBy: 'user',
        lines: [{ id: 'main', name: '主线', type: 'main' }],
        edges: [],
        art_overrides: [],
        nodes: [
          {
            id: 'scene-1',
            title: '石室试阵',
            episodeId: 'ep-1',
            storyTime: 1,
            role: 'normal',
            lineTags: ['main'],
            presentationOrder: { chapter: 0, pos: 0 },
            assetRefs: ['char-hero', 'gf-seal', 'loc-stone-room'],
          },
        ],
      },
      episode_outlines: [{ id: 'ep-1', index: 0, title: '第一章' }],
    } as unknown as SettingPrefixInput;

    const readerPrefix = compileSettingPrefix(project, {
      pov: 'reader',
      activeCardIds: ['char-hero', 'gf-seal'],
    })
      .map((i) => i.content)
      .join('\n');
    expect(readerPrefix).toContain('追查师门灭门案');
    expect(readerPrefix).not.toContain('得知养父实为凶手后黑化反水');
    expect(readerPrefix).toContain('当前灵脉受限');
    expect(readerPrefix).toContain('跨境传讯');
    expect(readerPrefix).not.toContain('北境封印期');
    expect(readerPrefix).not.toContain('触发天劫后休眠');
    expect(readerPrefix).not.toContain('解封后直接升阶至太古星图');
    expect(readerPrefix).not.toContain('剧透触发条件不应外泄');
    expect(readerPrefix).not.toContain('剧透演化注记不应外泄');

    const authorPrefix = compileSettingPrefix(project, { pov: 'author' })
      .map((i) => i.content)
      .join('\n');
    expect(authorPrefix).toContain('得知养父实为凶手后黑化反水');
    expect(authorPrefix).toContain('北境封印期');
    expect(authorPrefix).toContain('解封后直接升阶至太古星图');

    const assembled = assembleChapterChainArtifacts(
      project as unknown as Parameters<typeof assembleChapterChainArtifacts>[0],
      'ep-1',
    );
    const settingsText = String(assembled.settings_context ?? '');
    expect(settingsText).toContain('追查师门灭门案');
    expect(settingsText).toContain('潮湿阴冷');
    expect(settingsText).not.toContain('得知养父实为凶手后黑化反水');
    expect(settingsText).not.toContain('北境封印期');
    expect(settingsText).not.toContain('反派密辛前提');
    expect(settingsText).not.toContain('暗桩密使');
    expect(settingsText).not.toContain('终局雷暴永夜');
  });

  it('CR-wave4-6：read-tools 缺省 readContext 时 fail-closed；non-author 隐藏 regressions 与未挂章未来弧；chapter 1-based 对齐 0-based 序号', () => {
    const curves = [
      {
        character_id: 'char-hero',
        start_state: '起点',
        end_state: '终局真相',
        linked_episode_ids: ['ep-0', 'ep-1'],
        turning_points: [{ turning_point: '初醒', linked_episode_ids: ['ep-0'] }],
        regressions: ['暗黑回潮'],
      },
      {
        character_id: 'char-unlinked',
        start_state: '未关联章的未来伏笔角色',
        end_state: '幕后大佬',
        linked_episode_ids: [],
        turning_points: [],
        regressions: ['隐藏黑历史'],
      },
    ];
    const pacing = {
      unit: 'chapter' as const,
      target_shape: '高燃递进',
      risks: ['全书风险'],
      points: [
        { refId: 'chapter-1', intensity: 4 },
        { refId: 'chapter-2', intensity: 6 },
        { refId: 'chapter-3', intensity: 9 },
      ],
    };

    const noRcGrowth = projectGrowthCurvesForReadContext(curves);
    expect(noRcGrowth.ok).toBe(false);
    expect(noRcGrowth.reason).toBe('read-context-unavailable');
    expect(noRcGrowth.data).toBeUndefined();

    const noRcPacing = projectPacingCurveForReadContext(pacing);
    expect(noRcPacing.ok).toBe(false);
    expect(noRcPacing.reason).toBe('read-context-unavailable');
    expect(noRcPacing.data).toBeUndefined();

    // targetOrdinal=1 → 已解锁 ordinal 0, 1（第1、2章）→ chapter-1、chapter-2 可见，chapter-3 不可见
    const boundedReaderGrowth = projectGrowthCurvesForReadContext(curves, {
      readContext: makeBoundedReadContext(1, 'reader'),
    });
    expect(boundedReaderGrowth.ok).toBe(true);
    expect(boundedReaderGrowth.data?.map((c) => c.character_id)).toEqual(['char-hero']);
    expect(boundedReaderGrowth.data?.[0]?.regressions).toEqual([]);

    const boundedCharGrowth = projectGrowthCurvesForReadContext(curves, {
      readContext: makeBoundedReadContext(1, 'character'),
    });
    expect(boundedCharGrowth.ok).toBe(true);
    expect(boundedCharGrowth.data?.[0]?.regressions).toEqual([]);

    const boundedChapterPacing = projectPacingCurveForReadContext(pacing, {
      readContext: makeBoundedReadContext(1, 'reader'),
    });
    expect(boundedChapterPacing.ok).toBe(true);
    expect(boundedChapterPacing.data?.points.map((p) => p.refId)).toEqual([
      'chapter-1',
      'chapter-2',
    ]);

    const ch1OnlyPacing = projectPacingCurveForReadContext(pacing, {
      readContext: makeBoundedReadContext(0, 'reader'),
    });
    expect(ch1OnlyPacing.ok).toBe(true);
    expect(ch1OnlyPacing.data?.points.map((p) => p.refId)).toEqual(['chapter-1']);
  });

  it('CR-wave4-6：auditRescueRequestSchema 接收 manuscriptText / applyToChapter / saveSnapshot 扩展字段', () => {
    const parsed = auditRescueRequestSchema.parse({
      projectPath: '/proj',
      chapterId: 'ch-1',
      manuscriptText: '测试正文',
      applyToChapter: true,
      saveSnapshot: true,
    });
    expect(parsed.manuscriptText).toBe('测试正文');
    expect(parsed.applyToChapter).toBe(true);
    expect(parsed.saveSnapshot).toBe(true);
  });
});
