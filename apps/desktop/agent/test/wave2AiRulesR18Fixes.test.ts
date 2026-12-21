import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyStyleSuiteToWritingRulesConfig,
  createDefaultWritingRulesConfig,
} from '@closure/shared-contracts';
import { evaluatePreWriteReadinessValve } from '@closure/shared-contracts/agent-tools';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import {
  CLOSURE_BRIDGE_AGENT,
  CLOSURE_TEXT_AGENT,
  SHARED_PERSONA_BLOCK,
} from '../../../../packages/model-protocols/src/antigravityCli/agents';
import { nativeAgyAgent } from '../../../../packages/model-protocols/src/antigravityCli/nativeProtocol';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import {
  buildDraftWriterVars,
  createDraftWriterNode,
  parseDraftOutput,
} from '../src/nodes/chapter-nodes';
import { createRevisionOptimizerNode } from '../src/nodes/revision-optimizer-node';
import {
  compileDialogueAndInquiryRulesSummary,
  compilePlatformCompliantWelfare,
  compileWriterChapterRules,
} from '../src/writing-rules';
import {
  loadLintEngine,
  resolveActiveFictionRulePacks,
  resolveChapterLintScanContext,
} from '../src/lint/lintEngine';
import {
  sanitizePersonaQuirksFromPayload,
  sanitizePersonaQuirksFromText,
} from '../src/prompt/leaderPersona';
import { executeRemoteTool, setExecuteToolFn } from '../src/tool/remote';
import { summarizeRunSnapshot } from '../src/runtime/chainRunner';
import { buildPreWriteValveRemediationPlan } from '../src/tool/write-chapter';
import type { RunSnapshot } from '../src/contracts/run';
import { rmBestEffort } from './rmBestEffort';

