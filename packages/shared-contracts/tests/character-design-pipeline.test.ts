import { describe, expect, it } from 'vitest';
import {
  CHARACTER_ARC_TYPES,
  CHARACTER_DESIGN_SCHOOLS,
  CHARACTER_DESIGN_SCHOOL_IDS,
  ONION_REVEAL_LAYERS,
  arcBeatSchema,
  assetCardSchema,
  characterArcTypeSchema,
  characterDesignSchoolIdSchema,
  characterSoulCraftSchema,
  compareOnionRevealLayer,
  creativePhilosophySchema,
  deriveCharacterPipelineRadar,
  episodeOutlineSchema,
  getNextOnionRevealLayer,
  growthCurvePointSchema,
  onionRevealLayerSchema,
  recommendCharacterDesignSchools,
  resolveEffectiveCharacterSchools,
  sceneGraphSchema,
  type AssetCard,
  type CharacterDesignSchoolId,
  type GrowthCurve,
  type PreWriteValveInput,
} from '../src';
import {
  evaluatePreWriteReadinessValve,
  inspectStructuralMissingAnchors,
} from '../src/agent-tools';

const makeProtagonist = (overrides: Record<string, unknown> = {}): AssetCard =>
  assetCardSchema.parse({
    id: 'char-hero',
    type: 'character',
    name: '沈砚',
    characterTier: 'S',
    status: 'active',
    tags: ['主角'],
    basics: { functionalRole: '主角', occupation: '机关师' },
    appearance: { visualSignature: '左腕青铜旧绷带' },
    personality: { surface: '温吞寡言', innerTruth: '步步设局讨债' },
    desireAndBottomline: {
      coreDesire: '拆毁锁脉大阵夺回师门遗骸',
      coreFear: '连累仅存同门',
      oocAnchors: ['绝不为虚名暴露底牌'],
    },
    voice: { speechStyle: '短句冷淡', behaviorStyle: '思考时摩挲暗簧' },
    background: { keyPastEvents: ['锁脉血案幸存'] },
    soulCraft: {
      readerHook: '外冷内热的机关遗孤，嘴上算账暗中护短',
      humanNoise: '每次撒谎前会下意识把茶杯转半圈',
      beliefLieAndCage: '以为把所有感情锁死就能保住身边人',
      arcType: 'positive',
    },
    ...overrides,
  });

const makeATier = (id: string, name: string, overrides: Record<string, unknown> = {}): AssetCard =>
  assetCardSchema.parse({
    id,
    type: 'character',
    name,
    characterTier: 'A',
    status: 'active',
    basics: { functionalRole: '关键盟友' },
    appearance: { visualSignature: '赤铜折扇' },
    desireAndBottomline: { coreDesire: '重振家族商会' },
    voice: { speechStyle: '语速轻快带调侃' },
    npcAutonomy: { independentAgenda: '暗中收购城南矿脉契约' },
    soulCraft: { readerHook: '嘴甜心狠的笑面掌柜，唯独对失约零容忍', arcType: 'flat_impact' },
    ...overrides,
  });

const makeValveInput = (overrides: Partial<PreWriteValveInput> = {}): PreWriteValveInput => ({
  targetEpisodeId: 'ep-1',
  targetChapterNumber: 1,
  outlineDepth: 'volume',
  creativeBrief: {
    rawRequirement: '机关遗孤潜入宗门撕开十年血案',
    genre: '悬疑武侠',
    tone: '冷峻悬疑',
    creative_philosophy: { characterDesignSchools: ['toxic_defense_surgery'] },
  },
  outlineV2: {
    central_conflict: '宗门封锁真相与遗孤追查正面对撞',
    main_goal: '破开大阵揭露血案',
    phases: [{ id: 'p1', title: '第一卷', goal: '打入外门' }],
  },
  episodeOutlines: [
    episodeOutlineSchema.parse({
      id: 'ep-1',
      index: 0,
      title: '第1章 雨夜叩门',
      core_event: '沈砚借修缮古钟混入外门',
      phase_ref: 'p1',
    }),
  ],
  sceneGraph: sceneGraphSchema.parse({
    nodes: [
      {
        id: 'sc-1',
        title: '古钟初试',
        episodeId: 'ep-1',
        storyTime: 1,
        presentationOrder: { chapter: 1, pos: 0 },
        lineTags: ['l1'],
        assetRefs: ['char-hero'],
      },
    ],
    lines: [{ id: 'l1', name: '主线', topology_role: 'converging' }],
  }),
  assetCards: [makeProtagonist()],
  chapterBrief: { goal: '混入外门取得藏经阁通行牌', pov: 'char-hero' },
  protagonistCardId: 'char-hero',
  writingRulesInitialized: true,
  outlineMirrorStale: false,
  ...overrides,
});

