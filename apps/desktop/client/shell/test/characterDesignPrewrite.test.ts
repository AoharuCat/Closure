import { describe, expect, it } from 'vitest';
import {
  buildCharacterSchoolRemediationQuestion,
  compileBookScreenwritingConstitution,
  compileChapterScreenwritingContext,
  deriveCharacterPipelineRadar,
  estimateScreenwritingTokens,
  formatCharacterPipelineRadarReminders,
  formatSceneExecutionContractMarkdown,
  TIER_D_CONTRACT_DEFAULT_MAX_CHARS,
  TIER_S_CONSTITUTION_DEFAULT_MAX_CHARS,
  type AssetCard,
  type EpisodeOutline,
  type GrowthCurve,
  type RelationshipGraph,
  type SceneGraph,
} from '@closure/shared-contracts';

function makeHeroCard(id: string, overrides: Record<string, unknown> = {}): AssetCard {
  return {
    id,
    type: 'character',
    name: `角色-${id}`,
    characterTier: 'S',
    status: 'active',
    tags: ['主角'],
    relationships: [],
    sourceRefs: [],
    basics: { functionalRole: '主角' },
    appearance: {
      visualSignature: '右眉旧疤配褪色青铜怀表',
      attireAndDemeanor: '粗布短褐，肩背笔挺',
      habitualGesture: '撒谎时指尖轻敲怀表盖',
      ironicProp: '停摆的师门怀表',
      idleActions: { relaxed: '拨弄铜丝', tenseOrLying: '攥紧表链', combatResolve: '反扣短匕' },
    },
    personality: {
      surface: '温吞寡言的修表匠，说话慢半拍',
      socialMask: '处处算计银钱、装作事不关己的精明市井客',
      innerTruth: '宁肯自毁经脉也不愿再让身边人重演十年前灭门惨剧',
    },
    abilities: {
      core: ['盲拆三阶机括锁', '残缺灵枢逆推阵眼', '第三项多余能力不该注入'],
      cost: '每次强催灵枢左臂经脉灼裂半日并短暂失聪',
    },
    voice: { speechStyle: '短句冷淡，喜用齿轮比喻', behaviorStyle: '入室先扫视退路与盲区' },
    desireAndBottomline: {
      coreDesire: '拆毁天枢锁脉大阵',
      coreFear: '连累仅存同门',
      oocAnchors: ['绝不出卖平民'],
    },
    writingCheatSheet: {
      firstImpression: '像一把磨哑了锋刃的旧铜尺，静默却压人',
      recurringImagery: ['青铜碎屑', '雨夜表针', '冷灰炉火', '第四意象应截断'],
      vocabulary: {
        verbs: ['拧', '抠', '卡', '多余动词'],
        metaphors: ['像断齿发条', '像冻裂釉面', '像渗血锈斑', '多余比喻'],
        forbidden: ['霸气侧漏', '邪魅一笑', '倒吸一口凉气', '嘴角微微上扬', '恐怖如斯', '第六禁词'],
      },
    },
    soulCraft: {
      readerHook: '装作怯懦修表匠的盲拆死局猎人',
      humanNoise: '修表前必须吹三口气并嫌弃热茶太烫',
      beliefLieAndCage: '以为只有孤身算尽一切才能护住他人',
      permanentHandicap: '右耳高频听觉永久受损，雷雨夜难以听清低语',
      arcType: 'positive',
      signatureMomentAndFinale: '废矿绝境主动把怀表钥匙交给师妹独自断后',
    },
    ...overrides,
  } as unknown as AssetCard;
}

function makeEpisode(overrides: Partial<EpisodeOutline> = {}): EpisodeOutline {
  return {
    id: 'ep-01',
    index: 0,
    title: '修表铺雨夜',
    purpose: '推进主线线索',
    core_event: '暗巷接头',
    status: 'planned',
    dependsOn: [],
    character_progressions: [],
    emotional_beats: ['克制'],
    pacing_beats: ['稳'],
    foreshadowing: [],
    payoffs: [],
    ...overrides,
  };
}

function makeSceneGraph(
  assetRefs: string[],
  summary = '普通推进场景',
  goal = '完成接头',
): SceneGraph {
  return {
    nodes: [
      {
        id: 'sc-01',
        episodeId: 'ep-01',
        title: '修表铺内',
        summary,
        role: 'core-anchor',
        storyTime: 1,
        presentationOrder: { chapter: 0, pos: 0 },
        lineTags: ['line-main'],
        assetRefs,
        craftBlueprint: { goal, obstacle: '雨声嘈杂' },
      },
    ],
    edges: [],
    lines: [
      {
        id: 'line-main',
        name: '主线',
        topology_role: 'converging',
        displacement: 'none',
        visibility: { status: 'open' },
      },
    ],
    art_overrides: [],
    version: 1,
    updatedBy: 'user',
  };
}

