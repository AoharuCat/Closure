import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildSelectionAnchor,
  createDefaultWritingRulesConfig,
  type ConditionalFeedbackRule,
  type EphemeralRevisionNote,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import type { GenerateFn } from '../src/nodes/llm-node';
import {
  clearConsumedEphemeralRevisionNoteSync,
  compileConditionalFeedbackBlock,
  compileConditionalFeedbackFromRun,
  compileDialogueAndInquiryRulesSummary,
  loadProjectWritingRulesSync,
} from '../src/writing-rules/projectRulesLoader';
import { compileSovereignAntiAiWorkshopBlock } from '../src/runtime/storyContextCompiler';
import {
  CHINESE_ANTI_AI_CRITERIA_IDS,
  detectChineseAntiAiElevenCriteria,
} from '../src/lint/chineseAntiAiElevenCriteria';
import { buildWriterStablePrefixContent } from '../src/nodes/writer-node';
import { buildAntiCollapseAuditContext } from '../src/nodes/multi-review-node';
import { runScreenwritingProseAuditor } from '../src/nodes/screenwritingProseAuditor';
import { createRevisionOptimizerNode } from '../src/nodes/revision-optimizer-node';
import { createRevisionGuardNode } from '../src/nodes/chapter-nodes';
import {
  createLintNode,
  LINT_PROSE_DIAGNOSTICS_KEY,
  type LintProseDiagnosticsArtifact,
} from '../src/nodes/lint-node';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';

const tempDirs: string[] = [];

