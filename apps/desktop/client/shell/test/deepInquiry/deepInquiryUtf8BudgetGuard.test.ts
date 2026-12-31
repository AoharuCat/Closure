import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  GenerationMessage,
  ModelConfig,
  NativeDialoguePorts,
  PiNativeHistoryMessage,
  PiNativeOneShotInput,
} from '@closure/shared-contracts';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

let mockModelConfig: ModelConfig = { keys: [] };
let mockRetrievalMarkdown = '';

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => mockModelConfig,
}));

vi.mock('@closure/pi-runtime-host/runtime/cliBridge/consent', () => ({
  readCliBridgeConsent: () => ({ state: 'ok' }),
}));

vi.mock('@closure/shell-core/ipc/agyTextAgentConsent', () => ({
  getProductionAgyTextAgentConsentStore: () => ({}),
  textAgentConsentEnabled: () => true,
}));

vi.mock('../../main/ipc/modelGatewayIpc', async () => {
  const actual = await vi.importActual<typeof import('../../main/ipc/modelGatewayIpc')>(
    '../../main/ipc/modelGatewayIpc',
  );
  return {
    ...actual,
    handleGenerateText: vi.fn(),
    handleGenerateTextStream: vi.fn(),
  };
});

vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  getProject: () => null,
  listProjects: () => [],
}));

vi.mock('../../main/runtime/deepInquiry/novelContextTools', async () => {
  const actual = await vi.importActual<
    typeof import('../../main/runtime/deepInquiry/novelContextTools')
  >('../../main/runtime/deepInquiry/novelContextTools');
  return {
    ...actual,
    queryDeepInquiryUnifiedRetrievalBundle: vi.fn(async () => ({
      toolIds: ['recall_story', 'search_craft'],
      formattedMarkdown: mockRetrievalMarkdown,
      itemCount: 12,
    })),
  };
});