const mkBeat = (
  id: string,
  ep: number,
  cid: string,
  layer: 'L1_hook' | 'L2_daily' | 'L4_pressure_choice',
  episodeId = `ep-${ep + 1}`,
) => ({
  id,
  episodeId,
  episodeIndex: ep,
  arcRef: `growth:${cid}`,
  arcKind: 'growth' as const,
  action: 'advance' as const,
  revealLayer: layer,
});
const mkEdge = (
  id: string,
  from: string,
  to: string,
  relationType: 'alliance' | 'rivalry' = 'alliance',
) => ({
  id,
  from,
  to,
  relationType,
  sourceRefs: [] as string[],
  locked: false,
});

describe('character-design-schools taxonomy, recommender, precedence & schemas', () => {
  it('defines all 6 schools and validates priors, precedence, onion layers, arc types & soulCraft', () => {
    expect(CHARACTER_DESIGN_SCHOOL_IDS).toHaveLength(6);
    for (const id of CHARACTER_DESIGN_SCHOOL_IDS) {
      expect(characterDesignSchoolIdSchema.parse(id)).toBe(id);
      const d = CHARACTER_DESIGN_SCHOOLS[id];
      expect(d.id).toBe(id);
      expect(d.nameZh.length > 2 && d.referenceArchetypeZh.length > 1).toBe(true);
      expect(d.priorGenreKeywords.length).toBeGreaterThanOrEqual(4);
      expect(d.buildQuestionsZh.length).toBeGreaterThanOrEqual(3);
      expect(d.preWriteLawsZh.length >= 2 && d.preWriteLawsZh.length <= 3).toBe(true);
      expect(d.reviewProtectZh.length >= 2 && d.reviewAntiPatternsZh.length >= 2).toBe(true);
      expect(d.priorityFields.length).toBeGreaterThanOrEqual(3);
    }

    const priors: Array<[Parameters<typeof recommendCharacterDesignSchools>[0], string]> = [
      [{ genre: '校园轻喜剧甜宠' }, 'daily_bond_charm'],
      [{ genreTags: ['规则怪谈', '心理剧'] }, 'toxic_defense_surgery'],
      [{ genre: '西幻史诗', genreTags: ['宿命'] }, 'mythic_curse_bond'],
      [{ genreTags: ['赛博', '群像正剧'] }, 'structural_wound_dossier'],
      [{ genreTags: ['二次元', '高燃'] }, 'catharsis_contrast_stage'],
      [{ genre: '未知实验文体' }, 'classic_dramatic_web'],
      [{}, 'classic_dramatic_web'],
    ];
    for (const [q, expected] of priors) {
      expect(recommendCharacterDesignSchools(q)[0]).toBe(expected);
    }
    expect(
      recommendCharacterDesignSchools({ genre: '校园甜宠', genreTags: ['规则怪谈', '悬疑'] }),
    ).toHaveLength(2);

    expect(resolveEffectiveCharacterSchools({})).toEqual([]);
    const b3: CharacterDesignSchoolId[] = [
      'mythic_curse_bond',
      'daily_bond_charm',
      'classic_dramatic_web',
    ];
    expect(resolveEffectiveCharacterSchools({ bookSchools: b3 })).toEqual([
      'mythic_curse_bond',
      'daily_bond_charm',
    ]);
    expect(
      resolveEffectiveCharacterSchools({
        bookSchools: ['mythic_curse_bond'],
        characterOverride: 'daily_bond_charm',
      }),
    ).toEqual(['daily_bond_charm']);
    expect(
      resolveEffectiveCharacterSchools({
        bookSchools: ['mythic_curse_bond'],
        characterOverride: null,
      }),
    ).toEqual(['mythic_curse_bond']);

    expect(compareOnionRevealLayer('L1_hook', 'L4_pressure_choice')).toBeLessThan(0);
    expect(compareOnionRevealLayer('L5_resonance', 'L2_daily')).toBeGreaterThan(0);
    expect([getNextOnionRevealLayer(null), getNextOnionRevealLayer('L5_resonance')]).toEqual([
      'L1_hook',
      null,
    ]);
    for (const l of ONION_REVEAL_LAYERS) expect(onionRevealLayerSchema.parse(l)).toBe(l);
    for (const a of CHARACTER_ARC_TYPES) expect(characterArcTypeSchema.parse(a)).toBe(a);
    expect(creativePhilosophySchema.safeParse({ characterDesignSchools: b3 }).success).toBe(false);
    expect(
      growthCurvePointSchema.parse({ turning_point: '避雨交心', revealLayer: 'L3_vulnerability' })
        .revealLayer,
    ).toBe('L3_vulnerability');
    expect(arcBeatSchema.parse(mkBeat('b1', 2, 'char-hero', 'L2_daily')).revealLayer).toBe(
      'L2_daily',
    );
    expect(characterSoulCraftSchema.parse({ readerHook: '反差萌', arcType: 'fall' }).arcType).toBe(
      'fall',
    );
    const nullSoul = assetCardSchema.parse({
      id: 'char-legacy',
      type: 'character',
      name: '旧档角色',
      soulCraft: null,
    });
    expect(nullSoul.type === 'character' && nullSoul.soulCraft).toBeNull();
  });
});

