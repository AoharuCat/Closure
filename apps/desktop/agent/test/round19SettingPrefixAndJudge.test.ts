import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as yaml from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  assembleChapterChainArtifacts,
  cardSchemaSpecSchema,
  compileSettingPrefix,
  createDefaultWritingRulesConfig,
  isAdultOnlyAssetCard,
  relationshipGraphSchema,
  sanitizeAssetCardForPov,
  type AssetCard,
  type CardSchemaSpec,
  type EpisodeOutline,
  type NativeReadContext,
  type SceneGraph,
} from '@closure/shared-contracts';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import {
  buildResearchJudgeInput,
  projectAssetCardSummaries,
} from '../src/runtime/researchRecommendation';
import { loadPipelineStageForLeader } from '../src/runtime/workflow/leaderContextLoaders';
import { prepareChapterChainSession } from '../src/tool/write-chapter';

const tempDirs: string[] = [];

function createTempProject(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-round19-dual-track-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const ADULT_SCHEMA: CardSchemaSpec = cardSchemaSpecSchema.parse({
  customCategories: [
    { id: 'public_guild', label: '公开行会', baseType: 'organization', adultOnly: false },
    {
      id: 'intimate_bond',
      label: '成人专属羁绊',
      baseType: 'character',
      defaultTier: 'core',
      adultOnly: true,
    },
  ],
  customFields: [
    {
      key: 'public_title',
      label: '公开称号',
      appliesTo: ['character'],
      control: 'text',
      promptTier: 'core',
      adultOnly: false,
    },
    {
      key: 'adult_fetish_note',
      label: '成人向偏好',
      appliesTo: ['character'],
      control: 'text',
      promptTier: 'core',
      adultOnly: true,
    },
  ],
});

function makeGeneralHero(): AssetCard {
  return {
    id: 'c_hero',
    type: 'character',
    name: '林深',
    tier: 'core',
    summary: '在港口调查失踪案的侦探',
    tags: ['主角'],
    relationships: [],
    sourceRefs: [],
    status: 'active',
    details: {
      public_title: '海港巡查员',
      adult_fetish_note: '仅成人轨可见的敏感偏好字段',
    },
  } as unknown as AssetCard;
}

function makeAdultCards(): AssetCard[] {
  return [
    {
      id: 'c_adult_flag',
      type: 'character',
      name: '红雾夫人',
      tier: 'core',
      summary: '成人标记角色卡摘要红雾秘密',
      adultOnly: true,
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
    {
      id: 'c_adult_snake',
      type: 'character',
      name: '夜樱',
      tier: 'core',
      summary: '下划线成人标记角色卡摘要',
      adult_only: true,
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
    {
      id: 'c_adult_scope',
      type: 'rule',
      name: '禁忌契约律',
      tier: 'core',
      summary: 'rating_scope 成人规则摘要',
      rating_scope: 'adult_only',
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
    {
      id: 'c_adult_dist',
      type: 'location',
      name: '里世界密室',
      tier: 'core',
      summary: 'internal_unlocked 地点摘要',
      distributionMode: 'internal_unlocked',
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
    {
      id: 'c_adult_tag',
      type: 'character',
      name: '魅影客',
      tier: 'core',
      summary: 'R18 标签角色卡摘要',
      tags: ['反派', 'R18'],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
    {
      id: 'c_adult_cat',
      type: 'character',
      name: '绯色契主',
      tier: 'core',
      customCategory: 'intimate_bond',
      summary: '成人自定义分类角色卡摘要',
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    },
  ] as unknown as AssetCard[];
}

describe('Round 19 Macro P1-1 — compileSettingPrefix & sanitizeAssetCardForPov 全量整卡与关系边双轨隔离', () => {
  it('isAdultOnlyAssetCard 覆盖全部成人判定口径（含 explicitAdult 与 legacyFields）', () => {
    expect(isAdultOnlyAssetCard(makeGeneralHero(), ADULT_SCHEMA)).toBe(false);
    for (const card of makeAdultCards()) {
      expect(isAdultOnlyAssetCard(card, ADULT_SCHEMA), `expected adult: ${card.id}`).toBe(true);
    }
    expect(isAdultOnlyAssetCard({ id: 'x1', name: 'A', ratingScope: 'adult_only' })).toBe(true);
    expect(isAdultOnlyAssetCard({ id: 'x2', name: 'B', contentRating: 'NSFW' })).toBe(true);
    expect(isAdultOnlyAssetCard({ id: 'x3', name: 'C', content_rating: { r18: true } })).toBe(true);
    expect(isAdultOnlyAssetCard({ id: 'x4', name: 'D', tags: ['成人向'] })).toBe(true);
    expect(
      isAdultOnlyAssetCard(
        { id: 'x5', name: 'E', customCategory: 'custom:intimate_bond' },
        ADULT_SCHEMA,
      ),
    ).toBe(true);
    expect(isAdultOnlyAssetCard({ id: 'x6', name: 'F', explicitAdult: true })).toBe(true);
    expect(
      isAdultOnlyAssetCard({
        id: 'l1',
        name: 'L1',
        legacyFields: [{ path: 'card.rating_scope', value: 'adult_only' }],
      }),
    ).toBe(true);
    expect(
      isAdultOnlyAssetCard({
        id: 'l2',
        name: 'L2',
        legacyFields: [{ path: 'meta.ratingScope', value: 'adult_only' }],
      }),
    ).toBe(true);
    expect(
      isAdultOnlyAssetCard({
        id: 'l3',
        name: 'L3',
        legacyFields: [{ path: 'adult_only', value: true }],
      }),
    ).toBe(true);
    expect(
      isAdultOnlyAssetCard({
        id: 'l4',
        name: 'L4',
        legacyFields: [{ path: 'meta.adultOnly', value: true }],
      }),
    ).toBe(true);
    expect(
      isAdultOnlyAssetCard({
        id: 'l5',
        name: 'L5',
        legacyFields: [{ path: 'explicitAdult', value: true }],
      }),
    ).toBe(true);
    expect(
      isAdultOnlyAssetCard({
        id: 'l6',
        name: 'L6',
        legacyFields: [{ path: 'distribution_mode', value: 'internal_unlocked' }],
      }),
    ).toBe(true);
    expect(
      isAdultOnlyAssetCard({
        id: 'l7',
        name: 'L7',
        legacyFields: [{ path: 'meta.content_rating', value: { r18: true } }],
      }),
    ).toBe(true);
    expect(
      isAdultOnlyAssetCard({
        id: 'l8',
        name: 'L8',
        legacyFields: [{ path: 'contentRating', value: 'R18' }],
      }),
    ).toBe(true);
    expect(
      isAdultOnlyAssetCard({
        id: 'l9',
        name: 'L9',
        legacyFields: [
          { path: 'ratingScope', value: 'general' },
          { path: 'adultOnly', value: false },
        ],
      }),
    ).toBe(false);
  });

  it('sanitizeAssetCardForPov 在 allowAdult=false 时（含 pov=undefined 与 pov=author）整卡剔除成人卡并剥离成人字段', () => {
    const hero = makeGeneralHero();
    const [adultFlag, , , , adultTag, adultCat] = makeAdultCards();

    expect(
      sanitizeAssetCardForPov(adultFlag, undefined, {
        allowAdult: false,
        cardSchema: ADULT_SCHEMA,
      }),
    ).toBeNull();
    expect(
      sanitizeAssetCardForPov(adultTag, 'author', { allowAdult: false, cardSchema: ADULT_SCHEMA }),
    ).toBeNull();
    expect(
      sanitizeAssetCardForPov(adultCat, 'author', { allowAdult: false, cardSchema: ADULT_SCHEMA }),
    ).toBeNull();

    const cleanHero = sanitizeAssetCardForPov(hero, 'author', {
      allowAdult: false,
      cardSchema: ADULT_SCHEMA,
    });
    expect(cleanHero).not.toBeNull();
    expect((cleanHero?.details as Record<string, unknown>)?.public_title).toBe('海港巡查员');
    expect((cleanHero?.details as Record<string, unknown>)?.adult_fetish_note).toBeUndefined();

    const adultAllowed = sanitizeAssetCardForPov(adultCat, 'author', {
      allowAdult: true,
      cardSchema: ADULT_SCHEMA,
    });
    expect(adultAllowed?.name).toBe('绯色契主');
  });

  it('compileSettingPrefix 在 allowAdult=false 时整卡剔除成人卡（目录与 core 详卡）并剔除关联边与成人标记边；allowAdult=true 保留', () => {
    const hero = makeGeneralHero();
    const ally: AssetCard = {
      id: 'c_ally',
      type: 'character',
      name: '周明',
      tier: 'core',
      summary: '老练的法医搭档',
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    } as unknown as AssetCard;
    const adultCards = makeAdultCards();
    const graph = relationshipGraphSchema.parse({
      nodes: [
        { id: 'n_hero', assetCardId: 'c_hero', label: '林深', type: 'character' },
        { id: 'n_ally', assetCardId: 'c_ally', label: '周明', type: 'character' },
        { id: 'n_adult', assetCardId: 'c_adult_flag', label: '红雾夫人', type: 'character' },
        { id: 'n_adult_cat', assetCardId: 'c_adult_cat', label: '绯色契主', type: 'character' },
      ],
      edges: [
        {
          id: 'e_public',
          from: 'n_hero',
          to: 'n_ally',
          relationType: 'alliance',
          label: '查案搭档',
          strength: 8,
        },
        {
          id: 'e_to_adult_card',
          from: 'n_hero',
          to: 'n_adult',
          relationType: 'romance',
          label: '深夜交易线索',
          strength: 9,
        },
        {
          id: 'e_to_adult_cat',
          from: 'n_adult_cat',
          to: 'n_ally',
          relationType: 'secret',
          label: '绯色羁绊牵连',
          strength: 7,
        },
        {
          id: 'e_adult_labeled_between_public',
          from: 'n_hero',
          to: 'n_ally',
          relationType: 'romance',
          label: '[R18] 成人向私密约定',
          strength: 6,
        },
      ],
    });
    // 追加运行时带 adultOnly 标记但 label 无关键词的边
    (graph.edges as unknown as Array<Record<string, unknown>>).push({
      id: 'e_adult_meta_flag',
      from: 'n_hero',
      to: 'n_ally',
      relationType: 'romance',
      label: '隐秘双修协议',
      adultOnly: true,
      strength: 6,
    });

    const publicItems = compileSettingPrefix(
      { asset_cards: [hero, ally, ...adultCards], relationship_graph: graph },
      { pov: 'author', allowAdult: false, cardSchema: ADULT_SCHEMA },
    );
    const publicText = publicItems.map((i) => `${i.label}\n${i.content}`).join('\n---\n');

    expect(publicText).toContain('林深');
    expect(publicText).toContain('周明');
    expect(publicText).toContain('海港巡查员');
    expect(publicText).toContain('查案搭档');
    expect(publicText).not.toContain('仅成人轨可见的敏感偏好字段');
    for (const card of adultCards) {
      expect(publicText).not.toContain(card.name);
    }
    expect(publicText).not.toContain('深夜交易线索');
    expect(publicText).not.toContain('绯色羁绊牵连');
    expect(publicText).not.toContain('成人向私密约定');
    expect(publicText).not.toContain('隐秘双修协议');

    // 当全部卡都被过滤为空时，指向被过滤成人卡的边也不得泄漏
    const allAdultOnlyItems = compileSettingPrefix(
      { asset_cards: adultCards, relationship_graph: graph },
      { pov: 'author', allowAdult: false, cardSchema: ADULT_SCHEMA },
    );
    const allAdultText = allAdultOnlyItems.map((i) => `${i.label}\n${i.content}`).join('\n');
    expect(allAdultText).not.toContain('红雾夫人');
    expect(allAdultText).not.toContain('深夜交易线索');
    expect(allAdultText).not.toContain('绯色羁绊牵连');
    expect(allAdultText).not.toContain('成人向私密约定');

    // allowAdult=true 时成人卡、成人自定义字段与关系边均保留
    const adultItems = compileSettingPrefix(
      { asset_cards: [hero, ally, ...adultCards], relationship_graph: graph },
      { pov: 'author', allowAdult: true, cardSchema: ADULT_SCHEMA },
    );
    const adultText = adultItems.map((i) => `${i.label}\n${i.content}`).join('\n---\n');
    expect(adultText).toContain('红雾夫人');
    expect(adultText).toContain('绯色契主');
    expect(adultText).toContain('仅成人轨可见的敏感偏好字段');
    expect(adultText).toContain('深夜交易线索');
    expect(adultText).toContain('成人向私密约定');
  });
});

describe('Round 19 Macro P1-1 — brief-compiler-node 透传 allowAdult 与 cardSchema', () => {
  const episodes: EpisodeOutline[] = [
    {
      id: 'ep-1',
      index: 0,
      title: '第1章 港雾',
      summary: '主角在旧港区查案',
      character_progressions: [],
      beat_ids: [],
    } as unknown as EpisodeOutline,
  ];
  const sceneGraph: SceneGraph = {
    nodes: [
      {
        id: 'sc-1',
        title: '港口盘问',
        episodeId: 'ep-1',
        summary: '林深与搭档核查货运清单',
        assetRefs: ['c_hero', 'c_adult_flag', 'c_adult_cat'],
        location_refs: [],
        lineTags: ['main'],
        status: 'planned',
      },
    ],
    edges: [],
    lines: [{ id: 'main', name: '主线' }],
  } as unknown as SceneGraph;

  const authorReadContext: NativeReadContext = {
    pov: { kind: 'author' },
    t: { kind: 'unknown' },
    h: { kind: 'chapter-bounded', inclusiveEnd: 'ep-1' },
    target: { chapterId: 'ch-1', episodeId: 'ep-1', targetOrdinal: 0 },
    presentationOrder: { orderedEpisodeIds: ['ep-1'] },
    sessionId: 'sess-r19',
  } as unknown as NativeReadContext;

  it('public_serialized 下 buildBoundedAuthorActiveSettingsText 绝不泄漏成人卡与成人自定义分类/字段', async () => {
    const projectDir = createTempProject({
      'settings/writing-rules.json': JSON.stringify({
        ...createDefaultWritingRulesConfig(),
        bookDistributionProfile: 'public_serialized',
      }),
      [`${WORKSPACE_DIRECTORY_NAME}/setting/card-schema.yaml`]: yaml.stringify(ADULT_SCHEMA),
    });

    const node = createBriefCompilerNode();
    const res = await node.run({
      run: {
        runId: 'run-pub',
        projectPath: projectDir,
        sessionId: 'sess-r19',
        status: 'running',
        artifacts: {
          chapter_brief_input: { episodeId: 'ep-1', brief: { goal: '港口查案' } },
          scene_graph: sceneGraph,
          episode_outlines: episodes,
          asset_cards: [makeGeneralHero(), ...makeAdultCards()],
          read_context: authorReadContext,
        },
      } as never,
      requirement: '',
    });

    const brief = res.artifact as { preloadedSections?: { episodeAnchors?: string } };
    const anchors = brief.preloadedSections?.episodeAnchors ?? '';
    expect(anchors).toContain('林深');
    expect(anchors).toContain('海港巡查员');
    expect(anchors).not.toContain('红雾夫人');
    expect(anchors).not.toContain('夜樱');
    expect(anchors).not.toContain('禁忌契约律');
    expect(anchors).not.toContain('里世界密室');
    expect(anchors).not.toContain('魅影客');
    expect(anchors).not.toContain('绯色契主');
    expect(anchors).not.toContain('仅成人轨可见的敏感偏好字段');
  });

  it('dual_track_hybrid + internal_unlocked 下允许透传成人卡与成人自定义字段', async () => {
    const projectDir = createTempProject({
      'settings/writing-rules.json': JSON.stringify({
        ...createDefaultWritingRulesConfig(),
        bookDistributionProfile: 'dual_track_hybrid',
      }),
      'settings/chapter-rule-overrides.json': JSON.stringify({
        'ep-1': { distributionPolicy: { distributionMode: 'internal_unlocked' } },
      }),
      [`${WORKSPACE_DIRECTORY_NAME}/setting/card-schema.yaml`]: yaml.stringify(ADULT_SCHEMA),
    });

    const node = createBriefCompilerNode();
    const res = await node.run({
      run: {
        runId: 'run-adult',
        projectPath: projectDir,
        sessionId: 'sess-r19',
        status: 'running',
        artifacts: {
          chapter_brief_input: { episodeId: 'ep-1', brief: { goal: '解限间章剧情' } },
          scene_graph: sceneGraph,
          episode_outlines: episodes,
          asset_cards: [makeGeneralHero(), ...makeAdultCards()],
          read_context: authorReadContext,
        },
      } as never,
      requirement: '',
    });

    const brief = res.artifact as { preloadedSections?: { episodeAnchors?: string } };
    const anchors = brief.preloadedSections?.episodeAnchors ?? '';
    expect(anchors).toContain('林深');
    expect(anchors).toContain('海港巡查员');
    expect(anchors).toContain('仅成人轨可见的敏感偏好字段');
    expect(anchors).toContain('红雾夫人');
  });
});

describe('Round 19 Macro P2-2 — projectAssetCardSummaries & loadPipelineStageForLeader 考据考卷双轨隔离', () => {
  it('projectAssetCardSummaries 在 allowAdult=false 时剔除成人卡且不污染同名去重；allowAdult=true 保留', () => {
    const rawCards = [
      {
        id: 'a1',
        type: 'character',
        name: '红雾夫人',
        summary: '绝密成人摘要1',
        adultOnly: true,
        tier: 'core',
      },
      {
        id: 'a2',
        type: 'character',
        name: '夜樱',
        summary: '绝密成人摘要2',
        tags: ['R18'],
        tier: 'core',
      },
      {
        id: 'a3',
        type: 'character',
        name: '绯色契主',
        summary: '绝密分类摘要3',
        customCategory: 'intimate_bond',
        tier: 'core',
      },
      {
        id: 'a4',
        type: 'rule',
        name: '禁忌律',
        summary: '绝密作用域摘要4',
        rating_scope: 'adult_only',
        tier: 'core',
      },
      {
        id: 'a5',
        type: 'location',
        name: '林深',
        summary: '同名成人卡不应屏蔽公开卡',
        distributionMode: 'internal_unlocked',
        tier: 'core',
      },
      { id: 'g1', type: 'character', name: '林深', summary: '急诊科主治医师', tier: 'core' },
    ];

    const publicSummaries = projectAssetCardSummaries(rawCards, {
      allowAdult: false,
      cardSchema: ADULT_SCHEMA,
    });
    expect(publicSummaries).toEqual([{ name: '林深', summary: '急诊科主治医师', tier: 'core' }]);

    const publicExam = buildResearchJudgeInput({
      rawRequirement: '一部都市医疗悬疑小说',
      assetCardSummaries: publicSummaries,
      episodeTitles: ['第1章 值班夜'],
      kaoguCoverage: '',
    });
    expect(publicExam.userPrompt).toContain('林深');
    expect(publicExam.userPrompt).toContain('急诊科主治医师');
    expect(publicExam.userPrompt).not.toContain('红雾夫人');
    expect(publicExam.userPrompt).not.toContain('夜樱');
    expect(publicExam.userPrompt).not.toContain('绯色契主');
    expect(publicExam.userPrompt).not.toContain('禁忌律');
    expect(publicExam.userPrompt).not.toContain('同名成人卡不应屏蔽公开卡');

    const adultSummaries = projectAssetCardSummaries(rawCards, {
      allowAdult: true,
      cardSchema: ADULT_SCHEMA,
    });
    expect(adultSummaries.map((c) => c.name)).toEqual([
      '红雾夫人',
      '夜樱',
      '绯色契主',
      '禁忌律',
      '林深',
    ]);
  });

  it('loadPipelineStageForLeader 按项目权威 allowAdult 与 cardSchema 过滤考据考卷设定卡摘要', async () => {
    const projectYaml = yaml.stringify({
      meta: { id: 'p-r19-pub', name: '双轨考据测试' },
      creative_brief: { rawRequirement: '都市悬疑医学探案' },
      asset_cards: [
        { id: 'g1', type: 'character', name: '林深', summary: '港口法医', tier: 'core' },
        {
          id: 'a1',
          type: 'character',
          name: '红雾夫人',
          summary: '不可泄漏的成人卡摘要',
          adultOnly: true,
          tier: 'core',
        },
        {
          id: 'a2',
          type: 'character',
          name: '绯色契主',
          summary: '不可泄漏的成人分类卡摘要',
          customCategory: 'intimate_bond',
          tier: 'core',
        },
        {
          id: 'a3',
          type: 'character',
          name: '魅影客',
          summary: '不可泄漏的R18标签卡摘要',
          tags: ['NSFW'],
          tier: 'core',
        },
      ],
    });

    // 1. public_serialized -> 过滤全部成人卡
    const publicDir = createTempProject({
      'project.yaml': projectYaml,
      'settings/writing-rules.json': JSON.stringify({
        ...createDefaultWritingRulesConfig(),
        bookDistributionProfile: 'public_serialized',
      }),
      [`${WORKSPACE_DIRECTORY_NAME}/setting/card-schema.yaml`]: yaml.stringify(ADULT_SCHEMA),
    });
    const publicStage = await loadPipelineStageForLeader(publicDir);
    expect(publicStage).not.toBeNull();
    expect(publicStage!.assetCardSummaries).toEqual([
      { name: '林深', summary: '港口法医', tier: 'core' },
    ]);

    // 2. dual_track_hybrid（项目级无目标章 -> Fail-Closed 视为公开轨，过滤全部成人卡）
    const dualDir = createTempProject({
      'project.yaml': projectYaml,
      'settings/writing-rules.json': JSON.stringify({
        ...createDefaultWritingRulesConfig(),
        bookDistributionProfile: 'dual_track_hybrid',
      }),
      [`${WORKSPACE_DIRECTORY_NAME}/setting/card-schema.yaml`]: yaml.stringify(ADULT_SCHEMA),
    });
    const dualStage = await loadPipelineStageForLeader(dualDir);
    expect(dualStage).not.toBeNull();
    expect(dualStage!.assetCardSummaries).toEqual([
      { name: '林深', summary: '港口法医', tier: 'core' },
    ]);

    // 3. adult_native_r18 -> 保留成人卡
    const adultDir = createTempProject({
      'project.yaml': projectYaml,
      'settings/writing-rules.json': JSON.stringify({
        ...createDefaultWritingRulesConfig(),
        bookDistributionProfile: 'adult_native_r18',
      }),
      [`${WORKSPACE_DIRECTORY_NAME}/setting/card-schema.yaml`]: yaml.stringify(ADULT_SCHEMA),
    });
    const adultStage = await loadPipelineStageForLeader(adultDir);
    expect(adultStage).not.toBeNull();
    expect(adultStage!.assetCardSummaries.map((c) => c.name)).toEqual([
      '林深',
      '红雾夫人',
      '绯色契主',
      '魅影客',
    ]);
  });
});

describe('Round 19 R1 — assembleChapterChainArtifacts & prepareChapterChainSession 透传 allowAdult 与 cardSchema', () => {
  it('assembleChapterChainArtifacts 透传 allowAdult 与 cardSchema 隔离 settings_context', () => {
    const legacyAdultCard = {
      id: 'c_legacy_adult',
      type: 'character',
      name: '旧契密使',
      tier: 'core',
      summary: 'legacyFields 标成人的设定卡',
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
      legacyFields: [{ path: 'meta.rating_scope', value: 'adult_only' }],
    } as unknown as AssetCard;
    const project = {
      asset_cards: [makeGeneralHero(), ...makeAdultCards(), legacyAdultCard],
      episode_outlines: [
        {
          id: 'ep-1',
          index: 0,
          title: '第1章',
          summary: '开篇',
          character_progressions: [],
          beat_ids: [],
        },
      ],
      scene_graph: { nodes: [], edges: [], lines: [] },
    } as never;

    const pubArtifacts = assembleChapterChainArtifacts(project, 'ep-1', undefined, {
      pov: 'author',
      allowAdult: false,
      cardSchema: ADULT_SCHEMA,
    });
    const pubSettings = String(pubArtifacts['settings_context'] ?? '');
    expect(pubSettings).toContain('林深');
    expect(pubSettings).toContain('海港巡查员');
    expect(pubSettings).not.toContain('仅成人轨可见的敏感偏好字段');
    expect(pubSettings).not.toContain('红雾夫人');
    expect(pubSettings).not.toContain('绯色契主');
    expect(pubSettings).not.toContain('旧契密使');

    const adultArtifacts = assembleChapterChainArtifacts(project, 'ep-1', undefined, {
      pov: 'author',
      allowAdult: true,
      cardSchema: ADULT_SCHEMA,
    });
    const adultSettings = String(adultArtifacts['settings_context'] ?? '');
    expect(adultSettings).toContain('红雾夫人');
    expect(adultSettings).toContain('绯色契主');
    expect(adultSettings).toContain('旧契密使');
    expect(adultSettings).toContain('仅成人轨可见的敏感偏好字段');
  });

  it('prepareChapterChainSession 在普通与有界 author 双路径均按权威 allowAdult + cardSchema 隔离 settings_context', async () => {
    const projectYaml = yaml.stringify({
      meta: { id: 'p-r19-wc', name: '写章双轨隔离测试' },
      creative_brief: { rawRequirement: '海港悬疑' },
      episode_outlines: [
        { id: 'ep-1', index: 0, title: '第1章 港雾', summary: '公开主线章' },
        { id: 'ep-1-5', index: 1, title: '第1.5章 暗夜', summary: '内部解限间章' },
      ],
      novel: {
        chapters: [
          {
            id: 'ch-1',
            title: '第1章 港雾',
            sort_order: 0,
            episodeRefs: ['ep-1'],
            distributionMode: 'public_platform',
          },
          {
            id: 'ch-1-5',
            title: '第1.5章 暗夜',
            sort_order: 1,
            episodeRefs: ['ep-1-5'],
            distributionMode: 'internal_unlocked',
          },
        ],
      },
      scene_graph: {
        nodes: [
          {
            id: 'sc-1',
            title: '港口调查',
            episodeId: 'ep-1',
            summary: '查案',
            assetRefs: ['c_hero', 'c_adult_flag', 'c_adult_cat'],
            lineTags: ['main'],
            status: 'planned',
          },
          {
            id: 'sc-2',
            title: '暗夜密会',
            episodeId: 'ep-1-5',
            summary: '密会',
            assetRefs: ['c_hero', 'c_adult_flag', 'c_adult_cat'],
            lineTags: ['main'],
            status: 'planned',
          },
        ],
        edges: [],
        lines: [{ id: 'main', name: '主线' }],
      },
      asset_cards: [
        makeGeneralHero(),
        ...makeAdultCards(),
        {
          id: 'c_explicit_adult',
          type: 'character',
          name: '暗幕特使',
          tier: 'core',
          summary: 'explicitAdult 标记角色',
          explicitAdult: true,
        },
      ],
    });
    const projectDir = createTempProject({
      'project.yaml': projectYaml,
      'settings/writing-rules.json': JSON.stringify({
        ...createDefaultWritingRulesConfig(),
        bookDistributionProfile: 'dual_track_hybrid',
      }),
      [`${WORKSPACE_DIRECTORY_NAME}/setting/card-schema.yaml`]: yaml.stringify(ADULT_SCHEMA),
    });

    // 1. 非有界路径 + 公开章 ep-1 => allowAdult=false
    const pubBase = await prepareChapterChainSession({
      projectPath: projectDir,
      sessionId: 'sess-wc-1',
      episodeId: 'ep-1',
      runDirector: false,
      includeStyleContext: false,
      skipReadinessValve: true,
    });
    const pubSettings = String(pubBase?.initialArtifacts['settings_context'] ?? '');
    expect(pubSettings).toContain('林深');
    expect(pubSettings).toContain('海港巡查员');
    expect(pubSettings).not.toContain('仅成人轨可见的敏感偏好字段');
    expect(pubSettings).not.toContain('红雾夫人');
    expect(pubSettings).not.toContain('绯色契主');
    expect(pubSettings).not.toContain('暗幕特使');

    // 2. 有界 author 路径 + 公开章 ep-1 => allowAdult=false
    const boundedPub = await prepareChapterChainSession({
      projectPath: projectDir,
      sessionId: 'sess-wc-2',
      episodeId: 'ep-1',
      runDirector: false,
      includeStyleContext: false,
      skipReadinessValve: true,
      readContext: {
        pov: { kind: 'author' },
        t: { kind: 'unknown' },
        h: { kind: 'chapter-bounded', targetOrdinal: 0, inclusiveEnd: 'ep-1' },
        presentationOrder: { orderedEpisodeIds: ['ep-1', 'ep-1-5'] },
        sessionId: 'sess-wc-2',
      } as unknown as NativeReadContext,
    });
    const boundedPubSettings = String(boundedPub?.initialArtifacts['settings_context'] ?? '');
    expect(boundedPubSettings).toContain('林深');
    expect(boundedPubSettings).toContain('海港巡查员');
    expect(boundedPubSettings).not.toContain('仅成人轨可见的敏感偏好字段');
    expect(boundedPubSettings).not.toContain('红雾夫人');
    expect(boundedPubSettings).not.toContain('绯色契主');
    expect(boundedPubSettings).not.toContain('暗幕特使');

    // 3. 有界 author 路径 + 内部解限间章 ep-1-5 => allowAdult=true
    const boundedAdult = await prepareChapterChainSession({
      projectPath: projectDir,
      sessionId: 'sess-wc-3',
      episodeId: 'ep-1-5',
      runDirector: false,
      includeStyleContext: false,
      skipReadinessValve: true,
      readContext: {
        pov: { kind: 'author' },
        t: { kind: 'unknown' },
        h: { kind: 'chapter-bounded', targetOrdinal: 1, inclusiveEnd: 'ep-1-5' },
        presentationOrder: { orderedEpisodeIds: ['ep-1', 'ep-1-5'] },
        sessionId: 'sess-wc-3',
      } as unknown as NativeReadContext,
    });
    const boundedAdultSettings = String(boundedAdult?.initialArtifacts['settings_context'] ?? '');
    expect(boundedAdultSettings).toContain('林深');
    expect(boundedAdultSettings).toContain('仅成人轨可见的敏感偏好字段');
    expect(boundedAdultSettings).toContain('红雾夫人');
    expect(boundedAdultSettings).toContain('绯色契主');
    expect(boundedAdultSettings).toContain('暗幕特使');
  });
});
