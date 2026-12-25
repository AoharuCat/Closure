import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DeepInquiryRunSummary,
  InquiryContradictionView,
  ResolvedModel,
} from '@closure/shared-contracts';
import { createPinoLogSanitizer } from '@closure/shared-contracts/logging/sanitize';
import { LOCAL_LOG_EVENT_NAMES } from '@closure/shared-contracts/logging/eventNames';

const { loggerWarnSpy, searchCraftSpy, getProjectMock } = vi.hoisted(() => ({
  loggerWarnSpy: vi.fn(),
  searchCraftSpy: vi.fn(async () => [
    {
      craftId: 'craft-1',
      craftType: 'worldbuilding',
      sourceKind: 'bundled',
      name: '冷硬筹码与日常反差',
      bodyText: '在高危世界观下保留日常温馨反差，需明确代价边界。',
      score: 0.9,
    },
  ]),
  getProjectMock: vi.fn(() => ({ projectId: 'proj-w12-01' })),
}));

vi.mock('../main/logger', () => ({
  getLogger: () => ({
    warn: loggerWarnSpy,
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({ keys: [], defaultModel: undefined }),
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));

vi.mock('../main/db/projectRepository', () => ({
  getProject: getProjectMock,
  listProjects: () => [],
}));

vi.mock('../main/db/closureCraftRetrieval', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/db/closureCraftRetrieval')>();
  return {
    ...actual,
    searchCraft: searchCraftSpy,
  };
});

import {
  createInquiryRun,
  getInquiryRunDetail,
  submitInquiryAuthorDecision,
  waitForInquiryRunIdle,
} from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  projectFinalReportsAndSources,
  sealCardDeliveryOnDisk,
} from '../main/runtime/deepInquiry/markdownProjector';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '../main/runtime/deepInquiry/modelDriver';
import { executeDeepInquiryReadonlyRetrievalTool } from '../main/runtime/deepInquiry/novelContextTools';
import { subscribeDeepInquiryEvents } from '../main/runtime/deepInquiry/eventBus';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '../main/runtime/deepInquiry/sqliteStore';
import { allowPath, revokePath } from '../main/core/pathGuard';
import {
  rerankCandidates,
  resetRerankResolutionWarningDedupeForTests,
  setLocalRerankResolver,
} from '../main/db/closureRerank';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-w12-inquiry-'));
  allowPath(dir);
  tempDirs.push(dir);
  return dir;
}

function makeStubRemoteRerankModel(): ResolvedModel {
  return {
    keyId: 'k-rerank',
    modelId: 'rerank-remote-stub',
    protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:0',
    apiKey: 'stub',
    capability: 'rerank',
  };
}

afterEach(() => {
  setDeepInquiryModelDriverForTests(null);
  closeAllDeepInquiryStores();
  setLocalRerankResolver(() => null);
  resetRerankResolutionWarningDedupeForTests();
  loggerWarnSpy.mockClear();
  searchCraftSpy.mockClear();
  getProjectMock.mockClear();
});

afterAll(() => {
  closeAllDeepInquiryStores();
  for (const dir of tempDirs) {
    revokePath(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp file lock race.
    }
  }
});

