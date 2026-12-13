import { describe, expect, it } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  episodeOutlineSchema,
  PHILOSOPHY_OPERATIONAL_RULES,
  type AssetCard,
  type ChapterSceneExecutionContract,
  type ConditionalFeedbackRule,
  type SceneGraph,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import { buildDraftWriterVars, resolveWriterChapterRulesFromRun } from '../src/nodes/chapter-nodes';
import { buildWriterStablePrefixContent } from '../src/nodes/writer-node';
import { compileWriterChapterRules } from '../src/writing-rules/projectRulesLoader';
import { compileSovereignWriterChapterRules } from '../src/runtime/storyContextCompiler';
import {
  TAVERN_SOVEREIGNTY_ARTIFACT_KEY,
  type TavernSovereigntyRuntimeOptions,
} from '../src/runtime/tavernSovereignty';

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count += 1;
    idx += needle.length;
  }
  return count;
}

function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run-wr2-prompt-test',
    projectPath: '',
    status: 'running',
    currentNodeId: 'brief-compiler-node',
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

const SAMPLE_CONDITIONAL_RULES: ConditionalFeedbackRule[] = [
  {
    id: 'wr2-rule-general',
    title: '雨夜器物落点',
    instruction: '雨夜对手戏首段必须落一件带水汽的实体器物动作。',
    enabled: true,
    applyTo: ['write', 'review'],
    condition: { always: true },
    ratingScope: 'general',
    priority: 10,
  },
  {
    id: 'wr2-rule-adult',
    title: '成人轨近景张力',
    instruction: '仅成人轨保留近景呼吸细节。',
    enabled: true,
    applyTo: ['write'],
    condition: { always: true },
    ratingScope: 'adult_only',
    priority: 50,
  },
];

function makeRichWritingRules(): WritingRulesConfig {
  const cfg = createDefaultWritingRulesConfig({
    bookDistributionProfile: 'public_serialized',
  });
  cfg.cameraDiscipline.pov.mode = 'third_person_single';
  cfg.cameraDiscipline.pov.cameraDistance = 'close_somatic';
  cfg.cameraDiscipline.pacing.endingDiscipline = 'cliffhanger_cut';
  cfg.cameraDiscipline.rhetoric.enabledSlopFamilies = ['pie_chart_expression', 'somatic_cliche'];
  cfg.cameraDiscipline.rhetoric.projectCustomLexicon = ['专属禁忌测试词'];
  cfg.cameraDiscipline.preflight.pairedPhase1SelfCheck = true;
  cfg.cameraDiscipline.preflight.forbidPrematureFullDraftInThink = true;
  cfg.chapterTitlePolicy.enabled = true;
  cfg.chapterTitlePolicy.candidateCount = 3;
  cfg.proseScaleCalibration = {
    expressionLight: 'dramatic_immersion',
    primaryRulers: ['thickness'],
    guardrailRuler: 'voice_restraint',
  };
  cfg.conditionalFeedbackRules = SAMPLE_CONDITIONAL_RULES;
  return cfg;
}