describe('deriveCharacterPipelineRadar (0-LLM cast health & <=55 char hints)', () => {
  it('flags L1 stagnation, missing L2 warmup, long absence, and sunflower risk accurately', () => {
    const hero = makeProtagonist();
    const a1 = makeATier('char-a1', '顾青');
    const a2 = makeATier('char-a2', '白芷');
    const a3 = makeATier('char-a3', '陆沉');
    const b1 = assetCardSchema.parse({
      id: 'char-b1',
      type: 'character',
      name: '路人甲',
      characterTier: 'B',
    });
    const mkCurve = (
      cid: string,
      tp: string,
      layer: 'L3_vulnerability' | 'L4_pressure_choice',
    ): GrowthCurve => ({
      character_id: cid,
      start_state: '初始',
      turning_points: [{ turning_point: tp, linked_episode_ids: [], revealLayer: layer }],
      regressions: [],
      linked_episode_ids: [],
    });
    const present = (entryId: string, ords: number[]) =>
      ords.map((ordinal) => ({ entryId, ordinal, presence: 'present' as const }));

    const radar = deriveCharacterPipelineRadar({
      assetCards: [hero, a1, a2, a3, b1],
      growthCurves: [
        mkCurve('char-a1', '绝境背刺', 'L4_pressure_choice'),
        mkCurve('char-a2', '雨夜交心', 'L3_vulnerability'),
      ],
      arcRegistry: {
        beats: [
          mkBeat('b1', 0, 'char-a1', 'L1_hook'),
          mkBeat('b2', 1, 'char-a2', 'L2_daily'),
          mkBeat('b3', 0, 'char-a3', 'L1_hook'),
        ],
      },
      mentionRows: [
        ...present('char-hero', [7]),
        ...present('char-a1', [0, 2, 4]),
        { entryId: 'char-a1', ordinal: 6, presence: 'mentioned' },
        ...present('char-a2', [1, 5]),
        ...present('char-a3', [0, 12]),
      ],
      relationshipGraph: {
        nodes: [],
        edges: [
          mkEdge('e1', 'char-hero', 'char-a1', 'alliance'),
          mkEdge('e2', 'char-a2', 'char-a3', 'rivalry'),
        ],
      },
      currentOrdinal: 7,
      protagonistCardId: 'char-hero',
    });

    expect(radar.characters.map((c) => c.characterId)).toEqual([
      'char-hero',
      'char-a1',
      'char-a2',
      'char-a3',
    ]);
    expect(radar.byCharacterId['char-a1']).toMatchObject({
      highestRevealedLayer: 'L1_hook',
      plannedNextLayer: 'L4_pressure_choice',
      l2WarmupChapters: 0,
      chaptersAtCurrentLayer: 3,
      stagnantAtL1: true,
      needsL2WarmupBeforeDarkTurn: true,
      nonProtagonistEdgeCount: 0,
      sunflowerRisk: true,
      chaptersSinceLastPresent: 3,
      longAbsent: false,
    });
    expect(radar.byCharacterId['char-a2']).toMatchObject({
      l2WarmupChapters: 2,
      needsL2WarmupBeforeDarkTurn: false,
      nonProtagonistEdgeCount: 1,
      sunflowerRisk: false,
    });
    expect(radar.byCharacterId['char-a3']).toMatchObject({
      chaptersSinceLastPresent: 7,
      longAbsent: true,
      sunflowerRisk: false,
    });
    expect(radar.byCharacterId['char-hero'].sunflowerRisk).toBe(false);
    expect(radar.castSummary).toEqual({
      longAbsentIds: ['char-a3'],
      stagnantL1Ids: ['char-a1'],
      missingL2WarmupIds: ['char-a1'],
      sunflowerRiskIds: ['char-a1'],
    });
    for (const entry of radar.characters) {
      expect(entry.preWriteOnionHint.length).toBeGreaterThan(0);
      expect(entry.preWriteOnionHint.length).toBeLessThanOrEqual(55);
    }
  });

  it('handles missing tags safely, multi-S sunflower risk accurately, and skipped episodeId alignment', () => {
    const bareNoTags = {
      id: 'char-notags',
      type: 'character',
      name: '无标签角色',
    } as unknown as AssetCard;
    const hero = makeProtagonist({ id: 's-hero', tags: [] });
    const sHeroine = makeProtagonist({
      id: 's-heroine',
      name: '林晚',
      tags: [],
      basics: { functionalRole: '女主' },
    });
    const sRival = makeProtagonist({
      id: 's-rival',
      name: '谢无咎',
      tags: [],
      basics: { functionalRole: '宿敌' },
    });
    const allyA = makeATier('a-ally', '顾青');

    const radar = deriveCharacterPipelineRadar({
      assetCards: [bareNoTags, hero, sHeroine, sRival, allyA],
      protagonistCardId: 's-hero',
      relationshipGraph: {
        nodes: [],
        edges: [mkEdge('e1', 's-hero', 's-heroine'), mkEdge('e2', 's-rival', 'a-ally')],
      },
      arcRegistry: {
        beats: [
          mkBeat('b-s1', 0, 's-heroine', 'L2_daily', 'ep-10'),
          mkBeat('b-s2', 1, 's-heroine', 'L4_pressure_choice', 'ep-20'),
        ],
      },
      episodeOrdinalById: { 'ep-10': 10, 'ep-20': 20 },
      currentOrdinal: 12,
    });
    expect(radar.byCharacterId['s-hero'].isProtagonist).toBe(true);
    expect(radar.byCharacterId['s-heroine']).toMatchObject({
      isProtagonist: false,
      sunflowerRisk: true,
      highestRevealedLayer: 'L2_daily',
      chaptersSinceLastPresent: 2,
    });
    expect(radar.byCharacterId['s-rival']).toMatchObject({
      isProtagonist: false,
      nonProtagonistEdgeCount: 1,
      sunflowerRisk: false,
    });
    expect(radar.byCharacterId['a-ally']).toMatchObject({
      nonProtagonistEdgeCount: 1,
      sunflowerRisk: false,
    });

    const fallback = deriveCharacterPipelineRadar({
      assetCards: [sHeroine, sRival],
      currentOrdinal: 1,
    });
    expect([
      fallback.byCharacterId['s-heroine'].isProtagonist,
      fallback.byCharacterId['s-rival'].isProtagonist,
    ]).toEqual([true, false]);
    expect(() =>
      evaluatePreWriteReadinessValve(
        makeValveInput({ assetCards: [makeProtagonist(), bareNoTags] }),
      ),
    ).not.toThrow();
  });
});

