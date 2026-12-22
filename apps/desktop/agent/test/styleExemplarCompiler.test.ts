import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDefaultWritingRulesConfig,
  type ProjectStyleExemplarLibrary,
  type StyleExemplarItem,
  type StyleExemplarSceneType,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { renderWriterStablePrefixWithAcpBudget } from '../src/nodes/acpChainBudget';
import { buildDraftWriterVars, resolveWriterChapterRulesFromRun } from '../src/nodes/chapter-nodes';
import {
  formatProseDiagnosticsForReview,
  PROSE_DIAGNOSTICS_REVIEW_SUMMARY_MAX_CHARS,
} from '../src/nodes/proseDiagnosticsReviewBridge';
import { createRevisionOptimizerNode } from '../src/nodes/revision-optimizer-node';
import {
  buildStandaloneReviewContext,
  formatDualReviewMarkdown,
} from '../src/nodes/standaloneChapterReview';
import { buildStyleProhibitionsOnly } from '../src/tool/style-card';
import {
  compileRevisionPolishRules,
  compileWriterChapterRules,
  DEFAULT_GOLDEN_THREE_CHAPTERS_WRITER_BASELINE,
} from '../src/writing-rules/projectRulesLoader';
import {
  applyStyleExemplarArtifactsToSession,
  compileStyleExemplarPromptBundle,
  composeWriterBaseStyleWithExemplars,
  isAbstractStyleMutedForRun,
  resolveWriterDynamicExemplarBlockForRun,
  STYLE_EXEMPLAR_ACP_TIER_ARTIFACT_KEY,
  STYLE_EXEMPLAR_DYNAMIC_BLOCK_ARTIFACT_KEY,
  STYLE_EXEMPLAR_DYNAMIC_HEADER,
  STYLE_EXEMPLAR_DYNAMIC_TRACK_ARTIFACT_KEY,
  STYLE_EXEMPLAR_LIBRARY_ARTIFACT_KEY,
  STYLE_EXEMPLAR_PINNED_HEADER,
  STYLE_EXEMPLAR_PROHIBITIONS_HEADER,
} from '../src/writing-rules/styleExemplarCompiler';
import { BUILT_IN_STYLE_SUITES, applyStyleSuiteToConfig } from '../src/writing-rules/styleSuites';

function makeExcerpt(seed: string, targetChars = 1350): string {
  const unit = `${seed}雨夜青石巷灯影微晃，铁门半掩，他收紧指节听着屋檐滴水声落进瓦盆。`;
  return unit.repeat(Math.ceil(targetChars / unit.length)).slice(0, targetChars);
}

function makeItem(
  id: string,
  sceneType: StyleExemplarSceneType,
  opts: Partial<StyleExemplarItem> = {},
): StyleExemplarItem {
  const excerptText = opts.excerptText ?? makeExcerpt(`${id}-${sceneType}`, opts.charCount ?? 1350);
  return {
    id,
    sceneType,
    secondarySceneTypes: opts.secondarySceneTypes ?? [],
    moodTags: opts.moodTags ?? [],
    title: opts.title ?? `范段-${id}`,
    ...(opts.craftNote ? { craftNote: opts.craftNote } : {}),
    excerptText,
    charCount: excerptText.length,
    score: opts.score ?? 80,
    pinned: opts.pinned ?? false,
    excluded: opts.excluded ?? false,
    origin: opts.origin ?? 'decon_auto',
    chapterLabel: opts.chapterLabel,
    ratingScope: opts.ratingScope ?? 'general',
  };
}

