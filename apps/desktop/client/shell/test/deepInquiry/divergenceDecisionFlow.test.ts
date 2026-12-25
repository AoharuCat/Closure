import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DeepInquiryStreamEvent } from '@closure/shared-contracts';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const mockWakeGateReset = vi.hoisted(() => vi.fn(() => 1));

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [], defaultModel: undefined }),
}));

vi.mock('../../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));

vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  getProject: () => null,
  listProjects: () => [],
}));

vi.mock('../../main/ipc/agentIpc/runLeaseRegistry', () => ({
  getAgentRuntime: () => ({
    resetAwaitingAuthorWakeGate: mockWakeGateReset,
    notifyLeaderEvent: vi.fn(async () => true),
  }),
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { subscribeDeepInquiryEvents } from '@closure/creative-domains/runtime/deepInquiry/eventBus';
import {
  createInquiryRun,
  getInquiryRunDetail,
  submitInquiryAuthorDecision,
  waitForInquiryRunIdle,
} from '../../main/runtime/deepInquiry/inquiryGraphV20';
import {
  buildWorkspaceArtifactRelDir,
  sealCardDeliveryOnDisk,
} from '@closure/creative-domains/runtime/deepInquiry/markdownProjector';
import {
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import { DIVERGENCE_SELECTION_INSTRUCTION_PREFIX } from '../../main/runtime/deepInquiry/recursiveDagEngine';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
  hasInquiryDbOnDisk,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];

function makeTempProject(prefix = 'closure-di-div-flow-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  allowPath(dir);
  tempDirs.push(dir);
  return dir;
}

function writeBookProfile(
  projectDir: string,
  profile: 'public_serialized' | 'dual_track_hybrid' | 'adult_native_r18',
  chapterOverrides?: Record<
    string,
    { distributionMode: 'public_serialized' | 'internal_unlocked' }
  >,
): void {
  const settingsDir = path.join(projectDir, 'settings');
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(
    path.join(settingsDir, 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }, null, 2),
    'utf8',
  );
  if (chapterOverrides) {
    writeFileSync(
      path.join(settingsDir, 'chapter-rule-overrides.json'),
      JSON.stringify(chapterOverrides, null, 2),
      'utf8',
    );
  }
}

function seedDivergenceRun(
  projectRoot: string,
  opts: {
    runId: string;
    status: 'awaiting-author' | 'running' | 'paused' | 'partial' | 'completed';
    phase?: 'plan' | 'cards' | 'divergence' | 'report';
    nodeLifecycle?: 'awaiting_author' | 'executing' | 'partial' | 'completed';
    promptKind?: 'divergence' | 'level_approval' | 'locked_canon' | 'reframe' | 'contradiction';
    selectedOptionIds?: string[];
    authorNote?: string;
    withAdultOption?: boolean;
  },
) {
  const store = getDeepInquiryStore(projectRoot);
  const nowMs = Date.now();
  const { slug, artifactDirRelPath } = buildWorkspaceArtifactRelDir(
    'research',
    '路线拍板测试',
    opts.runId,
    nowMs,
  );
  store.insertRun({
    summary: {
      runId: opts.runId,
      projectPath: projectRoot,
      slug,
      mode: 'research',
      title: '路线拍板测试',
      rootQuestion: '主角应当如何打破浮空城提纯塔垄断？',
      genrePreset: 'worldbuilding-progressive',
      scalePreset: 'light',
      status: opts.status,
      currentPhase: opts.phase ?? 'divergence',
      dualLoopRound: 1,
      activeSistersCount: 0,
      unreadResults: 0,
      pendingAuthorDecisionCount: opts.status === 'awaiting-author' ? 1 : 0,
      tokensSettled: 200,
      unlimitedCeiling: true,
      leaseHealth: 'healthy',
      artifactDirRelPath,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    },
    config: {
      depth: 2,
      sisterParallel: 2,
      materialDocIds: [],
      budget: { unlimitedCeiling: true },
      roleModels: {},
      ...(opts.selectedOptionIds ? { selectedOptionIds: opts.selectedOptionIds } : {}),
      ...(opts.authorNote ? { authorNote: opts.authorNote } : {}),
    },
  });

  const nodeId = `node-root-${opts.runId}`;
  const cardId = `card-root-${opts.runId}`;
  const sealed = sealCardDeliveryOnDisk({
    projectPath: projectRoot,
    artifactDirRelPath,
    cardId,
    markdown: `# 规则与代价推演师（\`${cardId}\`）\n\n> **追问**：提纯塔垄断链条\n\n星髓配额由炼金枢密院控制。`,
  });

  store.upsertNode(
    {
      nodeId,
      runId: opts.runId,
      kind: 'plan',
      depth: 0,
      realDepth: 0,
      nodeKind: 'root',
      lifecycleState: opts.nodeLifecycle ?? 'completed',
      status:
        opts.nodeLifecycle === 'awaiting_author' || opts.nodeLifecycle === 'partial'
          ? 'blocked'
          : opts.nodeLifecycle === 'executing'
            ? 'running'
            : 'completed',
      title: '浮空城提纯塔垄断推演',
      question: '主角应当如何打破浮空城提纯塔垄断？',
      coveredByCardIds: [cardId],
      coverageStatus: 'verified',
      parentNodeIds: [],
      blockedByNodeIds: [],
      updatedAtMs: nowMs,
    },
    0,
  );
  store.upsertCard(
    {
      cardId,
      runId: opts.runId,
      nodeId,
      sisterId: 'rule-architect',
      sisterPersona: '规则与代价推演师',
      question: '提纯塔垄断链条',
      status: 'completed',
      deliveryRelPath: sealed.deliveryRelPath,
      deliverySha256: sealed.deliverySha256,
      deliveryBytes: sealed.deliveryBytes,
      summaryExcerpt: '星髓配额由炼金枢密院控制。',
      updatedAtMs: nowMs,
    },
    0,
  );

  if (opts.nodeLifecycle === 'awaiting_author' && opts.promptKind) {
    store.suspendBranchForAuthor(
      opts.runId,
      nodeId,
      {
        kind: opts.promptKind,
        summary: `请对 ${opts.promptKind} 进行作者拍板`,
        createdAtMs: nowMs,
      },
      nowMs,
    );
  }

  const stealthOptId = `${opts.runId}-opt-stealth`;
  const strikeOptId = `${opts.runId}-opt-strike`;
  const adultOptId = `${opts.runId}-opt-adult-secret`;

  store.replaceDivergenceOptions(opts.runId, [
    {
      optionId: stealthOptId,
      title: '潜行夺钥线',
      summary: '主角夜间潜入炼金枢密院窃取提纯密钥并联合下城工匠。',
      pros: ['悬念紧凑'],
      cons: ['正面冲突延后'],
      affectedChaptersHint: '第3-5章',
      recommended: true,
    },
    {
      optionId: strikeOptId,
      title: '矿工总罢工线',
      summary: '策动下城矿工集体停工，以停产逼迫上城公开储备账册。',
      pros: ['群像张力强'],
      cons: ['节奏偏宏大'],
      affectedChaptersHint: '第4-6章',
    },
    ...(opts.withAdultOption
      ? [
          {
            optionId: adultOptId,
            title: '里界禁忌线',
            summary: '<adult_only>ADULT_ROUTE_SECRET</adult_only>',
            pros: ['极端张力'],
            cons: ['受限内容'],
          },
        ]
      : []),
  ]);

  if (opts.status === 'completed') {
    store.updateRun(opts.runId, {
      narrativeReportMarkdown: '# 初始报告\n\n提纯塔垄断格局分析。',
      auditReportMarkdown: '# 初始审计\n\n基础核查。',
    });
  }

  return { store, nodeId, cardId, stealthOptId, strikeOptId, adultOptId };
}

function installFastMockDriver(capturedPrompts: InquiryModelCallInput[]) {
  setDeepInquiryModelDriverForTests({
    supportsVisionForRole: () => false,
    async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
      capturedPrompts.push(input);
      if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
        return {
          text: JSON.stringify({
            subtasks: [
              {
                title: '提纯塔渗透路径',
                question: '如何突破提纯塔守卫？',
                sisterId: 'rule-architect',
                sisterPersona: '规则与代价推演师',
              },
            ],
          }),
          inputTokens: 100,
          outputTokens: 80,
          totalTokens: 180,
          modelLabel: 'mock:coord',
          supportsVision: false,
        };
      }
      if (input.role === 'research') {
        return {
          text: '### 调查定稿\n已结合作者拍板路线核验潜行路径与下城接应点。',
          inputTokens: 120,
          outputTokens: 80,
          totalTokens: 200,
          modelLabel: 'mock:research',
          supportsVision: false,
        };
      }
      if (input.role === 'review') {
        return {
          text: JSON.stringify({ contradictions: [] }),
          inputTokens: 80,
          outputTokens: 40,
          totalTokens: 120,
          modelLabel: 'mock:review',
          supportsVision: false,
        };
      }
      if (input.systemPrompt.includes('divergence') || input.systemPrompt.includes('options')) {
        return {
          text: JSON.stringify({ gaps: [], possibilities: [], options: [] }),
          inputTokens: 80,
          outputTokens: 40,
          totalTokens: 120,
          modelLabel: 'mock:div',
          supportsVision: false,
        };
      }
      return {
        text: '# 故事圣经终稿\n\n已严格按作者拍板路线完成收束。',
        inputTokens: 150,
        outputTokens: 100,
        totalTokens: 250,
        modelLabel: 'mock:synth',
        supportsVision: false,
      };
    },
  });
}

