import { describe, expect, it } from 'vitest';
import {
  buildBootstrapAtlasWorkspace,
  createDefaultWritingRulesConfig,
  type AssetCard,
  type ChapterBrief,
  type EpisodeOutline,
  type PreWriteValveInput,
  type SceneGraph,
} from '../src';
import { evaluatePreWriteReadinessValve, preWriteValveResultSchema } from '../src/agent-tools';
import { applyAtlasCommand, makeAtlasCommand } from '../src/atlas';

function makeProtagonistCard(): AssetCard {
  return {
    id: 'char-protag',
    type: 'character',
    name: '林昭',
    tier: 'core',
    characterTier: 'S',
    status: 'active',
    tags: [],
    relationships: [],
    sourceRefs: [],
    basics: { occupation: '书生剑客', faction: '白鹿书院' },
    appearance: { visualSignature: '青衫袖口常沾旧墨与一枚裂纹玉扣' },
    personality: { surface: '温和', innerTruth: '警觉' },
    desireAndBottomline: {
      coreDesire: '查明灭门真相',
      coreFear: '连累收留自己的书院同窗',
      oocAnchors: ['绝不滥杀无辜'],
    },
    voice: { speechStyle: '克制冷峻', behaviorStyle: '落座前先扫视门窗退路' },
    background: { keyPastEvents: ['雨夜屠门幸存'] },
    soulCraft: {
      readerHook: '外温内冷的孤剑书生，嘴硬心软却总在暗处替人挡灾',
      humanNoise: '紧张时会把宣纸角折成整齐小方块',
      arcType: 'positive',
    },
  };
}
function makeHealthySceneGraph(): SceneGraph {
  return {
    nodes: [
      {
        id: 'sc-1',
        title: '山门试剑',
        episodeId: 'ep-1',
        storyTime: 1,
        presentationOrder: { chapter: 1, pos: 0 },
        role: 'normal',
        lineTags: ['line-main'],
        assetRefs: ['char-protag'],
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
    updatedBy: 'agent',
  };
}

function makeHealthyEpisodes(): EpisodeOutline[] {
  return [
    {
      id: 'ep-1',
      index: 0,
      title: '第一集：雨夜叩山门',
      purpose: '主角借外门弟子大比进入白鹿书院查线索',
      core_event: '林昭隐藏剑意险胜外门魁首，拿到藏书阁甲字令',
      character_progressions: [
        { characterId: 'char-protag', from: '隐忍潜伏', to: '初次展露锋芒' },
      ],
      emotional_beats: ['压抑转畅快'],
      pacing_beats: ['起承转合'],
      foreshadowing: ['玉佩异动'],
      payoffs: [],
      dependsOn: [],
      phase_ref: 'phase-1',
      status: 'planned',
    },
  ];
}

function makeHealthyBrief(): ChapterBrief {
  return {
    goal: '林昭通过试剑夺魁并取得进入藏书阁资格',
    pov: 'char-protag',
    plotPoints: [{ sceneId: 'sc-1' }],
  };
}

function makeReadyInput(overrides: Partial<PreWriteValveInput> = {}): PreWriteValveInput {
  return {
    targetEpisodeId: 'ep-1',
    targetChapterNumber: 1,
    outlineDepth: 'volume',
    creativeBrief: {
      rawRequirement: '隐世剑尊扮猪吃虎反杀布局，以弱胜强撕开宗门阴谋',
      genre: '悬疑武侠',
      tone: '冷峻悬疑',
      core_selling_point: '隐世剑尊扮猪吃虎反杀布局',
    },
    outlineV2: {
      central_conflict: '朝堂权臣与江湖隐宗联手掩盖旧案',
      main_goal: '以弱胜强撕开伪善宗门面具并查明真相',
      phases: [{ id: 'phase-1', title: '第一卷·山门立威', goal: '立住卧底身份进入内门' }],
    },
    episodeOutlines: makeHealthyEpisodes(),
    sceneGraph: makeHealthySceneGraph(),
    assetCards: [makeProtagonistCard()],
    chapterBrief: makeHealthyBrief(),
    protagonistCardId: 'char-protag',
    writingRulesInitialized: true,
    outlineMirrorStale: false,
    ...overrides,
  };
}

describe('M7 evaluatePreWriteReadinessValve（开写前五项检查 + 双轨分级）', () => {
  it('全部五域条件满足时放行 PASS 且保留 legacyReadiness="ready"', () => {
    const res = evaluatePreWriteReadinessValve(makeReadyInput());
    expect(preWriteValveResultSchema.parse(res).passed).toBe(true);
    expect(res.nextAction).toBe('PASS');
    expect(res.failedChecks).toEqual([]);
    expect(res.legacyReadiness).toBe('ready');
    expect(res.summaryZh).toContain('开写前检查通过');
    expect(res.summaryZh).toContain('可以开始写作');
    expect(res.summaryZh).not.toMatch(/总阀门|准许进入正文写作链/);
  });

  it('关键规则：outlineDepth="skeleton" 放宽多卷 phases 与 plot.episode_scenes（附降级提示），但核心冲突/主角卡/实质集纲仍强制卡控', () => {
    // Skeleton with empty/missing phase goal passes!
    const skeletonValid = evaluatePreWriteReadinessValve(
      makeReadyInput({
        outlineDepth: 'skeleton',
        outlineV2: {
          central_conflict: '正邪两道冲突',
          main_goal: '主角破除天劫重铸剑道',
          phases: [{ id: 'phase-1', title: '开篇卷' }], // intentionally no phase.goal
        },
      }),
    );
    expect(skeletonValid.passed).toBe(true);

    // Skeleton missing central_conflict/main_goal or placeholder episode beat or missing protagonist card MUST fail,
    // while empty scene nodes passes with explicit degradation warning per §3.2!
    const skeletonBroken = evaluatePreWriteReadinessValve(
      makeReadyInput({
        outlineDepth: 'skeleton',
        outlineV2: { central_conflict: '', main_goal: '' },
        episodeOutlines: [
          {
            ...makeHealthyEpisodes()[0],
            purpose: '',
            core_event: '待定',
            summary: '',
          },
        ],
        sceneGraph: { ...makeHealthySceneGraph(), nodes: [] },
        assetCards: [],
      }),
    );
    expect(skeletonBroken.passed).toBe(false);
    const failedIds = new Set(skeletonBroken.failedChecks.map((c) => c.checkId));
    expect(failedIds.has('foundation.protagonist_card')).toBe(true);
    expect(failedIds.has('plot.outline_core')).toBe(true);
    expect(failedIds.has('plot.current_episode_substantive')).toBe(true);
    expect(failedIds.has('plot.episode_scenes')).toBe(false);
    const sceneCheck = skeletonBroken.checks.find((c) => c.checkId === 'plot.episode_scenes');
    expect(sceneCheck?.passed).toBe(true);
    expect(sceneCheck?.details).toMatchObject({
      degradedWithoutSceneGraph: true,
      warning: true,
      degradationReason: 'skeleton',
    });
  });

  it('双轨路由区分 AUTO_REMEDIATE_THEN_RETRY / ASK_AUTHOR_ONLY / MIXED_REMEDIATE_AND_ASK', () => {
    const decision = (summary: string, blocking?: boolean) => ({
      id: 'dec-block',
      summary,
      reason: '重大剧情分歧待确认',
      alternatives: ['保持隐藏至大比结束', '本章半露破绽'],
      risk: '影响后续主线暗线展开节奏',
      status: 'open' as const,
      source: 'director' as const,
      createdAt: '2026-11-19T00:00:00Z',
      ...(blocking ? { blocking } : {}),
    });
    const leaderOnly = evaluatePreWriteReadinessValve(
      makeReadyInput({
        chapterBrief: { ...makeHealthyBrief(), goal: '' },
        outlineMirrorStale: true,
        sceneGraph: {
          ...makeHealthySceneGraph(),
          nodes: [
            { ...makeHealthySceneGraph().nodes[0], assetRefs: ['char-protag', 'missing-prop'] },
          ],
        },
      }),
    );
    expect(leaderOnly.passed).toBe(false);
    expect(leaderOnly.nextAction).toBe('AUTO_REMEDIATE_THEN_RETRY');
    expect(leaderOnly.authorInputChecks).toEqual([]);
    expect(leaderOnly.autoRemediableChecks.length).toBeGreaterThanOrEqual(3);
    const authorOnly = evaluatePreWriteReadinessValve(
      makeReadyInput({
        storyDecisions: [decision('是否在本章提前曝光师兄卧底身份？', true)],
        workbenchDrafts: [
          {
            id: 'draft-1',
            title: '藏书阁伏笔分支方案',
            status: 'candidate',
            targetEpisodeId: 'ep-1',
          },
        ],
      }),
    );
    expect(authorOnly.passed).toBe(false);
    expect(authorOnly.nextAction).toBe('ASK_AUTHOR_ONLY');
    expect(authorOnly.autoRemediableChecks).toEqual([]);
    expect(authorOnly.authorInputChecks).toHaveLength(2);
    expect(authorOnly.authorInputChecks[0].authorQuestionHint).toBeTruthy();
    const mixed = evaluatePreWriteReadinessValve(
      makeReadyInput({
        writingRulesInitialized: false,
        storyDecisions: [decision('是否让女主退场')],
      }),
    );
    expect(mixed.passed).toBe(false);
    expect(mixed.nextAction).toBe('MIXED_REMEDIATE_AND_ASK');
    expect(mixed.summaryZh).toContain('开写前还有');
    expect(mixed.summaryZh).toContain('需要你确认');
    expect(mixed.summaryZh).not.toMatch(/总阀门|拍板/);
  });

  it('校验实体域（Atlas 空间锚点 / S-A 角色完整度）与世界引擎域（系统面板 / N>1 前章落盘与派生新鲜度）', () => {
    const atlas = buildBootstrapAtlasWorkspace('proj-1', 'author-1');

    const res = evaluatePreWriteReadinessValve(
      makeReadyInput({
        targetChapterNumber: 3,
        usesSystemPanel: true,
        customSystemTables: [], // missing system table while usesSystemPanel=true
        atlasEnabled: true,
        atlasWorkspace: atlas,
        episodeLocationIds: ['loc-secret-library'], // unbound in atlas
        missingAnchorChecks: [
          {
            characterId: 'char-protag',
            characterName: '林昭',
            characterTier: 'S',
            missingAnchors: ['desireAndBottomline.coreFear'],
          },
        ],
        previousChapterProseLanded: false, // Chapter 2 has no prose and is not skipped
        priorDraftedChapters: [
          {
            chapterNumber: 1,
            episodeId: 'ep-0',
            hasProse: true,
            hasFreshSummary: false,
            hasFreshWorldExtraction: true,
          },
        ],
      }),
    );

    expect(res.passed).toBe(false);
    const failedIds = new Set(res.failedChecks.map((c) => c.checkId));
    expect(failedIds.has('entity.sa_character_completeness')).toBe(true);
    expect(failedIds.has('entity.atlas_spatial_anchors')).toBe(true);
    expect(failedIds.has('world.system_panel_ready')).toBe(true);
    expect(failedIds.has('world.previous_chapter_landed')).toBe(true);
    expect(failedIds.has('world.prior_chapters_derived_fresh')).toBe(true);

    // Explicit skip for chapter 2 unblocks world.previous_chapter_landed
    const withSkip = evaluatePreWriteReadinessValve(
      makeReadyInput({
        targetChapterNumber: 3,
        previousChapterProseLanded: false,
        explicitSkippedChapters: [2],
      }),
    );
    expect(withSkip.failedChecks.some((c) => c.checkId === 'world.previous_chapter_landed')).toBe(
      false,
    );
  });

  it('P0-2 & P0-3: 准确识别带 location: 前缀的规范 closure:atlas-target 绑定，且未绑/未初始化时仅推荐真实已注册工具 atlas_operation/atlas_edit', () => {
    const base = buildBootstrapAtlasWorkspace('proj-atlas-valve', 'author-1', '书院图');

    // 未放任何对象时失败，且 suggestedTools 不再推荐不存在的 atlas_author
    const uninitialized = evaluatePreWriteReadinessValve(
      makeReadyInput({
        atlasEnabled: true,
        atlasWorkspace: base,
        episodeLocationIds: ['loc-secret-library'],
      }),
    );
    const uninitCheck = uninitialized.checks.find(
      (c) => c.checkId === 'entity.atlas_spatial_anchors',
    );
    expect(uninitCheck?.passed).toBe(false);
    expect(uninitCheck?.suggestedTools).toEqual(['atlas_operation', 'atlas_edit']);
    expect(uninitCheck?.suggestedTools).not.toContain('atlas_author');

    // 仅通过规范 bindings（target.id = "location:<id>"，对象无冗余 obj.locationId）绑定地点
    const bound = applyAtlasCommand(
      base,
      makeAtlasCommand(
        base,
        {
          operationId: 'op-bind-prefixed',
          projectId: 'proj-atlas-valve',
          actor: { id: 'author-1', kind: 'author' },
        },
        [
          {
            op: 'put',
            collection: 'objects',
            id: 'obj-library',
            value: {
              objectId: 'obj-library',
              version: 0,
              kind: 'building',
              title: '藏书阁',
              domainId: 'domain-main',
              frameId: 'frame-main',
              sourceRefs: [],
              adoption: 'adopted',
            },
          },
          {
            op: 'put',
            collection: 'bindings',
            id: 'bind-library',
            value: {
              bindingId: 'bind-library',
              version: 0,
              objectId: 'obj-library',
              targetKind: 'location',
              target: {
                authority: 'closure:atlas-target',
                id: 'location:loc-secret-library',
                payload: {
                  kind: 'location',
                  id: 'loc-secret-library',
                  source: {
                    work: { namespace: 'project', workId: 'w-1', registryId: 'proj-atlas-valve' },
                    domain: 'creative-field',
                    sourceId: 'asset_cards',
                  },
                },
              },
              relationKind: 'represents',
            },
          },
          {
            op: 'put',
            collection: 'bindings',
            id: 'bind-archive-unbound',
            value: {
              bindingId: 'bind-archive-unbound',
              version: 0,
              objectId: 'obj-library',
              targetKind: 'location',
              target: {
                authority: 'closure:atlas-archive-unbound',
                id: 'location:loc-foreign-only',
                payload: { schemaVersion: 1, slot: 'bindings.bind-archive-unbound.target' },
              },
              relationKind: 'represents',
            },
          },
        ],
        'design_revision',
      ),
    );
    expect(bound.receipt.status).toBe('applied');

    const boundRes = evaluatePreWriteReadinessValve(
      makeReadyInput({
        atlasEnabled: true,
        atlasWorkspace: bound.workspace,
        episodeLocationIds: ['loc-secret-library'],
      }),
    );
    expect(boundRes.checks.find((c) => c.checkId === 'entity.atlas_spatial_anchors')?.passed).toBe(
      true,
    );
    expect(boundRes.passed).toBe(true);
    const unboundCheck = evaluatePreWriteReadinessValve(
      makeReadyInput({
        atlasEnabled: true,
        atlasWorkspace: bound.workspace,
        episodeLocationIds: ['loc-foreign-only'],
      }),
    ).checks.find((c) => c.checkId === 'entity.atlas_spatial_anchors');
    expect(unboundCheck?.passed).toBe(false);
    expect(unboundCheck?.suggestedTools).toEqual(['atlas_operation', 'atlas_edit']);
  });

  it('Wave 1A：第 1 章（或尚无已有章节）且文风未确立时硬拦截，推荐真实工具 configure_writing_style_and_rules，并放行老书与已有章续写', () => {
    // 1. 新书默认 writingRules (styleConfirmed=false, fiveStageStyle={}) 在第 1 章强拦截（即便 skeleton 模式也不可绕过）
    const unestablishedCh1 = evaluatePreWriteReadinessValve(
      makeReadyInput({
        targetChapterNumber: 1,
        outlineDepth: 'skeleton',
        writingRulesInitialized: true,
        writingRules: createDefaultWritingRulesConfig(),
        hasExistingChapters: false,
      }),
    );
    expect(unestablishedCh1.passed).toBe(false);
    const styleCheck = unestablishedCh1.failedChecks.find(
      (c) => c.checkId === 'foundation.writing_style_established',
    );
    expect(styleCheck).toBeDefined();
    expect(styleCheck?.remediationTrack).toBe('requires_author_input');
    expect(styleCheck?.suggestedTools).toContain('configure_writing_style_and_rules');
    expect(styleCheck?.details).toMatchObject({ hardBlock: true });

    // 2. 尚无任何已有章节时尝试写第 2 章同样硬拦截
    const unestablishedNoChapters = evaluatePreWriteReadinessValve(
      makeReadyInput({
        targetChapterNumber: 2,
        previousChapterSkipped: true,
        writingStyleEstablished: false,
        hasExistingChapters: false,
      }),
    );
    expect(
      unestablishedNoChapters.failedChecks.some(
        (c) => c.checkId === 'foundation.writing_style_established',
      ),
    ).toBe(true);

    // 3. 已有已写正文章节的非首章续写跳过首章文风强门禁
    const ch2WithExisting = evaluatePreWriteReadinessValve(
      makeReadyInput({
        targetChapterNumber: 2,
        previousChapterProseLanded: true,
        writingStyleEstablished: false,
        hasExistingChapters: true,
      }),
    );
    expect(
      ch2WithExisting.failedChecks.some(
        (c) => c.checkId === 'foundation.writing_style_established',
      ),
    ).toBe(false);
    const legacyWithStyleMd = evaluatePreWriteReadinessValve(
      makeReadyInput({
        targetChapterNumber: 1,
        writingRules: { fiveStageStyle: {} },
        writingStyleMdText: '冷硬短句白描，克制情绪词。',
        hasExistingChapters: false,
      }),
    );
    expect(legacyWithStyleMd.passed).toBe(true);
    const uninit = evaluatePreWriteReadinessValve(
      makeReadyInput({ writingRulesInitialized: false, writingStyleEstablished: true }),
    );
    const initCheck = uninit.failedChecks.find(
      (c) => c.checkId === 'foundation.writing_rules_initialized',
    );
    expect(initCheck?.suggestedTools).toEqual(['configure_writing_style_and_rules']);
    expect(initCheck?.suggestedTools).not.toContain('writing_rules_update');
  });

  it('Wave 1A 范段库与模型门禁：foundation.text_model_configured 不可跳过阻断，undefined 兼容放行，hasActiveStyleExemplars 认账', () => {
    const noModel = evaluatePreWriteReadinessValve(
      makeReadyInput({
        hasConfiguredTextModel: false,
        configuredTextModelReason: 'api_key_missing',
      }),
    );
    expect(noModel.passed).toBe(false);
    const modelCheck = noModel.checks[0];
    expect(modelCheck?.checkId).toBe('foundation.text_model_configured');
    expect(modelCheck?.passed).toBe(false);
    expect(modelCheck?.remediationTrack).toBe('requires_author_input');
    expect(modelCheck?.details).toMatchObject({
      hardBlock: true,
      unskippable: true,
      reason: 'api_key_missing',
    });
    const undefinedModel = evaluatePreWriteReadinessValve(makeReadyInput());
    expect(undefinedModel.checks[0]?.checkId).toBe('foundation.text_model_configured');
    expect(undefinedModel.checks[0]?.passed).toBe(true);
    const activeExemplars = evaluatePreWriteReadinessValve(
      makeReadyInput({
        targetChapterNumber: 1,
        writingRulesInitialized: true,
        writingRules: createDefaultWritingRulesConfig(),
        hasActiveStyleExemplars: true,
        hasExistingChapters: false,
      }),
    );
    expect(activeExemplars.passed).toBe(true);
    expect(
      activeExemplars.checks.find((c) => c.checkId === 'foundation.writing_style_established')
        ?.passed,
    ).toBe(true);
  });

  it('BUG-P2-08: incompleteCharacters 带可选 characterName 且 summaryZh 优先角色名', () => {
    const res = evaluatePreWriteReadinessValve(
      makeReadyInput({
        protagonistCardId: 'char-hero-01',
        povCharacterIds: ['char-hero-01', 'char-nameless-02'],
        assetCards: [
          {
            id: 'char-hero-01',
            type: 'character',
            name: '  林晚  ',
            role: 'protagonist',
            characterTier: 'S',
            summary: '主角缺立体锚点',
          } as unknown as AssetCard,
          {
            id: 'char-nameless-02',
            type: 'character',
            name: '   ',
            characterTier: 'A',
            summary: '无显示名角色',
          } as unknown as AssetCard,
        ],
        missingAnchorChecks: [
          {
            characterId: 'char-extra-03',
            characterName: ' 沈霜 ',
            characterTier: 'A',
            missingAnchors: ['desireAndBottomline.coreFear'],
          },
        ],
      }),
    );
    const check = res.checks.find((c) => c.checkId === 'entity.sa_character_completeness');
    expect(check?.passed).toBe(false);
    const byId = new Map(
      (
        (
          check?.details as {
            incompleteCharacters?: Array<{ characterId: string; characterName?: string }>;
          }
        )?.incompleteCharacters ?? []
      ).map((e) => [e.characterId, e]),
    );
    expect(byId.get('char-hero-01')?.characterName).toBe('林晚');
    expect(byId.get('char-nameless-02')?.characterName).toBeUndefined();
    expect(byId.get('char-extra-03')?.characterName).toBe('沈霜');
    expect(check?.summaryZh).toContain('林晚(缺 ');
    expect(check?.summaryZh).toContain('沈霜(缺 ');
    expect(check?.summaryZh).toContain('char-nameless-02(缺 ');
    expect(check?.summaryZh).not.toContain('char-hero-01(缺 ');
  });

  it('BUG-P2-18: plot.chapter_brief_goal passes standalone pre-check with substantive episode, fails without goal recommending write_chapter, and rejects explicit empty brief', () => {
    const checkOf = (res: ReturnType<typeof evaluatePreWriteReadinessValve>) =>
      res.checks.find((c) => c.checkId === 'plot.chapter_brief_goal');
    const ready = checkOf(
      evaluatePreWriteReadinessValve(makeReadyInput({ chapterBrief: undefined })),
    );
    expect(ready?.passed).toBe(true);
    expect(ready?.suggestedTools).toEqual([]);
    const emptyEp = checkOf(
      evaluatePreWriteReadinessValve(
        makeReadyInput({
          chapterBrief: undefined,
          episodeOutlines: [
            { ...makeHealthyEpisodes()[0]!, core_event: '', summary: '', purpose: '' },
          ],
        }),
      ),
    );
    expect(emptyEp?.passed).toBe(false);
    expect(emptyEp?.suggestedTools).toEqual(['write_chapter']);
    const explicitEmpty = checkOf(
      evaluatePreWriteReadinessValve(
        makeReadyInput({ chapterBrief: { goal: '   ' } as ChapterBrief }),
      ),
    );
    expect(explicitEmpty?.passed).toBe(false);
    expect(explicitEmpty?.suggestedTools).toEqual(['write_chapter']);
  });
});