function makeLibrary(
  overrides: Partial<ProjectStyleExemplarLibrary> = {},
): ProjectStyleExemplarLibrary {
  return {
    schemaVersion: 1,
    enabled: true,
    muteAbstractStyleRules: true,
    densityTier: 'deep',
    ratingScope: 'general',
    exemplars: [
      makeItem('ex-p1', 'opening_hook', { pinned: true, score: 95, title: '雨夜初遇' }),
      makeItem('ex-p2', 'daily_dialogue', { pinned: true, score: 90, title: '茶馆试探' }),
      makeItem('ex-p3', 'atmosphere_desc', { pinned: true, score: 88, title: '旧城霜雾' }),
      makeItem('ex-p4', 'ending_hook', { pinned: true, score: 86, title: '暗门落锁' }),
      makeItem('ex-d1', 'conflict_climax', {
        score: 92,
        moodTags: ['冷峻', '紧绷'],
        title: '巷口反杀',
      }),
      makeItem('ex-d2', 'inner_turn', { score: 89, moodTags: ['克制', '动摇'], title: '旧誓裂痕' }),
      makeItem('ex-d3', 'ending_hook', { score: 85, moodTags: ['悬疑'], title: '血印密匙' }),
      makeItem('ex-d4', 'opening_hook', { score: 91, moodTags: ['肃杀'], title: '残灯入局' }),
      makeItem('ex-d5', 'daily_dialogue', { score: 84, moodTags: ['讽刺'], title: '酒肆交锋' }),
    ],
    sourceProperNouns: [
      { term: '萧炎', type: 'person', frequency: 12 },
      { term: '云岚宗', type: 'organization', frequency: 9 },
    ],
    updatedAt: '2026-12-20T00:00:00Z',
    ...overrides,
  };
}