describe('Wave 2 AI Writing Rules / Persona Sanitizer / Multi-Model / Pure-Yuri R18 Fixes', () => {
  let projectDir = '';

  beforeEach(() => {
    projectDir = mkdtempSync(path.join(os.tmpdir(), 'closure-wave2-ai-r18-'));
  });

  afterEach(() => {
    setExecuteToolFn(undefined);
    rmBestEffort(projectDir);
  });

  // ── BUG A1: Dialogue / Methodology / WorkbenchDraft Rules Compilation ──

  it('BUG A1: compiles structured rules summary from writing-rules.json + chapter-rule-overrides.json + style.md and returns empty string when unconfigured', () => {
    expect(compileDialogueAndInquiryRulesSummary(projectDir)).toBe('');

    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    const rules = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'dual_track_hybrid',
      publicPlatformCeiling: { sex: 'S2', violence: 'V2' },
    });
    rules.cameraDiscipline.pov.mode = 'first_person_limited';
    rules.cameraDiscipline.pov.cameraDistance = 'close_somatic';
    rules.cameraDiscipline.rhetoric.projectCustomLexicon = ['邪魅一笑', '霸道总裁'];
    writeFileSync(
      path.join(projectDir, 'settings/writing-rules.json'),
      JSON.stringify(rules, null, 2),
      'utf-8',
    );
    writeFileSync(
      path.join(projectDir, 'settings/chapter-rule-overrides.json'),
      JSON.stringify(
        {
          'ch-12-5': {
            distributionPolicy: {
              chapterKind: 'interlude_bonus',
              distributionMode: 'internal_unlocked',
              canonMemoryPolicy: 'facts_only_sanitized',
            },
            customChapterNotes: '双女主雨夜温室独处番外，严守沈栖月与苏晚凝纯百合张力',
          },
        },
        null,
        2,
      ),
      'utf-8',
    );
    writeFileSync(
      path.join(projectDir, 'settings/style.md'),
      '---\ntitle: 百合冷冽电影感\n---\n偏用短句与冷暖光影对比，写细少女指尖温差与呼吸留白。',
      'utf-8',
    );

    const summary = compileDialogueAndInquiryRulesSummary(projectDir);
    expect(summary).toContain('【项目文风与尺度创作规则（硬约束摘要）】');
    expect(summary).toContain('dual_track_hybrid');
    expect(summary).toContain('sanitizedBridgeFacts');
    expect(summary).toContain('第一人称限知（「我」）');
    expect(summary).toContain('close_somatic');
    expect(summary).toContain('邪魅一笑');
    expect(summary).toContain('ch-12-5');
    expect(summary).toContain('偏用短句与冷暖光影对比');
    expect(summary).not.toContain('\n\n---\n');
  });

  it('Wave 1A: compileDialogueAndInquiryRulesSummary includes styleConfirmed, chapterTitle/polishRevision slots, earsideAsmr/physicalKinematicsCheck/whiteBoxPreferencePrompt, and builtin schemas cover 10 patterns & guardrails', () => {
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    let rules = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'adult_native_r18',
    });
    rules = applyStyleSuiteToWritingRulesConfig(rules, 'suite-04-hardboiled-noir-suspense');
    rules.adultIntimacy.earsideAsmr = true;
    rules.adultIntimacy.whiteBoxPreferencePrompt = '重温差与呼吸微停顿，保持温柔交融节奏';
    writeFileSync(
      path.join(projectDir, 'settings/writing-rules.json'),
      JSON.stringify(rules, null, 2),
      'utf-8',
    );

    const summary = compileDialogueAndInquiryRulesSummary(projectDir);
    expect(summary).toContain('styleConfirmed=true');
    expect(summary).toContain('尚未绑定原文范段库');
    expect(summary).toContain('去拆书学文风');
    expect(summary).toContain('章节标题命名风格卡');
    expect(summary).toContain('润色精修刀法风格卡');
    expect(summary).toContain('耳畔ASMR=开启');
    expect(summary).toContain('物理运动学核查=开启');
    expect(summary).toContain('重温差与呼吸微停顿');

    registerBuiltinTools();
    const briefTool = registry.get('creative_brief_update')!;
    const briefShape = (briefTool.parameters as any).shape.updates.shape;
    for (const pat of [
      'webnovel-prerequisite-ladder',
      'webnovel-dual-interleave',
      'webnovel-mystery-foreshadow-web',
      'webnovel-ensemble-faction-weave',
    ]) {
      expect(briefShape.structure_pattern.description).toContain(pat);
    }

    const rulesTool = registry.get('configure_writing_style_and_rules')!;
    const rulesShape = (rulesTool.parameters as any).shape;
    expect(rulesShape.publicPlatformCeiling).toBeDefined();
    expect(rulesShape.applyBuiltInSuiteId).toBeDefined();
    expect(rulesShape.volumeTitleOverride.unwrap().shape.customRulePrompt).toBeDefined();
    expect(rulesShape.volumeTitleOverride.unwrap().shape.patternInstruction).toBeDefined();
    expect(rulesTool.description).toContain('never be self-approved');

    const genreTool = registry.get('genre_contract_update')!;
    expect((genreTool.parameters as any).shape.world_guardrails).toBeDefined();
  });

  it('writing style gate advertises decon_style_exemplars dual path in pre-write valve and ask_author plan', () => {
    const valve = evaluatePreWriteReadinessValve({
      targetChapterNumber: 1,
      hasExistingChapters: false,
      writingStyleEstablished: false,
      writingRulesInitialized: true,
    });
    const styleCheck = valve.failedChecks.find(
      (c) => c.checkId === 'foundation.writing_style_established',
    );
    expect(styleCheck?.authorQuestionHint).toContain('仅提取文风范段');
    expect(styleCheck?.authorQuestionHint).toContain('configure_writing_style_and_rules');

    const plan = buildPreWriteValveRemediationPlan(valve);
    const question = plan.askAuthorQuestions.find(
      (q) => q.checkId === 'foundation.writing_style_established',
    );
    expect(question).toBeDefined();
    const ids = question!.options.map((o) => o.id);
    expect(ids).toContain('recommend_style_suites');
    expect(ids).toContain('decon_style_exemplars');
    expect(ids).toContain('author_custom_style');
    const deconOpt = question!.options.find((o) => o.id === 'decon_style_exemplars')!;
    expect(deconOpt.label).toContain('拆书');
    expect(deconOpt.description).toContain('仅提取文风范段');
  });

  // ── BUG A2 & A3: brief-compiler-node + chapter-nodes + revision-optimizer-node ──

  it('BUG A2: brief-compiler-node injects POV, ending discipline, title policy, rating ceiling, and customChapterNotes when configured', async () => {
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    const rules = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'adult_native_r18',
    });
    rules.cameraDiscipline.pov.mode = 'third_person_single';
    rules.cameraDiscipline.pov.cameraDistance = 'close_somatic';
    rules.cameraDiscipline.pacing.endingDiscipline = 'cliffhanger_cut';
    rules.cameraDiscipline.rhetoric.projectCustomLexicon = ['扇形统计图'];
    writeFileSync(
      path.join(projectDir, 'settings/writing-rules.json'),
      JSON.stringify(rules, null, 2),
      'utf-8',
    );
    writeFileSync(
      path.join(projectDir, 'settings/chapter-rule-overrides.json'),
      JSON.stringify(
        {
          'ep-01': {
            customChapterNotes: '本章双女主在藏书阁首次交锋，全程使用女性代词她',
          },
        },
        null,
        2,
      ),
      'utf-8',
    );

    const node = createBriefCompilerNode();
    const run: RunSnapshot = {
      runId: 'run-a2',
      status: 'running',
      currentNodeId: 'brief-compiler-node',
      projectPath: projectDir,
      completedNodes: [],
      pendingNodes: [],
      artifacts: {
        chapter_brief_input: {
          episodeId: 'ep-01',
          brief: {
            goal: '顾清辞与林惊羽在藏书阁试探彼此底牌',
          },
        },
        scene_graph: { nodes: [], edges: [] },
        settings_context: '纯百合修真双女主设定',
      },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };

    const res = await node.run({ run, requirement: 'ep-01' });
    const brief = res.artifact as Record<string, unknown>;
    expect(String(brief.pov)).toContain('单章单锚点第三人称限知');
    expect(String(brief.pov)).toContain('close_somatic');
    expect(String(brief.ending)).toContain('悬念陡断收尾');
    expect(String(brief.tone)).toContain('原生 R18');
    expect(String(brief.tone)).toContain('gentle_mutual');
    expect(String(brief.tone)).toContain('本章双女主在藏书阁首次交锋');
    expect(String(brief.doNotWrite)).toContain('扇形统计图');
  });

  it('BUG A3 & D2: buildDraftWriterVars, createDraftWriterNode, and revision-optimizer-node preserve full compiled rules & adult tension craft guidance', async () => {
    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    const rules = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'adult_native_r18',
    });
    rules.cameraDiscipline.pov.mode = 'first_person_limited';
    rules.cameraDiscipline.rhetoric.projectCustomLexicon = ['禁忌油腻词'];
    writeFileSync(
      path.join(projectDir, 'settings/writing-rules.json'),
      JSON.stringify(rules, null, 2),
      'utf-8',
    );
    writeFileSync(
      path.join(projectDir, 'settings/chapter-rule-overrides.json'),
      JSON.stringify(
        {
          'ep-02': {
            customChapterNotes: '双女主女A女O信息素共鸣，严禁出现任何男性角色',
          },
        },
        null,
        2,
      ),
      'utf-8',
    );
    writeFileSync(
      path.join(projectDir, 'settings/style.md'),
      '细腻感官流，重光影呼吸与指尖温差。',
      'utf-8',
    );

    const run: RunSnapshot = {
      runId: 'run-a3',
      status: 'running',
      currentNodeId: 'draft-writer-agent',
      projectPath: projectDir,
      completedNodes: [],
      pendingNodes: [],
      artifacts: {
        chapter_brief_input: { episodeId: 'ep-02', brief: { goal: '密室信息素失控拉扯' } },
        chapter_brief: { goal: '密室信息素失控拉扯' },
        genre_tags: ['纯百合', 'ABO'],
        'draft.initial': {
          title: '微潮夜雨',
          text: '第一段：雨声敲打窗棂。\n\n第二段：她抬起眼看向宿敌，空气骤然紧绷。',
          wordCount: 30,
        },
        'review.latest': {
          verdict: 'revise',
          summary: '第二段动作细节可更具体',
          dimensions: [
            {
              name: 'narrative',
              score: 3,
              findings: [
                {
                  severity: 'warn',
                  quote: '她抬起眼看向宿敌，空气骤然紧绷。',
                  location: '第二段',
                  explanation: '补充指尖动作细节',
                },
              ],
            },
          ],
        },
      },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };

    // 1. Single-pass / auto_revise vars include compiled rules, style.md fallback, capsule notes, and adult craft guidance
    const vars = buildDraftWriterVars(run, { includeDynamicSupplement: true });
    expect(vars.styleContext).toContain('细腻感官流');
    expect(vars.styleContext).toContain('第一人称限知');
    expect(vars.styleContext).toContain('双女主女A女O信息素共鸣');
    expect(vars.styleContext).toContain('【成人向高张力叙事手艺精要');
    expect(vars.styleContext).toContain('严禁混入异性套路角色或错误代词「他」');

    // 2. Single-pass createDraftWriterNode also extracts candidateTitles (BUG A4)
    const fallbackWriter = createDraftWriterNode({
      generate: vi.fn(async () => ({
        content: JSON.stringify({
          title: '暗香浮动',
          text: '雨夜里她扣住对方微凉的腕骨。',
          wordCount: 14,
          candidateTitles: ['雾锁长廊', '指尖余温'],
        }),
        finishReason: 'stop',
      })),
    });
    const draftRes = await fallbackWriter.run({ run, requirement: 'ep-02' });
    expect((draftRes.artifact as Record<string, unknown>).candidateTitles).toEqual([
      '雾锁长廊',
      '指尖余温',
    ]);
    expect(run.artifacts['draft.candidate_titles']).toEqual(['雾锁长廊', '指尖余温']);

    const summary = summarizeRunSnapshot(run);
    expect(summary.candidateTitles).toEqual(['雾锁长廊', '指尖余温']);

    // 3. revision-optimizer-node receives full chapter compiled rules in userInstruction
    let capturedOptimizerPrompt = '';
    const optimizer = createRevisionOptimizerNode({
      generate: vi.fn(async (messages) => {
        capturedOptimizerPrompt = messages.map((m) => m.content).join('\n');
        return {
          content: JSON.stringify({
            change: { summary: '细化指尖触碰细节' },
            lockedItems: ['第一人称视角', '双女主设定'],
            rationale: { source: 'audit-finding', note: '按审读意见精修' },
            provenance: {
              rawUserInstruction: '修订',
              compilerNote: '保留胶囊规则',
            },
          }),
          finishReason: 'stop',
        };
      }),
    });
    await optimizer.run({ run, requirement: 'ep-02' });
    expect(capturedOptimizerPrompt).toContain('双女主女A女O信息素共鸣');
    expect(capturedOptimizerPrompt).toContain('第一人称限知');
    expect(capturedOptimizerPrompt).toContain('禁忌油腻词');
  });

  // ── BUG A5, A6, A7: Repetition Radar + Redline Precheck Switch + Method 5 Curtain-Fall ──

  it('BUG A5 & A6: wires scanCrossChapterRepetitionRadar when crossChapterRepetitionWindow > 0, respects autoAuditRedlinePrecheck === false, and enforces projectCustomLexicon & enabledSlopFamilies', async () => {
    expect(
      resolveActiveFictionRulePacks({
        bookDistributionProfile: 'public_serialized',
        distributionMode: 'public_platform',
        autoAuditRedlinePrecheck: false,
      }),
    ).not.toContain('platform-audit-redline');

    expect(
      resolveActiveFictionRulePacks({
        bookDistributionProfile: 'public_serialized',
        distributionMode: 'public_platform',
        autoAuditRedlinePrecheck: true,
      }),
    ).toContain('platform-audit-redline');

    mkdirSync(path.join(projectDir, 'settings'), { recursive: true });
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'chapters/ch-01.md'),
      '清冷月光洒在青石台阶上，清冷月光映着她的侧影，清冷月光穿过竹林。',
      'utf-8',
    );
    writeFileSync(
      path.join(projectDir, 'chapters/ch-02.md'),
      '清冷月光落在古琴弦上，清冷月光漫过窗棂，清冷月光凝在指尖。',
      'utf-8',
    );
    writeFileSync(
      path.join(projectDir, 'project.yaml'),
      [
        'novel:',
        '  chapters:',
        '    - id: ch-01',
        '      title: 第一章',
        '      sort_order: 0',
        '    - id: ch-02',
        '      title: 第二章',
        '      sort_order: 1',
        '    - id: ch-03',
        '      title: 第三章',
        '      sort_order: 2',
      ].join('\n'),
      'utf-8',
    );

    const rules = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
    });
    rules.platformCompliantWelfare.autoAuditRedlinePrecheck = false;
    rules.cameraDiscipline.rhetoric.enabledSlopFamilies = ['pie_chart_expression'];
    rules.cameraDiscipline.rhetoric.projectCustomLexicon = ['自定义雷区词'];
    rules.cameraDiscipline.rhetoric.crossChapterRepetitionWindow = 3;
    writeFileSync(
      path.join(projectDir, 'settings/writing-rules.json'),
      JSON.stringify(rules, null, 2),
      'utf-8',
    );

    const scanCtx = resolveChapterLintScanContext({
      projectPath: projectDir,
      chapterId: 'ch-03',
    });
    expect(scanCtx.autoAuditRedlinePrecheck).toBe(false);
    expect(scanCtx.projectCustomLexicon).toEqual(['自定义雷区词']);
    expect(scanCtx.crossChapterRepetitionWindow).toBe(3);
    expect(scanCtx.recentChapters).toHaveLength(2);

    const engine = await loadLintEngine();
    expect(engine).not.toBeNull();
    const report = engine!.scanText(
      '清冷月光再次笼罩庭院，清冷月光映出自定义雷区词，一丝不挂的雕塑立在远处，淡淡的雪松冷香飘过。',
      {
        chapterId: 'ch-03',
        ...scanCtx,
      },
    );

    // 1. autoAuditRedlinePrecheck=false disables platform-audit-redline ("一丝不挂" not flagged by audit-redline)
    expect(report.issues.some((i) => i.namespace === 'compliance.platform-audit-redline')).toBe(
      false,
    );
    // 2. industrial_cologne unchecked in enabledSlopFamilies -> f02 skipped
    expect(report.issues.some((i) => i.ruleId.includes('f02'))).toBe(false);
    // 3. projectCustomLexicon hits "自定义雷区词"
    expect(
      report.issues.some(
        (i) => i.ruleId === 'closure.custom.project-lexicon' && i.match === '自定义雷区词',
      ),
    ).toBe(true);
    // 4. Cross-chapter repetition radar hits sticky phrase across ch-01, ch-02, ch-03
    expect(report.issues.some((i) => i.ruleId === 'closure.radar.cross-chapter-sticky')).toBe(true);
  });

  it('BUG A7: curtainFallMorningAfter (Method 5) is honored under S1 publicPlatformCeiling without being swallowed', () => {
    const rules = createDefaultWritingRulesConfig({
      bookDistributionProfile: 'public_serialized',
      publicPlatformCeiling: { sex: 'S1', violence: 'V2' },
    });
    rules.platformCompliantWelfare.enabled = true;
    rules.platformCompliantWelfare.methods.curtainFallMorningAfter = true;

    const compiled = compilePlatformCompliantWelfare(rules.platformCompliantWelfare, {
      bookDistributionProfile: 'public_serialized',
      publicPlatformCeiling: { sex: 'S1', violence: 'V2' },
      distributionPolicy: {
        chapterKind: 'mainline',
        distributionMode: 'public_platform',
        canonMemoryPolicy: 'full_canon_merge',
      },
      sceneContextText: '雨夜独处对视，呼吸交错，气氛逐渐升温',
    });

    expect(compiled.heatUpTriggered).toBe(true);
    expect(compiled.dynamicPhase2Block).toContain('5. 蒙太奇跳切与事后余韵');
  });

  // ── BUG B1 & B2: Layer-2 Persona Sanitizer + Neutral Agy Agent Base ──

  it('BUG B1: strips persona quirks (本喵, sentence-final 喵~, leading/trailing meta greetings, 铲屎官) while preserving legitimate cat prose and dialogue quotes', async () => {
    const dirtyDraft = [
      '好的主人，本喵已经帮铲屎官整理好第一卷大纲草案啦喵~：',
      '# 第一卷：霜雪长阶喵~',
      '本喵觉得，沈栖月在雨夜推开祠堂木门喵。窗台上的黑猫喵了一声，小猫轻轻喵呜着蹭过她的裙角。',
      '苏晚凝轻声道：「主人，外头风雪大了。」（铲屎官快看这段张力超棒喵~）',
      '主人觉得这个方向满意吗？快奖励本喵草莓味小鱼干喵！',
    ].join('\n');

    const cleaned = sanitizePersonaQuirksFromText(dirtyDraft, {
      presetId: 'neko_liuli',
      authorTitle: '主人',
      quirkLevel: 'lively',
    });

    expect(cleaned.strippedCount).toBeGreaterThanOrEqual(4);
    expect(cleaned.text).not.toContain('本喵');
    expect(cleaned.text).not.toContain('铲屎官');
    expect(cleaned.text).not.toContain('草莓味小鱼干');
    expect(cleaned.text).toContain('# 第一卷：霜雪长阶');
    expect(cleaned.text).not.toContain('霜雪长阶喵');
    expect(cleaned.text).toContain('沈栖月在雨夜推开祠堂木门。');
    // Legitimate cat prose & story dialogue must remain 100% intact!
    expect(cleaned.text).toContain('窗台上的黑猫喵了一声，小猫轻轻喵呜着蹭过她的裙角。');
    expect(cleaned.text).toContain('「主人，外头风雪大了。」');

    // Verify executeRemoteTool automatically sanitizes outline_update / asset_cards_update / workbench_write_draft
    let forwardedParams: unknown;
    setExecuteToolFn(async (_toolId, params) => {
      forwardedParams = params;
      return { title: 'ok', output: 'ok' };
    });

    await executeRemoteTool(
      'outline_update',
      {
        id: 'phase-1',
        title: '第一卷：雾海孤舟喵~',
        summary: '本喵觉得两位女主在孤岛相遇喵！',
      },
      {
        projectPath: projectDir,
        sessionId: 'sess-1',
        abort: new AbortController().signal,
      },
    );

    expect(forwardedParams).toEqual({
      id: 'phase-1',
      title: '第一卷：雾海孤舟',
      summary: '两位女主在孤岛相遇！',
    });

    // SelectionAnchor quotes must NEVER be mutated
    const anchorPayload = {
      anchor: { quote: '本喵喵~', rangeHint: { from: 0, to: 4 } },
      note: '本喵帮你改好了喵~',
    };
    const sanitizedAnchor = sanitizePersonaQuirksFromPayload(anchorPayload);
    expect(sanitizedAnchor.value.anchor.quote).toBe('本喵喵~');
    expect(sanitizedAnchor.value.note).toBe('帮你改好了');
  });

  it('BUG B2: removes hardcoded Closure (可露希尔) cold-humor persona from Antigravity CLI agents and nativeProtocol', () => {
    for (const text of [
      SHARED_PERSONA_BLOCK,
      CLOSURE_TEXT_AGENT.body,
      CLOSURE_BRIDGE_AGENT.body,
      nativeAgyAgent(true, false),
      nativeAgyAgent(false, true),
    ]) {
      expect(text).not.toContain('可露希尔');
      expect(text).not.toContain('冷幽默');
      expect(text).toContain('文学创作');
    }
  });

  // ── BUG D3: Built-in R18 Playbooks Pure-Yuri Compatibility ──

  it('BUG D3: built-in R18 playbooks are gender-neutral, explicitly support pure Yuri (双女主纯百合 / 女A女O), and contain zero male-lead BG biases', () => {
    const playbookDir = path.resolve(__dirname, '../../client/shell/resources/craft-kb/playbook');
    const tabooMd = readFileSync(
      path.join(playbookDir, 'r18-high-tension-taboo-romance.md'),
      'utf-8',
    );
    const aboMd = readFileSync(
      path.join(playbookDir, 'r18-special-setting-abo-succubus.md'),
      'utf-8',
    );

    expect(tabooMd).toContain('rating_scope: adult_only');
    expect(aboMd).toContain('rating_scope: adult_only');
    expect(tabooMd).toContain('双女主纯百合');
    expect(aboMd).toContain('女A女O');

    for (const md of [tabooMd, aboMd]) {
      expect(md).not.toMatch(
        /男主|男受|女A男O|男强女弱|把男角色|他摘下眼镜|这头披着西装的狼|咬他肩膀/u,
      );
    }
  });
});