describe('Pre-write valve hardening (Branch 7 = A)', () => {
  const failedIds = (res: ReturnType<typeof evaluatePreWriteReadinessValve>) =>
    res.failedChecks.map((c) => c.checkId);
  const findFail = (res: ReturnType<typeof evaluatePreWriteReadinessValve>, id: string) =>
    res.failedChecks.find((c) => c.checkId === id);

  it('blocks bare untiered protagonist cards at S-tier (no empty-shell loophole)', () => {
    const bare = assetCardSchema.parse({
      id: 'char-bare',
      type: 'character',
      name: '空壳主角',
      tags: ['主角'],
    });
    expect(inspectStructuralMissingAnchors(bare, true)).toEqual(
      expect.arrayContaining([
        'desireAndBottomline.coreDesire',
        'soulCraft.readerHook',
        'soulCraft.arcType',
        'soulCraft.humanNoise/beliefLieAndCage',
      ]),
    );
    const res = evaluatePreWriteReadinessValve(
      makeValveInput({
        assetCards: [bare],
        protagonistCardId: 'char-bare',
        chapterBrief: { goal: '开篇', pov: 'char-bare' },
      }),
    );
    expect(res.passed).toBe(false);
    expect(failedIds(res)).toContain('entity.sa_character_completeness');
  });

  it('enforces foundation.character_design_school_established on Ch 1 and skips on Ch 2+ with prose', () => {
    const schoolId = 'foundation.character_design_school_established';
    const blocked = evaluatePreWriteReadinessValve(
      makeValveInput({ characterDesignSchoolEstablished: false, hasExistingChapters: false }),
    );
    const check = findFail(blocked, schoolId);
    expect(blocked.passed).toBe(false);
    expect(check?.remediationTrack).toBe('requires_author_input');
    expect(check?.suggestedTools).toContain('creative_brief_update');
    expect(check?.details).toMatchObject({ hardBlock: true });

    const emptyPhi = evaluatePreWriteReadinessValve(
      makeValveInput({
        creativeBrief: {
          rawRequirement: '前提',
          genre: '悬疑',
          tone: '冷峻',
          creative_philosophy: { archetypes: ['plot_drive'], characterDesignSchools: [] },
        },
        hasExistingChapters: false,
      }),
    );
    expect(failedIds(emptyPhi)).toContain(schoolId);
    expect(evaluatePreWriteReadinessValve(makeValveInput()).passed).toBe(true);

    const ch2Skip = evaluatePreWriteReadinessValve(
      makeValveInput({
        targetChapterNumber: 2,
        previousChapterProseLanded: true,
        hasExistingChapters: true,
        characterDesignSchoolEstablished: false,
      }),
    );
    expect(failedIds(ch2Skip)).not.toContain(schoolId);
  });

  it('enforces S/A minimal soulCraft required core (and honors S humanNoise OR beliefLieAndCage)', () => {
    const base = makeValveInput();
    const sFail = evaluatePreWriteReadinessValve(
      makeValveInput({
        assetCards: [makeProtagonist({ soulCraft: { readerHook: '有钩子', arcType: 'positive' } })],
      }),
    );
    expect(sFail.passed).toBe(false);
    expect(findFail(sFail, 'entity.sa_character_completeness')?.summaryZh).toContain(
      'soulCraft.humanNoise/beliefLieAndCage',
    );

    const sWithLie = makeProtagonist({
      soulCraft: { readerHook: '有钩子', arcType: 'positive', beliefLieAndCage: '以为控制能保命' },
    });
    expect(evaluatePreWriteReadinessValve(makeValveInput({ assetCards: [sWithLie] })).passed).toBe(
      true,
    );

    const resA = evaluatePreWriteReadinessValve({
      ...base,
      assetCards: [
        makeProtagonist(),
        makeATier('char-a1', '顾青', { soulCraft: { readerHook: '笑面掌柜' } }),
      ],
      sceneGraph: {
        ...base.sceneGraph!,
        nodes: [{ ...base.sceneGraph!.nodes[0], assetRefs: ['char-hero', 'char-a1'] }],
      },
    });
    expect(resA.passed).toBe(false);
    expect(findFail(resA, 'entity.sa_character_completeness')?.summaryZh).toContain(
      'soulCraft.arcType',
    );
    expect(
      evaluatePreWriteReadinessValve({
        ...base,
        enforceSoulCraftCore: false,
        assetCards: [makeProtagonist({ soulCraft: undefined })],
      }).passed,
    ).toBe(true);
  });
});