function makeSampleChapterArtifacts(
  rules: WritingRulesConfig,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const episodes = [
    episodeOutlineSchema.parse({
      id: 'ep-1',
      index: 0,
      title: '第一集·茶馆暗账',
      purpose: '迫使掌柜交出盐司底账并隐藏主角真实筹码',
      hook: '门外忽然传来铁靴停步声',
      sceneRefs: ['sc-1'],
    }),
  ];
  const sceneGraph: SceneGraph = {
    nodes: [
      {
        id: 'sc-1',
        episodeId: 'ep-1',
        title: '雨夜茶馆对峙',
        summary: '林昭借核对茶单试探掌柜底牌',
        storyTime: 1,
        presentationOrder: { chapter: 0, pos: 0 },
        role: 'core-anchor',
        lineTags: ['line-main'],
        assetRefs: ['char-lin'],
        location_refs: [],
        craftBlueprint: {
          weight: 'heavy_dramatize',
          goal: '拿到密账印鉴',
          obstacle: '掌柜借雨声装傻拖延',
          tacticShift: '林昭亮出半枚铜钱逼问',
          polarity: { entry: '僵持试探', turnPoint: '铜钱压住账角', exit: '掌柜松口泄密' },
          staging: {
            physicalBlockingProps: '青瓷茶盏与湿透油纸伞',
            subtext: '言语客套但步步封死退路',
          },
        },
      },
    ],
    edges: [],
    lines: [],
    art_overrides: [],
    version: 1,
    updatedBy: 'user',
  };
  const assetCards: AssetCard[] = [
    {
      id: 'char-lin',
      type: 'character',
      name: '林昭',
      characterTier: 'S',
      summary: '惯用左手持伞的盐司密探',
      personality: { socialMask: '温和寡言的茶客' },
      appearance: { ironicProp: '缺角青铜钱' },
    } as unknown as AssetCard,
  ];
  return {
    chapter_brief_input: {
      episodeId: 'ep-1',
      chapterId: 'ch-0001',
      brief: { goal: '试探掌柜并夺回盐司底账', ending: '门外铁靴骤停' },
    },
    episode_outlines: episodes,
    scene_graph: sceneGraph,
    asset_cards: assetCards,
    settings_context: '北境盐司暗线设定锚点',
    writing_rules: rules,
    chapter_rule_overrides: {
      'ep-1': { customChapterNotes: '本章作者特别叮嘱唯一锚点：保留茶杯碎裂细节' },
    },
    creative_brief: {
      rawRequirement: '权谋推理',
      core_selling_point: '市井密探反杀权贵',
      creative_philosophy: {
        archetypes: ['plot_drive'],
        themePhrase: '体面与代价',
        controllingIdea: '算盘能救人也能杀人',
      },
    },
    ...extra,
  };
}

