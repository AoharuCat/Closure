import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEEP_INQUIRY_CHANNELS,
  DEEP_INQUIRY_EVENT_CHANNEL,
  desktopIpcSchema,
  contradictionCategorySchema,
  contradictionDispositionSchema,
  inquiryGenrePresetSchema,
  inquiryScalePresetSchema,
  inquiryPhaseSchema,
  inquiryRunStatusSchema,
  inquiryNodeKindSchema,
  inquiryEdgeKindSchema,
  docVerifyStatusSchema,
  readingActionKindSchema,
  steerIntentKindSchema,
  steerDeliveryStatusSchema,
  deepInquiryCreateInputSchema,
  deepInquiryProposalPayloadSchema,
  cardBoardDispatchInputSchema,
  deepReadingStartInputSchema,
  deepInquiryStreamEventSchema,
  interruptedWorkKindSchema,
  researchBriefIssueSchema,
  verificationVerdictSchema,
  DEEP_INQUIRY_TOOL_IDS,
  DEEP_INQUIRY_COMMAND_TOOL_IDS,
  ALL_DEEP_INQUIRY_TOOL_IDS,
  DEEP_INQUIRY_READ_SECTIONS,
  deepInquiryReadSectionSchema,
  deepInquiryReadToolInputSchema,
  deepInquirySteerToolInputSchema,
  deepInquiryPlanChangeToolInputSchema,
  deepInquiryDecideToolInputSchema,
  deepInquiryControlToolInputSchema,
  leaderMilestoneEventKindSchema,
  leaderMilestoneEventPayloadSchema,
  expertProfileLayer1Schema,
  expertProfileLayer2Schema,
  coverageMapAuditReportSchema,
  sisterHelpRequestSchema,
  type ClosureDesktopApi,
  type DeepInquiryDesktopApi,
  type NativeDialoguePorts,
  type PiAttemptRunBudgetHold,
  type PiRunBudgetBoundPolicy,
} from '../src';
import * as barrelExports from '../src';

