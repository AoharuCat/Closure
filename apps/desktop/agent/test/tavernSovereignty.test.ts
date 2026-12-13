import { describe, expect, it, vi } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type PlanVsDraftAuditVerdict,
  type ResearchBrief,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  buildStyleYieldAuditNotice,
  DRAFT_SIDE_NOTES_ARTIFACT_KEY,
  isProtectedCoreSlot,
  parsePureProsePhase2Output,
  resolveEffectiveRelaxedAuditDimensions,
  resolveMutedClosureSlots,
  TAVERN_SOVEREIGNTY_ARTIFACT_KEY,
  type TavernSovereigntyRuntimeOptions,
} from '../src/runtime/tavernSovereignty';
import { compileCameraDiscipline } from '../src/writing-rules/cameraDisciplineCompiler';
import {
  compileChapterStoryContext,
  compileSovereignAntiAiWorkshopBlock,
  compileSovereignWriterChapterRules,
} from '../src/runtime/storyContextCompiler';
import { buildWriterStablePrefixContent, phase2Prompt } from '../src/nodes/writer-node';
import {
  createDraftWriterNode,
  parseDraftOutput,
  resolveWriterChapterRulesFromRun,
} from '../src/nodes/chapter-nodes';
import { createRevisionOptimizerNode } from '../src/nodes/revision-optimizer-node';
import { createMultiReviewNode, type ReviewArtifact } from '../src/nodes/multi-review-node';
import {
  mergeDualReviewResults,
  type ScreenwritingProseAuditResult,
} from '../src/nodes/screenwritingProseAuditor';
import { computeLiteraryStylometrics } from '../src/lint/aiSlopSixDimDetector';
import { evaluateProseLightSourceIntentFitness } from '../src/prose/negativeMicroProbe';
import type { RunSnapshot } from '../src/contracts/run';
import type { GenerateFn } from '../src/nodes/llm-node';