afterEach(() => {
  mockWakeGateReset.mockClear();
  setDeepInquiryModelDriverForTests(null);
  closeAllDeepInquiryStores();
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

describe('DeepInquiry divergence author decision flow', () => {
  it('(a1) cold recovery: unblocks awaiting-author + promptKind=divergence when activeRunControllers is empty and advances to completed with route injected into report synthesis', async () => {
    const projectRoot = makeTempProject();
    const prompts: InquiryModelCallInput[] = [];
    installFastMockDriver(prompts);

    const runId = 'inq-cold-div-01';
    const { stealthOptId } = seedDivergenceRun(projectRoot, {
      runId,
      status: 'awaiting-author',
      phase: 'divergence',
      nodeLifecycle: 'awaiting_author',
      promptKind: 'divergence',
    });

    const events: DeepInquiryStreamEvent[] = [];
    const unsub = subscribeDeepInquiryEvents((e) => {
      if (e.runId === runId) events.push(e);
    });
    try {
      const res = await submitInquiryAuthorDecision({
        projectPath: projectRoot,
        runId,
        selectedOptionIds: [stealthOptId],
      });
      expect(res.ok).toBe(true);
      expect(res.detail?.run?.status).toBe('running');
      expect(res.detail?.selectedDivergenceOptionIds).toEqual([stealthOptId]);
      expect(mockWakeGateReset).toHaveBeenCalledWith(
        expect.objectContaining({ runId, reason: 'submit_author_decision' }),
      );

      const settled = await waitForInquiryRunIdle(projectRoot, runId);
      expect(settled.run?.status).toBe('completed');
      expect(settled.run?.pendingAuthorDecisionCount).toBe(0);
      expect(settled.selectedDivergenceOptionIds).toEqual([stealthOptId]);
      expect(settled.nodes.every((n) => n.lifecycleState !== 'awaiting_author')).toBe(true);
      expect(events.some((e) => e.kind === 'run-updated')).toBe(true);

      const synthPrompt = prompts.find(
        (p) => p.role === 'synthesis' && p.userPrompt.includes('故事圣经') === false,
      );
      expect(synthPrompt?.userPrompt).toContain(DIVERGENCE_SELECTION_INSTRUCTION_PREFIX);
      expect(synthPrompt?.userPrompt).toContain('潜行夺钥线');
    } finally {
      unsub();
    }
  });

  it('(a2) hot state: unblocks divergence branch while controller is live and consumes selected route in subsequent node & final synthesis', async () => {
    const projectRoot = makeTempProject();
    const prompts: InquiryModelCallInput[] = [];
    const gate: { release: (() => void) | null } = { release: null };
    let gatedFirstResearch = false;
    const researchStarted = new Promise<void>((resolve) => {
      setDeepInquiryModelDriverForTests({
        supportsVisionForRole: () => false,
        async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
          prompts.push(input);
          if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
            return {
              text: JSON.stringify({
                subtasks: [
                  {
                    title: '路线核验卡',
                    question: '评估可行性',
                    sisterId: 'rule-architect',
                    sisterPersona: '规则与代价推演师',
                  },
                ],
              }),
              inputTokens: 60,
              outputTokens: 60,
              totalTokens: 120,
              modelLabel: 'mock:coord',
              supportsVision: false,
            };
          }
          if (input.role === 'research') {
            if (!gatedFirstResearch) {
              gatedFirstResearch = true;
              resolve();
              await new Promise<void>((r) => {
                gate.release = r;
              });
            }
            return {
              text: '### 热态调查完成\n完成热态推演卡片。',
              inputTokens: 60,
              outputTokens: 60,
              totalTokens: 120,
              modelLabel: 'mock:research',
              supportsVision: false,
            };
          }
          if (input.role === 'review') {
            return {
              text: JSON.stringify({ contradictions: [] }),
              inputTokens: 50,
              outputTokens: 30,
              totalTokens: 80,
              modelLabel: 'mock:review',
              supportsVision: false,
            };
          }
          if (input.systemPrompt.includes('divergence') || input.systemPrompt.includes('options')) {
            return {
              text: JSON.stringify({ gaps: [], possibilities: [], options: [] }),
              inputTokens: 50,
              outputTokens: 30,
              totalTokens: 80,
              modelLabel: 'mock:div',
              supportsVision: false,
            };
          }
          return {
            text: '# 热态终稿\n已融合热态路线拍板。',
            inputTokens: 80,
            outputTokens: 60,
            totalTokens: 140,
            modelLabel: 'mock:synth',
            supportsVision: false,
          };
        },
      });
    });

    const created = await createInquiryRun({
      projectPath: projectRoot,
      title: '热态拍板测试',
      rootQuestion: '热态下拍板如何立即注入后续推演？',
      scalePreset: 'light',
    });
    expect(created.ok).toBe(true);
    const runId = created.run!.runId;

    await researchStarted;
    const store = getDeepInquiryStore(projectRoot);
    store.replaceDivergenceOptions(runId, [
      {
        optionId: 'opt-hot-1',
        title: '热态奇袭线',
        summary: '在谈判当夜突袭提纯塔中枢。',
        pros: ['出其不意'],
        cons: ['风险极高'],
        recommended: true,
      },
    ]);
    // Also attach a sibling branch suspended on `divergence` while controller is hot!
    const siblingNodeId = `node-sib-${runId}`;
    store.upsertNode(
      {
        nodeId: siblingNodeId,
        runId,
        kind: 'fork_branch',
        depth: 1,
        realDepth: 1,
        nodeKind: 'possibility',
        lifecycleState: 'diverging',
        status: 'pending',
        title: '热态分岔支线',
        question: '支线走向如何落子？',
        coveredByCardIds: [],
        coverageStatus: 'gap',
        parentNodeIds: [`node-root-${runId}`],
        blockedByNodeIds: [],
        updatedAtMs: Date.now(),
      },
      1,
    );
    store.suspendBranchForAuthor(runId, siblingNodeId, {
      kind: 'divergence',
      summary: '等待作者拍板热态支线',
      createdAtMs: Date.now(),
    });

    const decided = await submitInquiryAuthorDecision({
      projectPath: projectRoot,
      runId,
      selectedOptionIds: ['opt-hot-1'],
    });
    expect(decided.ok).toBe(true);
    expect(decided.detail?.selectedDivergenceOptionIds).toEqual(['opt-hot-1']);
    expect(store.getNode(siblingNodeId)?.lifecycleState).not.toBe('awaiting_author');

    gate.release?.();
    const settled = await waitForInquiryRunIdle(projectRoot, runId);
    expect(settled.run?.status).toBe('completed');
    expect(settled.selectedDivergenceOptionIds).toEqual(['opt-hot-1']);
    // Live critique & synthesis stages MUST see the hot-injected route!
    const reviewPrompt = prompts.find((p) => p.role === 'review');
    expect(reviewPrompt?.userPrompt).toContain('热态奇袭线');
    const synthPrompt = prompts.find(
      (p) => p.role === 'synthesis' && p.userPrompt.includes('热态奇袭线'),
    );
    expect(synthPrompt).toBeDefined();
  });

  it('(b) running state: option-only decision injects structured route into user_instructions with dedupe/replacement, echoes in getInquiryRunDetail, emits run-updated, and rejects empty payload', async () => {
    const projectRoot = makeTempProject();
    const runId = 'inq-running-opt-01';
    const { store, stealthOptId, strikeOptId } = seedDivergenceRun(projectRoot, {
      runId,
      status: 'running',
      phase: 'cards',
      nodeLifecycle: 'executing',
    });

    // Empty decision when not awaiting level_approval -> explicit error
    const emptyRes = await submitInquiryAuthorDecision({
      projectPath: projectRoot,
      runId,
      selectedOptionIds: [],
      authorNote: '   ',
    });
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.error).toBeTruthy();

    const events: DeepInquiryStreamEvent[] = [];
    const unsub = subscribeDeepInquiryEvents((e) => {
      if (e.runId === runId) events.push(e);
    });
    try {
      const first = await submitInquiryAuthorDecision({
        projectPath: projectRoot,
        runId,
        selectedOptionIds: [stealthOptId],
      });
      expect(first.ok).toBe(true);
      expect(first.detail?.selectedDivergenceOptionIds).toEqual([stealthOptId]);
      expect(first.detail?.authorDecisionNote).toBeUndefined();
      expect(events.some((e) => e.kind === 'run-updated')).toBe(true);
      expect(events.some((e) => e.kind === 'gap-tree-updated')).toBe(true);

      const inst1 = store.getRunUserInstructions(runId);
      const divLines1 = inst1.filter((l) => l.startsWith(DIVERGENCE_SELECTION_INSTRUCTION_PREFIX));
      expect(divLines1).toHaveLength(1);
      expect(divLines1[0]).toContain('潜行夺钥线');

      // Duplicate submission must NOT append duplicate long route text
      await submitInquiryAuthorDecision({
        projectPath: projectRoot,
        runId,
        selectedOptionIds: [stealthOptId],
      });
      const inst2 = store.getRunUserInstructions(runId);
      expect(
        inst2.filter((l) => l.startsWith(DIVERGENCE_SELECTION_INSTRUCTION_PREFIX)),
      ).toHaveLength(1);

      // Switching route + adding note replaces previous route line cleanly and echoes both
      const switched = await submitInquiryAuthorDecision({
        projectPath: projectRoot,
        runId,
        selectedOptionIds: [strikeOptId],
        authorNote: '保留矿工行会互助细节。',
      });
      expect(switched.ok).toBe(true);
      const inst3 = store.getRunUserInstructions(runId);
      const divLines3 = inst3.filter((l) => l.startsWith(DIVERGENCE_SELECTION_INSTRUCTION_PREFIX));
      expect(divLines3).toHaveLength(1);
      expect(divLines3[0]).toContain('矿工总罢工线');
      expect(divLines3[0]).not.toContain('潜行夺钥线');
      expect(inst3).toContain('保留矿工行会互助细节。');

      const detail = getInquiryRunDetail({ projectPath: projectRoot, runId });
      expect(detail.ok).toBe(true);
      expect(detail.selectedDivergenceOptionIds).toEqual([strikeOptId]);
      expect(detail.authorDecisionNote).toBe('保留矿工行会互助细节。');
    } finally {
      unsub();
    }
  });

  it('(c) partial state resumes progression & completed state refreshes candidates/reports and emits run-updated; level_approval empty call remains valid', async () => {
    const projectRoot = makeTempProject();
    const prompts: InquiryModelCallInput[] = [];
    installFastMockDriver(prompts);

    // 1. Partial run -> resumes and completes
    const partialRunId = 'inq-partial-01';
    const { strikeOptId: partialStrikeId } = seedDivergenceRun(projectRoot, {
      runId: partialRunId,
      status: 'partial',
      phase: 'divergence',
      nodeLifecycle: 'partial',
    });
    const partialRes = await submitInquiryAuthorDecision({
      projectPath: projectRoot,
      runId: partialRunId,
      selectedOptionIds: [partialStrikeId],
      authorNote: '重点突出罢工谈判戏。',
    });
    expect(partialRes.ok).toBe(true);
    expect(partialRes.detail?.run?.status).toBe('running');
    const partialSettled = await waitForInquiryRunIdle(projectRoot, partialRunId);
    expect(partialSettled.run?.status).toBe('completed');
    expect(partialSettled.selectedDivergenceOptionIds).toEqual([partialStrikeId]);
    expect(partialSettled.authorDecisionNote).toBe('重点突出罢工谈判戏。');

    // 2. Completed run -> refreshes apply candidates & reports and emits run-updated
    const completedRunId = 'inq-completed-01';
    const { strikeOptId: completedStrikeId } = seedDivergenceRun(projectRoot, {
      runId: completedRunId,
      status: 'completed',
      phase: 'report',
      nodeLifecycle: 'completed',
    });
    const events: DeepInquiryStreamEvent[] = [];
    const unsub = subscribeDeepInquiryEvents((e) => {
      if (e.runId === completedRunId) events.push(e);
    });
    try {
      const compRes = await submitInquiryAuthorDecision({
        projectPath: projectRoot,
        runId: completedRunId,
        selectedOptionIds: [completedStrikeId],
        authorNote: '终稿按罢工线重算候选。',
      });
      expect(compRes.ok).toBe(true);
      expect(compRes.detail?.run?.status).toBe('completed');
      expect(compRes.detail?.selectedDivergenceOptionIds).toEqual([completedStrikeId]);
      expect(compRes.detail?.authorDecisionNote).toBe('终稿按罢工线重算候选。');
      expect(events.some((e) => e.kind === 'run-updated')).toBe(true);
      const detailWithCandidates = getInquiryRunDetail({
        projectPath: projectRoot,
        runId: completedRunId,
        includeApplyPlanCandidates: true,
      });
      const serializedCandidates = JSON.stringify(detailWithCandidates.applyPlanCandidates ?? []);
      expect(serializedCandidates).toContain('矿工总罢工线');
      expect(serializedCandidates).toContain('终稿按罢工线重算候选');
    } finally {
      unsub();
    }

    // 3. level_approval empty submission (handleApprovePlan compatibility) still succeeds
    const planRunId = 'inq-plan-approve-01';
    seedDivergenceRun(projectRoot, {
      runId: planRunId,
      status: 'awaiting-author',
      phase: 'plan',
      nodeLifecycle: 'awaiting_author',
      promptKind: 'level_approval',
    });
    const planRes = await submitInquiryAuthorDecision({
      projectPath: projectRoot,
      runId: planRunId,
    });
    expect(planRes.ok).toBe(true);
    const planSettled = await waitForInquiryRunIdle(projectRoot, planRunId);
    expect(planSettled.run?.status).toBe('completed');
  });

  it('(d) all-ages dual-track & 00000 sandbox never leak adult_only option IDs or restricted authorNote and never lazily create DB', () => {
    const projectRoot = makeTempProject('closure-di-div-dualtrack-');
    writeBookProfile(projectRoot, 'dual_track_hybrid', {
      'ch-pub': { distributionMode: 'public_serialized' },
      'ch-r18': { distributionMode: 'internal_unlocked' },
    });

    // Clean run with an unknown/non-visible selected option ID (defense-in-depth filter on !allowAdult)
    const cleanRunId = 'inq-dt-clean';
    const { stealthOptId: cleanStealthId } = seedDivergenceRun(projectRoot, {
      runId: cleanRunId,
      status: 'completed',
      phase: 'report',
      nodeLifecycle: 'completed',
      selectedOptionIds: [`${cleanRunId}-opt-stealth`, 'opt-non-visible-hidden'],
      authorNote: '公开全龄安全批注',
    });

    // Run with adult_only divergence option & restricted authorNote
    const adultRunId = 'inq-dt-adult';
    const { stealthOptId: adultStealthId, adultOptId } = seedDivergenceRun(projectRoot, {
      runId: adultRunId,
      status: 'completed',
      phase: 'report',
      nodeLifecycle: 'completed',
      selectedOptionIds: [`${adultRunId}-opt-stealth`, `${adultRunId}-opt-adult-secret`],
      authorNote: '公开段 <adult_only>ADULT_NOTE_SECRET</adult_only>',
      withAdultOption: true,
    });

    const publicCtx = { target: { chapterId: 'ch-pub', episodeId: 'ep-pub' } };
    const adultCtx = { target: { chapterId: 'ch-r18', episodeId: 'ep-r18' } };

    // On !allowAdult: clean run keeps ONLY visible option IDs (drops non-visible IDs)
    const cleanPub = getInquiryRunDetail({
      projectPath: projectRoot,
      runId: cleanRunId,
      readContext: publicCtx,
    });
    expect(cleanPub.ok).toBe(true);
    expect(cleanPub.selectedDivergenceOptionIds).toEqual([cleanStealthId]);
    expect(cleanPub.authorDecisionNote).toBe('公开全龄安全批注');

    // On !allowAdult: adult run is denied Fail-Closed (zero leak of adult IDs or note)
    const adultDenied = getInquiryRunDetail({
      projectPath: projectRoot,
      runId: adultRunId,
      readContext: publicCtx,
    });
    expect(adultDenied.ok).toBe(false);
    expect(adultDenied.selectedDivergenceOptionIds).toBeUndefined();
    expect(adultDenied.authorDecisionNote).toBeUndefined();

    // On allowAdult (adult chapter context): adult run echoes full selection and note
    const adultAllowed = getInquiryRunDetail({
      projectPath: projectRoot,
      runId: adultRunId,
      readContext: adultCtx,
    });
    expect(adultAllowed.ok).toBe(true);
    expect(adultAllowed.selectedDivergenceOptionIds).toEqual([adultStealthId, adultOptId]);
    expect(adultAllowed.authorDecisionNote).toContain('ADULT_NOTE_SECRET');

    // 00000 showcase sandbox readonly path: zero lazy inquiry.sqlite creation & write Fail-Closed
    const sandboxParent = makeTempProject('closure-di-sandbox-parent-');
    const sandboxDir = path.join(sandboxParent, 'showcase-sandbox', 'magical-girl-rice-shower');
    mkdirSync(sandboxDir, { recursive: true });
    allowPath(sandboxDir);
    tempDirs.push(sandboxDir);
    const sandboxRes = getInquiryRunDetail({ projectPath: sandboxDir, runId: 'inq-any' });
    expect(sandboxRes.ok).toBe(false);
    expect(hasInquiryDbOnDisk(sandboxDir)).toBe(false);
    expect(existsSync(path.join(sandboxDir, '.closure', 'inquiry', 'inquiry.sqlite'))).toBe(false);
  });

  it('(e) explicit clearing/replacement (route->note-only, clear note, edit note) and all-ages/sandbox write guards', async () => {
    const projectRoot = makeTempProject('closure-di-div-rerule-');
    writeBookProfile(projectRoot, 'public_serialized');
    const runId = 'inq-rerule-01';
    const { store, nodeId, stealthOptId } = seedDivergenceRun(projectRoot, {
      runId,
      status: 'running',
      phase: 'cards',
      nodeLifecycle: 'executing',
    });

    // 1. Initial ruling: route + note
    const r1 = await submitInquiryAuthorDecision({
      projectPath: projectRoot,
      runId,
      selectedOptionIds: [stealthOptId],
      authorNote: '不要黑化',
    });
    expect(r1.ok).toBe(true);
    expect(r1.detail?.selectedDivergenceOptionIds).toEqual([stealthOptId]);
    expect(r1.detail?.authorDecisionNote).toBe('不要黑化');
    // Persist onto node to verify node-level stale instruction cleanup too
    const n1 = store.getNode(nodeId)!;
    store.upsertNode({ ...n1, userInstructions: store.getRunUserInstructions(runId) });

    // 2. Edit note ('不要黑化' -> '彻底黑化'): old note must be removed from user_instructions & node
    const r2 = await submitInquiryAuthorDecision({
      projectPath: projectRoot,
      runId,
      selectedOptionIds: [stealthOptId],
      authorNote: '彻底黑化',
    });
    expect(r2.ok).toBe(true);
    expect(r2.detail?.authorDecisionNote).toBe('彻底黑化');
    const instAfterEdit = store.getRunUserInstructions(runId);
    expect(instAfterEdit).toContain('彻底黑化');
    expect(instAfterEdit).not.toContain('不要黑化');
    expect(store.getNode(nodeId)?.userInstructions ?? []).not.toContain('不要黑化');

    // 3. Switch from route -> note-only (explicit selectedOptionIds: []): clears route & route instruction
    const r3 = await submitInquiryAuthorDecision({
      projectPath: projectRoot,
      runId,
      selectedOptionIds: [],
      authorNote: '只按新批注融合推进',
    });
    expect(r3.ok).toBe(true);
    expect(r3.detail?.selectedDivergenceOptionIds).toBeUndefined();
    expect(r3.detail?.authorDecisionNote).toBe('只按新批注融合推进');
    const instAfterNoteOnly = store.getRunUserInstructions(runId);
    expect(
      instAfterNoteOnly.some((l) => l.startsWith(DIVERGENCE_SELECTION_INSTRUCTION_PREFIX)),
    ).toBe(false);
    expect(instAfterNoteOnly).toContain('只按新批注融合推进');
    expect(instAfterNoteOnly).not.toContain('彻底黑化');

    // 4. Re-select route and explicitly clear note (authorNote: ''): clears note & removes old note instruction
    const r4 = await submitInquiryAuthorDecision({
      projectPath: projectRoot,
      runId,
      selectedOptionIds: [stealthOptId],
      authorNote: '',
    });
    expect(r4.ok).toBe(true);
    expect(r4.detail?.selectedDivergenceOptionIds).toEqual([stealthOptId]);
    expect(r4.detail?.authorDecisionNote).toBeUndefined();
    const instAfterClearNote = store.getRunUserInstructions(runId);
    expect(instAfterClearNote).not.toContain('只按新批注融合推进');
    expect(
      instAfterClearNote.some((l) => l.startsWith(DIVERGENCE_SELECTION_INSTRUCTION_PREFIX)),
    ).toBe(true);

    // 5. All-ages track pre-rejects adult_only authorNote Fail-Closed
    const adultNoteRes = await submitInquiryAuthorDecision({
      projectPath: projectRoot,
      runId,
      selectedOptionIds: [stealthOptId],
      authorNote: '<adult_only>RESTRICTED_NOTE</adult_only>',
    });
    expect(adultNoteRes.ok).toBe(false);
    expect(adultNoteRes.error).toBeTruthy();

    // 6. 00000 showcase sandbox write throws Fail-Closed with zero lazy DB creation
    const sandboxParent = makeTempProject('closure-di-sandbox-write-');
    const sandboxDir = path.join(sandboxParent, 'showcase-sandbox', 'magical-girl-rice-shower');
    mkdirSync(sandboxDir, { recursive: true });
    allowPath(sandboxDir);
    tempDirs.push(sandboxDir);
    await expect(
      submitInquiryAuthorDecision({
        projectPath: sandboxDir,
        runId: 'inq-sb',
        authorNote: '试图写沙盒',
      }),
    ).rejects.toThrow();
    expect(hasInquiryDbOnDisk(sandboxDir)).toBe(false);
  });

  it('(f) never unblocks reframe/locked_canon/unresolved contradiction prompts, and resumes paused runs + excludes cancelled/defer cards on partial', async () => {
    const projectRoot = makeTempProject('closure-di-div-gates-');
    const prompts: InquiryModelCallInput[] = [];
    installFastMockDriver(prompts);

    // 1. reframe / locked_canon / unresolved contradiction must NOT be unblocked by divergence ruling
    for (const kind of ['reframe', 'locked_canon', 'contradiction'] as const) {
      mockWakeGateReset.mockClear();
      const runId = `inq-guard-${kind}`;
      const { store, nodeId, stealthOptId } = seedDivergenceRun(projectRoot, {
        runId,
        status: 'awaiting-author',
        phase: 'divergence',
        nodeLifecycle: 'awaiting_author',
        promptKind: kind,
      });
      if (kind === 'contradiction') {
        store.upsertContradiction({
          contradictionId: `contra-guard-${kind}`,
          runId,
          nodeId,
          category: 'dramatic_tension',
          severity: 'high',
          title: '未决高敏冲突',
          claimA: { text: 'A' },
          claimB: { text: 'B' },
          recommendedDisposition: 'escalate_to_author',
        });
      }
      const res = await submitInquiryAuthorDecision({
        projectPath: projectRoot,
        runId,
        selectedOptionIds: [stealthOptId],
      });
      expect(res.ok).toBe(true);
      expect(res.detail?.run?.status).toBe('awaiting-author');
      expect(store.getNode(nodeId)?.lifecycleState).toBe('awaiting_author');
      expect(mockWakeGateReset).not.toHaveBeenCalled();
    }

    // 2. paused run resumes to completed on route decision
    const pausedRunId = 'inq-paused-01';
    const { stealthOptId: pausedOptId } = seedDivergenceRun(projectRoot, {
      runId: pausedRunId,
      status: 'paused',
      phase: 'divergence',
      nodeLifecycle: 'executing',
    });
    const pausedRes = await submitInquiryAuthorDecision({
      projectPath: projectRoot,
      runId: pausedRunId,
      selectedOptionIds: [pausedOptId],
    });
    expect(pausedRes.ok).toBe(true);
    expect(pausedRes.detail?.run?.status).toBe('running');
    const pausedSettled = await waitForInquiryRunIdle(projectRoot, pausedRunId);
    expect(pausedSettled.run?.status).toBe('completed');

    // 3. partial revival must NOT re-queue budget-interrupted cards on cancelled/deferred nodes
    const partialGuardRunId = 'inq-partial-excl-01';
    const { store: pStore, stealthOptId: pOptId } = seedDivergenceRun(projectRoot, {
      runId: partialGuardRunId,
      status: 'partial',
      phase: 'divergence',
      nodeLifecycle: 'partial',
    });
    const cancelledNodeId = 'node-cancelled-guard';
    pStore.upsertNode({
      nodeId: cancelledNodeId,
      runId: partialGuardRunId,
      kind: 'fork_branch',
      depth: 1,
      realDepth: 1,
      nodeKind: 'possibility',
      lifecycleState: 'cancelled',
      status: 'blocked',
      title: '已取消分支',
      question: '取消分支问题',
      coveredByCardIds: [],
      coverageStatus: 'gap',
      parentNodeIds: [],
      blockedByNodeIds: [],
      updatedAtMs: Date.now(),
    });
    pStore.upsertCard({
      cardId: 'card-cancelled-budget-int',
      runId: partialGuardRunId,
      nodeId: cancelledNodeId,
      sisterId: 'rule-architect',
      sisterPersona: '规则推演师',
      question: '不应复活',
      status: 'interrupted',
      errorReason: 'dynamic-lease-ceiling-reached',
      updatedAtMs: Date.now(),
    });
    const pRes = await submitInquiryAuthorDecision({
      projectPath: projectRoot,
      runId: partialGuardRunId,
      selectedOptionIds: [pOptId],
    });
    expect(pRes.ok).toBe(true);
    expect(pStore.getCard('card-cancelled-budget-int')?.status).toBe('interrupted');
    await waitForInquiryRunIdle(projectRoot, partialGuardRunId);
  });
});