describe('Wave 12 Track 3: DeepInquiry backend fixes & Local Reranker enablement', () => {
  it('1. backfills cleaned sealedBodyMarkdown on completed cards with SHA-256 and dual-track filtering', () => {
    const projectRoot = makeTempProject();
    const store = getDeepInquiryStore(projectRoot);
    const now = Date.now();
    const runId = 'inq-sealed-body-test';
    const artifactDirRelPath = 'research/20261129-sealed-body';

    store.insertRun({
      summary: {
        runId,
        projectPath: projectRoot,
        slug: 'sealed-body',
        mode: 'research',
        title: '封存正文回填校验',
        rootQuestion: '验证卡片封存正文清洗与双轨过滤',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'light',
        status: 'completed',
        currentPhase: 'report',
        dualLoopRound: 0,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 120,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath,
        createdAtMs: now,
        updatedAtMs: now,
      },
      config: {
        depth: 1,
        sisterParallel: 2,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
      },
    });

    const card1Doc = [
      '# 规则推演师（`card-clean-1`）',
      '',
      '> **追问**：能源代价如何与日常基调共存？',
      '> **协作者通道**：`native`',
      '',
      '## 核心结论',
      '1. 将能源消耗限定在高压任务区，日常城镇保持低烈度轻松互动。',
      '2. 关键转折再显露晶化症代价，形成张力反差。',
      '',
      '```json',
      '{"summary":"简短摘要","citations":[]}',
      '```',
      '',
    ].join('\n');
    const sealed1 = sealCardDeliveryOnDisk({
      projectPath: projectRoot,
      artifactDirRelPath,
      cardId: 'card-clean-1',
      markdown: card1Doc,
    });
    store.upsertCard({
      cardId: 'card-clean-1',
      runId,
      nodeId: 'node-1',
      sisterId: 'rule-architect',
      sisterPersona: '规则推演师',
      question: '能源代价如何与日常基调共存？',
      status: 'completed',
      deliveryRelPath: sealed1.deliveryRelPath,
      deliverySha256: sealed1.deliverySha256,
      deliveryBytes: sealed1.deliveryBytes,
      summaryExcerpt: '仅一句话摘要',
      updatedAtMs: now,
    });

    const card2Doc = [
      '# 篡改测试员（`card-tampered-2`）',
      '',
      '> **追问**：校验磁盘篡改是否被拒',
      '',
      '原始可信正文',
    ].join('\n');
    const sealed2 = sealCardDeliveryOnDisk({
      projectPath: projectRoot,
      artifactDirRelPath,
      cardId: 'card-tampered-2',
      markdown: card2Doc,
    });
    store.upsertCard({
      cardId: 'card-tampered-2',
      runId,
      nodeId: 'node-2',
      sisterId: 'tamper-check',
      sisterPersona: '篡改测试员',
      question: '校验磁盘篡改是否被拒',
      status: 'completed',
      deliveryRelPath: sealed2.deliveryRelPath,
      deliverySha256: sealed2.deliverySha256,
      deliveryBytes: sealed2.deliveryBytes,
      summaryExcerpt: '篡改摘要',
      updatedAtMs: now,
    });
    writeFileSync(
      path.join(projectRoot, sealed2.deliveryRelPath),
      `${card2Doc}\n被篡改内容`,
      'utf8',
    );

    const card3Doc = [
      '# 双轨守门员（`card-adult-fence-3`）',
      '',
      '> **追问**：检测成人围栏剥离',
      '',
      '公开可见段落：猫娘在酒馆擦杯子。',
      '',
      '<!-- ADULT_ONLY -->',
      '这里是不应在全龄轨出现的受限成人设定段。',
      '<!-- /ADULT_ONLY -->',
      '',
      '结尾公开段落：夜风吹过窗台。',
    ].join('\n');
    const sealed3 = sealCardDeliveryOnDisk({
      projectPath: projectRoot,
      artifactDirRelPath,
      cardId: 'card-adult-fence-3',
      markdown: card3Doc,
    });
    store.upsertCard({
      cardId: 'card-adult-fence-3',
      runId,
      nodeId: 'node-3',
      sisterId: 'dual-track',
      sisterPersona: '双轨守门员',
      question: '检测成人围栏剥离',
      status: 'completed',
      deliveryRelPath: sealed3.deliveryRelPath,
      deliverySha256: sealed3.deliverySha256,
      deliveryBytes: sealed3.deliveryBytes,
      summaryExcerpt: '双轨摘要',
      updatedAtMs: now,
    });

    // Default project has allowAdult === false (all_ages)
    const detail = getInquiryRunDetail({ projectPath: projectRoot, runId });
    expect(detail.ok).toBe(true);

    const c1 = detail.cards.find((c) => c.cardId === 'card-clean-1')!;
    expect(c1.sealedBodyMarkdown).toBeDefined();
    expect(c1.sealedBodyMarkdown).toContain('## 核心结论');
    expect(c1.sealedBodyMarkdown).toContain('形成张力反差');
    expect(c1.sealedBodyMarkdown).not.toContain('# 规则推演师');
    expect(c1.sealedBodyMarkdown).not.toContain('**追问**');
    expect(c1.sealedBodyMarkdown).not.toContain('**协作者通道**');
    expect(c1.sealedBodyMarkdown).not.toContain('```json');
    expect(c1.sealedBodyMarkdown).not.toContain('"citations"');

    const c2 = detail.cards.find((c) => c.cardId === 'card-tampered-2')!;
    expect(c2.sealedBodyMarkdown).toBeUndefined();

    const c3 = detail.cards.find((c) => c.cardId === 'card-adult-fence-3')!;
    expect(c3.sealedBodyMarkdown).toBeDefined();
    expect(c3.sealedBodyMarkdown).toContain('公开可见段落');
    expect(c3.sealedBodyMarkdown).not.toContain('受限成人设定段');

    // Card with restricted R18 frontmatter must fail-closed (no sealedBodyMarkdown returned on all_ages track)
    const card4Doc = ['---', 'rating_scope: adult_only', '---', '', '仅成人轨可见内容'].join('\n');
    const sealed4 = sealCardDeliveryOnDisk({
      projectPath: projectRoot,
      artifactDirRelPath,
      cardId: 'card-adult-fm-4',
      markdown: card4Doc,
    });
    store.upsertCard({
      cardId: 'card-adult-fm-4',
      runId,
      nodeId: 'node-4',
      sisterId: 'adult-fm',
      sisterPersona: '成人前导卡',
      question: '测试成人 frontmatter 拦截',
      status: 'completed',
      deliveryRelPath: sealed4.deliveryRelPath,
      deliverySha256: sealed4.deliverySha256,
      deliveryBytes: sealed4.deliveryBytes,
      summaryExcerpt: '普通摘要',
      updatedAtMs: now,
    });
    const detail2 = getInquiryRunDetail({ projectPath: projectRoot, runId });
    const c4 = detail2.cards.find((c) => c.cardId === 'card-adult-fm-4')!;
    expect(c4.sealedBodyMarkdown).toBeUndefined();

    // BLOCKING-1 regression: inline ordinary ```json example block + prose between fences MUST survive; only trailing protocol JSON footer is stripped
    const card5Doc = [
      '# 架构示例师（`card-inline-json-5`）',
      '',
      '> **追问**：给出设定数据结构示例并解释约束',
      '',
      '## 数据结构示例',
      '```json',
      '{',
      '  "faction": "炼金枢密院",',
      '  "summary": "正文普通 JSON 示例字段，不应被误删"',
      '}',
      '```',
      '',
      '## 关键正文段落（位于两个 JSON 块之间）',
      '这段中间正文必须完整保留，绝不能被跨围栏正则吞掉！',
      '',
      '```json',
      '{"summary":"末尾协议摘要","citations":[]}',
      '```',
      '',
    ].join('\n');
    const sealed5 = sealCardDeliveryOnDisk({
      projectPath: projectRoot,
      artifactDirRelPath,
      cardId: 'card-inline-json-5',
      markdown: card5Doc,
    });
    store.upsertCard({
      cardId: 'card-inline-json-5',
      runId,
      nodeId: 'node-5',
      sisterId: 'inline-json-check',
      sisterPersona: '架构示例师',
      question: '给出设定数据结构示例并解释约束',
      status: 'completed',
      deliveryRelPath: sealed5.deliveryRelPath,
      deliverySha256: sealed5.deliverySha256,
      deliveryBytes: sealed5.deliveryBytes,
      summaryExcerpt: '示例摘要',
      updatedAtMs: now,
    });
    const detail3 = getInquiryRunDetail({ projectPath: projectRoot, runId });
    const c5 = detail3.cards.find((c) => c.cardId === 'card-inline-json-5')!;
    expect(c5.sealedBodyMarkdown).toBeDefined();
    expect(c5.sealedBodyMarkdown).toContain('"faction": "炼金枢密院"');
    expect(c5.sealedBodyMarkdown).toContain('正文普通 JSON 示例字段，不应被误删');
    expect(c5.sealedBodyMarkdown).toContain('这段中间正文必须完整保留，绝不能被跨围栏正则吞掉！');
    expect(c5.sealedBodyMarkdown).not.toContain('末尾协议摘要');
    expect(c5.sealedBodyMarkdown).not.toContain('"citations"');
  });

  it('2 & 3. prevents duplicate supplement cards across Round 1 -> Round 2 (re-runs red-team review) and makes submitInquiryAuthorDecision non-blocking', async () => {
    const projectRoot = makeTempProject();
    let reviewCalls = 0;
    let secondReviewSawSupplementDigest = false;

    let releaseDivergence!: () => void;
    const divergenceGate = new Promise<void>((resolve) => {
      releaseDivergence = resolve;
    });
    let divergenceStarted = false;

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          return {
            text: JSON.stringify({
              subtasks: [
                {
                  title: '能源代价体系',
                  question: '能源即绝症的规则边界是什么？',
                  sisterId: 'rule-architect',
                  sisterPersona: '规则推演师',
                },
                {
                  title: '日常种田氛围',
                  question: '猫娘日常种田线如何维持轻松感？',
                  sisterId: 'tone-keeper',
                  sisterPersona: '基调设计师',
                },
              ],
            }),
            inputTokens: 100,
            outputTokens: 80,
            totalTokens: 180,
            modelLabel: 'mock:plan',
            supportsVision: false,
          };
        }

        if (input.role === 'research') {
          if (input.userPrompt.includes('核实并消解争议')) {
            return {
              text: '### 回流补查实证结论\n经核查，储备账册与战备记录已对齐，无事实冲突。',
              inputTokens: 120,
              outputTokens: 90,
              totalTokens: 210,
              modelLabel: 'mock:supp-card',
              supportsVision: false,
            };
          }
          return {
            text: '### 初轮调研结论\n已梳理核心规则、日常节奏与关键冲突。',
            inputTokens: 120,
            outputTokens: 90,
            totalTokens: 210,
            modelLabel: 'mock:research',
            supportsVision: false,
          };
        }

        if (input.role === 'review') {
          // Semantic CoverageMapAudit (Misaka Presuppose) also runs on the 'review' role at report time;
          // keep red-team critique call count strictly scoped to red-team rounds.
          if (input.systemPrompt.includes('CoverageMapAudit')) {
            return {
              text: JSON.stringify({ symptoms: [], blindSpots: [] }),
              inputTokens: 100,
              outputTokens: 30,
              totalTokens: 130,
              modelLabel: 'mock:coverage-audit',
              supportsVision: false,
            };
          }
          reviewCalls += 1;
          if (reviewCalls === 1) {
            return {
              text: JSON.stringify({
                contradictions: [
                  {
                    category: 'fact_error',
                    severity: 'medium',
                    title: '能源储备账册口径差异',
                    claimA: { text: '公开年报显示仅剩三年', sourceRef: 'card-1' },
                    claimB: { text: '地下战备库另存三十年', sourceRef: 'card-2' },
                    recommendedDisposition: 'supplement_card',
                  },
                  {
                    category: 'fact_error',
                    severity: 'medium',
                    title: '商队航线停运时间不一致',
                    claimA: { text: '冬季停航三个月', sourceRef: 'card-1' },
                    claimB: { text: '全年通航', sourceRef: 'card-2' },
                    recommendedDisposition: 'supplement_card',
                  },
                  {
                    category: 'dramatic_tension',
                    severity: 'high',
                    title: '轻松种田与绝症代价的基调耦合',
                    claimA: { text: '轻松真百日常基调', sourceRef: 'card-2' },
                    claimB: { text: '冷硬筹码博弈与绝症代价', sourceRef: 'card-1' },
                    recommendedDisposition: 'escalate_to_author',
                  },
                ],
              }),
              inputTokens: 150,
              outputTokens: 120,
              totalTokens: 270,
              modelLabel: 'mock:red-team-r1',
              supportsVision: false,
            };
          }
          // Round 2 red-team review MUST run and see the supplement card content!
          if (input.userPrompt.includes('回流补查实证结论')) {
            secondReviewSawSupplementDigest = true;
          }
          return {
            text: JSON.stringify({ contradictions: [] }),
            inputTokens: 120,
            outputTokens: 40,
            totalTokens: 160,
            modelLabel: 'mock:red-team-r2',
            supportsVision: false,
          };
        }

        if (input.systemPrompt.includes('options') || input.userPrompt.includes('分歧方案')) {
          divergenceStarted = true;
          await divergenceGate;
          return {
            text: JSON.stringify({
              options: [
                {
                  title: '路线 A：温和日常为主',
                  summary: '前中段主打温馨反差',
                  pros: ['读者门槛低'],
                  cons: ['危机感后置'],
                },
                {
                  title: '路线 B：双轨张力并进',
                  summary: '明线轻松暗线冷硬',
                  pros: ['深度与甜度兼得'],
                  cons: ['节奏控制要求高'],
                },
              ],
            }),
            inputTokens: 120,
            outputTokens: 100,
            totalTokens: 220,
            modelLabel: 'mock:divergence',
            supportsVision: false,
          };
        }

        return {
          text: '# 故事圣经定稿报告\n\n已按作者拍板结论统一落盘。',
          inputTokens: 150,
          outputTokens: 120,
          totalTokens: 270,
          modelLabel: 'mock:report',
          supportsVision: false,
        };
      },
    });

    const created = await createInquiryRun({
      projectPath: projectRoot,
      title: '双闭环去重与非阻塞拍板验证',
      rootQuestion: '验证补查去重、红队复审重跑以及非阻塞提交',
      scalePreset: 'standard', // maxDualLoopRounds = 2
    });
    expect(created.ok).toBe(true);
    const runId = created.run!.runId;

    const paused = await waitForInquiryRunIdle(projectRoot, runId);
    expect(paused.run?.status).toBe('awaiting-author');
    // Red-team MUST have re-run after Round 1 supplement cards completed
    expect(reviewCalls).toBe(2);
    expect(secondReviewSawSupplementDigest).toBe(true);
    // Must NOT spawn duplicate Round 2 supplement cards for the same contradictions
    const suppCards = paused.cards.filter((c) => c.cardId.startsWith('card-redsupp-'));
    expect(suppCards).toHaveLength(2);
    expect(suppCards.every((c) => c.cardId.includes('-r1-'))).toBe(true);
    expect(paused.run?.dualLoopRound).toBe(1);

    const escalated = paused.contradictions.find(
      (c) => c.recommendedDisposition === 'escalate_to_author',
    )!;
    expect(escalated).toBeDefined();

    // Submit decision: MUST resolve immediately while divergenceGate is still blocked!
    const startedAt = Date.now();
    const submitted = await submitInquiryAuthorDecision({
      projectPath: projectRoot,
      runId,
      contradictionRulings: [
        {
          contradictionId: escalated.contradictionId,
          disposition: 'accept_and_revise',
          note: '收敛冷硬筹码，突出轻松种田体验。',
        },
      ],
    });
    const elapsedMs = Date.now() - startedAt;

    expect(submitted.ok).toBe(true);
    expect(submitted.detail?.run?.status).toBe('running');
    expect(elapsedMs).toBeLessThan(1_000);

    // Release blocked divergence step and verify run completes cleanly without re-running red-team
    releaseDivergence();
    const completed = await waitForInquiryRunIdle(projectRoot, runId);
    expect(divergenceStarted).toBe(true);
    expect(completed.run?.status).toBe('completed');
    expect(completed.run?.currentPhase).toBe('report');
    // Recovery from awaiting-author with no new supplement cards must NOT re-run red-team a 3rd time
    expect(reviewCalls).toBe(2);
    // Author ruled `accept_and_revise` on the dramatic_tension item -> must NOT appear in tension protection list
    expect(completed.narrativeReportMarkdown).not.toContain('戏剧张力源保护清单');
    expect(completed.narrativeReportMarkdown).toContain('修订补丁与设定对齐清单');
    expect(completed.narrativeReportMarkdown).toContain(escalated.title);
  });

  it('4. markdownProjector prioritizes authorRuling.disposition over initial category', () => {
    const projectRoot = makeTempProject();
    const artifactDirRelPath = 'research/20261129-projector-ruling';
    const now = Date.now();
    const summary: DeepInquiryRunSummary = {
      runId: 'inq-projector-test',
      projectPath: projectRoot,
      slug: 'projector-ruling',
      mode: 'research',
      title: '裁决优先投影校验',
      rootQuestion: '作者改判后报告分栏是否准确',
      genrePreset: 'worldbuilding-progressive',
      scalePreset: 'light',
      status: 'completed',
      currentPhase: 'report',
      dualLoopRound: 0,
      activeSistersCount: 0,
      unreadResults: 0,
      pendingAuthorDecisionCount: 0,
      tokensSettled: 10,
      unlimitedCeiling: true,
      leaseHealth: 'healthy',
      artifactDirRelPath,
      createdAtMs: now,
      updatedAtMs: now,
    };

    const contradictions: InquiryContradictionView[] = [
      {
        contradictionId: 'c-tension-to-revise',
        runId: summary.runId,
        nodeId: 'node-rt',
        category: 'dramatic_tension',
        severity: 'high',
        title: '种田轻松感与绝症设定的冲突',
        claimA: { text: '日常轻松种田' },
        claimB: { text: '能源即绝症代价' },
        recommendedDisposition: 'escalate_to_author',
        authorRuling: {
          disposition: 'accept_and_revise',
          note: '改为温和代价以贴合轻松种田',
          decidedAtMs: now,
        },
      },
      {
        contradictionId: 'c-fact-to-tension',
        runId: summary.runId,
        nodeId: 'node-rt',
        category: 'fact_error',
        severity: 'medium',
        title: '双主角对同一契约条款的刻意反差',
        claimA: { text: '契约明面条款' },
        claimB: { text: '私下附加暗约' },
        recommendedDisposition: 'accept_and_revise',
        authorRuling: {
          disposition: 'preserve_tension',
          decidedAtMs: now,
        },
      },
      {
        contradictionId: 'c-tension-to-partition',
        runId: summary.runId,
        nodeId: 'node-rt',
        category: 'dramatic_tension',
        severity: 'medium',
        title: '角色嘴硬与真实动机的落差',
        claimA: { text: '口头宣称只为利益' },
        claimB: { text: '实际暗中护短' },
        recommendedDisposition: 'escalate_to_author',
        authorRuling: {
          disposition: 'partition_cognition',
          decidedAtMs: now,
        },
      },
    ];

    const projected = projectFinalReportsAndSources({
      summary,
      nodes: [],
      cards: [],
      contradictions,
      divergenceOptions: [],
      sources: [],
      narrativeReportMarkdown: '# 正文总纲\n\n测试正文。',
      applyPlanCandidates: [],
    });

    const report = projected.narrativeReportMarkdown;
    const tensionSection = report.split('## 🔥 戏剧张力源保护清单')[1]?.split('\n## ')[0] ?? '';
    const revisionSection = report.split('## 🛠️ 修订补丁与设定对齐清单')[1]?.split('\n## ')[0] ?? '';
    const partitionSection = report.split('## 🎭 角色主观认知分域')[1]?.split('\n## ')[0] ?? '';

    expect(tensionSection).toContain('双主角对同一契约条款的刻意反差');
    expect(tensionSection).not.toContain('种田轻松感与绝症设定的冲突');
    expect(tensionSection).not.toContain('角色嘴硬与真实动机的落差');

    expect(revisionSection).toContain('种田轻松感与绝症设定的冲突');
    expect(revisionSection).toContain('改为温和代价以贴合轻松种田');
    expect(partitionSection).toContain('角色嘴硬与真实动机的落差');
    expect(existsSync(path.join(projectRoot, projected.reportRelPath))).toBe(true);
  });

  it('5. passes rerankIdentity from search_craft, preserves unsanitized errorCode, and dedupes selected-local-reranker-unavailable warnings with reset on recovery', async () => {
    const projectRoot = makeTempProject();
    const ac = new AbortController();

    // 5a: novelContextTools search_craft passes valid rerankIdentity to searchCraft
    const toolRes = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectRoot,
      toolId: 'search_craft',
      params: { mode: 'craft', query: '种田反差张力', limit: 6 },
      signal: ac.signal,
      retrievalDeps: {
        resolveModel: () => null,
        resolveRerankModel: () => null,
      },
    });
    expect(toolRes.ok).toBe(true);
    expect(searchCraftSpy).toHaveBeenCalledTimes(1);
    const [, passedOpts] = searchCraftSpy.mock.calls[0] as unknown as [
      string,
      {
        rerankIdentity?: {
          projectId: string;
          requestId: string;
          logicalQueryId: string;
          priority: string;
          signal?: AbortSignal;
        };
      },
    ];
    expect(passedOpts.rerankIdentity).toBeDefined();
    expect(passedOpts.rerankIdentity?.projectId).toBe('proj-w12-01');
    expect(passedOpts.rerankIdentity?.requestId).toMatch(/^deep-inquiry-craft:/);
    expect(passedOpts.rerankIdentity?.logicalQueryId).toBe(passedOpts.rerankIdentity?.requestId);
    expect(passedOpts.rerankIdentity?.priority).toBe('background');
    expect(passedOpts.rerankIdentity?.signal).toBe(ac.signal);

    // 5b: closureRerank preserves safe enum errorCode through real Pino log sanitizer
    const hits = [
      { id: 'A', bodyText: 'alpha document content' },
      { id: 'B', bodyText: 'beta document content' },
    ];
    const evidence = hits.map((h) => ({
      candidateId: h.id,
      sourceRevision: `rev-${h.id}`,
      textKind: 'text' as const,
      body: h.bodyText,
      sourceStart: 0,
      primarySpan: { start: 0, end: h.bodyText.length },
    }));

    await rerankCandidates('alpha', hits, 2, {
      resolveModel: () => {
        throw new Error('selected-local-needs-local-resolver');
      },
    });
    expect(loggerWarnSpy).toHaveBeenCalledTimes(1);
    const [warnPayload, warnEvent] = loggerWarnSpy.mock.calls[0] as [
      Record<string, unknown>,
      string,
    ];
    expect(warnEvent).toBe('rerank target resolution failed');
    expect(warnPayload).toEqual({ errorCode: 'selected-local-needs-local-resolver' });

    // Verify real createPinoLogSanitizer keeps errorCode intact (never "[content omitted]")
    const sanitizer = createPinoLogSanitizer({ eventNames: LOCAL_LOG_EVENT_NAMES });
    const sanitizedLine = sanitizer.hooks.streamWrite(
      JSON.stringify({ level: 40, ...warnPayload, msg: warnEvent }),
    );
    const sanitizedObj = JSON.parse(sanitizedLine) as Record<string, unknown>;
    expect(sanitizedObj.errorCode).toBe('selected-local-needs-local-resolver');
    expect(sanitizedObj.msg).toBe('rerank target resolution failed');

    // 5c: selected-local-reranker-unavailable warns once in-process and resets after recovery
    loggerWarnSpy.mockClear();
    let localUnavailable = true;
    setLocalRerankResolver(() => {
      if (localUnavailable) {
        throw new Error('selected-local-reranker-unavailable');
      }
      return null;
    });

    const identity = {
      projectId: 'proj-w12-01',
      requestId: 'req-dedupe-1',
      logicalQueryId: 'req-dedupe-1',
      priority: 'background' as const,
    };

    for (let i = 0; i < 4; i++) {
      await rerankCandidates('alpha', hits, 2, {
        identity: { ...identity, requestId: `req-dedupe-${i}` },
        evidence,
        resolveModel: () => null,
      });
    }
    expect(loggerWarnSpy).toHaveBeenCalledTimes(1);
    expect(loggerWarnSpy.mock.calls[0]?.[0]).toEqual({
      errorCode: 'selected-local-reranker-unavailable',
    });

    // Recovery: resolution succeeds (falls through to remote model or available target) -> resets dedupe
    localUnavailable = false;
    await rerankCandidates('alpha', hits, 2, {
      identity: { ...identity, requestId: 'req-recovered' },
      evidence,
      resolveModel: () => makeStubRemoteRerankModel(),
      rerank: async () => [0.2, 0.9],
    });
    expect(loggerWarnSpy).toHaveBeenCalledTimes(1);

    // Becomes unavailable again -> warns once more after reset
    localUnavailable = true;
    await rerankCandidates('alpha', hits, 2, {
      identity: { ...identity, requestId: 'req-fail-again-1' },
      evidence,
      resolveModel: () => null,
    });
    await rerankCandidates('alpha', hits, 2, {
      identity: { ...identity, requestId: 'req-fail-again-2' },
      evidence,
      resolveModel: () => null,
    });
    expect(loggerWarnSpy).toHaveBeenCalledTimes(2);
    expect(loggerWarnSpy.mock.calls[1]?.[0]).toEqual({
      errorCode: 'selected-local-reranker-unavailable',
    });

    // 5d: dialogueHostRegistry constructs fallback rerankIdentity when RetrievalQuerySession is absent
    const registrySrc = readFileSync(
      path.resolve(__dirname, '../main/runtime/piDurable/dialogueHostRegistry.ts'),
      'utf8',
    );
    expect(registrySrc).toContain('fallbackRerankIdentity');
    expect(registrySrc).toContain('lcm-kb-search:');
    expect(registrySrc).toContain('rerankIdentity: fallbackRerankIdentity');
  });

  it('6. handles synchronous awaiting-author event submission without dropping resume and preserves both fields on concurrent double-submit', async () => {
    const projectRoot = makeTempProject();
    let capturedRunId = '';
    let triggeredInEvent = false;
    let concurrentSubmitPromise: Promise<[unknown, unknown]> | null = null;

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          return {
            text: JSON.stringify({
              subtasks: [
                {
                  title: '核对核心设定冲突',
                  question: '核心冲突点是什么？',
                  sisterId: 'rule-architect',
                  sisterPersona: '规则推演师',
                },
              ],
            }),
            inputTokens: 80,
            outputTokens: 60,
            totalTokens: 140,
            modelLabel: 'mock:plan',
            supportsVision: false,
          };
        }
        if (input.role === 'research') {
          return {
            text: '### 专家定稿\n已核对设定细节。',
            inputTokens: 80,
            outputTokens: 60,
            totalTokens: 140,
            modelLabel: 'mock:research',
            supportsVision: false,
          };
        }
        if (input.role === 'review') {
          return {
            text: JSON.stringify({
              contradictions: [
                {
                  category: 'dramatic_tension',
                  severity: 'high',
                  title: '需要作者拍板的核心分歧',
                  claimA: { text: '路线 A 主张', sourceRef: 'card-1' },
                  claimB: { text: '路线 B 主张', sourceRef: 'card-1' },
                  recommendedDisposition: 'escalate_to_author',
                },
              ],
            }),
            inputTokens: 80,
            outputTokens: 60,
            totalTokens: 140,
            modelLabel: 'mock:review',
            supportsVision: false,
          };
        }
        if (input.systemPrompt.includes('options') || input.userPrompt.includes('分歧方案')) {
          return {
            text: JSON.stringify({
              options: [
                {
                  title: '路线 A',
                  summary: '方案 A',
                  pros: ['清晰'],
                  cons: ['保守'],
                },
              ],
            }),
            inputTokens: 80,
            outputTokens: 60,
            totalTokens: 140,
            modelLabel: 'mock:div',
            supportsVision: false,
          };
        }
        return {
          text: '# 终稿报告\n\n已完成。',
          inputTokens: 80,
          outputTokens: 60,
          totalTokens: 140,
          modelLabel: 'mock:report',
          supportsVision: false,
        };
      },
    });

    const unsubscribe = subscribeDeepInquiryEvents((ev) => {
      if (triggeredInEvent || ev.kind !== 'run-updated' || ev.runId !== capturedRunId) return;
      const snap = getInquiryRunDetail({ projectPath: projectRoot, runId: capturedRunId });
      if (snap.run?.status !== 'awaiting-author') return;
      triggeredInEvent = true;
      const escalated = snap.contradictions.find(
        (c) => c.recommendedDisposition === 'escalate_to_author',
      )!;
      // Fire TWO concurrent submissions synchronously inside the `run-updated(awaiting-author)` callback
      // (before the exiting loop's `.finally()` microtask runs!)
      concurrentSubmitPromise = Promise.all([
        submitInquiryAuthorDecision({
          projectPath: projectRoot,
          runId: capturedRunId,
          contradictionRulings: [
            {
              contradictionId: escalated.contradictionId,
              disposition: 'preserve_tension',
              note: '保留核心反差',
            },
          ],
          authorNote: '来自第一次提交的批注',
        }),
        submitInquiryAuthorDecision({
          projectPath: projectRoot,
          runId: capturedRunId,
          selectedOptionIds: ['opt-keep-both'],
        }),
      ]);
    });

    try {
      const created = await createInquiryRun({
        projectPath: projectRoot,
        title: '退场竞态与并发双提交回归',
        rootQuestion: '验证同步事件回调提交不丢续跑且不互相覆盖配置',
        scalePreset: 'light',
      });
      expect(created.ok).toBe(true);
      capturedRunId = created.run!.runId;

      await waitForInquiryRunIdle(projectRoot, capturedRunId);
      expect(triggeredInEvent).toBe(true);
      expect(concurrentSubmitPromise).not.toBeNull();
      const [res1, res2] = (await concurrentSubmitPromise!) as [
        { ok: boolean; detail?: { run?: { status?: string } } },
        { ok: boolean; detail?: { run?: { status?: string } } },
      ];
      expect(res1.ok).toBe(true);
      expect(res2.ok).toBe(true);

      // Must NOT get stuck in `running` forever — background runner MUST have been launched and reached `completed`!
      const finalDetail = await waitForInquiryRunIdle(projectRoot, capturedRunId);
      expect(finalDetail.run?.status).toBe('completed');
      expect(finalDetail.run?.currentPhase).toBe('report');

      // Both concurrent submissions' config updates MUST survive (no stale-config clobbering)
      const latestConfig = getDeepInquiryStore(projectRoot).getRunConfig(capturedRunId);
      expect(latestConfig?.authorNote).toBe('来自第一次提交的批注');
      expect(latestConfig?.selectedOptionIds).toEqual(['opt-keep-both']);
    } finally {
      unsubscribe();
    }
  });
});