function makeRun(artifacts: Record<string, unknown> = {}): RunSnapshot {
  return {
    runId: 'run-tavern-test',
    projectPath: '',
    status: 'running',
    completedNodes: [],
    artifacts,
    errors: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function makeSampleBrief(): ResearchBrief {
  return {
    plan: '林昭夜探茶馆，与掌柜试探底牌后抽身离开。',
    entries: [
      {
        ref: 'char-linzhao',
        kind: 'asset',
        key_facts: [{ fact: '林昭惯用左手持伞', source: '人物卡：林昭' }],
      },
    ],
    issues: [],
    execution_plan: [{ scene_ref: 'sc-1', beat_coverage: '试探掌柜', notes: '保持克制节奏' }],
    deviations: [],
  };
}

function makeWritingRules(): WritingRulesConfig {
  const cfg = createDefaultWritingRulesConfig();
  cfg.cameraDiscipline.rhetoric.enabledSlopFamilies = ['pie_chart_expression', 'somatic_cliche'];
  cfg.cameraDiscipline.rhetoric.projectCustomLexicon = ['专属禁忌词'];
  cfg.cameraDiscipline.preflight.pairedPhase1SelfCheck = true;
  cfg.cameraDiscipline.preflight.forbidPrematureFullDraftInThink = true;
  return cfg;
}

describe('tavernSovereignty: orthogonal sovereignty modes & protected_core guard', () => {
  it('mutes negotiable slots ONLY in enabled tavern_auto_yield mode and returns empty for disabled/closure_sovereign/full_stack', () => {
    const baseSlots = [
      'camera.D1',
      'camera.d6',
      'D8',
      'anti-ai-slop',
      'intimacy',
      'length_budget',
      'cot_blocking',
      'prose-order',
    ];

    expect(resolveMutedClosureSlots(undefined).size).toBe(0);
    expect(
      resolveMutedClosureSlots({
        enabled: false,
        styleSovereignty: 'tavern_auto_yield',
        replacedSlots: baseSlots,
        relaxedAuditDimensions: ['camera.D6'],
        pureProsePhase2: true,
      }).size,
    ).toBe(0);
    expect(
      resolveMutedClosureSlots({
        enabled: true,
        styleSovereignty: 'closure_sovereign',
        replacedSlots: baseSlots,
        relaxedAuditDimensions: ['camera.D6'],
        pureProsePhase2: false,
      }).size,
    ).toBe(0);
    expect(
      resolveMutedClosureSlots({
        enabled: true,
        styleSovereignty: 'full_stack',
        replacedSlots: baseSlots,
        relaxedAuditDimensions: ['camera.D6'],
        pureProsePhase2: true,
      }).size,
    ).toBe(0);

    const muted = resolveMutedClosureSlots({
      enabled: true,
      styleSovereignty: 'tavern_auto_yield',
      replacedSlots: baseSlots,
      relaxedAuditDimensions: ['camera.D6', 'anti_ai_slop'],
      pureProsePhase2: true,
    });
    expect(Array.from(muted).sort()).toEqual([
      'anti_ai_slop',
      'camera.D1',
      'camera.D6',
      'camera.D8',
      'cot_blocking',
      'intimacy_subpack',
      'length_budget',
      'prose_order',
    ]);
  });

  it('never allows protected_core invariants to be muted or relaxed', () => {
    const protectedInputs = [
      'protected_core',
      'protected_core.canon',
      'canon_truth',
      'epistemic_fog',
      'cognition_isolation',
      'plot_outline_goal',
      'address_matrix',
      'chapter_author_notes',
      'hard_fact_audit',
      'ooc_audit',
    ];
    for (const slot of protectedInputs) expect(isProtectedCoreSlot(slot)).toBe(true);

    const opts: TavernSovereigntyRuntimeOptions = {
      enabled: true,
      styleSovereignty: 'tavern_auto_yield',
      replacedSlots: [...protectedInputs, 'camera.D4'],
      relaxedAuditDimensions: [...protectedInputs, 'prose_style'],
      pureProsePhase2: true,
    };

    expect(Array.from(resolveMutedClosureSlots(opts))).toEqual(['camera.D4']);
    expect(resolveEffectiveRelaxedAuditDimensions(opts)).toEqual(['prose_order']);
  });
});

describe('cameraDisciplineCompiler: zero-byte muting & backward compatibility', () => {
  it('produces byte-identical output when mutedSlots is omitted or empty', () => {
    const cfg = makeWritingRules().cameraDiscipline;
    const baseline = compileCameraDiscipline(cfg);
    const withEmpty = compileCameraDiscipline(cfg, { mutedSlots: [] });
    const withProtectedOnly = compileCameraDiscipline(cfg, {
      mutedSlots: ['protected_core', 'canon_truth', 'address_matrix'],
    });
    expect(withEmpty.stableRulesBlock).toBe(baseline.stableRulesBlock);
    expect(withEmpty.phase1SelfCheckBlock).toBe(baseline.phase1SelfCheckBlock);
    expect(withProtectedOnly.stableRulesBlock).toBe(baseline.stableRulesBlock);
    expect(withProtectedOnly.phase1SelfCheckBlock).toBe(baseline.phase1SelfCheckBlock);
  });

  it('zero-byte mutes D1–D8 negotiable clauses while preserving protected_core epistemicBoundaryLock & pairedPhase1SelfCheck (M2)', () => {
    const cfg = makeWritingRules().cameraDiscipline;
    cfg.mind.epistemicBoundaryLock = true;
    cfg.mind.relationshipMilestoneLock = true;
    cfg.preflight.pairedPhase1SelfCheck = true;
    cfg.preflight.crossChapterCadenceAntiClone = true;
    cfg.preflight.forbidPrematureFullDraftInThink = true;

    const allMuted = compileCameraDiscipline(cfg, {
      mutedSlots: [
        'camera.D1',
        'camera.D2',
        'camera.D3',
        'camera.D4',
        'camera.D5',
        'camera.D6',
        'camera.D7',
        'camera.D8',
      ],
    });
    expect(allMuted.stableRulesBlock).not.toContain('【D1');
    expect(allMuted.stableRulesBlock).not.toContain('【D3');
    expect(allMuted.stableRulesBlock).not.toContain('【D6');
    expect(allMuted.stableRulesBlock).not.toContain('【D7');
    // D2 muted keeps epistemicBoundaryLock (protected_core) but drops style introspection & relationshipMilestoneLock
    expect(allMuted.stableRulesBlock).toContain('认知边界锁');
    expect(allMuted.stableRulesBlock).not.toContain('关系刻度锁');
    // D8 muted keeps pairedPhase1SelfCheck (protected_core) but drops anti-clone & CoT blocking
    expect(allMuted.phase1SelfCheckBlock).toContain('逐条核对本章视点锚点人物');
    expect(allMuted.phase1SelfCheckBlock).not.toContain('防顺拐');
    expect(allMuted.phase1SelfCheckBlock).not.toContain('提前默写完整草稿');
    expect(allMuted.activeForbiddenTerms).toEqual([]);

    // When both protected_core flags are off, muting all D1–D8 yields strictly 0 bytes
    cfg.mind.epistemicBoundaryLock = false;
    cfg.preflight.pairedPhase1SelfCheck = false;
    const allZero = compileCameraDiscipline(cfg, {
      mutedSlots: [
        'camera.D1',
        'camera.D2',
        'camera.D3',
        'camera.D4',
        'camera.D5',
        'camera.D6',
        'camera.D7',
        'camera.D8',
      ],
    });
    expect(allZero.stableRulesBlock).toBe('');
    expect(allZero.phase1SelfCheckBlock).toBe('');

    const partial = compileCameraDiscipline(cfg, { mutedSlots: ['camera.D1', 'camera.D6'] });
    expect(partial.stableRulesBlock).not.toContain('【D1');
    expect(partial.stableRulesBlock).not.toContain('【D6');
    expect(partial.stableRulesBlock).toContain('【D2');
    expect(partial.stableRulesBlock).toContain('【D4');
  });

  it('zero-byte mutes anti_ai_slop, intimacy_subpack, prose_order, length_budget, and cot_blocking', () => {
    const cfg = makeWritingRules().cameraDiscipline;
    cfg.contextualSubPacks.combatChoreography = false;
    cfg.contextualSubPacks.suspenseSensory = false;
    cfg.contextualSubPacks.mundaneFireworks = false;
    cfg.rhetoric.registerPurityMode = 'unconstrained';
    cfg.rhetoric.projectCustomLexicon = [];
    cfg.preflight.pairedPhase1SelfCheck = false;
    cfg.preflight.crossChapterCadenceAntiClone = false;
    cfg.preflight.forbidPrematureFullDraftInThink = true;

    const baseline = compileCameraDiscipline(cfg);
    expect(baseline.stableRulesBlock).toContain('【D6');
    expect(baseline.stableRulesBlock).toContain('【D7');
    expect(baseline.stableRulesBlock).toContain('局部亲密子包');
    expect(baseline.phase1SelfCheckBlock).toContain('严禁在规划阶段提前默写完整草稿');

    const muted = compileCameraDiscipline(cfg, {
      mutedSlots: [
        'anti_ai_slop',
        'intimacy_subpack',
        'prose_order',
        'length_budget',
        'cot_blocking',
      ],
    });
    expect(muted.stableRulesBlock).not.toContain('【D6');
    expect(muted.stableRulesBlock).not.toContain('【D7');
    expect(muted.stableRulesBlock).not.toContain('局部亲密子包');
    expect(muted.stableRulesBlock).not.toContain('均衡场景展开');
    expect(muted.phase1SelfCheckBlock).toBe('');
    expect(muted.activeForbiddenTerms).toEqual([]);
  });
});

describe('storyContextCompiler: shared sovereignty wiring across 23-step and 8-step chains', () => {
  it('mutes negotiable camera/anti-AI/intimacy blocks while preserving protected_core author notes & constraints', () => {
    const rules = makeWritingRules();
    const sovereignty: TavernSovereigntyRuntimeOptions = {
      enabled: true,
      styleSovereignty: 'tavern_auto_yield',
      replacedSlots: [
        'camera.D1',
        'camera.D4',
        'camera.D6',
        'anti_ai_slop',
        'intimacy_subpack',
        'prose_order',
        'chapter_author_notes',
      ],
      relaxedAuditDimensions: ['camera.D6', 'anti_ai_slop'],
      pureProsePhase2: true,
    };

    const baselineRules = compileSovereignWriterChapterRules(rules, {
      chapterOverrides: { customChapterNotes: '本章必须保留茶杯碎裂细节' },
    });
    const yieldedRules = compileSovereignWriterChapterRules(rules, {
      chapterOverrides: { customChapterNotes: '本章必须保留茶杯碎裂细节' },
      tavernSovereignty: sovereignty,
    });

    expect(baselineRules.stablePrefixRulesBlock).toContain('【D1');
    expect(baselineRules.stablePrefixRulesBlock).toContain('【D6');
    expect(yieldedRules.stablePrefixRulesBlock).not.toContain('【D1');
    expect(yieldedRules.stablePrefixRulesBlock).not.toContain('【D4');
    expect(yieldedRules.stablePrefixRulesBlock).not.toContain('【D6');
    expect(yieldedRules.stablePrefixRulesBlock).toContain('本章必须保留茶杯碎裂细节');

    expect(
      compileSovereignAntiAiWorkshopBlock({ enabled: true, tavernSovereignty: sovereignty }),
    ).toBe('');
    expect(compileSovereignAntiAiWorkshopBlock({ enabled: true }).length).toBeGreaterThan(0);

    const storyCtx = compileChapterStoryContext({
      projectPath: '',
      episodeId: 'ep-1',
      initialArtifacts: {
        writing_rules: rules,
        style_context: '冷峻白描文风卡',
        creative_brief: { commitments: ['主角守信不背叛'], taboos: ['禁止强行降智'] },
      },
      tavernSovereignty: sovereignty,
    });
    expect(storyCtx.mutedClosureSlots).toContain('anti_ai_slop');
    expect(storyCtx.writingRulesAndContractContext).toContain('主角守信不背叛');
    expect(storyCtx.writingRulesAndContractContext).toContain('禁止强行降智');
    expect(storyCtx.writingRulesAndContractContext).not.toContain('dialogueRatioTier');
    expect(storyCtx.writingRulesAndContractContext).not.toContain('冷峻白描文风卡');

    // M2: public all-ages S0 chapter preserves S0 clean compliance baseline even when intimacy_subpack is muted
    const s0Rules = makeWritingRules();
    s0Rules.bookDistributionProfile = 'public_serialized';
    s0Rules.publicPlatformCeiling.sex = 'S0';
    s0Rules.platformCompliantWelfare.enabled = true;
    const s0Compiled = compileSovereignWriterChapterRules(s0Rules, {
      tavernSovereignty: { ...sovereignty, replacedSlots: ['intimacy_subpack'] },
    });
    expect(s0Compiled.stablePrefixRulesBlock).toContain('公开章清爽基线（S0）');
  });

  it('revision-optimizer-node respects anti_ai_slop muting under tavern_auto_yield (M3)', async () => {
    const prompts: string[] = [];
    const mockGenerate: GenerateFn = vi.fn(async (messages) => {
      prompts.push(messages.map((m) => m.content).join('\n'));
      return {
        content: JSON.stringify({
          change: { summary: '修正人物动作细节' },
          lockedItems: [],
          rationale: { source: 'audit-finding', note: '按审稿修正' },
          provenance: { rawUserInstruction: '修正', compilerNote: 'ok' },
        }),
        finishReason: 'stop',
      };
    });
    const node = createRevisionOptimizerNode({ generate: mockGenerate });
    const baseArtifacts = {
      'draft.initial': { title: '第一章', text: '林昭推门走入茶馆，随手把伞靠在门边。' },
      'review.latest': {
        verdict: 'revise',
        summary: '修正动作细节',
        dimensions: [
          {
            name: 'consistency',
            findings: [
              {
                severity: 'warn',
                quote: '随手把伞靠在门边',
                location: 'P1',
                explanation: '惯用手不符',
              },
            ],
          },
        ],
        reasons: ['r1'],
      },
      chapter_brief: { goal: '试探掌柜' },
    };

    await node.run({ run: makeRun({ ...baseArtifacts }) });
    await node.run({
      run: makeRun({
        ...baseArtifacts,
        [TAVERN_SOVEREIGNTY_ARTIFACT_KEY]: {
          enabled: true,
          styleSovereignty: 'tavern_auto_yield',
          replacedSlots: ['anti_ai_slop'],
          relaxedAuditDimensions: ['anti_ai_slop'],
          pureProsePhase2: false,
        },
      }),
    });
    expect(prompts.length).toBe(2);
    expect(prompts[0]).toContain('去 AI 味');
    expect(prompts[1]).not.toContain('去 AI 味');
  });

  it('wires resolveWriterChapterRulesFromRun & buildWriterStablePrefixContent cleanly with zero regression when off', () => {
    const rules = makeWritingRules();
    const runWithYield = makeRun({
      writing_rules: rules,
      style_context: 'Closure 原生文风卡',
      [TAVERN_SOVEREIGNTY_ARTIFACT_KEY]: {
        enabled: true,
        styleSovereignty: 'tavern_auto_yield',
        replacedSlots: ['camera.D1', 'anti_ai_slop', 'prose_order'],
        relaxedAuditDimensions: ['prose_style'],
        pureProsePhase2: true,
      },
    });
    const compiled = resolveWriterChapterRulesFromRun(runWithYield);
    expect(compiled).not.toBeNull();
    expect(compiled!.stablePrefixRulesBlock).not.toContain('【D1');
    const prefix = buildWriterStablePrefixContent(
      'STYLE:\n{{styleContext}}',
      runWithYield,
      compiled,
    );
    expect(prefix).not.toContain('Closure 原生文风卡');
    expect(prefix).not.toContain('【D1');
  });
});

describe('writer Phase 2 pure-prose decoupling & widget isolation', () => {
  it('extracts optional # heading, strips case-insensitive widgets to sideNotes[], and keeps prose clean', () => {
    const raw = [
      '<THINK>先定一下雨夜茶馆的气氛</think>',
      '# 第十二章 雨夜试探',
      '',
      '檐角雨水顺着青瓦砸落，茶馆木门吱呀一声开了半尺。',
      '',
      '<Scene_Status mode="compact">地点：城南茶馆｜时间：子时</scene_status>',
      '',
      '林昭把油纸伞收在门外，左手轻轻按上柜台边缘。',
      '<mini_theater>掌柜暗自嘀咕：这客官伞柄上还有血渍。</MINI_THEATER>',
      '<ta_choices>1. 直接亮牌 2. 借茶试探</ta_choices>',
      '<DRAFT_READY>',
    ].join('\n');

    const parsed = parsePureProsePhase2Output(raw);
    expect(parsed.title).toBe('第十二章 雨夜试探');
    expect(parsed.cleanProse).toBe(
      '檐角雨水顺着青瓦砸落，茶馆木门吱呀一声开了半尺。\n\n林昭把油纸伞收在门外，左手轻轻按上柜台边缘。',
    );
    expect(parsed.sideNotes).toEqual([
      { tag: 'think', content: '先定一下雨夜茶馆的气氛' },
      { tag: 'scene_status', content: '地点：城南茶馆｜时间：子时' },
      { tag: 'mini_theater', content: '掌柜暗自嘀咕：这客官伞柄上还有血渍。' },
      { tag: 'ta_choices', content: '1. 直接亮牌 2. 借茶试探' },
    ]);
  });

  it('handles unclosed trailing widgets without swallowing prose, and tolerates stray leading tags', () => {
    const unclosedTail = [
      '夜风卷起帘角，炭盆里的余烬发出轻微噼啪声。',
      '',
      '<scene_status>地点：驿站｜状态：警戒',
      '<mini_theater>小剧场被截断了还没有闭合',
    ].join('\n');
    const tailParsed = parsePureProsePhase2Output(unclosedTail);
    expect(tailParsed.cleanProse).toBe('夜风卷起帘角，炭盆里的余烬发出轻微噼啪声。');
    expect(tailParsed.sideNotes).toEqual([
      { tag: 'scene_status', content: '地点：驿站｜状态：警戒', unclosed: true },
      { tag: 'mini_theater', content: '小剧场被截断了还没有闭合', unclosed: true },
    ]);

    const unclosedHead = '<think>正文绝不能被吞掉，林昭推开木门走了进去。';
    const headParsed = parsePureProsePhase2Output(unclosedHead);
    expect(headParsed.cleanProse).toBe('正文绝不能被吞掉，林昭推开木门走了进去。');

    // M1: self-closing widget, nested same-tag widget, orphan prefill </think>, and <DRAFT_READY> before trailing widget
    const selfClosing = parsePureProsePhase2Output(
      '第一段正文。\n<scene_status />\n第二段数千字正文必须完整保留。',
    );
    expect(selfClosing.cleanProse).toBe('第一段正文。\n\n第二段数千字正文必须完整保留。');
    expect(selfClosing.sideNotes).toEqual([{ tag: 'scene_status', content: '' }]);

    const nested = parsePureProsePhase2Output(
      '<think>外层<think>内层</think>收尾</think>\n真正正文在此。',
    );
    expect(nested.cleanProse).toBe('真正正文在此。');
    expect(nested.sideNotes).toEqual([{ tag: 'think', content: '外层<think>内层</think>收尾' }]);

    const orphanClose = parsePureProsePhase2Output(
      '这是模型预填充的思考过程...\n</think>\n# 第十四章 孤立闭标签\n正文从这里开始。',
    );
    expect(orphanClose.title).toBe('第十四章 孤立闭标签');
    expect(orphanClose.cleanProse).toBe('正文从这里开始。');
    expect(orphanClose.sideNotes).toEqual([
      { tag: 'think', content: '这是模型预填充的思考过程...' },
    ]);

    const draftReadyBeforeWidget = parsePureProsePhase2Output(
      '雨落檐前，茶烟微散。\n<DRAFT_READY>\n<scene_status>时间：子时</scene_status>',
    );
    expect(draftReadyBeforeWidget.cleanProse).toBe('雨落檐前，茶烟微散。');
    expect(draftReadyBeforeWidget.sideNotes).toEqual([
      { tag: 'scene_status', content: '时间：子时' },
    ]);
  });

  it('gracefully unwraps legacy JSON fallback even when pureProsePhase2 is enabled', () => {
    const rawJsonWithThink = [
      '<thinking>按旧格式返回了 JSON</thinking>',
      '```json',
      JSON.stringify({
        title: '第十三章 暗流',
        text: '雨停之后，青石板泛起冷光。<scene_status>天气：雨后</scene_status>',
        wordCount: 15,
        chapterId: 'ch-13',
        candidateTitles: ['青石冷光', '雨歇茶凉'],
      }),
      '```',
      '<DRAFT_READY>',
    ].join('\n');

    const parsed = parsePureProsePhase2Output(rawJsonWithThink);
    expect(parsed.extractedFromJson).toBe(true);
    expect(parsed.title).toBe('第十三章 暗流');
    expect(parsed.cleanProse).toBe('雨停之后，青石板泛起冷光。');
    expect(parsed.candidateTitles).toEqual(['青石冷光', '雨歇茶凉']);
    expect(parsed.sideNotes).toEqual([
      { tag: 'thinking', content: '按旧格式返回了 JSON' },
      { tag: 'scene_status', content: '天气：雨后' },
    ]);
  });

  it('switches phase2Prompt and parseDraftOutput only when pureProsePhase2 is enabled, keeping Phase 2.5 reminder intact', async () => {
    const brief = makeSampleBrief();
    const defaultPrompt = phase2Prompt(brief);
    const purePrompt = phase2Prompt(brief, undefined, undefined, { pureProsePhase2: true });

    expect(defaultPrompt).toContain('title/text/wordCount/chapterId 的 JSON 对象');
    expect(purePrompt).toContain('纯正文直出协议');
    expect(purePrompt).toContain('# 章节标题');
    expect(purePrompt).toContain('交完正文后我会再向你问一份本章人物表');

    const run = makeRun({
      chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-1', title: '默认章名' },
      [TAVERN_SOVEREIGNTY_ARTIFACT_KEY]: {
        enabled: true,
        styleSovereignty: 'tavern_auto_yield',
        replacedSlots: ['camera.D6'],
        relaxedAuditDimensions: ['camera.D6'],
        pureProsePhase2: true,
      },
    });
    const nodeResult = parseDraftOutput(
      '<think>构思完毕</think>\n茶馆灯火摇曳，林昭落座。<mini_theater>番外花絮</mini_theater>\n<DRAFT_READY>',
      run,
    );
    const artifact = nodeResult.artifact as Record<string, unknown>;
    expect(nodeResult.stateKey).toBe('draft.initial');
    expect(artifact.title).toBe('默认章名');
    expect(artifact.text).toBe('茶馆灯火摇曳，林昭落座。');
    expect(artifact.chapterId).toBe('ch-1');
    expect(run.artifacts[DRAFT_SIDE_NOTES_ARTIFACT_KEY]).toEqual([
      { tag: 'think', content: '构思完毕' },
      { tag: 'mini_theater', content: '番外花絮' },
    ]);

    // m3: stablePrefix & degraded fallback neutralize conflicting JSON output tail directive under pureProsePhase2
    const templateWithJsonTail =
      'STYLE:\n{{styleContext}}\n输出 JSON: {title, text, wordCount, chapterId}（text 为完整中文正文）。';
    const purePrefix = buildWriterStablePrefixContent(templateWithJsonTail, run, null);
    expect(purePrefix).not.toContain('输出 JSON: {title, text, wordCount, chapterId}');
    expect(purePrefix).toContain('纯正文直出协议');
    const jsonPrefix = buildWriterStablePrefixContent(templateWithJsonTail, makeRun({}), null);
    expect(jsonPrefix).toContain('输出 JSON: {title, text, wordCount, chapterId}');

    const fallbackPrompts: string[] = [];
    const fallbackNode = createDraftWriterNode({
      generate: vi.fn(async (messages) => {
        fallbackPrompts.push(messages.map((m) => m.content).join('\n'));
        return { content: '# 降级直出章\n降级直出纯正文内容。', finishReason: 'stop' };
      }),
    });
    const fallbackRes = await fallbackNode.run({ run });
    expect(fallbackPrompts[0]).toContain('输出格式覆盖 · 纯正文直出协议');
    expect((fallbackRes.artifact as Record<string, unknown>).text).toBe('降级直出纯正文内容。');

    // When disabled, non-JSON raw text must still throw as before
    const disabledRun = makeRun({ chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-1' } });
    expect(() => parseDraftOutput('纯正文未包装 JSON', disabledRun)).toThrow();
  });
});

describe('dual independent review: style-yield notice & hard-fact strictness', () => {
  it('buildStyleYieldAuditNotice returns empty when relaxedAuditDimensions is empty and preserves hard-fact checks when active', () => {
    expect(buildStyleYieldAuditNotice([])).toBe('');
    expect(buildStyleYieldAuditNotice(undefined)).toBe('');

    const notice = buildStyleYieldAuditNotice(['camera.D1', 'anti_ai_slop', 'intimacy_subpack']);
    expect(notice).toContain('酒馆文风主权礼让态');
    expect(notice).toContain('一律不扣分、不判 block、不以此退稿');
    expect(notice).toContain('剧情逻辑');
    expect(notice).toContain('时间线');
    expect(notice).toContain('伏笔');
    expect(notice).toContain('角色 OOC');
  });

  it('injects style-yield notice into BOTH independent reviewers in createMultiReviewNode when active and omits it when off', async () => {
    const capturedPrompts: string[] = [];
    const mockGenerate: GenerateFn = vi.fn(async (messages, system) => {
      capturedPrompts.push(messages.map((m) => m.content).join('\n'));
      if (system.includes('screenwriting-prose-auditor')) {
        const verdict: PlanVsDraftAuditVerdict = {
          classification: 'aligned',
          fiveSignals: {
            goalAndObstacleHonor: 'pass',
            polarityTurnDelivered: 'pass',
            infoGapAndIronyIntact: 'pass',
            stagingAndBlockingGrounded: 'pass',
            voiceAndProseCalibrationMatch: 'pass',
          },
          rationale: '剧情逻辑自洽，文风维度已按酒馆礼让态放行。',
          organicElevationHighlights: [],
          executionDriftBlockers: [],
          sceneCraftFindings: [],
          recommendedAction: 'accept',
        };
        return { content: JSON.stringify(verdict), finishReason: 'stop' };
      }
      return {
        content: JSON.stringify({
          verdict: 'pass',
          summary: '硬事实与连续性无误。',
          dimensions: [],
          reasons: ['ok'],
        }),
        finishReason: 'stop',
      };
    });

    const node = createMultiReviewNode({ generate: mockGenerate });

    const runYield = makeRun({
      'draft.initial': { title: '第一章', text: '林昭推门入茶馆，与掌柜核对暗号。' },
      chapter_brief: { goal: '核对暗号' },
      chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-1' },
      scene_graph: {
        nodes: [],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 1,
        updatedBy: 'user',
      },
      [TAVERN_SOVEREIGNTY_ARTIFACT_KEY]: {
        enabled: true,
        styleSovereignty: 'tavern_auto_yield',
        replacedSlots: ['camera.D6', 'prose_order'],
        relaxedAuditDimensions: ['camera.D6', 'prose_order'],
        pureProsePhase2: true,
      },
    });
    await node.run({ run: runYield });
    expect(capturedPrompts.length).toBe(2);
    for (const prompt of capturedPrompts) {
      expect(prompt).toContain('酒馆文风主权礼让态');
      expect(prompt).toContain('硬红线绝不放松');
    }

    // Off / closure_sovereign must inject ZERO style-yield text
    capturedPrompts.length = 0;
    const runSovereign = makeRun({
      'draft.initial': { title: '第一章', text: '林昭推门入茶馆，与掌柜核对暗号。' },
      chapter_brief: { goal: '核对暗号' },
      chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-1' },
      scene_graph: {
        nodes: [],
        edges: [],
        lines: [],
        art_overrides: [],
        version: 1,
        updatedBy: 'user',
      },
      [TAVERN_SOVEREIGNTY_ARTIFACT_KEY]: {
        enabled: true,
        styleSovereignty: 'closure_sovereign',
        replacedSlots: ['camera.D6'],
        relaxedAuditDimensions: ['camera.D6'],
        pureProsePhase2: false,
      },
    });
    await node.run({ run: runSovereign });
    expect(capturedPrompts.length).toBe(2);
    for (const prompt of capturedPrompts) {
      expect(prompt).not.toContain('酒馆文风主权礼让态');
    }
  });

  it('mergeDualReviewResults yields prose_scale findings to info while keeping hard info_gap/OOC errors strictly blocking', () => {
    const sampleText = '林昭冷笑一声，抬手翻开桌上的账册。';
    const l1 = computeLiteraryStylometrics(sampleText);
    const fitness = evaluateProseLightSourceIntentFitness(
      l1.screenwritingScales.lightSourceProfile,
      undefined,
      l1.screenwritingScales,
    );
    const primary: ReviewArtifact = {
      verdict: 'pass',
      summary: '初审通过',
      dimensions: [],
      reasons: [],
    };

    const makeAudit = (
      findings: PlanVsDraftAuditVerdict['sceneCraftFindings'],
    ): ScreenwritingProseAuditResult => ({
      ok: true,
      degraded: false,
      routingMode: 'single_model_blind_isolated',
      writerFamily: 'test',
      reviewerFamily: 'test',
      verdict: {
        classification: 'execution_drift',
        fiveSignals: {
          goalAndObstacleHonor: 'pass',
          polarityTurnDelivered: 'pass',
          infoGapAndIronyIntact: 'pass',
          stagingAndBlockingGrounded: 'pass',
          voiceAndProseCalibrationMatch: 'drifted',
        },
        rationale: 'test',
        organicElevationHighlights: [],
        executionDriftBlockers: [],
        sceneCraftFindings: findings,
        recommendedAction: 'revise_draft',
      },
      l1Stylometrics: l1,
      intentFitness: { ...fitness, protectedFromFalsePenalty: false },
      lessonCandidates: [],
    });

    // Pure prose_scale error is yielded to info under relaxedAuditDimensions -> verdict stays 'pass'
    const proseOnlyMerged = mergeDualReviewResults(
      primary,
      makeAudit([
        {
          sceneId: 'sc-1',
          dimension: 'prose_scale',
          classification: 'execution_drift',
          severity: 'error',
          evidence: '「林昭冷笑一声」句式偏密',
          recommendation: '拉长句式',
        },
      ]),
      { relaxedAuditDimensions: ['prose_order'] },
    );
    expect(proseOnlyMerged.verdict).toBe('pass');
    expect(proseOnlyMerged.dimensions[0]?.findings[0]?.severity).toBe('info');
    expect(proseOnlyMerged.dimensions[0]?.findings[0]?.explanation).toContain('[酒馆文风礼让]');

    // Hard info_gap / OOC error MUST still block even when prose_order is relaxed!
    const hardErrorMerged = mergeDualReviewResults(
      primary,
      makeAudit([
        {
          sceneId: 'sc-1',
          dimension: 'info_gap',
          classification: 'execution_drift',
          severity: 'error',
          evidence: '「抬手翻开桌上的账册」主角此时尚未获知账册存在（吃书）',
          recommendation: '删除越界知情描写',
        },
      ]),
      { relaxedAuditDimensions: ['prose_order', 'camera.D6'] },
    );
    expect(hardErrorMerged.verdict).toBe('revise');
    expect(hardErrorMerged.dimensions[0]?.findings[0]?.severity).toBe('block');
  });

  it('strips extended community non-prose tags and safely unwraps <content> with empty-result fallback', () => {
    const raw = [
      '<thought>规划节拍</thought>',
      '<think_nya>猫神推理</think_nya>',
      '<report_nya>自检通过</report_nya>',
      '<wave_plan>分段大纲</wave_plan>',
      '<details><summary>折叠附注</summary>英文版</details>',
      '<content># 雨夜酒馆\n\n门轴吱呀一声，冷风卷着水汽灌进来。</content>',
      '<wave_options>选项1 / 选项2</wave_options>',
      '<small>字数统计</small>',
    ].join('\n');
    const parsed = parsePureProsePhase2Output(raw);
    expect(parsed.title).toBe('雨夜酒馆');
    expect(parsed.cleanProse).toBe('门轴吱呀一声，冷风卷着水汽灌进来。');
    expect(parsed.sideNotes.map((n) => n.tag)).toEqual(
      expect.arrayContaining([
        'thought',
        'think_nya',
        'report_nya',
        'wave_plan',
        'details',
        'wave_options',
        'small',
      ]),
    );

    // Guardrail: empty `<content></content>` falls back without erasing prose
    const emptyWrap = parsePureProsePhase2Output('<content>   </content>');
    expect(emptyWrap.cleanProse).toBe('<content>   </content>');
  });
});