function makeTempProject(rules: Partial<WritingRulesConfig>): string {
  const dir = mkdtempSync(join(tmpdir(), 'closure-p19-rules-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'settings'), { recursive: true });
  const fullConfig: WritingRulesConfig = {
    ...createDefaultWritingRulesConfig(),
    ...rules,
  };
  writeFileSync(
    join(dir, 'settings', 'writing-rules.json'),
    `${JSON.stringify(fullConfig, null, 2)}\n`,
    'utf-8',
  );
  return dir;
}

function makeRun(projectPath: string, artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_p19_test',
    status: 'running',
    currentNodeId: null,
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

const SAMPLE_RULES: ConditionalFeedbackRule[] = [
  {
    id: 'rule-always-write',
    title: '开场动作落点',
    instruction: '每章开头先落一件可触可感的物件或动作，不堆背景说明。',
    enabled: true,
    applyTo: ['write', 'review'],
    condition: { always: true },
    ratingScope: 'general',
    priority: 10,
  },
  {
    id: 'rule-char-lin',
    title: '林砚声口克制',
    instruction: '林砚出场时对白不超过两句连说，忌抒情长独白。',
    enabled: true,
    applyTo: ['write', 'review', 'revise'],
    condition: { characterIds: ['char-lin'], sceneTags: ['雨夜'], chapterKinds: ['normal'] },
    ratingScope: 'general',
    priority: 20,
  },
  {
    id: 'rule-adult-only',
    title: '成人轨呼吸细节',
    instruction: '仅在成人轨解限章节保留近景体温与呼吸张力细节。',
    enabled: true,
    applyTo: ['write', 'review', 'revise'],
    condition: { always: true },
    ratingScope: 'adult_only',
    priority: 50,
  },
];

const SAMPLE_EPHEMERAL_NOTE: EphemeralRevisionNote = {
  text: '本轮修改把茶馆对峙压缩三成，补出主角袖口滴水的细节。',
  createdAtIso: '2026-12-05T10:00:00.000Z',
  targetChapterId: 'ch-03',
};

describe('P1-9 conditional feedback compiler & dual-track isolation', () => {
  it('matches always/character/tag/chapterKind rules and fail-closes adult_only on public track', () => {
    const publicRes = compileConditionalFeedbackBlock(SAMPLE_RULES, SAMPLE_EPHEMERAL_NOTE, {
      applyTo: 'revise',
      allowAdult: false,
      chapterId: 'ch-03',
      characterIds: ['char-lin'],
      sceneTags: ['雨夜'],
      chapterKind: 'normal',
    });
    expect(publicRes.matchedRules.map((r) => r.id)).toEqual(['rule-char-lin']);
    expect(publicRes.ephemeralApplied).toBe(true);
    expect(publicRes.promptBlock).toContain('林砚声口克制');
    expect(publicRes.promptBlock).toContain('茶馆对峙压缩三成');
    expect(publicRes.promptBlock).not.toContain('成人轨呼吸细节');

    const adultRes = compileConditionalFeedbackBlock(SAMPLE_RULES, SAMPLE_EPHEMERAL_NOTE, {
      applyTo: 'revise',
      allowAdult: true,
      chapterId: 'ch-03',
      characterIds: ['char-lin'],
      sceneTags: ['雨夜'],
      chapterKind: 'normal',
    });
    expect(adultRes.matchedRules.map((r) => r.id)).toEqual(['rule-adult-only', 'rule-char-lin']);
    expect(adultRes.promptBlock).toContain('成人轨呼吸细节');
  });

  it('loads and preserves conditionalFeedbackRules + ephemeralRevisionNote via projectRulesLoader', () => {
    const dir = makeTempProject({
      bookDistributionProfile: 'public_serialized',
      conditionalFeedbackRules: SAMPLE_RULES,
      ephemeralRevisionNote: SAMPLE_EPHEMERAL_NOTE,
    });
    const loaded = loadProjectWritingRulesSync(dir);
    expect(loaded?.conditionalFeedbackRules).toHaveLength(3);
    expect(loaded?.ephemeralRevisionNote?.text).toBe(SAMPLE_EPHEMERAL_NOTE.text);

    const summary = compileDialogueAndInquiryRulesSummary(dir);
    expect(summary).toContain('条件化修改意见：已启用 2 条');
    expect(summary).toContain('1 条待消费一次性临时意见');
  });

  it('never writes or clears disk inside 00000 showcase sandbox', () => {
    const sandboxDir = join(tmpdir(), 'showcase-sandbox', 'magical-girl-rice-shower-p19-check');
    tempDirs.push(sandboxDir);
    mkdirSync(join(sandboxDir, 'settings'), { recursive: true });
    const config: WritingRulesConfig = {
      ...createDefaultWritingRulesConfig(),
      ephemeralRevisionNote: SAMPLE_EPHEMERAL_NOTE,
    };
    const filePath = join(sandboxDir, 'settings', 'writing-rules.json');
    writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, 'utf-8');

    const cleared = clearConsumedEphemeralRevisionNoteSync({
      projectPath: sandboxDir,
      chapterId: 'ch-03',
    });
    expect(cleared).toBe(false);
    const persisted = JSON.parse(readFileSync(filePath, 'utf-8')) as WritingRulesConfig;
    expect(persisted.ephemeralRevisionNote?.text).toBe(SAMPLE_EPHEMERAL_NOTE.text);
  });
});

describe('P1-9 live node penetration (writer / multi-review / auditor / revision-optimizer)', () => {
  it('injects matching write rules + 11 criteria anchors in writer-node and filters adult_only', () => {
    const dir = makeTempProject({
      bookDistributionProfile: 'public_serialized',
      conditionalFeedbackRules: SAMPLE_RULES,
    });
    const run = makeRun(dir, {
      chapter_brief_input: {
        chapterId: 'ch-03',
        characterIds: ['char-lin'],
        sceneTags: ['雨夜'],
        chapterKind: 'normal',
      },
      chapter_brief: { goal: '推进雨夜接头' },
    });
    const prefix = buildWriterStablePrefixContent(
      '风格：\n{{styleContext}}\n任务：\n{{chapterTask}}',
      run,
      null,
    );
    expect(prefix).toContain('林砚声口克制');
    expect(prefix).toContain('开场动作落点');
    expect(prefix).not.toContain('成人轨呼吸细节');

    const workshop = compileSovereignAntiAiWorkshopBlock({ enabled: true });
    expect(workshop).toContain('十一项中文去 AI 味实操判据锚点');
    expect(workshop).toContain('11.均质化句长与节奏失衡');
  });

  it('injects review rules into multi-review-node and screenwritingProseAuditor without adult leakage', async () => {
    const dir = makeTempProject({
      bookDistributionProfile: 'public_serialized',
      conditionalFeedbackRules: SAMPLE_RULES,
    });
    const run = makeRun(dir, {
      chapter_brief_input: {
        chapterId: 'ch-03',
        characterIds: ['char-lin'],
        sceneTags: ['雨夜'],
        chapterKind: 'normal',
      },
    });
    const auditCtx = buildAntiCollapseAuditContext(run.artifacts, undefined, dir);
    expect(auditCtx).toContain('林砚声口克制');
    expect(auditCtx).not.toContain('成人轨呼吸细节');

    let capturedAuditorPrompt = '';
    const mockGenerate: GenerateFn = vi.fn(async (messages) => {
      capturedAuditorPrompt = messages[0]?.content ?? '';
      return {
        content: JSON.stringify({
          classification: 'aligned',
          fiveSignals: {
            goalAndObstacleHonor: 'pass',
            polarityTurnDelivered: 'pass',
            infoGapAndIronyIntact: 'pass',
            stagingAndBlockingGrounded: 'pass',
            voiceAndProseCalibrationMatch: 'pass',
          },
          rationale: 'ok',
          organicElevationHighlights: [],
          executionDriftBlockers: [],
          sceneCraftFindings: [],
          recommendedAction: 'accept',
        }),
        finishReason: 'stop',
      };
    });

    await runScreenwritingProseAuditor({
      run,
      draftText: '雨水打在青石板上，林砚把伞收拢靠在门框边，没有说话。',
      generate: mockGenerate,
    });
    expect(capturedAuditorPrompt).toContain('林砚声口克制');
    expect(capturedAuditorPrompt).not.toContain('成人轨呼吸细节');
  });

  it('consumes and atomically clears ephemeralRevisionNote on first revision-optimizer pass', async () => {
    const dir = makeTempProject({
      bookDistributionProfile: 'public_serialized',
      conditionalFeedbackRules: SAMPLE_RULES,
      ephemeralRevisionNote: SAMPLE_EPHEMERAL_NOTE,
    });
    const seenPrompts: string[] = [];
    const mockGenerate: GenerateFn = vi.fn(async (messages) => {
      seenPrompts.push(messages[0]?.content ?? '');
      return {
        content: JSON.stringify({
          change: { summary: '收紧茶馆对峙并补出细节' },
          lockedItems: [{ field: '时间线', authority: 'hard', evidence: '保持雨夜顺序' }],
          rationale: { source: 'audit-finding', note: '按审稿意见修订' },
          provenance: { rawUserInstruction: '按审稿意见修订', compilerNote: 'LLM 理解' },
        }),
        finishReason: 'stop',
      };
    });

    const node = createRevisionOptimizerNode({ generate: mockGenerate });
    const baseArtifacts = () => ({
      chapter_brief_input: {
        chapterId: 'ch-03',
        characterIds: ['char-lin'],
        sceneTags: ['雨夜'],
        chapterKind: 'normal',
      },
      'draft.initial': {
        chapterId: 'ch-03',
        text: '雨水敲打茶馆窗棂，林砚放下瓷杯，沉默片刻后起身推门。',
      },
      'review.latest': {
        dimensions: [
          {
            name: 'pacing',
            findings: [
              {
                severity: 'warn',
                quote: '林砚放下瓷杯',
                location: 'P1',
                explanation: '节奏偏慢',
              },
            ],
          },
        ],
      },
    });

    const firstRes = await node.run({ run: makeRun(dir, baseArtifacts()), requirement: '' });
    expect(firstRes.stateKey).toBe('revision_intent');
    expect(seenPrompts[0]).toContain('林砚声口克制');
    expect(seenPrompts[0]).toContain('茶馆对峙压缩三成');
    expect(seenPrompts[0]).not.toContain('成人轨呼吸细节');

    const persisted = JSON.parse(
      readFileSync(join(dir, 'settings', 'writing-rules.json'), 'utf-8'),
    ) as WritingRulesConfig;
    expect(persisted.ephemeralRevisionNote).toBeUndefined();

    await node.run({ run: makeRun(dir, baseArtifacts()), requirement: '' });
    expect(seenPrompts[1]).toContain('林砚声口克制');
    expect(seenPrompts[1]).not.toContain('茶馆对峙压缩三成');
  });

  it('extracts philosophy lens and scene location_refs metadata automatically from artifacts', () => {
    const res = compileConditionalFeedbackFromRun({
      artifacts: {
        writing_rules: {
          ...createDefaultWritingRulesConfig(),
          conditionalFeedbackRules: [
            {
              id: 'rule-plot',
              title: '因果推演约束',
              instruction: '保持信息不对等与因果闭环。',
              enabled: true,
              applyTo: ['review'],
              condition: { philosophyLenses: ['plot_drive'], sceneTags: ['loc-teahouse'] },
            },
          ],
        },
        creative_brief: { creative_philosophy: { archetypes: ['plot_drive'] } },
        chapter_screenwriting_contract: {
          scenes: [{ sceneId: 'sc-1', assetRefs: [], location_refs: ['loc-teahouse'] }],
        },
      },
      applyTo: 'review',
    });
    expect(res.matchedRules.map((r) => r.id)).toEqual(['rule-plot']);
  });
});

describe('P1-9 11 Chinese anti-AI 0-LLM criteria & lint-node integration', () => {
  const SLOP_SAMPLE = [
    '他不是在逃避现实，而是寻找退路，甚至忘了初衷。一股难以言喻的复杂情绪涌上心头，空气仿佛凝固了。',
    '与此同时，他指节发白，瞳孔骤缩，嘴角勾起一抹冷笑的弧度。不可否认的是，他像一把无形的刀，宛如寒霜一般逼近。',
    '危机迫在眉睫，他却冷静地分析着当前局势，因为他深知退让毫无用处。那个冰冷而深邃且带着一丝不易察觉的眼神落在门口。',
    '时间一分一秒过去，夜幕悄然降临。这一刻，他终于明白了守护的真谛，命运的齿轮开始转动。',
  ].join('\n');

  const UNIFORM_RHYTHM_SAMPLE =
    '他推开木门走进屋里，她放下茶杯抬起头来，雨水顺着屋檐滴落下来，灯光照在旧桌上发亮，窗外风声一阵阵吹过，两人彼此沉默没有开口，炉火慢慢熄灭只剩余温，墙角挂钟滴答走个不停，茶碗边沿凝出一圈水雾。';

  it('detects all 11 criteria with concrete evidence and zero percentage scores', () => {
    const report = detectChineseAntiAiElevenCriteria(SLOP_SAMPLE, { chapterId: 'ch-slop' });
    expect(report.checked).toBe(true);
    expect(report.skipped).toBe(false);
    const hitIds = new Set(report.findings.map((f) => f.criterionId));
    for (const id of CHINESE_ANTI_AI_CRITERIA_IDS.slice(0, 10)) {
      expect(hitIds.has(id)).toBe(true);
    }
    for (const f of report.findings) {
      expect(f.evidenceSentence.length).toBeGreaterThan(2);
      expect(f.rewriteSuggestion.length).toBeGreaterThan(5);
      expect(f.rewriteSuggestion).not.toMatch(/AI\s*味?百分比|AI\s*概率|%/i);
    }

    const rhythmReport = detectChineseAntiAiElevenCriteria(UNIFORM_RHYTHM_SAMPLE, {
      chapterId: 'ch-cv',
    });
    expect(rhythmReport.clauseRhythm.uniformRhythmFlagged).toBe(true);
    expect(rhythmReport.findings.some((f) => f.criterionId === 'uniform_sentence_rhythm_cv')).toBe(
      true,
    );
  });

  it('skips non-Chinese text and honors literaryFreeform exemption', () => {
    const enReport = detectChineseAntiAiElevenCriteria(
      'Rain tapped against the brass window latch as she poured the cold tea into the sink.',
    );
    expect(enReport.skipped).toBe(true);
    expect(enReport.skipReason).toBe('non_chinese');

    const freeformReport = detectChineseAntiAiElevenCriteria(SLOP_SAMPLE, {
      literaryFreeform: true,
    });
    expect(freeformReport.skipped).toBe(true);
    expect(freeformReport.skipReason).toBe('literary_freeform');
    expect(freeformReport.findings).toHaveLength(0);
  });

  it('wires 11 criteria into lint-node lint_prose_diagnostics and respects literaryFreeform', async () => {
    const mockEngine = {
      scanText: () => ({
        chapterId: 'ch-lint',
        issues: [],
        densityIssues: [],
        summary: { total: 0, high: 0, medium: 0, low: 0, visibleChars: SLOP_SAMPLE.length },
        upstream: { repo: 'test', commit: '000', ruleVersion: '1.0' },
      }),
      filterByReview: <T>(r: T) => r,
    };
    const lintNode = createLintNode({ getEngine: async () => mockEngine as never });

    const normalRun = makeRun('', {
      chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-lint' },
      'draft.initial': { chapterId: 'ch-lint', text: SLOP_SAMPLE },
    });
    await lintNode.run({ run: normalRun, requirement: '' });
    const diag = normalRun.artifacts[LINT_PROSE_DIAGNOSTICS_KEY] as LintProseDiagnosticsArtifact;
    expect(diag.chineseAntiAiElevenCriteria.checked).toBe(true);
    expect(diag.chineseAntiAiElevenCriteria.matchedCriteriaCount).toBeGreaterThanOrEqual(8);

    const freeformRun = makeRun('', {
      chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-lint' },
      creative_brief: { structureStrictness: 'literary_freeform' },
      'draft.initial': { chapterId: 'ch-lint', text: SLOP_SAMPLE },
    });
    await lintNode.run({ run: freeformRun, requirement: '' });
    const freeDiag = freeformRun.artifacts[
      LINT_PROSE_DIAGNOSTICS_KEY
    ] as LintProseDiagnosticsArtifact;
    expect(freeDiag.chineseAntiAiElevenCriteria.skipped).toBe(true);
    expect(freeDiag.chineseAntiAiElevenCriteria.skipReason).toBe('literary_freeform');
  });
});

describe('P1-9 guarded whole_chapter_reshape mode (optimizer + revision-guard)', () => {
  it('propagates whole_chapter_reshape directive while surgical remains default', async () => {
    const prompts: string[] = [];
    const mockGenerate: GenerateFn = vi.fn(async (messages) => {
      prompts.push(messages[0]?.content ?? '');
      return {
        content: JSON.stringify({
          change: { summary: '重排整章节奏并拉高对峙张力' },
          lockedItems: [{ field: '核心事实与认知边界', authority: 'hard', evidence: '硬红线' }],
          rationale: { source: 'audit-finding', note: '整章节奏松散' },
          provenance: { rawUserInstruction: '整章重塑节奏', compilerNote: 'LLM 理解' },
        }),
        finishReason: 'stop',
      };
    });
    const node = createRevisionOptimizerNode({ generate: mockGenerate });
    const draftBody = '第一段：雨夜茶馆静悄悄。\n第二段：林砚把钥匙藏在袖中，未告诉沈清。';
    const reshapeRun = makeRun('', {
      revision_scope: 'whole_chapter_reshape',
      'draft.initial': { chapterId: 'ch-04', text: draftBody },
      'review.latest': {
        dimensions: [
          {
            name: 'pacing',
            findings: [
              {
                severity: 'warn',
                quote: '雨夜茶馆静悄悄',
                location: 'P1',
                explanation: '开场拖沓',
              },
            ],
          },
        ],
      },
    });
    const res = await node.run({ run: reshapeRun, requirement: '' });
    expect(prompts[0]).toContain('whole_chapter_reshape');
    expect(prompts[0]).toContain('P0 角色认知隔离边界');
    const intent = res.artifact as {
      revisionScope?: string;
      scope?: { anchor: { quote: string } };
    };
    expect(intent.revisionScope).toBe('whole_chapter_reshape');
    expect(intent.scope?.anchor.quote).toBe(draftBody);

    registerBuiltinTools();
    const reviewTool = registry.getPublic('review_existing_chapter');
    expect(reviewTool).toBeDefined();
    expect(
      reviewTool!.parameters.safeParse({
        chapterId: 'ch-04',
        revisionScope: 'whole_chapter_reshape',
      }).success,
    ).toBe(true);
    expect(
      reviewTool!.parameters.safeParse({ chapterId: 'ch-04', revisionScope: 'invalid_scope' })
        .success,
    ).toBe(false);
  });

  it('widens L1 ratio tolerance under whole_chapter_reshape yet still blocks fact/epistemic hard-violations', async () => {
    const before = '雨夜茶馆静悄悄。林砚把钥匙藏在袖中，从未告诉沈清钥匙的下落。';
    const reshapedClean =
      '暴雨敲打着茶馆屋檐，灯芯在风口微微发颤。林砚指尖抵住袖袋里那枚冰凉的黄铜钥匙，端起茶盏抿了一口，目光平静地越过桌面看向沈清，始终没有提起半个与门锁有关的字眼。';
    const anchor = buildSelectionAnchor(before, before, 0, before.length);
    const reshapeIntent = {
      change: { summary: '重塑整章场景节奏与感官张力' },
      lockedItems: [{ field: 'P0 认知边界：沈清不知钥匙在林砚袖中', authority: 'hard' as const }],
      rationale: { source: 'user-directive' as const, note: '整章重塑' },
      provenance: { rawUserInstruction: '整章重塑节奏', compilerNote: '整章重塑档位' },
      scope: { anchor },
      revisionScope: 'whole_chapter_reshape' as const,
    };

    let l2Prompt = '';
    const cleanGuard = createRevisionGuardNode({
      generate: vi.fn(async (messages) => {
        l2Prompt = messages[0]?.content ?? '';
        return {
          content: JSON.stringify({ verdict: 'clean', findings: [], summary: '整章重塑保义通过' }),
          finishReason: 'stop',
        };
      }),
    });
    const cleanRun = makeRun('', {
      chapter_brief: { goal: '雨夜隐瞒钥匙' },
      revision_intent: reshapeIntent,
      'draft.initial': { title: '第四章', text: before, passageText: reshapedClean },
    });
    const cleanRes = await cleanGuard.run({ run: cleanRun, requirement: '' });
    expect(cleanRes.stateKey).toBe('draft.initial');
    expect((cleanRes.artifact as { text: string }).text).toBe(reshapedClean);
    expect(l2Prompt).toContain('whole_chapter_reshape');
    expect(l2Prompt).toContain('P0 角色认知隔离边界');
    const cleanGuardArtifact = cleanRun.artifacts['revision_guard'] as {
      verdict: string;
      l1Report: { rangeCheck: { flagged: boolean } };
    };
    expect(cleanGuardArtifact.verdict).toBe('clean');
    expect(cleanGuardArtifact.l1Report.rangeCheck.flagged).toBe(false);

    const violationGuard = createRevisionGuardNode({
      generate: vi.fn(async () => ({
        content: JSON.stringify({
          verdict: 'hard-violation',
          findings: [
            {
              pattern: 'epistemic-leak',
              violatedScope: 'P0 认知边界：沈清不知钥匙在林砚袖中',
              authority: 'hard',
              evidence: {
                before: '从未告诉沈清钥匙的下落',
                after: '沈清冷笑一声，伸手指向林砚袖中的钥匙',
                explanation: '整章重塑越界泄露了沈清尚未得知的认知信息',
              },
            },
          ],
          summary: '命中 P0 认知边界硬锁越界',
        }),
        finishReason: 'stop',
      })),
    });
    const badRun = makeRun('', {
      chapter_brief: { goal: '雨夜隐瞒钥匙' },
      revision_intent: reshapeIntent,
      'draft.initial': {
        title: '第四章',
        text: before,
        passageText: '暴雨倾盆，沈清冷笑一声，伸手指向林砚袖中的钥匙。',
      },
    });
    const blockedRes = await violationGuard.run({ run: badRun, requirement: '' });
    expect(blockedRes.stateKey).toBe('revision_guard');
    expect((blockedRes.artifact as { error?: boolean; message?: string }).error).toBe(true);
    expect((blockedRes.artifact as { message?: string }).message).toContain('硬锁越界');
    expect((badRun.artifacts['draft.initial'] as { text: string }).text).toBe(before);
  });
});