function makeRun(projectPath: string, artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run-exemplar-test',
    status: 'running',
    currentNodeId: 'draft-writer-agent',
    projectPath,
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

describe('styleExemplarCompiler — pinned prefix, dynamic matching, dual-track & abstract muting', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('produces byte-identical pinned prefix across chapters, zero overlap with dynamic slots, and neutral headers', () => {
    const lib = makeLibrary();
    const ch1 = compileStyleExemplarPromptBundle({
      library: lib,
      allowAdult: false,
      chapterOrdinal: 0,
      chapterBrief: { goal: '开篇切入冲突高潮，冷峻紧绷的反杀与悬念收尾', hook: '血印显现' },
    });
    const ch5 = compileStyleExemplarPromptBundle({
      library: lib,
      allowAdult: false,
      chapterOrdinal: 4,
      chapterBrief: { goal: '内心动摇抉择与克制心理转折，酒肆试探对话' },
    });

    expect(ch1.active).toBe(true);
    expect(ch1.abstractStyleMuted).toBe(true);
    expect(ch1.pinnedItems).toHaveLength(4);
    expect(ch1.pinnedBlock).toBe(ch5.pinnedBlock);
    expect(ch1.pinnedBlock.startsWith(STYLE_EXEMPLAR_PINNED_HEADER)).toBe(true);
    expect(ch1.dynamicBlock.startsWith(STYLE_EXEMPLAR_DYNAMIC_HEADER)).toBe(true);
    expect(ch1.pinnedBlock).not.toMatch(/抄袭|侵权|严惩|禁止照搬/);
    expect(ch1.dynamicBlock).not.toMatch(/抄袭|侵权|严惩|禁止照搬/);

    const pinnedIds = new Set(ch1.pinnedItems.map((i) => i.id));
    expect(ch1.dynamicItems.length).toBeGreaterThanOrEqual(2);
    expect(ch1.dynamicItems.every((i) => !pinnedIds.has(i.id))).toBe(true);
    // Chapter 1 climax brief should prioritize conflict_climax or opening_hook
    expect(ch1.dynamicItems.some((i) => i.sceneType === 'conflict_climax')).toBe(true);
    // Chapter 5 inner_turn brief should prioritize inner_turn
    expect(ch5.dynamicItems[0]?.sceneType).toBe('inner_turn');
    expect(ch1.deliverySummary?.pinnedCount).toBe(4);
    expect(ch1.deliverySummary?.dynamicCount).toBe(ch1.dynamicItems.length);
  });

  it('enforces Fail-Closed EffectiveRatingTrack filtering on library, items, and restricted blocks', () => {
    const adultLib = makeLibrary({ ratingScope: 'adult_only' });
    const blocked = compileStyleExemplarPromptBundle({ library: adultLib, allowAdult: false });
    expect(blocked.active).toBe(false);
    expect(blocked.hiddenByTrack).toBe(true);
    expect(blocked.pinnedBlock).toBe('');

    const allowed = compileStyleExemplarPromptBundle({ library: adultLib, allowAdult: true });
    expect(allowed.active).toBe(true);

    const mixedLib = makeLibrary({
      exemplars: [
        makeItem('pub-1', 'opening_hook', {
          pinned: true,
          excerptText: `<!-- adult_only_start -->私密越界描写<!-- adult_only_end -->${makeExcerpt('公开段', 300)}`,
        }),
        makeItem('r18-1', 'conflict_climax', {
          pinned: true,
          ratingScope: 'adult_only',
          title: '成人高潮段',
        }),
      ],
    });
    const publicBundle = compileStyleExemplarPromptBundle({ library: mixedLib, allowAdult: false });
    expect(publicBundle.active).toBe(true);
    expect(publicBundle.pinnedItems.map((i) => i.id)).toEqual(['pub-1']);
    expect(publicBundle.pinnedBlock).not.toContain('私密越界描写');
    expect(publicBundle.pinnedBlock).not.toContain('成人高潮段');
  });

  it('mutes abstract style prose while strictly preserving cameraDiscipline, chapterTitle, rating track, custom notes & style.md §⑫', () => {
    const suiteId = BUILT_IN_STYLE_SUITES[0]!.suiteId;
    const baseCfg = createDefaultWritingRulesConfig();
    const fiveStageStyle = applyStyleSuiteToConfig(suiteId)!;
    const cfg = {
      ...baseCfg,
      fiveStageStyle,
      cameraDiscipline: {
        ...baseCfg.cameraDiscipline,
        rhetoric: {
          ...baseCfg.cameraDiscipline.rhetoric,
          projectCustomLexicon: ['禁忌套话甲', '禁忌套话乙'],
        },
      },
    };
    const normalRules = compileWriterChapterRules(cfg, {
      chapterOrdinal: 0,
      chapterOverrides: { customChapterNotes: '本章必须留出密室暗门线索' },
    });
    const mutedRules = compileWriterChapterRules(cfg, {
      chapterOrdinal: 0,
      muteAbstractStyleProse: true,
      chapterOverrides: { customChapterNotes: '本章必须留出密室暗门线索' },
    });

    expect(normalRules.stablePrefixRulesBlock.length).toBeGreaterThan(
      mutedRules.stablePrefixRulesBlock.length,
    );
    expect(mutedRules.stablePrefixRulesBlock).not.toContain(
      DEFAULT_GOLDEN_THREE_CHAPTERS_WRITER_BASELINE,
    );
    // Hard constraints MUST survive muting
    expect(mutedRules.stablePrefixRulesBlock).toContain('禁忌套话甲');
    expect(mutedRules.stablePrefixRulesBlock).toContain('本章必须留出密室暗门线索');
    expect(mutedRules.cameraResult.stableRulesBlock.length).toBeGreaterThan(0);

    const polishNormal = compileRevisionPolishRules(cfg);
    const polishMuted = compileRevisionPolishRules(cfg, { muteAbstractStyleProse: true });
    expect(polishNormal.length).toBeGreaterThan(polishMuted.length);
    expect(polishMuted).toContain('禁忌套话甲');

    // style.md §⑫ prohibitions preserved, ①~⑪ and old ⑬ excerpt NOT double-injected
    const styleMd = [
      '## ① 声音画像',
      '抽象长篇说教段落。',
      '## ⑫ 禁则',
      '严禁使用网络烂梗与现代缩写。',
      '## ⑬ 节选',
      '```text',
      '旧的十三节选正文不应重复注入。',
      '```',
    ].join('\n');
    expect(buildStyleProhibitionsOnly(styleMd)).toContain('严禁使用网络烂梗');
    const bundle = compileStyleExemplarPromptBundle({ library: makeLibrary(), allowAdult: false });
    const baseStyle = composeWriterBaseStyleWithExemplars({ bundle, rawStyleMdBody: styleMd });
    expect(baseStyle).toContain(STYLE_EXEMPLAR_PINNED_HEADER);
    expect(baseStyle).toContain('严禁使用网络烂梗');
    expect(baseStyle).not.toContain('抽象长篇说教段落');
    expect(baseStyle).not.toContain('旧的十三节选正文不应重复注入');
  });

  it('wires exemplar library seamlessly into chapter-nodes and gracefully downgrades deep -> standard -> compact under ACP budget', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-exemplar-acp-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'settings'), { recursive: true });
    const lib = makeLibrary();
    writeFileSync(path.join(dir, 'settings', 'style-exemplars.json'), JSON.stringify(lib), 'utf8');
    const suiteId = BUILT_IN_STYLE_SUITES[0]!.suiteId;
    const cfg = {
      ...createDefaultWritingRulesConfig(),
      fiveStageStyle: applyStyleSuiteToConfig(suiteId)!,
    };
    writeFileSync(path.join(dir, 'settings', 'writing-rules.json'), JSON.stringify(cfg), 'utf8');

    const prevTail = '上一章最后一句关键衔接：青铜锁舌弹开的瞬间，门后传来铁链拖地的声音。';
    const run = makeRun(dir, {
      chapter_brief_input: { episodeId: 'ep-01' },
      episode_outlines: [{ id: 'ep-01', index: 0, title: '第一章', core_event: '暗巷反杀' }],
      previous_chapter_tail: prevTail,
      acp_byte_budget: { enabled: true, moveToRetrievalBytes: 12000, hardBytes: 12000 },
      [STYLE_EXEMPLAR_LIBRARY_ARTIFACT_KEY]: lib,
    });

    const compiledRules = resolveWriterChapterRulesFromRun(run);
    expect(compiledRules).not.toBeNull();
    const vars = buildDraftWriterVars(run, {
      skipCompiledRules: true,
      authoritativeCompiledRules: compiledRules,
    });
    expect(vars.styleContext).toContain(STYLE_EXEMPLAR_PINNED_HEADER);

    const rendered = renderWriterStablePrefixWithAcpBudget({
      userTemplate: 'STYLE:\n{{styleContext}}\n\nTASK:\n{{chapterTask}}',
      vars: { styleContext: vars.styleContext, chapterTask: `任务摘要\n${prevTail}` },
      run,
      styleParts: {
        baseStyle: vars.styleContext,
        stablePrefixRulesBlock: compiledRules?.stablePrefixRulesBlock ?? '',
        conditionalFeedbackBlock: '',
        antiAiBlock: '',
        learnedStyleBlock: '',
        volumeRetroHandoff: '',
      },
      acpByteBudget: true,
      maxPrefixBytes: 10_000,
    });

    expect(rendered).toContain(prevTail);
    expect(rendered).toContain(STYLE_EXEMPLAR_PINNED_HEADER);
    expect(['standard', 'compact']).toContain(run.artifacts[STYLE_EXEMPLAR_ACP_TIER_ARTIFACT_KEY]);
  });

  it('compresses lint_prose_diagnostics to <=1800 chars and attaches proseDiagnosticsSummary to standaloneChapterReview', () => {
    const diag = {
      chapterId: 'ch-1',
      previousChapterLoaded: true,
      previousChapterSourceId: 'ch-0',
      chineseAntiAiElevenCriteria: {
        checked: true,
        skipped: false,
        matchedCriteriaCount: 2,
        clauseRhythm: {
          clauseCount: 20,
          meanLength: 12,
          stdDev: 1,
          cv: 0.08,
          uniformRhythmFlagged: true,
        },
        findings: [
          {
            criterionId: 'abstract_emotion_telling',
            criterionIndex: 2,
            title: '情绪直译与抽象总括',
            paragraphId: 'P2',
            evidenceSentence: '一股难以言喻的复杂情绪涌上心头。',
            rewriteSuggestion: '改用具象动作呈现',
          },
        ],
      },
      fiveChapterDrift: {
        windowSize: 5,
        chaptersEvaluated: ['ch-1'],
        hasStyleCardBaseline: true,
        driftScore: 42,
        status: 'significant_drift',
        baseline: null,
        windowAverages: {
          clauseMeanLength: 14,
          paragraphMeanLength: 90,
          dialogueLineRatio: 0.2,
          singleSentenceRatio: 0.1,
          burstinessCv: 0.2,
          mtld: 40,
          purpleProseRiskScore: 10,
        },
        deltas: null,
        warnings: ['近五章句长明显拉长'],
      },
      dialogueVoiceConvergence: {
        checked: true,
        totalDialogueTurns: 10,
        attributedTurns: 10,
        speakerCount: 2,
        speakers: [],
        convergentPairs: [
          {
            speakerA: '沈砚',
            speakerB: '陆衡',
            lengthSimilarity: 0.9,
            punctuationSimilarity: 0.85,
            lexicalJaccard: 0.7,
            convergenceScore: 0.84,
          },
        ],
        maxConvergenceScore: 0.84,
        voiceConvergenceHint: '沈砚与陆衡对白声线高度趋同',
      },
      deconOriginGuard: {
        hasWarnings: true,
        nonBlocking: true,
        properNounLeaks: [{ term: '萧炎', count: 2, sampleOffsets: [10], paragraphIds: ['P1'] }],
        verbatimCopies: [
          {
            sourceLabel: 'exemplar:ex-p1',
            matchedNormalized: '雨夜青石巷灯影微晃铁门半掩他收紧指节听着屋檐',
            matchedExcerpt: '雨夜青石巷灯影微晃，铁门半掩，他收紧指节听着屋檐',
            charCount: 22,
            paragraphId: 'P3',
            draftOffset: 50,
          },
        ],
        fiveGramOverlaps: [],
        advisoryMessages: [],
      },
    };
    const summary = formatProseDiagnosticsForReview(diag);
    expect(summary.length).toBeGreaterThan(0);
    expect(summary.length).toBeLessThanOrEqual(PROSE_DIAGNOSTICS_REVIEW_SUMMARY_MAX_CHARS);
    expect(summary).toContain('closure-decon.proper-noun-leak');
    expect(summary).toContain('closure-decon.verbatim-copy');
    expect(summary).toContain('情绪直译与抽象总括');
    expect(summary).toContain('显著漂移');
    expect(summary).toContain('沈砚↔陆衡');

    const ctx = buildStandaloneReviewContext({
      projectPath: '',
      chapterId: 'ch-1',
      draftText: '测试正文内容',
      artifacts: { lint_prose_diagnostics: diag },
    });
    expect(ctx.proseDiagnosticsSummary).toBe(summary);
    expect(ctx.explicitVars.proseDiagnosticsSummary).toBe(summary);
    const md = formatDualReviewMarkdown(
      { verdict: 'revise', summary: '需要微调', dimensions: [], reasons: [] },
      null,
      undefined,
      'surgical',
      ctx.proseDiagnosticsSummary,
    );
    expect(md).toContain('0-LLM 文体与防串戏诊断');
    expect(md).toContain('萧炎');
  });

  it('P1-1: never leaks precompiled adult dynamic exemplars when chapter-level allowAdult=false (Fail-Closed)', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-exemplar-p1-1-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'settings'), { recursive: true });
    const mixedLib = makeLibrary({
      ratingScope: 'general',
      exemplars: [
        makeItem('pub-pin-1', 'opening_hook', { pinned: true, title: '公开锚点1', score: 95 }),
        makeItem('pub-pin-2', 'atmosphere_desc', { pinned: true, title: '公开锚点2', score: 94 }),
        makeItem('pub-pin-3', 'inner_turn', { pinned: true, title: '公开锚点3', score: 93 }),
        makeItem('pub-pin-4', 'ending_hook', { pinned: true, title: '公开锚点4', score: 92 }),
        makeItem('pub-dyn', 'daily_dialogue', {
          title: '公开对话',
          score: 80,
          excerptText: makeExcerpt('公开日常对白正文', 900),
        }),
        makeItem('adult-dyn', 'conflict_climax', {
          title: '成人高潮范段',
          ratingScope: 'adult_only',
          score: 99,
          excerptText: '绝密成人高潮原文绝不应出现在全龄章里。'.repeat(25),
        }),
      ],
    });
    writeFileSync(
      path.join(dir, 'settings', 'style-exemplars.json'),
      JSON.stringify(mixedLib),
      'utf8',
    );
    const initialArtifacts: Record<string, unknown> = {
      chapter_brief_input: { episodeId: 'ep-01' },
      episode_outlines: [{ id: 'ep-01', index: 0, title: '第一章', core_event: '高潮决战爆发' }],
    };
    // Simulate a poisoned/book-level adult cache in artifacts (as if R18 book precompiled before chapter-level all_ages override)
    applyStyleExemplarArtifactsToSession({
      projectPath: dir,
      allowAdult: true,
      initialArtifacts,
      episodeOutline: { index: 0 },
      chapterBrief: { goal: '高潮决战爆发' },
    });
    expect(String(initialArtifacts[STYLE_EXEMPLAR_DYNAMIC_BLOCK_ARTIFACT_KEY])).toContain(
      '绝密成人高潮原文',
    );
    expect(initialArtifacts[STYLE_EXEMPLAR_DYNAMIC_TRACK_ARTIFACT_KEY]).toBe(true);

    // Now resolve for an all-ages chapter override (allowAdult = false) -> MUST NOT reuse adult cache!
    const safeDynamic = resolveWriterDynamicExemplarBlockForRun(
      { projectPath: dir, artifacts: initialArtifacts },
      false,
      { goal: '高潮决战爆发' },
    );
    expect(safeDynamic).not.toContain('绝密成人高潮原文');
    expect(safeDynamic).not.toContain('成人高潮范段');
    expect(safeDynamic).toContain('公开日常对白正文');
  });

  it('P1-2: preserves style.md §⑫ prohibitions even when §§①-⑪ exceed 2,500 chars (chapter-nodes & ACP budget)', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-exemplar-p1-2-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'settings'), { recursive: true });
    const lib = makeLibrary();
    writeFileSync(path.join(dir, 'settings', 'style-exemplars.json'), JSON.stringify(lib), 'utf8');
    const longAbstractStyleMd = [
      '## ① 声音画像',
      '长篇抽象风格说明段落。'.repeat(260), // > 2,800 chars before §⑫
      '## ⑫ 禁则',
      '绝不可出现现代网络缩写与打脸套话（长卡禁则锚点XYZ）。',
      '## ⑬ 节选',
      '```text',
      '旧的十三节选正文绝不可重复注入。',
      '```',
    ].join('\n');
    expect(longAbstractStyleMd.indexOf('## ⑫ 禁则')).toBeGreaterThan(2500);
    writeFileSync(path.join(dir, 'settings', 'style.md'), longAbstractStyleMd, 'utf8');

    const run = makeRun(dir, {
      chapter_brief_input: { episodeId: 'ep-01' },
      episode_outlines: [{ id: 'ep-01', index: 0, title: '第一章', core_event: '暗巷反杀' }],
      previous_chapter_tail: '前章尾段衔接句。',
      acp_byte_budget: { enabled: true, moveToRetrievalBytes: 10000, hardBytes: 10000 },
      [STYLE_EXEMPLAR_LIBRARY_ARTIFACT_KEY]: lib,
    });
    const vars = buildDraftWriterVars(run, { skipCompiledRules: true });
    expect(vars.styleContext).toContain('长卡禁则锚点XYZ');
    expect(vars.styleContext).not.toContain('长篇抽象风格说明段落');
    expect(vars.styleContext).not.toContain('旧的十三节选正文绝不可重复注入');

    const renderedAcp = renderWriterStablePrefixWithAcpBudget({
      userTemplate: 'STYLE:\n{{styleContext}}\n\nTASK:\n{{chapterTask}}',
      vars: { styleContext: vars.styleContext, chapterTask: '前章尾段衔接句。' },
      run,
      styleParts: {
        baseStyle: vars.styleContext,
        stablePrefixRulesBlock: '',
        conditionalFeedbackBlock: '',
        antiAiBlock: '',
        learnedStyleBlock: '',
        volumeRetroHandoff: '',
      },
      acpByteBudget: true,
      maxPrefixBytes: 9_500,
    });
    expect(renderedAcp).toContain('长卡禁则锚点XYZ');
  });

  it('P1-3: wires exemplar abstract-style muting into revision-optimizer-node polishRevision rules', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-exemplar-p1-3-'));
    tempDirs.push(dir);
    mkdirSync(path.join(dir, 'settings'), { recursive: true });
    const suiteId = BUILT_IN_STYLE_SUITES[0]!.suiteId;
    const fiveStage = applyStyleSuiteToConfig(suiteId)!;
    fiveStage.polishRevision.actionDirectives = ['独特润色抽象说教标记_POLISH_ABSTRACT_999'];
    const cfg = {
      ...createDefaultWritingRulesConfig(),
      fiveStageStyle: fiveStage,
      cameraDiscipline: {
        ...createDefaultWritingRulesConfig().cameraDiscipline,
        rhetoric: {
          ...createDefaultWritingRulesConfig().cameraDiscipline.rhetoric,
          projectCustomLexicon: ['改稿必保禁忌词_KEEP_888'],
        },
      },
    };
    writeFileSync(path.join(dir, 'settings', 'writing-rules.json'), JSON.stringify(cfg), 'utf8');
    const lib = makeLibrary({ enabled: true, muteAbstractStyleRules: true });
    writeFileSync(path.join(dir, 'settings', 'style-exemplars.json'), JSON.stringify(lib), 'utf8');

    const baseRun = makeRun(dir, {
      'draft.initial': { title: '第一章', text: '他推开木门，风雪灌进屋里。' },
      'review.latest': {
        verdict: 'revise',
        reasons: [{ severity: 'high', description: '局部节奏微调' }],
      },
      'route.decision': { decision: 'auto_revise', reason: 'fix' },
      chapter_brief_input: { episodeId: 'ep-01' },
    });
    expect(isAbstractStyleMutedForRun(baseRun, false)).toBe(true);

    let capturedMutedPrompt = '';
    const node = createRevisionOptimizerNode({
      generate: async (messages, system) => {
        capturedMutedPrompt = `${system}\n${messages.map((m) => m.content).join('\n')}`;
        return {
          content: JSON.stringify({
            intentSummary: 'ok',
            targetSpan: '全文',
            instructions: ['微调'],
          }),
          finishReason: 'stop',
        };
      },
    });
    await node.run({
      run: baseRun,
      abort: new AbortController().signal,
      emit: () => {},
    });
    expect(capturedMutedPrompt.length).toBeGreaterThan(0);
    expect(capturedMutedPrompt).not.toContain('独特润色抽象说教标记_POLISH_ABSTRACT_999');
    expect(capturedMutedPrompt).toContain('改稿必保禁忌词_KEEP_888');

    // Contrast: when exemplar library is disabled, polishRevision abstract directives ARE injected
    const unmutedLib = makeLibrary({ enabled: false, muteAbstractStyleRules: true });
    writeFileSync(
      path.join(dir, 'settings', 'style-exemplars.json'),
      JSON.stringify(unmutedLib),
      'utf8',
    );
    let capturedUnmutedPrompt = '';
    const node2 = createRevisionOptimizerNode({
      generate: async (messages, system) => {
        capturedUnmutedPrompt = `${system}\n${messages.map((m) => m.content).join('\n')}`;
        return {
          content: JSON.stringify({
            intentSummary: 'ok',
            targetSpan: '全文',
            instructions: ['微调'],
          }),
          finishReason: 'stop',
        };
      },
    });
    await node2.run({
      run: baseRun,
      abort: new AbortController().signal,
      emit: () => {},
    });
    expect(capturedUnmutedPrompt).toContain('独特润色抽象说教标记_POLISH_ABSTRACT_999');
    expect(capturedUnmutedPrompt).toContain('改稿必保禁忌词_KEEP_888');
  });

  it('v2: renders craftNote focus line, merges deduplicated prohibitions while muting §§①-⑪, and strips adult blocks from craftNote & prohibitions', () => {
    const lib = makeLibrary({
      prohibitions: [
        '严禁连续使用三句以上的长排比',
        '严禁使用网络烂梗与现代缩写',
        '<!-- adult_only_start -->成人专属禁则泄露<!-- adult_only_end -->',
      ],
      exemplars: [
        makeItem('ex-p1', 'opening_hook', {
          pinned: true,
          score: 95,
          title: '吐槽开局',
          craftNote:
            '短句吐槽衔接冷幽默转场<!-- adult_only_start -->私密笔法泄露<!-- adult_only_end -->',
          moodTags: ['吐槽', '冷幽默'],
        }),
        makeItem('ex-p2', 'atmosphere_desc', { pinned: true, score: 92, title: '旧街氛围' }),
        makeItem('ex-p3', 'inner_turn', { pinned: true, score: 90, title: '心理停顿' }),
        makeItem('ex-p4', 'ending_hook', { pinned: true, score: 89, title: '章尾留钩' }),
        makeItem('ex-d1', 'daily_dialogue', {
          score: 86,
          title: '日常斗嘴',
          moodTags: ['日常感', '轻松'],
          craftNote: '冷幽默反问',
        }),
        makeItem('ex-d2', 'conflict_climax', {
          score: 88,
          title: '冷峻反杀',
          moodTags: ['肃杀'],
        }),
      ],
    });
    const bundle = compileStyleExemplarPromptBundle({
      library: lib,
      allowAdult: false,
      chapterOrdinal: 2,
      chapterBrief: { goal: '轻松日常感吐槽互动，冷幽默斗嘴' },
    });
    expect(bundle.pinnedBlock).toContain('> 模仿焦点：短句吐槽衔接冷幽默转场');
    expect(bundle.pinnedBlock).not.toContain('私密笔法泄露');
    expect(bundle.dynamicItems[0]?.id).toBe('ex-d1');

    const styleMd = [
      '## ① 声音画像',
      '抽象长篇说教段落_SHOULD_MUTE。',
      '## ⑫ 禁则',
      '- 严禁使用网络烂梗与现代缩写',
      '- 禁用无意义感叹号连发',
    ].join('\n');
    const baseStyle = composeWriterBaseStyleWithExemplars({ bundle, rawStyleMdBody: styleMd });
    expect(baseStyle).toContain(STYLE_EXEMPLAR_PROHIBITIONS_HEADER);
    expect(baseStyle).toContain('- 严禁连续使用三句以上的长排比');
    expect(baseStyle).toContain('- 禁用无意义感叹号连发');
    expect(baseStyle.match(/严禁使用网络烂梗与现代缩写/g)).toHaveLength(1);
    expect(baseStyle).not.toContain('成人专属禁则泄露');
    expect(baseStyle).not.toContain('抽象长篇说教段落_SHOULD_MUTE');
  });
});