vi.mock('@closure/creative-domains/runtime/deepInquiry/branchGitPlumbing', () => ({
  hasShadowTreeChangesSinceCommit: vi.fn(async () => false),
  commitShadowTreeToProjectBranch: vi.fn(),
  computeGitBlobOid: vi.fn(() => '0'.repeat(40)),
  readCommitFileMap: vi.fn(async () => new Map()),
  readWorkingTreeTrackedFileMap: vi.fn(async () => new Map()),
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  buildBudgetedR40ConsultPrompt,
  buildBudgetedSisterLateSteerPrompt,
  buildSisterColumnarTurnPrompt,
  foldBranchMessagesSteppedInPlace,
  SISTER_USER_PROMPT_MAX_BYTES,
  utf8ByteLength,
} from '@closure/creative-domains/runtime/deepInquiryKvHelpers';
import { AllyCardRunner } from '@closure/creative-domains/runtime/deepInquiry/allyCardRunner';
import { runDeepInquiryBranchWriter } from '../../main/runtime/deepInquiry/branchAgentRunner';
import type { BranchKnowledgeParitySnapshot } from '@closure/creative-domains/runtime/deepInquiry/branchKnowledgeParity';
import {
  budgetAllyTurnHistory,
  budgetMarkdownSectionsUtf8,
  DI_ACP_SINGLE_TURN_MAX_BYTES,
  DI_ACP_SYSTEM_MAX_BYTES,
  DI_ALLY_HISTORY_MAX_BYTES,
  DI_NON_ACP_REPORT_DIRECT_MAX_BYTES,
  DI_READING_MAX_BYTES,
  DI_SISTER_FOLLOWUP_MAX_BYTES,
  synthesizeFinalReportWithMapReduce,
} from '@closure/creative-domains/runtime/deepInquiry/deepInquiryPromptGuard';
import { sealCardDeliveryOnDisk } from '@closure/creative-domains/runtime/deepInquiry/markdownProjector';
import {
  getDeepInquiryModelDriver,
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import { docList } from '../../main/runtime/deepInquiry/pageIndexTools';
import {
  runDeepReadingAction,
  startDeepReadingSession,
} from '../../main/runtime/deepInquiry/readingEngine';
import { consultCompletedSisterCard } from '../../main/runtime/deepInquiry/sisterNetwork';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import { __setNativeRoutingPortsForTest } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';

const AGY_ACP_CONFIG: ModelConfig = {
  keys: [
    {
      id: 'key-agy-acp',
      name: 'Built-in AGY ACP',
      protocol: 'antigravity-cli',
      baseUrl: '',
      apiKey: '',
      models: [{ id: 'gemini-4-neon-high', alias: 'Neon High', capability: 'text', enabled: true }],
    },
  ],
};

const HTTP_1M_CONFIG: ModelConfig = {
  keys: [
    {
      id: 'key-http-1m',
      name: 'Direct HTTP 1M',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'sk-test-1m',
      models: [{ id: 'gpt-1m', alias: 'GPT 1M', capability: 'text', enabled: true }],
    },
  ],
};

const tempDirs: string[] = [];

function makeTempProject(prefix = 'closure-di-utf8-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  allowPath(dir);
  tempDirs.push(dir);
  return dir;
}

function historyMsgText(m: PiNativeHistoryMessage): string {
  return m.role === 'tool'
    ? m.output
    : typeof m.content === 'string'
      ? m.content
      : JSON.stringify(m.content);
}

function measureOneShotBytes(input: {
  system?: string;
  history?: readonly PiNativeHistoryMessage[];
  user: string | readonly unknown[];
}): number {
  const histBytes = (input.history ?? []).reduce(
    (sum, m) => sum + utf8ByteLength(historyMsgText(m)),
    0,
  );
  const userText = typeof input.user === 'string' ? input.user : JSON.stringify(input.user);
  return utf8ByteLength(input.system ?? '') + histBytes + utf8ByteLength(userText);
}

afterEach(() => {
  mockModelConfig = { keys: [] };
  mockRetrievalMarkdown = '';
  setDeepInquiryModelDriverForTests(null);
  __setNativeRoutingPortsForTest(undefined);
  closeAllDeepInquiryStores();
});

afterAll(() => {
  closeAllDeepInquiryStores();
  for (const dir of tempDirs) {
    revokePath(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

describe('DeepInquiry Wave 2 ACP UTF-8 Budget Governance', () => {
  it('runs hierarchical Map-Reduce for 22 x 30 KB (660 KB) sealed cards keeping every call <= 140 KB UTF-8', async () => {
    const cards = Array.from({ length: 22 }, (_, idx) => {
      const n = idx + 1;
      const body = `第 ${n} 张实证卡详细史料考据段落：北港海权与铁幕煤栈配额核算细节。`.repeat(320);
      return [
        `# 专家实证卡-${n}（CARD_ANCHOR_${n}）`,
        `## 核心结论\n卡片 ${n} 结论：海峡封冻期煤栈补给线存在 48 小时硬缺口（[docId=doc-${n} | 物理 p.${n} / 印刷 p.${n}]）。`,
        `## 详细考据正文\n${body}`,
        `## 场景钩子\n钩子 ${n}：冬至夜码头冰层崩裂触发燃料清单曝光。`,
      ].join('\n\n');
    });
    const rawTotalBytes = utf8ByteLength(cards.join('\n\n'));
    expect(rawTotalBytes).toBeGreaterThan(600_000);

    const calls: Array<{
      idempotencySuffix: string;
      systemBytes: number;
      userBytes: number;
      totalBytes: number;
    }> = [];

    const res = await synthesizeFinalReportWithMapReduce({
      rootQuestion: '统筹铁幕海权补给链与全书关键冲突钩子',
      cardsFullTexts: cards,
      disposSummary: '- [dramatic_tension -> preserve_tension] 煤栈真实库存 vs 总督府公开账本',
      reportSystem: '你是首席故事圣经主笔（Story Bible Synthesizer）。请汇总输出双文体报告。',
      invokeModel: async ({ systemPrompt, userPrompt, idempotencySuffix }) => {
        const systemBytes = utf8ByteLength(systemPrompt);
        const userBytes = utf8ByteLength(userPrompt);
        const totalBytes = systemBytes + userBytes;
        calls.push({ idempotencySuffix, systemBytes, userBytes, totalBytes });
        expect(totalBytes).toBeLessThanOrEqual(140_000);
        expect(userPrompt).not.toContain('\uFFFD');
        if (idempotencySuffix === 'final-report') {
          return '# 最终双文体故事圣经报告\n已融合全部 22 张卡片的分层综合摘要与核心冲突。';
        }
        return `本批摘要（${idempotencySuffix}）：保留关键锚点与核心冲突。`;
      },
    });

    expect(res.budgetExhausted).toBe(false);
    expect(res.mapRounds).toBeGreaterThanOrEqual(6);
    expect(res.text).toContain('最终双文体故事圣经报告');
    expect(calls.at(-1)?.idempotencySuffix).toBe('final-report');
    expect(Math.max(...calls.map((c) => c.totalBytes))).toBeLessThanOrEqual(140_000);
  });

  it('caps Deep Reading prompt with oversized >220 KB retrievalBundle and >90 KB pages strictly <= 140 KB UTF-8 under Antigravity ACP', async () => {
    mockModelConfig = AGY_ACP_CONFIG;
    const projectRoot = makeTempProject('closure-di-read-utf8-');
    const derivedDir = path.join(projectRoot, 'materials', '.derived');
    mkdirSync(derivedDir, { recursive: true });
    writeFileSync(
      path.join(derivedDir, 'huge-treatise.md'),
      `# 第一卷 庞大史料长卷\n[印刷 p.1]\nPRIMARY_PAGE_CORE_ANCHOR：白银折色令核心条款。\n${'边疆税制与海运契约详录正文。'.repeat(2_600)}`,
      'utf8',
    );
    writeFileSync(
      path.join(derivedDir, 'huge-compare.md'),
      `# 对读参照长卷\n[印刷 p.1]\nCOMPARE_CORE_ANCHOR：白鲸商会账册。\n${'港口暗网走私分账详录。'.repeat(1_800)}`,
      'utf8',
    );

    mockRetrievalMarkdown = [
      '### recall_story(search)',
      '- **[canon:silver-decree]** CANON_MUST_KEEP_READING：白银折色令导致银港白银短缺。',
      '### search_craft(all)',
      ...Array.from(
        { length: 12 },
        (_, i) =>
          `- **[craft:genre] 写作手艺长指南-${i + 1}**（docId=craft-read-${i + 1}）：${'叙事节奏与冲突升级方法论长段正文。'.repeat(420)}`,
      ),
    ].join('\n\n');
    expect(utf8ByteLength(mockRetrievalMarkdown)).toBeGreaterThan(220_000);

    const captured: Array<{ systemPrompt: string; userPrompt: string }> = [];
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        captured.push({ systemPrompt: input.systemPrompt, userPrompt: input.userPrompt });
        return {
          text: '### 共读精析\n已核验物理 p.1 / 印刷 p.1。',
          inputTokens: 400,
          outputTokens: 120,
          totalTokens: 520,
          modelLabel: 'mock:reading',
          supportsVision: false,
        };
      },
    });

    const docs = docList(projectRoot);
    const primaryDoc = docs.find((d) => d.relPath.includes('huge-treatise.md'))!;
    const compareDoc = docs.find((d) => d.relPath.includes('huge-compare.md'))!;

    const started = await startDeepReadingSession({
      projectPath: projectRoot,
      title: '超大检索包共读测试',
      docIds: [primaryDoc.docId, compareDoc.docId],
      initialAction: 'overview',
      focusPrompt: '白银折色令核心条款',
    });
    expect(started.ok).toBe(true);

    const cmpRes = await runDeepReadingAction({
      projectPath: projectRoot,
      sessionId: started.session!.sessionId,
      actionKind: 'compare',
      compareDocId: compareDoc.docId,
      pageSpec: '1',
      focusPrompt: '白银折色令与白鲸商会对比',
    });
    expect(cmpRes.ok).toBe(true);
    expect(captured).toHaveLength(2);

    for (const call of captured) {
      const totalBytes = utf8ByteLength(call.systemPrompt) + utf8ByteLength(call.userPrompt);
      expect(totalBytes).toBeLessThanOrEqual(DI_READING_MAX_BYTES);
      expect(call.userPrompt).toContain('PRIMARY_PAGE_CORE_ANCHOR');
      expect(call.userPrompt).toContain('CANON_MUST_KEEP_READING');
      expect(call.userPrompt).not.toContain('\uFFFD');
    }
  });

  it('caps Shadow Branch 200 KB assembledSystemContextMarkdown <= 96 KB and folds tool (140 KB) + assistant/findings (260 KB) by UTF-8 bytes', async () => {
    const tmpDir = makeTempProject('closure-di-branch-utf8-');
    const hugeKnowledgeMd = [
      '## 1. 可用技能库（与 Leader 100% 齐平）',
      Array.from(
        { length: 400 },
        (_, i) => `- \`skill-${i}\` [bundled] — ${'技能说明长文本。'.repeat(16)}`,
      ).join('\n'),
      '## 5. 写作规则与文风约束 (settings/writing-rules.json)',
      'BRANCH_RULE_MUST_KEEP：全篇严格维持第三人称限知，严禁跳视角说教。',
      '## 6. 当前作品实时基线 (Live Story Context)',
      '作品背景长段基线描述：'.repeat(3_000),
    ].join('\n\n');
    expect(utf8ByteLength(hugeKnowledgeMd)).toBeGreaterThan(200_000);

    let observedSystem = '';
    const mockKnowledge = {
      assembledSystemContextMarkdown: hugeKnowledgeMd,
      skillCatalog: { byName: new Map(), all: [], blockedSkills: [] },
      pinnedCraftGuideIds: [],
      pinnedCraftReminderMarkdown: '',
      hindsightSummaryMarkdown: '',
      writingRulesSummaryMarkdown: '',
      liveStoryContextMarkdown: '',
      materialsSummaryMarkdown: '',
    } as unknown as BranchKnowledgeParitySnapshot;

    const runRes = await runDeepInquiryBranchWriter({
      runId: 'run-branch-utf8-01',
      mainProjectPath: tmpDir,
      shadowWorkspacePath: tmpDir,
      branchName: 'di/run-branch-utf8-01',
      baseCommitOid: 'b'.repeat(40),
      effectiveRatingTrack: 'all_ages',
      goal: '验证影子分支 200 KB 系统上下文被确定性压入 <= 96 KB',
      synthesizedFindingsMarkdown: '精简待落地发现。',
      maxTurns: 2,
      knowledgeOverride: mockKnowledge,
      modelTurnDriver: async ({ messages }) => {
        observedSystem = String(messages[0]?.content ?? '');
        return { text: '无需写入，完成验证。' };
      },
    });
    expect(runRes.status).toBe('empty');
    expect(utf8ByteLength(observedSystem)).toBeLessThanOrEqual(DI_ACP_SYSTEM_MAX_BYTES);
    expect(observedSystem).toContain('Shadow Branch Agent Writer');
    expect(observedSystem).toContain('BRANCH_RULE_MUST_KEEP');
    expect(observedSystem).not.toContain('\uFFFD');

    // Watermark 1 (140 KB UTF-8): CJK tool outputs crossing 140 KB fold even when rough chars/3 < 48K!
    const toolLoopMsgs: GenerationMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'goal' },
      ...Array.from({ length: 8 }, (_, idx) => [
        { role: 'assistant' as const, content: `第 ${idx + 1} 轮调工具` },
        {
          role: 'tool' as const,
          toolCallId: `tc-utf8-${idx + 1}`,
          content: `TOOL_UTF8_${idx + 1} ${'中文考据正文。'.repeat(1_050)}`, // ~22 KB each, 8x = ~176 KB UTF-8 (< 48K rough tokens!)
        },
      ]).flat(),
    ];
    const fold1 = foldBranchMessagesSteppedInPlace(toolLoopMsgs);
    expect(fold1.foldedCount).toBeGreaterThan(0);
    expect(
      toolLoopMsgs.some((m) => m.role === 'tool' && m.content.includes('[branch-stepped-fold:')),
    ).toBe(true);

    // Watermark 2 (260 KB UTF-8): bulky assistant prose + huge findings fold while preserving reasoningSignature & tail!
    const longAsstMsgs: GenerationMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: `INITIAL_GOAL\n${'长篇背景发现正文。'.repeat(3_500)}` }, // ~94 KB
      {
        role: 'assistant',
        content: `SIGNED_TURN_KEEP ${'带签名推理正文。'.repeat(1_500)}`,
        reasoningSignature: 'sig-must-preserve',
      },
      ...Array.from({ length: 10 }, (_, idx) => ({
        role: 'assistant' as const,
        content: `ASST_TURN_${idx + 1} ${'多轮推演长段草稿分析内容。'.repeat(800)}`, // ~28 KB each
      })),
      { role: 'user', content: 'LATEST_TAIL_USER' },
      { role: 'assistant', content: 'LATEST_TAIL_ASSISTANT' },
    ];
    const fold2 = foldBranchMessagesSteppedInPlace(longAsstMsgs);
    expect(fold2.foldedCount).toBeGreaterThan(0);
    expect(fold2.totalBytes).toBeLessThan(260_000);
    const signedMsg = longAsstMsgs.find(
      (m) => m.role === 'assistant' && m.reasoningSignature === 'sig-must-preserve',
    );
    expect(signedMsg?.content).toContain('SIGNED_TURN_KEEP');
    expect(longAsstMsgs.at(-1)?.content).toBe('LATEST_TAIL_ASSISTANT');
    expect(
      longAsstMsgs.some(
        (m) =>
          m.role === 'assistant' &&
          typeof m.content === 'string' &&
          m.content.includes('[branch-history-fold:'),
      ),
    ).toBe(true);
  });

  it('slides AllyCardRunner 8-turn history <= 140 KB while retaining Turn 1 question, compacting middle turns, and keeping last 2 full turns', async () => {
    const projectRoot = makeTempProject('closure-di-ally-utf8-');
    mockModelConfig = {
      keys: [
        {
          id: 'key-agy',
          name: 'AGY ACP',
          protocol: 'antigravity-cli',
          baseUrl: '',
          apiKey: '',
          models: [
            { id: 'gemini-4-neon-high', alias: 'Neon High', capability: 'text', enabled: true },
          ],
        },
      ],
    };

    const observedTurns: Array<{
      turn: number;
      totalBytes: number;
      history: readonly PiNativeHistoryMessage[];
      user: string;
    }> = [];
    const runnerRef: AllyCardRunner = new AllyCardRunner({
      readConfig: () => mockModelConfig,
      readCliConsent: () => ({ state: 'ok' }),
      readAgyTextAgentConsent: () => ({ enabled: true }) as never,
      runOneShot: async (req) => {
        const turn = req.attempt ?? 1;
        const userStr = typeof req.user === 'string' ? req.user : JSON.stringify(req.user);
        const totalBytes = measureOneShotBytes({
          system: req.system,
          history: req.history,
          user: userStr,
        });
        observedTurns.push({
          turn,
          totalBytes,
          history: req.history ?? [],
          user: userStr,
        });
        expect(totalBytes).toBeLessThanOrEqual(DI_ALLY_HISTORY_MAX_BYTES);
        if (turn < 7) {
          runnerRef.enqueueSteer(projectRoot, 'card-ally-8t', {
            intent: 'follow_up',
            message: `第 ${turn + 1} 轮追问焦点 STEER_TURN_${turn + 1}：${'补充细节要求。'.repeat(250)}`,
          });
        }
        return {
          nativeEntryId: `entry-ally-t${turn}`,
          replayed: false,
          content: `ALLY_REPLY_TURN_${turn}：${'详尽考据分析与人物心理拆解正文。'.repeat(750)}`,
          modelRef: req.modelRef,
          usage: { promptTokens: 500, completionTokens: 400, totalTokens: 900 },
        };
      },
    });

    const res = await runnerRef.runCard({
      projectPath: projectRoot,
      role: 'research',
      protocolOverride: 'antigravity-cli',
      systemPrompt: '你是外部研究协作者。',
      userPrompt: `FIRST_QUESTION_ANCHOR：请深挖雾港条约与北方联盟燃料命脉。${'背景设定补充。'.repeat(400)}`,
      maxSteeringTurns: 7,
      traceContext: { cardId: 'card-ally-8t' },
    });

    expect(res.turnsExecuted).toBe(7);
    expect(observedTurns).toHaveLength(7);
    const lastTurn = observedTurns.at(-1)!;
    expect(lastTurn.totalBytes).toBeLessThanOrEqual(DI_ALLY_HISTORY_MAX_BYTES);
    const historyJoined = lastTurn.history.map((m) => historyMsgText(m)).join('\n');
    expect(historyJoined).toContain('FIRST_QUESTION_ANCHOR');
    expect(historyJoined).toContain('追问与回复压缩摘要');
    expect(historyJoined).toContain('ALLY_REPLY_TURN_6');
    expect(historyJoined).toContain('ALLY_REPLY_TURN_5');
  });

  it('caps Sister coreStableSections <= 120 KB, late-steer <= 140 KB, and R40 consult <= 140 KB', async () => {
    // (a) Sister coreStableSections > 150 KB + steerSection > 20 KB still <= 120 KB and stablePrefix byte-identical
    const hugeNovel = `NOVEL_CORE_HEAD：${'超长小说设定与认知门禁正文内容。'.repeat(3_500)}`; // ~168 KB
    const hugeSteer = `## 作者实时补充指令\n${'高优先级补充说明。'.repeat(1_000)}`;
    const r1 = buildSisterColumnarTurnPrompt({
      rootQuestion: 'ROOT_Q_SENTINEL',
      cardId: 'card-core-cap',
      sisterId: 'lore-keeper',
      sisterPersona: '设定考据官',
      question: 'CARD_Q_SENTINEL',
      novelContextMarkdown: hugeNovel,
      round: 1,
      maxEvidenceRounds: 4,
      isFinalRound: false,
      toolTraceCount: 0,
      steerSection: hugeSteer,
      roundTranscriptParts: [],
    });
    const r2 = buildSisterColumnarTurnPrompt({
      rootQuestion: 'ROOT_Q_SENTINEL',
      cardId: 'card-core-cap',
      sisterId: 'lore-keeper',
      sisterPersona: '设定考据官',
      question: 'CARD_Q_SENTINEL',
      novelContextMarkdown: hugeNovel,
      round: 2,
      maxEvidenceRounds: 4,
      isFinalRound: false,
      toolTraceCount: 1,
      steerSection: hugeSteer,
      roundTranscriptParts: ['### [第 1 轮 · recall_story]\n已补充核验一条证据。'],
    });
    expect(utf8ByteLength(r1.fullText)).toBeLessThanOrEqual(SISTER_USER_PROMPT_MAX_BYTES);
    expect(utf8ByteLength(r2.fullText)).toBeLessThanOrEqual(SISTER_USER_PROMPT_MAX_BYTES);
    expect(r1.stablePrefix).toBe(r2.stablePrefix);
    expect(r1.fullText).toContain('ROOT_Q_SENTINEL');
    expect(r1.fullText).toContain('CARD_Q_SENTINEL');

    // (b) Sister late-steer prompt cap <= 140 KB
    const lateSteerPrompt = buildBudgetedSisterLateSteerPrompt({
      baseUserPrompt: `BASE_CTX_ANCHOR\n${'基线考据上下文。'.repeat(4_500)}`, // ~108 KB
      finalBody: `DRAFT_ANCHOR\n${'初稿正文分析段落。'.repeat(4_500)}`, // ~121 KB
      steerLines: ['- [correct] MUST_KEEP_LATE_STEER：修正煤栈存量数字为三万吨'],
      systemBytes: 6_000,
    });
    expect(utf8ByteLength(lateSteerPrompt) + 6_000).toBeLessThanOrEqual(
      DI_SISTER_FOLLOWUP_MAX_BYTES,
    );
    expect(lateSteerPrompt).toContain('MUST_KEEP_LATE_STEER');

    // (c) R40 sidecar consultation under Antigravity ACP with oversized card + 4 x 35 KB prior consultations + 80 KB retrieval <= 140 KB
    mockModelConfig = AGY_ACP_CONFIG;
    const projectRoot = makeTempProject('closure-di-r40-utf8-');
    const store = getDeepInquiryStore(projectRoot);
    const runId = 'run-r40-utf8';
    const nowMs = Date.now();
    store.insertRun({
      summary: {
        runId,
        projectPath: projectRoot,
        slug: 'r40-utf8-test',
        mode: 'research',
        title: 'R40 超长追问预算测试',
        rootQuestion: '核查雾港协议暗线',
        genrePreset: 'auto',
        scalePreset: 'light',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 1,
        artifactDirRelPath: '.closure/inquiry/runs/run-r40-utf8',
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 0,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      },
      config: {
        depth: 1,
        sisterParallel: 2,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });
    const bigCardMd = `# 专家卡（R40_CARD_ANCHOR）\n## 核心结论\n关键结论保留。\n## 正文\n${'已封存长篇实证正文。'.repeat(2_800)}`;
    const sealed = sealCardDeliveryOnDisk({
      projectPath: projectRoot,
      artifactDirRelPath: '.closure/inquiry/runs/run-r40-utf8',
      cardId: 'card-r40-1',
      markdown: bigCardMd,
    });
    store.upsertCard(
      {
        cardId: 'card-r40-1',
        runId,
        nodeId: 'node-root',
        sisterId: 'lore',
        sisterPersona: '考据官',
        question: '雾港协议细节',
        status: 'completed',
        deliveryRelPath: sealed.deliveryRelPath,
        deliverySha256: sealed.deliverySha256,
        deliveryBytes: sealed.deliveryBytes,
        updatedAtMs: Date.now(),
      },
      0,
    );
    for (let i = 1; i <= 4; i += 1) {
      store.insertConsultation({
        consultationId: `cons-${i}`,
        cardId: 'card-r40-1',
        runId,
        question: `历史追问-${i}（PRIOR_Q_${i}）`,
        answerMarkdown: `历史回复-${i}（PRIOR_A_${i}）：${'详细历史追问解答正文。'.repeat(1_200)}`, // ~36 KB each!
        createdAtMs: Date.now() + i,
      });
    }
    mockRetrievalMarkdown = `### recall_story(search)\n${'- **[canon]** 关联检索正文。\n'.repeat(2_500)}`;

    let capturedR40Total = 0;
    let capturedR40User = '';
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        capturedR40User = input.userPrompt;
        capturedR40Total = utf8ByteLength(input.systemPrompt) + utf8ByteLength(input.userPrompt);
        return {
          text: 'R40 追问解答完成。',
          inputTokens: 300,
          outputTokens: 80,
          totalTokens: 380,
          modelLabel: 'mock:r40',
          supportsVision: false,
        };
      },
    });

    const consultRes = await consultCompletedSisterCard({
      projectPath: projectRoot,
      runId,
      cardId: 'card-r40-1',
      question: 'CURRENT_R40_QUESTION：请指出第四轮追问中的关键时间锚点',
    });
    expect(consultRes.ok).toBe(true);
    expect(capturedR40Total).toBeLessThanOrEqual(DI_SISTER_FOLLOWUP_MAX_BYTES);
    expect(capturedR40User).toContain('CURRENT_R40_QUESTION');
    expect(capturedR40User).toContain('PRIOR_A_4');
  });

  it('enforces modelDriver unified Antigravity ACP entry guard <= 155 KB total and <= 96 KB system', async () => {
    const projectRoot = makeTempProject('closure-di-driver-acp-');
    mockModelConfig = {
      keys: [
        {
          id: 'key-agy-acp',
          name: 'Built-in AGY ACP',
          protocol: 'antigravity-cli',
          baseUrl: '',
          apiKey: '',
          models: [
            { id: 'gemini-4-neon-high', alias: 'Neon High', capability: 'text', enabled: true },
          ],
        },
      ],
    };

    const capturedNativeInputs: PiNativeOneShotInput[] = [];
    __setNativeRoutingPortsForTest({
      supportsNativeModel: async () => false,
      supportsExternalModel: async (ref: { keyId: string }) => ref.keyId === 'key-agy-acp',
      runNativeOneShot: async (input: PiNativeOneShotInput) => {
        capturedNativeInputs.push(input);
        return {
          nativeEntryId: 'entry-acp-guard-1',
          replayed: false,
          content: 'ACP_GUARDED_OK',
          modelRef: input.modelRef!,
          usage: { promptTokens: 800, completionTokens: 40, totalTokens: 840 },
        };
      },
    } as unknown as NativeDialoguePorts);

    const hugeSystem = `## 核心红队审校协议\nCRITIQUE_PROTOCOL_KEEP\n\n## 庞大背景清单\n${'背景冗余清单项。'.repeat(5_500)}`; // ~132 KB
    const hugeUser = `## 审校目标\nCRITIQUE_TARGET_KEEP\n\n## 全部待审内容\n${'长篇待审推演草稿段落。'.repeat(7_500)}`; // ~225 KB
    expect(utf8ByteLength(hugeSystem)).toBeGreaterThan(DI_ACP_SYSTEM_MAX_BYTES);
    expect(utf8ByteLength(hugeSystem) + utf8ByteLength(hugeUser)).toBeGreaterThan(300_000);

    const res = await getDeepInquiryModelDriver().complete({
      projectPath: projectRoot,
      role: 'review',
      roleModels: { reviewModelKey: 'key-agy-acp::gemini-4-neon-high' },
      systemPrompt: hugeSystem,
      userPrompt: hugeUser,
      maxOutputTokens: 2048,
    });

    expect(res.text).toBe('ACP_GUARDED_OK');
    expect(capturedNativeInputs).toHaveLength(1);
    const sent = capturedNativeInputs[0]!;
    const sentSystem = sent.systemPrompt ?? '';
    const sentUser =
      typeof sent.userContent === 'string' ? sent.userContent : JSON.stringify(sent.userContent);
    const sentSysBytes = utf8ByteLength(sentSystem);
    const sentTotalBytes = sentSysBytes + utf8ByteLength(sentUser);
    expect(sentSysBytes).toBeLessThanOrEqual(DI_ACP_SYSTEM_MAX_BYTES);
    expect(sentTotalBytes).toBeLessThanOrEqual(DI_ACP_SINGLE_TURN_MAX_BYTES);
    expect(sentSystem).toContain('CRITIQUE_PROTOCOL_KEEP');
    expect(sentUser).toContain('CRITIQUE_TARGET_KEEP');
    expect(sentSystem).not.toContain('\uFFFD');
    expect(sentUser).not.toContain('\uFFFD');
  });

  it('handles extreme edge cases: 200-section tight budget, atomic multi-paragraph R40 records, suffix protection, metadata/alternation in Ally history, monotonic Map-Reduce, and KV dual-watermark + reverse fold', async () => {
    // 1. budgetMarkdownSectionsUtf8: 200 sections in 300 B budget never returns empty and prioritizes core section
    const manySections = [
      ...Array.from({ length: 199 }, (_, i) => `## 普通章节-${i + 1}\n普通背景内容段落-${i + 1}`),
      '## 核心结论\nPRIORITY_CORE_MUST_SURVIVE：关键铁律。',
    ].join('\n\n');
    const tightMd = budgetMarkdownSectionsUtf8(manySections, 300, /^##\s+.*核心结论/);
    expect(tightMd.length).toBeGreaterThan(0);
    expect(utf8ByteLength(tightMd)).toBeLessThanOrEqual(300);
    expect(tightMd).toContain('核心结论');

    // 2. buildBudgetedSisterLateSteerPrompt: respects huge systemBytes (no 4000 B floor overflow) and protects steerLines
    const tightLateSteer = buildBudgetedSisterLateSteerPrompt({
      baseUserPrompt: '基线背景'.repeat(3_000),
      finalBody: '初稿正文'.repeat(3_000),
      steerLines: ['- [correct] STEER_MUST_SURVIVE'],
      systemBytes: 138_500,
      maxBytes: 140_000,
    });
    expect(utf8ByteLength(tightLateSteer) + 138_500).toBeLessThanOrEqual(140_000);
    expect(tightLateSteer).toContain('STEER_MUST_SURVIVE');

    // 3. buildBudgetedR40ConsultPrompt: atomic multi-paragraph priorConsults + suffix question protection under tight budget
    const r40Tight = buildBudgetedR40ConsultPrompt({
      rootQuestion: '根问题',
      rulesSummary: '规则'.repeat(1_000),
      retrievalLabel: 'recall_story',
      retrievalMarkdown: '### recall_story\n' + '- 条目。\n'.repeat(2_000),
      cardShaPrefix: 'abc123def456',
      cardContext: '# 卡片\n' + '封存内容。'.repeat(2_000),
      priorConsults: [
        { question: 'OLD_Q_1', answerMarkdown: 'OLD_A1_P1\n\nOLD_A1_P2_ORPHAN_CHECK' },
        { question: 'NEW_Q_2', answerMarkdown: 'NEW_A2_P1\n\nNEW_A2_P2' },
      ],
      question: 'FINAL_AUTHOR_QUESTION_MUST_NOT_TRUNCATE',
      systemBytes: 137_000,
      maxBytes: 140_000,
    });
    expect(utf8ByteLength(r40Tight) + 137_000).toBeLessThanOrEqual(140_000);
    expect(r40Tight).toContain('FINAL_AUTHOR_QUESTION_MUST_NOT_TRUNCATE');
    if (r40Tight.includes('OLD_A1_P2_ORPHAN_CHECK')) {
      expect(r40Tight).toContain('OLD_Q_1');
    }

    // 4. budgetAllyTurnHistory: preserves toolCalls/reasoningSignature/structured content, turn numbering = 第 2 轮, pair alternation, tiny maxBytes
    const structuredHistory: PiNativeHistoryMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'TURN1_STRUCTURED_USER' }] },
      {
        role: 'assistant',
        content: 'TURN1_ASST_REPLY',
        reasoning: 'hidden-thought',
        reasoningSignature: 'sig-turn1',
        toolCalls: [{ id: 'tc1', name: 'doc_find', arguments: '{"q":"a"}' }],
      },
      { role: 'user', content: `TURN2_Q ${'长问'.repeat(2_000)}` },
      { role: 'assistant', content: `TURN2_A ${'长答'.repeat(4_000)}` },
      { role: 'user', content: `TURN3_Q ${'长问'.repeat(2_000)}` },
      { role: 'assistant', content: `TURN3_A ${'长答'.repeat(4_000)}` },
      { role: 'user', content: `TURN4_Q ${'长问'.repeat(2_000)}` },
      { role: 'assistant', content: `TURN4_A ${'长答'.repeat(4_000)}` },
      { role: 'user', content: 'TURN5_RECENT_Q' },
      {
        role: 'assistant',
        content: 'TURN5_RECENT_A',
        reasoningSignature: 'sig-turn5',
        toolCalls: [{ id: 'tc5', name: 'recall_story', arguments: '{"q":"b"}' }],
      },
    ];
    const budgetedAlly = budgetAllyTurnHistory({
      systemPrompt: 'sys',
      history: structuredHistory,
      currentUserPrompt: 'TURN6_NOW',
      maxBytes: 24_000,
    });
    const firstMsg = budgetedAlly.history[0];
    expect(firstMsg?.role === 'user' && Array.isArray(firstMsg.content)).toBe(true);
    const t1Asst = budgetedAlly.history[1];
    expect(t1Asst?.role === 'assistant' ? t1Asst.reasoningSignature : '').toBe('sig-turn1');
    expect(t1Asst?.role === 'assistant' ? t1Asst.toolCalls?.[0]?.name : '').toBe('doc_find');
    const summaryTurn = budgetedAlly.history.find(
      (m) =>
        m.role !== 'tool' && typeof m.content === 'string' && m.content.includes('早先第 2 轮'),
    );
    expect(summaryTurn).toBeTruthy();
    for (let i = 0; i < budgetedAlly.history.length; i += 1) {
      expect(budgetedAlly.history[i]!.role).toBe(i % 2 === 0 ? 'user' : 'assistant');
    }
    const tinyAlly = budgetAllyTurnHistory({
      systemPrompt: 'sys',
      history: structuredHistory,
      currentUserPrompt: 'NOW',
      maxBytes: 500,
    });
    expect(
      utf8ByteLength(tinyAlly.systemPrompt) +
        tinyAlly.history.reduce((s, m) => s + utf8ByteLength(historyMsgText(m)), 0) +
        utf8ByteLength(tinyAlly.currentUserPrompt),
    ).toBeLessThanOrEqual(500);

    // 5. Monotonic Map-Reduce fan-in when every single card approaches batchCap (~110 KB each)
    const jumboCards = Array.from(
      { length: 6 },
      (_, i) =>
        `# 巨型卡-${i + 1}\n## 核心结论\n结论-${i + 1}\n## 正文\n${'长考据正文。'.repeat(6_000)}`,
    );
    let maxJumboCall = 0;
    const jumboRes = await synthesizeFinalReportWithMapReduce({
      rootQuestion: '巨型单卡收敛测试',
      cardsFullTexts: jumboCards,
      reportSystem: '综合主笔',
      invokeModel: async ({ systemPrompt, userPrompt, idempotencySuffix }) => {
        maxJumboCall = Math.max(
          maxJumboCall,
          utf8ByteLength(systemPrompt) + utf8ByteLength(userPrompt),
        );
        return idempotencySuffix === 'final-report' ? '# 最终汇总OK' : `摘要-${idempotencySuffix}`;
      },
    });
    expect(jumboRes.text).toContain('最终汇总OK');
    expect(jumboRes.mapRounds).toBeLessThan(jumboCards.length);
    expect(maxJumboCall).toBeLessThanOrEqual(DI_READING_MAX_BYTES);

    // 6. KV helpers: multimodal array measurement + reverse-order Watermark 2 folding preserving messages[1]
    const reverseFoldMsgs: GenerationMessage[] = [
      { role: 'system', content: 'sys' },
      {
        role: 'user',
        content: [{ type: 'text', text: `EARLY_GOAL_KV_PREFIX ${'设定。'.repeat(1_500)}` }],
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        role: 'assistant' as const,
        content: `MID_ASST_${idx + 1} ${'多轮分析正文。'.repeat(1_200)}`,
      })),
      { role: 'user', content: 'TAIL_U' },
      { role: 'assistant', content: 'TAIL_A' },
    ];
    const kvRes = foldBranchMessagesSteppedInPlace(reverseFoldMsgs);
    expect(kvRes.foldedCount).toBeGreaterThan(0);
    expect(kvRes.totalBytes).toBeLessThanOrEqual(260_000);
    // messages[1] stays intact because folding later middle turns already brought total below 260 KB
    expect(Array.isArray(reverseFoldMsgs[1]?.content)).toBe(true);
  });

  it('does NOT downgrade non-ACP 1M HTTP or claude-code-cli runs to 135 KB / 140 KB Antigravity ACP limits', async () => {
    // 1. claude-code-cli AllyCardRunner preserves >140 KB history without ACP trimming
    const claudeProject = makeTempProject('closure-di-claude-pass-');
    mockModelConfig = {
      keys: [
        {
          id: 'key-claude-cli',
          name: 'Claude Code CLI',
          protocol: 'claude-code-cli',
          baseUrl: '',
          apiKey: '',
          models: [{ id: 'claude-opus-4-6', alias: 'Opus', capability: 'text', enabled: true }],
        },
      ],
    };
    let maxClaudeBytes = 0;
    const claudeRunner: AllyCardRunner = new AllyCardRunner({
      readConfig: () => mockModelConfig,
      readCliConsent: () => ({ state: 'ok' }),
      readAgyTextAgentConsent: () => ({ enabled: true }) as never,
      runOneShot: async (req) => {
        const turn = req.attempt ?? 1;
        maxClaudeBytes = Math.max(
          maxClaudeBytes,
          measureOneShotBytes({ system: req.system, history: req.history, user: req.user }),
        );
        if (turn < 4) {
          claudeRunner.enqueueSteer(claudeProject, 'card-claude-big', {
            intent: 'follow_up',
            message: `CLAUDE_STEER_${turn + 1}`,
          });
        }
        return {
          nativeEntryId: `claude-t${turn}`,
          replayed: false,
          content: `CLAUDE_REPLY_${turn}：${'详尽分析正文。'.repeat(2_800)}`, // ~59 KB per turn -> >180 KB by turn 4
          modelRef: req.modelRef,
          usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
        };
      },
    });
    const claudeRes = await claudeRunner.runCard({
      projectPath: claudeProject,
      role: 'research',
      protocolOverride: 'claude-code-cli',
      systemPrompt: 'Claude 研究员',
      userPrompt: 'CLAUDE_FIRST_Q',
      maxSteeringTurns: 4,
      traceContext: { cardId: 'card-claude-big' },
    });
    expect(claudeRes.turnsExecuted).toBe(4);
    expect(maxClaudeBytes).toBeGreaterThan(DI_ALLY_HISTORY_MAX_BYTES);

    // 2. Direct 1M HTTP Deep Reading keeps >140 KB context instead of ACP 140 KB cap
    mockModelConfig = HTTP_1M_CONFIG;
    const httpProject = makeTempProject('closure-di-http-read-');
    const derivedDir = path.join(httpProject, 'materials', '.derived');
    mkdirSync(derivedDir, { recursive: true });
    writeFileSync(
      path.join(derivedDir, 'http-book.md'),
      `# 长卷\n[印刷 p.1]\n${'直连百万上下文长篇史料正文。'.repeat(2_500)}`,
      'utf8',
    );
    mockRetrievalMarkdown = `### recall_story(search)\n${'- **[canon]** 直连检索长段。\n'.repeat(3_500)}`;
    let httpReadBytes = 0;
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        httpReadBytes = utf8ByteLength(input.systemPrompt) + utf8ByteLength(input.userPrompt);
        return {
          text: '直连 1M 共读完成。',
          inputTokens: 1000,
          outputTokens: 100,
          totalTokens: 1100,
          modelLabel: 'key-http-1m:gpt-1m',
          supportsVision: false,
        };
      },
    });
    const docs = docList(httpProject);
    const readRes = await startDeepReadingSession({
      projectPath: httpProject,
      title: '1M HTTP 不降质测试',
      docIds: [docs[0]!.docId],
      initialAction: 'overview',
    });
    expect(readRes.ok).toBe(true);
    expect(httpReadBytes).toBeGreaterThan(DI_READING_MAX_BYTES);

    // 3. Direct 1M HTTP final report synthesis with 200 KB cards runs directly (0 map rounds) under 600 KB threshold
    const mediumCards = Array.from(
      { length: 8 },
      (_, i) => `# 卡-${i + 1}\n${'中长实证正文。'.repeat(1_200)}`,
    );
    expect(utf8ByteLength(mediumCards.join('\n\n'))).toBeGreaterThan(150_000);
    const httpSynth = await synthesizeFinalReportWithMapReduce({
      rootQuestion: '1M HTTP 直接综合测试',
      cardsFullTexts: mediumCards,
      reportSystem: '主笔',
      directMaxBytes: DI_NON_ACP_REPORT_DIRECT_MAX_BYTES,
      maxCallBytes: DI_NON_ACP_REPORT_DIRECT_MAX_BYTES + 40_000,
      invokeModel: async () => '# 1M 直出报告',
    });
    expect(httpSynth.mapRounds).toBe(0);
    expect(httpSynth.text).toContain('1M 直出报告');
  });
});