describe('Single-source sovereignty equivalence: compileSovereignWriterChapterRules vs compileWriterChapterRules', () => {
  it('matches identically across unmuted, partial mutedSlots, S0 compliance, and full pureProse modes', () => {
    const rules = makeRichWritingRules();
    const commonOpts = {
      chapterOrdinal: 1,
      chapterOverrides: { customChapterNotes: '本章硬叮嘱绝不静音' },
      chapterTaskSummaryText: '雨夜茶馆试探',
    };

    // 1) No sovereignty / disabled / closure_sovereign / full_stack
    const baseline = compileWriterChapterRules(rules, commonOpts);
    for (const sov of [
      undefined,
      {
        enabled: false,
        styleSovereignty: 'tavern_auto_yield',
        replacedSlots: ['camera.D1', 'prose_order'],
        relaxedAuditDimensions: [],
        pureProsePhase2: true,
      },
      {
        enabled: true,
        styleSovereignty: 'closure_sovereign',
        replacedSlots: ['camera.D1', 'prose_order'],
        relaxedAuditDimensions: [],
        pureProsePhase2: false,
      },
      {
        enabled: true,
        styleSovereignty: 'full_stack',
        replacedSlots: ['camera.D1'],
        relaxedAuditDimensions: [],
        pureProsePhase2: false,
      },
    ] as Array<TavernSovereigntyRuntimeOptions | undefined>) {
      const delegated = compileSovereignWriterChapterRules(rules, {
        ...commonOpts,
        tavernSovereignty: sov,
      });
      expect(delegated.stablePrefixRulesBlock).toBe(baseline.stablePrefixRulesBlock);
      expect(delegated.phase1SelfCheckBlock).toBe(baseline.phase1SelfCheckBlock);
      expect(delegated.buildPhase2DynamicSupplement()).toBe(
        baseline.buildPhase2DynamicSupplement(),
      );
      expect(delegated.allowAdult).toBe(baseline.allowAdult);
    }

    // 2) Partial mutedSlots + protected_core attempt (chapter_author_notes MUST survive)
    const partialSlots = [
      'camera.D1',
      'camera.D4',
      'camera.D6',
      'anti_ai_slop',
      'prose_order',
      'chapter_author_notes',
    ];
    const directPartial = compileWriterChapterRules(rules, {
      ...commonOpts,
      sovereignty: { mutedSlots: new Set(partialSlots), pureProse: false },
    });
    const delegatedPartial = compileSovereignWriterChapterRules(rules, {
      ...commonOpts,
      tavernSovereignty: {
        enabled: true,
        styleSovereignty: 'tavern_auto_yield',
        replacedSlots: partialSlots,
        relaxedAuditDimensions: ['camera.D6'],
        pureProsePhase2: false,
      },
    });
    expect(delegatedPartial.stablePrefixRulesBlock).toBe(directPartial.stablePrefixRulesBlock);
    expect(delegatedPartial.phase1SelfCheckBlock).toBe(directPartial.phase1SelfCheckBlock);
    expect(delegatedPartial.buildPhase2DynamicSupplement()).toBe(
      directPartial.buildPhase2DynamicSupplement(),
    );
    expect(directPartial.stablePrefixRulesBlock).not.toContain('【D1');
    expect(directPartial.stablePrefixRulesBlock).not.toContain('【D4');
    expect(directPartial.stablePrefixRulesBlock).not.toContain('【D6');
    expect(directPartial.stablePrefixRulesBlock).toContain('本章硬叮嘱绝不静音');

    // 3) Full pureProse suppresses candidateTitles JSON directive across both entry points
    const directPure = compileWriterChapterRules(rules, {
      ...commonOpts,
      sovereignty: { mutedSlots: new Set(['intimacy_subpack']), pureProse: true },
    });
    const delegatedPure = compileSovereignWriterChapterRules(rules, {
      ...commonOpts,
      tavernSovereignty: {
        enabled: true,
        styleSovereignty: 'tavern_auto_yield',
        replacedSlots: ['intimacy_subpack'],
        relaxedAuditDimensions: [],
        pureProsePhase2: true,
      },
    });
    expect(delegatedPure.stablePrefixRulesBlock).toBe(directPure.stablePrefixRulesBlock);
    expect(delegatedPure.buildPhase2DynamicSupplement()).toBe(
      directPure.buildPhase2DynamicSupplement(),
    );
    expect(directPure.buildPhase2DynamicSupplement()).not.toContain('candidateTitles');
    expect(baseline.buildPhase2DynamicSupplement()).toContain('candidateTitles');

    // 4) Public all-ages S0 baseline stays intact even when intimacy_subpack is muted
    const s0Rules = makeRichWritingRules();
    s0Rules.publicPlatformCeiling.sex = 'S0';
    s0Rules.platformCompliantWelfare.enabled = true;
    const directS0 = compileWriterChapterRules(s0Rules, {
      sovereignty: { mutedSlots: new Set(['intimacy_subpack']), pureProse: true },
    });
    const delegatedS0 = compileSovereignWriterChapterRules(s0Rules, {
      tavernSovereignty: {
        enabled: true,
        styleSovereignty: 'tavern_auto_yield',
        replacedSlots: ['intimacy_subpack'],
        relaxedAuditDimensions: [],
        pureProsePhase2: true,
      },
    });
    expect(delegatedS0.stablePrefixRulesBlock).toBe(directS0.stablePrefixRulesBlock);
    expect(directS0.stablePrefixRulesBlock).toContain('公开章清爽基线（S0）');
  });
});