describe('character design prewrite assembly & budgets', () => {
  it('injects distinct Tier S school operational laws and stays empty when unset', () => {
    const empty = compileBookScreenwritingConstitution({
      creativeBrief: { core_selling_point: '测试卖点' },
    });
    expect(empty.sectionsIncluded).not.toContain('character_design_schools');
    expect(empty.markdown).not.toContain('生效角色设计学派操作律');

    const daily = compileBookScreenwritingConstitution({
      creativeBrief: {
        core_selling_point: '校园轻喜剧',
        creative_philosophy: { characterDesignSchools: ['daily_bond_charm'] },
      },
    });
    const dark = compileBookScreenwritingConstitution({
      creativeBrief: {
        core_selling_point: '暗黑心理剧',
        creative_philosophy: { characterDesignSchools: ['toxic_defense_surgery'] },
      },
    });
    expect(TIER_S_CONSTITUTION_DEFAULT_MAX_CHARS).toBe(1600);
    expect(daily.sectionsIncluded).toContain('character_design_schools');
    expect(dark.sectionsIncluded).toContain('character_design_schools');
    expect(daily.markdown).toContain('日常微光·喜剧蓄水派');
    expect(dark.markdown).toContain('心理防御·暗黑手术派');
    expect(daily.markdown).not.toBe(dark.markdown);
    expect(daily.markdown.length).toBeLessThanOrEqual(TIER_S_CONSTITUTION_DEFAULT_MAX_CHARS);
  });

  it('physically strips innerTruth on non-author POV and keeps it only for author POV', () => {
    const hero = makeHeroCard('hero-1');
    const sg = makeSceneGraph(['hero-1']);
    const ep = makeEpisode();
    for (const pov of ['reader', 'character', undefined] as const) {
      const c = compileChapterScreenwritingContext({
        episode: ep,
        sceneGraph: sg,
        assetCards: [hero],
        pov,
      });
      const mc = c.onStageCharacters[0]!;
      expect(mc.personality?.surface).toBeTruthy();
      expect(mc.personality?.socialMask).toBeTruthy();
      expect(mc.personality?.innerTruth).toBeUndefined();
      const md = formatSceneExecutionContractMarkdown(c);
      expect(md).not.toContain('重演十年前灭门惨剧');
    }

    const authorContract = compileChapterScreenwritingContext({
      episode: ep,
      sceneGraph: sg,
      assetCards: [hero],
      pov: 'author',
    });
    expect(authorContract.onStageCharacters[0]?.personality?.innerTruth).toContain(
      '重演十年前灭门惨剧',
    );
    expect(formatSceneExecutionContractMarkdown(authorContract)).toContain('核=宁肯自毁经脉');
  });

  it('injects writingCheatSheet limits, firstImpression L1 gating, abilities cap, and effectiveSchools override', () => {
    const hero = makeHeroCard('hero-1', { designSchoolOverride: 'daily_bond_charm' });
    const sg = makeSceneGraph(['hero-1']);
    const ep = makeEpisode({ index: 3 });

    const l1Contract = compileChapterScreenwritingContext({
      episode: ep,
      sceneGraph: sg,
      assetCards: [hero],
      creativeBrief: {
        creative_philosophy: { characterDesignSchools: ['mythic_curse_bond'] },
      },
      arcRegistry: { beats: [] },
      mentionRows: [{ cardId: 'hero-1', episodeId: 'ep-01', ordinal: 1, presence: 'present' }],
      currentOrdinal: 3,
      pov: 'author',
    });
    const l1 = l1Contract.onStageCharacters[0]!;
    expect(l1.effectiveSchools).toEqual(['daily_bond_charm']);
    expect(l1.abilities?.core).toHaveLength(2);
    expect(l1.abilities?.cost).toContain('灼裂半日');
    expect(l1.writingCheatSheet?.firstImpression).toBeTruthy();
    expect(l1.writingCheatSheet?.recurringImagery).toHaveLength(3);
    expect(l1.writingCheatSheet?.verbs).toHaveLength(3);
    expect(l1.writingCheatSheet?.metaphors).toHaveLength(3);
    expect(l1.writingCheatSheet?.forbidden).toHaveLength(5);
    expect(l1.onionHint?.length).toBeLessThanOrEqual(55);

    const md = formatSceneExecutionContractMarkdown(l1Contract);
    expect(md).toContain('【禁词=');
    expect(md).not.toContain('第六禁词');
    expect(md).not.toContain('第三项多余能力不该注入');

    const l2Contract = compileChapterScreenwritingContext({
      episode: ep,
      sceneGraph: sg,
      assetCards: [hero],
      arcRegistry: {
        beats: [
          {
            id: 'b-1',
            arcKind: 'growth',
            arcRef: 'growth:hero-1',
            episodeId: 'ep-02',
            episodeIndex: 2,
            action: 'advance',
            note: '日常喝茶互损',
            revealLayer: 'L2_daily',
          },
        ],
      },
      currentOrdinal: 3,
      pov: 'author',
    });
    expect(l2Contract.onStageCharacters[0]?.writingCheatSheet?.firstImpression).toBeUndefined();
  });

  it('selects soulCraft fields based on scene phase (daily_setup vs pressure_climax vs balanced)', () => {
    const hero = makeHeroCard('hero-1');
    const daily = compileChapterScreenwritingContext({
      episode: makeEpisode({ unit_phase: 'setup' }),
      sceneGraph: makeSceneGraph(['hero-1'], '轻快日常喝茶闲聊', '攒日常水位'),
      assetCards: [hero],
      creativeBrief: { tone: '轻松日常' },
    }).onStageCharacters[0]!.soulCraft!;
    expect(daily.readerHook).toBeTruthy();
    expect(daily.humanNoise).toBeTruthy();
    expect(daily.arcType).toBe('positive');
    expect(daily.beliefLieAndCage).toBeUndefined();
    expect(daily.permanentHandicap).toBeUndefined();

    const climax = compileChapterScreenwritingContext({
      episode: makeEpisode({ unit_phase: 'climax', dramaticBudget: 'heavy_dramatize' }),
      sceneGraph: makeSceneGraph(['hero-1'], '废矿绝境生死对决', '撕破自欺断后'),
      assetCards: [hero],
      creativeBrief: { tone: '高压悲壮' },
    }).onStageCharacters[0]!.soulCraft!;
    expect(climax.beliefLieAndCage).toBeTruthy();
    expect(climax.permanentHandicap).toBeTruthy();
    expect(climax.signatureMomentAndFinale).toBeTruthy();
    expect(climax.arcType).toBe('positive');
    expect(climax.readerHook).toBeUndefined();

    const balanced = compileChapterScreenwritingContext({
      episode: makeEpisode(),
      sceneGraph: makeSceneGraph(['hero-1'], '调查线索', '核对账册'),
      assetCards: [hero],
    }).onStageCharacters[0]!.soulCraft!;
    expect(balanced.readerHook).toBeTruthy();
    expect(balanced.beliefLieAndCage).toBeTruthy();
    expect(balanced.arcType).toBe('positive');
  });

  it('caps full micro-bible injection at 4 S/A cards and keeps B/C compact', () => {
    const cards = [
      makeHeroCard('s1', { characterTier: 'S' }),
      makeHeroCard('a1', { characterTier: 'A', tags: [] }),
      makeHeroCard('a2', { characterTier: 'A', tags: [] }),
      makeHeroCard('a3', { characterTier: 'A', tags: [] }),
      makeHeroCard('a4', { characterTier: 'A', tags: [] }),
      makeHeroCard('b1', { characterTier: 'B', tags: [] }),
      makeHeroCard('c1', { characterTier: 'C', tags: [] }),
    ];
    const contract = compileChapterScreenwritingContext({
      episode: makeEpisode(),
      sceneGraph: makeSceneGraph(cards.map((c) => c.id)),
      assetCards: cards,
      pov: 'author',
    });
    const byId = new Map(contract.onStageCharacters.map((c) => [c.characterId, c]));
    expect(byId.get('s1')?.soulCraft).toBeDefined();
    expect(byId.get('a3')?.soulCraft).toBeDefined();
    // 5th S/A overflows to compact B slice
    expect(byId.get('a4')?.soulCraft).toBeUndefined();
    expect(byId.get('a4')?.personality?.innerTruth).toBeUndefined();
    // B tier keeps only surface, visualSignature, voice, coreDesire
    expect(byId.get('b1')?.personality?.surface).toBeTruthy();
    expect(byId.get('b1')?.visualSignature).toBeTruthy();
    expect(byId.get('b1')?.voice).toBeDefined();
    expect(byId.get('b1')?.desireAndBottomline?.coreDesire).toBeTruthy();
    expect(byId.get('b1')?.writingCheatSheet).toBeUndefined();
    expect(byId.get('b1')?.abilities).toBeUndefined();
    expect(byId.get('b1')?.soulCraft).toBeUndefined();
    // C tier stays minimal
    expect(byId.get('c1')?.personality).toBeUndefined();
    expect(byId.get('c1')?.visualSignature).toBeUndefined();
    expect(byId.get('c1')?.desireAndBottomline).toBeUndefined();
    expect(byId.get('c1')?.writingCheatSheet).toBeUndefined();
  });

  it('uses 4000-char sectioned budget so relations and phase are never silently cut by character bios', () => {
    expect(TIER_D_CONTRACT_DEFAULT_MAX_CHARS).toBe(4000);
    const heroes = [1, 2, 3, 4].map((n) =>
      makeHeroCard(`h${n}`, {
        dramaticBone: {
          physiology: '伤痕累累'.repeat(20),
          sociology: '边缘流民'.repeat(20),
          psychology: '极度警觉'.repeat(20),
          dramaticFlaw: '宁死不信人'.repeat(20),
          coreNeed: '重拾信任'.repeat(20),
        },
      }),
    );
    const relGraph: RelationshipGraph = {
      nodes: heroes.map((h) => ({
        id: `n-${h.id}`,
        assetCardId: h.id,
        label: h.name,
        type: 'character',
        locked: false,
      })),
      edges: [
        {
          id: 'e1',
          from: 'n-h1',
          to: 'n-h2',
          relationType: 'rivalry',
          label: '宿敌互探',
          direction: 'directed',
          emotionalOpenness: 'guarded',
          sourceRefs: [],
          locked: false,
        },
      ],
      version: 1,
      updatedBy: 'user',
    };
    const contract = compileChapterScreenwritingContext({
      episode: makeEpisode({ purpose: '重场对质与关系暗流推进', phase_ref: 'p1' }),
      sceneGraph: makeSceneGraph(
        heroes.map((h) => h.id),
        '暗巷重场对质',
        '试探对方底牌',
      ),
      assetCards: heroes,
      relationshipGraph: relGraph,
      outline: {
        main_goal: '破局',
        phases: [
          {
            id: 'p1',
            title: '第一卷·暗流',
            goal: '站稳脚跟',
            map_power_ceiling: '三阶巅峰',
          },
        ],
      } as never,
      pov: 'author',
    });
    const md = formatSceneExecutionContractMarkdown(contract);
    expect(md.length).toBeLessThanOrEqual(TIER_D_CONTRACT_DEFAULT_MAX_CHARS);
    expect(md).toContain('### 二、逐场导演执行指令');
    expect(md).toContain('### 三之二、在场角色关系开合态');
    expect(md).toContain('心防开合=');
    expect(md).toContain('### 四、分卷坐标与约束');
    expect(md).toContain('三阶巅峰');
    expect(estimateScreenwritingTokens(md)).toBeGreaterThan(0);
  });

  it('formats radar reminders (long absent, stagnant L1, missing L2 warmup, sunflower) and remediation options', () => {
    const cards = [
      makeHeroCard('hero-s', { characterTier: 'S' }),
      makeHeroCard('ally-a', { characterTier: 'A', tags: [], basics: { functionalRole: '队友' } }),
    ];
    const curves: GrowthCurve[] = [
      {
        character_id: 'hero-s',
        start_state: '冷漠',
        end_state: '托付',
        linked_episode_ids: ['ep-01'],
        turning_points: [
          {
            turning_point: '绝境摊牌',
            linked_episode_ids: ['ep-04'],
            revealLayer: 'L4_pressure_choice',
          },
        ],
        regressions: [],
      },
    ];
    const radar = deriveCharacterPipelineRadar({
      assetCards: cards,
      growthCurves: curves,
      arcRegistry: { beats: [] },
      mentionRows: [
        { cardId: 'hero-s', episodeId: 'ep-00', ordinal: 0, presence: 'present' },
        { cardId: 'ally-a', episodeId: 'ep-00', ordinal: 0, presence: 'present' },
        { cardId: 'ally-a', episodeId: 'ep-01', ordinal: 1, presence: 'present' },
        { cardId: 'ally-a', episodeId: 'ep-02', ordinal: 2, presence: 'present' },
      ],
      relationshipGraph: { nodes: [], edges: [] },
      currentOrdinal: 6,
      thresholds: { longAbsentChapters: 3, stagnantL1Chapters: 3 },
    });
    const reminders = formatCharacterPipelineRadarReminders(radar, 6);
    expect(reminders.some((r) => r.includes('缺L2日常蓄水'))).toBe(true);
    expect(reminders.some((r) => r.includes('戏份失踪'))).toBe(true);
    expect(reminders.some((r) => r.includes('停滞L1'))).toBe(true);
    expect(reminders.some((r) => r.includes('向日葵'))).toBe(true);

    const q = buildCharacterSchoolRemediationQuestion({
      checkId: 'foundation.character_design_school_established',
      context: '测试上下文',
      genre: '校园轻喜剧',
    });
    expect(q.options.length).toBeGreaterThanOrEqual(3);
    expect(q.options[0]?.description).toContain('灵感参考：');
    expect(q.options.some((o) => o.id === 'school:custom')).toBe(true);
  });
});