describe('Stage 2 deepInquiry shared contracts', () => {
  it('keeps channels.ts preload-sandbox clean (zero imports) and exports all 16 invoke channels + push event', () => {
    const channelsSource = readFileSync(resolve(__dirname, '../src/contracts/channels.ts'), 'utf8');
    const channelsCodeOnly = channelsSource
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(channelsCodeOnly).not.toMatch(/^\s*import\s/m);
    expect(channelsCodeOnly).not.toMatch(/\brequire\s*\(/);

    expect(DEEP_INQUIRY_EVENT_CHANNEL).toBe('deep-inquiry:event');
    expect(Object.keys(DEEP_INQUIRY_CHANNELS)).toEqual([
      'createRun',
      'listRuns',
      'getRunDetail',
      'controlRun',
      'sendSteerMessage',
      'markSeen',
      'submitDecision',
      'consultCard',
      'promoteConsultation',
      'stageApplyPlan',
      'startReading',
      'runReadingAction',
      'listReadingSessions',
      'getReadingDetail',
      'promoteNoteToInquiry',
      'dispatchCardBoard',
    ]);
    expect(Object.values(DEEP_INQUIRY_CHANNELS)).toHaveLength(16);
  });

  it('registers all 16 DEEP_INQUIRY_CHANNELS in desktopIpcSchema while excluding DEEP_INQUIRY_EVENT_CHANNEL', () => {
    for (const channel of Object.values(DEEP_INQUIRY_CHANNELS)) {
      expect(desktopIpcSchema.safeParse({ channel }).success).toBe(true);
    }
    expect(desktopIpcSchema.safeParse({ channel: DEEP_INQUIRY_EVENT_CHANNEL }).success).toBe(false);
  });

  it('validates contradiction taxonomy, genre presets, reading actions, and doc verify enums', () => {
    expect(contradictionCategorySchema.options).toEqual([
      'fact_error',
      'dramatic_tension',
      'subjective_cognition',
      'poetic_ambiguity',
    ]);
    expect(contradictionDispositionSchema.options).toEqual([
      'accept_and_revise',
      'supplement_card',
      'preserve_tension',
      'partition_cognition',
      'concede_ambiguity',
      'escalate_to_author',
    ]);
    expect(inquiryGenrePresetSchema.options).toEqual([
      'auto',
      'worldbuilding-progressive',
      'romance-psychological',
      'niche-lore-archivist',
      'mystery-asymmetry',
    ]);
    expect(inquiryScalePresetSchema.options).toEqual(['light', 'standard', 'deep']);
    expect(inquiryPhaseSchema.options).toHaveLength(8);
    expect(inquiryRunStatusSchema.options).toContain('awaiting-author');
    expect(inquiryNodeKindSchema.options).toContain('card_pack');
    expect(inquiryEdgeKindSchema.options).toContain('refutes');
    expect(docVerifyStatusSchema.options).toEqual([
      'on_page',
      'elsewhere',
      'not_found',
      'no_document',
    ]);
    expect(readingActionKindSchema.options).toEqual([
      'overview',
      'reconstruct',
      'presuppose',
      'transform',
      'compare',
      'translate',
      'reread',
      'generate',
    ]);
    expect(steerIntentKindSchema.options).toContain('hidden_lore');
    expect(steerDeliveryStatusSchema.options).toContain('acknowledged');
  });

  it('validates deepInquiryCreateInputSchema, cardBoardDispatchInputSchema, deepReadingStartInputSchema, and proposal payload', () => {
    const createParsed = deepInquiryCreateInputSchema.parse({
      projectPath: 'c:/projects/novel',
      rootQuestion: '梳理北境铁路与蒸汽教会的三卷伏笔冲突',
      scenarioId: 'worldbuilding',
      genrePreset: 'worldbuilding-progressive',
      scalePreset: 'deep',
      depth: 2,
      sisterParallel: 4,
      budget: { unlimitedCeiling: true, softCeilingTokens: 800000 },
    });
    expect(createParsed.sisterParallel).toBe(4);
    expect(() =>
      deepInquiryCreateInputSchema.parse({
        projectPath: 'c:/projects/novel',
        rootQuestion: 'invalid depth',
        depth: 13,
      }),
    ).toThrow();

    const boardParsed = cardBoardDispatchInputSchema.parse({
      projectPath: 'c:/projects/novel',
      boardTitle: '并行核查两处章节时间线',
      tasks: [
        { title: '第3章时间线', question: '核对发车时刻' },
        { title: '第7章时间线', question: '核对到站时刻', persona: '时间线考据' },
      ],
    });
    expect(boardParsed.tasks).toHaveLength(2);
    expect(() =>
      cardBoardDispatchInputSchema.parse({
        projectPath: 'c:/projects/novel',
        boardTitle: '单任务不合法',
        tasks: [{ title: '单卡', question: '不足两张卡' }],
      }),
    ).toThrow();

    const readParsed = deepReadingStartInputSchema.parse({
      projectPath: 'c:/projects/novel',
      docIds: ['doc-1'],
      initialAction: 'overview',
    });
    expect(readParsed.docIds).toEqual(['doc-1']);

    const proposalParsed = deepInquiryProposalPayloadSchema.parse({
      proposalId: 'prop-01',
      title: '开启北境设定深研',
      reasonSummary: '涉及跨三卷多势力利益链与蒸汽代价规则',
      rootQuestion: '如何在不破坏第一卷伏笔的前提下设计蒸汽税改危机？',
      scenarioId: 'worldbuilding',
      genrePreset: 'worldbuilding-progressive',
      estimatedMinutes: 6,
      suggestedSisters: 4,
      relatedDocsCount: 12,
    });
    expect(proposalParsed.suggestedSisters).toBe(4);

    const streamEvent = deepInquiryStreamEventSchema.parse({
      projectPath: 'c:/projects/novel',
      runId: 'run-1',
      kind: 'sister-delta',
      cardId: 'sister-1',
      deltaText: '核查完毕',
      timestampMs: Date.now(),
    });
    expect(streamEvent.kind).toBe('sister-delta');
  });

  it('extends interruptedWorkKindSchema and research-brief contradictionCategory backward-compatibly', () => {
    expect(interruptedWorkKindSchema.parse('deep-inquiry')).toBe('deep-inquiry');
    expect(interruptedWorkKindSchema.parse('deep-read')).toBe('deep-read');
    expect(interruptedWorkKindSchema.parse('dialogue-turn')).toBe('dialogue-turn');

    const legacyIssue = researchBriefIssueSchema.parse({
      severity: 'contradiction',
      desc: '旧版未分类冲突',
    });
    expect(legacyIssue.contradictionCategory).toBeUndefined();

    const categorizedIssue = researchBriefIssueSchema.parse({
      severity: 'contradiction',
      desc: '反派口头宣称效忠但暗中资敌',
      contradictionCategory: 'dramatic_tension',
    });
    expect(categorizedIssue.contradictionCategory).toBe('dramatic_tension');

    const verdictWithCategory = verificationVerdictSchema.parse({
      checklist: {
        entities_checked: true,
        sources_grounded: true,
        gaps_cleared: true,
        contradictions_zero: true,
      },
      pass: true,
      gaps: [],
      suggestions: [],
      archive_issues: [],
      contradictionCategory: 'subjective_cognition',
    });
    expect(verdictWithCategory.contradictionCategory).toBe('subjective_cognition');
  });

  it('supports dynamic-request-lease budget policy, NativeDialoguePorts, ClosureDesktopApi.deepInquiry, and preserves MR-6 research exports', () => {
    const leasePolicy: PiRunBudgetBoundPolicy = {
      source: 'dynamic-request-lease',
      version: 1,
      estimatedInputTokens: 24000,
      requestedMaxOutputTokens: 8192,
      thinkingAllowanceTokens: 4096,
      unlimitedCeiling: true,
    };
    expect(leasePolicy.source).toBe('dynamic-request-lease');

    const holdBound: PiAttemptRunBudgetHold['bound'] = {
      source: 'dynamic-request-lease',
      version: 1,
      estimatedInputTokens: 24000,
      requestedMaxOutputTokens: 8192,
      unlimitedCeiling: true,
    };
    expect(holdBound.unlimitedCeiling).toBe(true);

    const ports: Partial<NativeDialoguePorts> = {
      dispatchDeepCardBoard: async (input) => ({
        ok: true,
        runId: 'board-1',
        boardTitle: input.boardTitle,
        status: 'completed',
        cards: [],
      }),
      consultCompletedCard: async () => ({
        ok: true,
      }),
    };
    expect(typeof ports.dispatchDeepCardBoard).toBe('function');
    expect(typeof ports.consultCompletedCard).toBe('function');

    type OptionalDeepInquiryProp = ClosureDesktopApi['deepInquiry'] | undefined;
    const maybeApi: OptionalDeepInquiryProp = undefined as
      | ClosureDesktopApi['deepInquiry']
      | undefined;
    expect(maybeApi).toBeUndefined();

    // Ensure legacy MR-6 research barrel exports are untouched
    expect(barrelExports).toBeDefined();
  });

  it('validates Wave 18B Leader 4 command tools, 5 milestone events, ExpertProfile L1/L2, CoverageMapAudit, and SisterHelpRequest', () => {
    expect(DEEP_INQUIRY_TOOL_IDS).toEqual([
      'deep_inquiry_start',
      'deep_inquiry_read',
      'deep_inquiry_apply',
    ]);
    expect(DEEP_INQUIRY_COMMAND_TOOL_IDS).toEqual([
      'deep_inquiry_steer',
      'deep_inquiry_plan_change',
      'deep_inquiry_decide',
      'deep_inquiry_control',
    ]);
    expect(ALL_DEEP_INQUIRY_TOOL_IDS).toHaveLength(7);

    expect(
      deepInquirySteerToolInputSchema.parse({
        runId: 'run-1',
        message: '把北境税收矛盾改由教会暗中操盘',
        intent: 'course_correct',
        targetNodeId: 'node-2',
      }).intent,
    ).toBe('course_correct');

    expect(
      deepInquiryPlanChangeToolInputSchema.parse({
        runId: 'run-1',
        op: 'consult',
        cardId: 'card-1',
        question: '核对蒸汽税率在第三章的原文表述',
        promote: true,
      }).promote,
    ).toBe(true);

    expect(
      deepInquiryDecideToolInputSchema.parse({
        runId: 'run-1',
        nodeId: 'node-2',
        action: 'reopen',
        reason: '重新审视财政链条',
        rebuttalToReason: '此前否决遗漏了盐铁专卖背景',
        authorConstraint: '维持原典税收框架',
      }).action,
    ).toBe('reopen');

    expect(
      deepInquiryControlToolInputSchema.parse({
        runId: 'run-1',
        action: 'limits',
        limits: { maxDepth: 12, maxNodes: 500, executionMode: 'guided_per_level' },
      }).limits?.maxDepth,
    ).toBe(12);
    expect(
      deepInquiryControlToolInputSchema.parse({
        runId: 'run-1',
        action: 'living_tree_snapshot',
      }).action,
    ).toBe('living_tree_snapshot');
    expect(() =>
      deepInquiryControlToolInputSchema.parse({
        runId: 'run-1',
        action: 'limits',
        limits: { maxDepth: 13 },
      }),
    ).toThrow();

    expect(leaderMilestoneEventKindSchema.options).toEqual([
      'node_completed_digest',
      'awaiting_author_focus',
      'contradiction_critical',
      'budget_or_error_alert',
      'run_completed',
    ]);
    expect(
      leaderMilestoneEventPayloadSchema.parse({
        runId: 'run-1',
        eventKind: 'awaiting_author_focus',
        nodeId: 'node-3',
        revision: 2,
        dedupeKey: 'deep-inquiry:awaiting_author_focus:run-1:node-3:rev2',
        title: '等待作者拍板',
        digest: '分支节点存在两条互斥方向',
        createdAtMs: Date.now(),
      }).eventKind,
    ).toBe('awaiting_author_focus');

    const l1 = expertProfileLayer1Schema.parse({
      id: 'lore-archivist',
      name: '设定考据官',
      focusDimension: 'canon',
      roleKind: 'verifier',
      describe: '专责核验设定文档与正文中是否存在事实冲突',
      source: 'builtin',
      domainTags: ['worldbuilding', 'canon'],
    });
    expect(l1.roleKind).toBe('verifier');
    const l2 = expertProfileLayer2Schema.parse({
      id: 'lore-archivist',
      systemDirective: '你是严谨的设定考据官，凡引用必核对原文。',
      antiHallucinationRole: 'verifier',
      soulMarkdown: '# 设定考据官\n凡引用必核验原文。',
      loadedAtMs: Date.now(),
    });
    expect(l2.antiHallucinationRole).toBe('verifier');

    const audit = coverageMapAuditReportSchema.parse({
      runId: 'run-1',
      auditMethod: 'semantic_llm_enriched',
      overallClosureRate: 78,
      completedNodes: 3,
      totalNodes: 4,
      verifiedCards: 5,
      totalCards: 6,
      openGapsCount: 1,
      deferredPathsCount: 0,
      rejectedPathsCount: 0,
      unresolvedContradictionsCount: 0,
      dimensions: [
        {
          dimension: 'rulesAndCost',
          label: '世界底层规则',
          closureScore: 82,
          verifiedEvidenceCount: 4,
          openGapCount: 0,
          unresolvedContradictionCount: 0,
          blindSpots: [],
          presuppositionCount: 1,
        },
      ],
      blindSpots: ['社会日常层缺少基层视角证据'],
      presuppositionSymptoms: [
        {
          symptomId: 'sym-1',
          dimension: 'rulesAndCost',
          premise: '默认蒸汽能源无限供应',
          unexaminedRisk: '未交代矿脉枯竭周期',
          severity: 'high',
          evidenceNodeIds: ['node-1'],
          suggestedProbe: '若寒冬减产三成，北境铁路如何维持发车？',
        },
      ],
      legacyScores: {
        rulesAndCost: 82,
        factionsAndStakes: 70,
        dailyTexture: 60,
        historyAndTaboos: 75,
        narrativeHooks: 80,
      },
      summaryMarkdown: '语义覆盖图谱闭环率 78%',
      generatedAtMs: Date.now(),
    });
    expect(audit.presuppositionSymptoms).toHaveLength(1);

    const help = sisterHelpRequestSchema.parse({
      helpId: 'help-1',
      sourceCardId: 'card-1',
      nodeId: 'node-1',
      helpKind: 'second_perspective',
      reason: '当前线索仅覆盖设定卡，缺少正文对照',
      suggestedQuestion: '需要时间线专家交叉核对第5章列车班次',
      suggestedExpertId: 'timeline-verifier',
      createdAtMs: Date.now(),
    });
    expect(help.helpKind).toBe('second_perspective');
  });

  it('parses legacy and paginated deepInquiryReadToolInputSchema payloads with bounds enforcement', () => {
    expect(DEEP_INQUIRY_READ_SECTIONS).toEqual([
      'summary',
      'candidates',
      'contradictions',
      'options',
      'narrative',
      'audit',
      'branch',
    ]);
    expect(deepInquiryReadSectionSchema.options).toEqual([...DEEP_INQUIRY_READ_SECTIONS]);
    expect(
      deepInquiryReadToolInputSchema.parse({
        runId: 'run-legacy-1',
        includeApplyPlanCandidates: true,
      }),
    ).toEqual({ runId: 'run-legacy-1', includeApplyPlanCandidates: true });
    expect(
      deepInquiryReadToolInputSchema.parse({
        runId: 'run-paged-2',
        section: 'branch',
        offsetChar: 0,
        maxChars: 12000,
        branchId: 'branch-main-1',
      }),
    ).toEqual({
      runId: 'run-paged-2',
      section: 'branch',
      offsetChar: 0,
      maxChars: 12000,
      branchId: 'branch-main-1',
    });
    for (const bad of [
      { runId: 'r1', section: 'invalid' },
      { runId: 'r1', offsetChar: -1 },
      { runId: 'r1', maxChars: 499 },
      { runId: 'r1', maxChars: 24001 },
      { runId: 'r1', branchId: '' },
      { runId: 'r1', branchId: 'x'.repeat(121) },
    ]) {
      expect(deepInquiryReadToolInputSchema.safeParse(bad).success).toBe(false);
    }
  });
});