describe('Writer prompt deduplication (Points A/B/C) & Tavern sovereignty end-to-end', () => {
  it('injects sceneExecutionContract, PHILOSOPHY_OPERATIONAL_RULES, and cameraDiscipline exactly ONCE while keeping conditionalFeedback', async () => {
    const rules = makeRichWritingRules();
    const run = makeRun(makeSampleChapterArtifacts(rules));

    const briefRes = await createBriefCompilerNode().run({ run, requirement: 'ep-1' });
    run.artifacts['chapter_brief'] = briefRes.artifact;
    const brief = briefRes.artifact as { preloadedSections?: { episodeAnchors?: string } };

    // Point A: episodeAnchors no longer holds a truncated duplicate of 《导演场次执行单》
    expect(brief.preloadedSections?.episodeAnchors ?? '').not.toContain('《导演场次执行单》');
    expect(String(run.artifacts['scene_execution_contract_markdown'])).toContain(
      '## 《导演场次执行单》',
    );

    const compiledRules = resolveWriterChapterRulesFromRun(run);
    expect(compiledRules).not.toBeNull();
    const promptTemplate = (await loadAgentPrompt('draft-writer-agent')).userTemplate;
    const rendered = buildWriterStablePrefixContent(promptTemplate, run, compiledRules);

    // Point A: sceneExecutionContract appears exactly once
    expect(countOccurrences(rendered, '## 《导演场次执行单》')).toBe(1);
    expect(rendered).toContain('拿到密账印鉴');

    // Point B: PHILOSOPHY_OPERATIONAL_RULES for active plot_drive appears exactly once
    for (const ruleLine of PHILOSOPHY_OPERATIONAL_RULES.plot_drive) {
      expect(countOccurrences(rendered, ruleLine)).toBe(1);
    }
    expect(rendered).not.toContain('【写前创作观透镜');

    // Point C: cameraDiscipline appears exactly once (in KV-cache stablePrefixRulesBlock)
    expect(countOccurrences(rendered, '【D1 镜头视角与视距】')).toBe(1);
    expect(countOccurrences(rendered, '单章单锚点第三人称限知')).toBe(1);
    expect(countOccurrences(rendered, '悬念陡断收尾')).toBe(1);
    expect(countOccurrences(rendered, '专属禁忌测试词')).toBe(1);
    expect(countOccurrences(rendered, '【本章作者特别叮嘱】')).toBe(1);
    expect(rendered).not.toContain('镜头与叙事纪律：');
    expect(rendered).toContain('文笔光源：剧场沉浸临场');

    // Conditional feedback preserved with dual-track adult_only isolation
    expect(rendered).toContain('雨夜器物落点');
    expect(rendered).not.toContain('成人轨近景张力');
  });

  it('preserves local philosophy lens switch without duplicating book rules, and falls back when top-level sceneExecutionContract is missing', async () => {
    const rules = makeRichWritingRules();
    const baseArtifacts = makeSampleChapterArtifacts(rules, {
      creative_brief: {
        rawRequirement: '情感与权谋',
        creative_philosophy: { archetypes: ['emotion_drive'] },
      },
      episode_outlines: [
        episodeOutlineSchema.parse({
          id: 'ep-1',
          index: 0,
          title: '第一集·冷静盘账',
          purpose: '用账册证据链反制掌柜',
          activePhilosophyLens: ['plot_drive'],
          sceneRefs: ['sc-1'],
        }),
      ],
    });
    const run = makeRun(baseArtifacts);
    const briefRes = await createBriefCompilerNode().run({ run, requirement: 'ep-1' });
    run.artifacts['chapter_brief'] = briefRes.artifact;
    const compiledRules = resolveWriterChapterRulesFromRun(run);
    const rendered = buildWriterStablePrefixContent(
      (await loadAgentPrompt('draft-writer-agent')).userTemplate,
      run,
      compiledRules,
    );

    expect(countOccurrences(rendered, PHILOSOPHY_OPERATIONAL_RULES.emotion_drive[0]!)).toBe(1);
    expect(countOccurrences(rendered, PHILOSOPHY_OPERATIONAL_RULES.plot_drive[0]!)).toBe(1);
    expect(rendered).toContain('局部创作观切换');

    // Fallback path 1: chapter_screenwriting_contract present without scene_execution_contract_markdown
    const contractOnlyRun = makeRun({
      chapter_brief: { goal: '测试无顶层 markdown 兜底' },
      chapter_screenwriting_contract: run.artifacts[
        'chapter_screenwriting_contract'
      ] as ChapterSceneExecutionContract,
    });
    const contractOnlyVars = buildDraftWriterVars(contractOnlyRun);
    expect(countOccurrences(contractOnlyVars.chapterTask, '## 《导演场次执行单》')).toBe(1);

    // Fallback path 2: legacy episodeAnchors with embedded contract is preserved when top-level is absent,
    // and deduplicated when top-level scene_execution_contract_markdown is present
    const legacyAnchors =
      '本集焦点\n\n## 《导演场次执行单》\n- 旧截断版\n\n【防剧透与认知铁律】严禁偷看未来。';
    const noTopLevelVars = buildDraftWriterVars(
      makeRun({
        chapter_brief: { goal: '旧检查点', preloadedSections: { episodeAnchors: legacyAnchors } },
      }),
    );
    expect(countOccurrences(noTopLevelVars.chapterTask, '## 《导演场次执行单》')).toBe(1);

    const bothPresentVars = buildDraftWriterVars(
      makeRun({
        chapter_brief: { goal: '旧检查点', preloadedSections: { episodeAnchors: legacyAnchors } },
        scene_execution_contract_markdown: '## 《导演场次执行单》\n- 顶层完整版执行单',
      }),
    );
    expect(countOccurrences(bothPresentVars.chapterTask, '## 《导演场次执行单》')).toBe(1);
    expect(bothPresentVars.chapterTask).toContain('顶层完整版执行单');
    expect(bothPresentVars.chapterTask).toContain('【防剧透与认知铁律】');
  });

  it('guarantees zero cameraDiscipline leakage under tavern_auto_yield mutedSlots while keeping protected_core and conditionalFeedback', async () => {
    const rules = makeRichWritingRules();
    const sovereignty: TavernSovereigntyRuntimeOptions = {
      enabled: true,
      styleSovereignty: 'tavern_auto_yield',
      replacedSlots: [
        'camera.D1',
        'camera.D3',
        'camera.D4',
        'camera.D6',
        'anti_ai_slop',
        'prose_order',
        'chapter_author_notes',
      ],
      relaxedAuditDimensions: ['camera.D1', 'camera.D6', 'anti_ai_slop'],
      pureProsePhase2: true,
    };
    const run = makeRun(
      makeSampleChapterArtifacts(rules, {
        [TAVERN_SOVEREIGNTY_ARTIFACT_KEY]: sovereignty,
      }),
    );

    const briefRes = await createBriefCompilerNode().run({ run, requirement: 'ep-1' });
    run.artifacts['chapter_brief'] = briefRes.artifact;
    const compiledRules = resolveWriterChapterRulesFromRun(run);
    expect(compiledRules).not.toBeNull();
    const rendered = buildWriterStablePrefixContent(
      (await loadAgentPrompt('draft-writer-agent')).userTemplate,
      run,
      compiledRules,
    );

    // Zero leakage of muted cameraDiscipline slots anywhere in rendered prompt
    expect(rendered).not.toContain('【D1');
    expect(rendered).not.toContain('【D3');
    expect(rendered).not.toContain('【D4');
    expect(rendered).not.toContain('【D6');
    expect(rendered).not.toContain('单章单锚点第三人称限知');
    expect(rendered).not.toContain('悬念陡断收尾');
    expect(rendered).not.toContain('专属禁忌测试词');
    expect(rendered).not.toContain('镜头与叙事纪律：');

    // Protected core + pureProse + Wave 3 conditionalFeedback remain intact
    expect(rendered).toContain('本章作者特别叮嘱唯一锚点：保留茶杯碎裂细节');
    expect(countOccurrences(rendered, '## 《导演场次执行单》')).toBe(1);
    expect(countOccurrences(rendered, PHILOSOPHY_OPERATIONAL_RULES.plot_drive[0]!)).toBe(1);
    expect(rendered).toContain('纯正文直出协议');
    expect(rendered).toContain('雨夜器物落点');
    expect(rendered).not.toContain('成人轨近景张力');
  });
});
