import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const registeredProjectsForTest: Array<{ projectId: string; path: string; name: string }> = [];

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [], defaultModel: undefined }),
}));

vi.mock('../../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(),
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
}));

vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  getProject: (p: string) =>
    registeredProjectsForTest.find((item) => path.resolve(item.path) === path.resolve(p)) ?? null,
  listProjects: () => [...registeredProjectsForTest],
}));

import {
  getInquiryRunDetail,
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
import {
  listInterruptedDeepWorkForProject,
  reconcileAllStaleDeepInquiryWorkOnStartup,
  recoverInterruptedDeepWork,
} from '../../main/runtime/deepInquiry/resumabilityBridge';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
  INQUIRY_DB_USER_VERSION,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-resumability-s2-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  registeredProjectsForTest.length = 0;
  setDeepInquiryModelDriverForTests(null);
  closeAllDeepInquiryStores();
});

afterAll(() => {
  closeAllDeepInquiryStores();
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp file lock race.
    }
  }
});

describe('Stage 2 L1–L5 Lossless Crash Resumability & SQLite v20 Isolation', () => {
  it('stores inquiry.sqlite under .closure/inquiry (user_version=20, WAL, zero .orison), reconciles crashed runs on startup, and skips SHA-256 sealed cards on resume', async () => {
    const projectRoot = makeTempProject();
    registeredProjectsForTest.push({
      projectId: 'proj-resumable-1',
      path: projectRoot,
      name: '断点续传测试工程',
    });

    const store = getDeepInquiryStore(projectRoot);
    const dbPath = path.join(projectRoot, WORKSPACE_DIRECTORY_NAME, 'inquiry', 'inquiry.sqlite');
    expect(existsSync(dbPath)).toBe(true);
    expect(existsSync(path.join(projectRoot, '.orison'))).toBe(false);

    // Inspect raw SQLite pragmas (`user_version = 20` & `journal_mode = wal`)
    const roDb = new Database(dbPath, { readonly: true });
    try {
      const uv = roDb.pragma('user_version', { simple: true });
      const jm = String(roDb.pragma('journal_mode', { simple: true })).toLowerCase();
      expect(uv).toBe(INQUIRY_DB_USER_VERSION);
      expect(uv).toBe(22);
      expect(jm).toBe('wal');
    } finally {
      roDb.close();
    }

    // Simulate a process crash mid-flight during `cards` phase:
    // - Card 1 ALREADY completed and atomically sealed on disk with valid SHA-256!
    // - Card 2 was `'running'` when Electron crashed!
    // - Reading Session `read-crash-1` was `'running'` when Electron crashed!
    const runId = 'inq-crash-resume-01';
    const nowMs = Date.now();
    const { slug, artifactDirRelPath } = buildWorkspaceArtifactRelDir(
      'research',
      '深海遗迹考据续传',
      runId,
      nowMs,
    );

    store.insertRun({
      summary: {
        runId,
        projectPath: projectRoot,
        slug,
        mode: 'research',
        title: '深海遗迹考据续传',
        rootQuestion: '深海青铜星盘的历法齿轮与潮汐祭祀如何对应？',
        genrePreset: 'niche-lore-archivist',
        scalePreset: 'light',
        status: 'running',
        currentPhase: 'cards',
        dualLoopRound: 0,
        activeSistersCount: 1,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 640,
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
      },
    });

    const planNodeId = `node-plan-${runId.slice(0, 8)}`;
    const subNode1 = `node-sub-${runId.slice(0, 6)}-1`;
    const subNode2 = `node-sub-${runId.slice(0, 6)}-2`;
    store.upsertNode({
      nodeId: planNodeId,
      runId,
      kind: 'plan',
      depth: 0,
      status: 'completed',
      title: '拆解核心问题',
      question: '深海青铜星盘的历法齿轮与潮汐祭祀如何对应？',
      coveredByCardIds: [],
      coverageStatus: 'verified',
      updatedAtMs: nowMs,
    });
    store.upsertNode({
      nodeId: subNode1,
      runId,
      kind: 'card_pack',
      depth: 1,
      status: 'completed',
      title: '星盘齿轮齿数考据',
      question: '星盘十九齿与闰月周期如何咬合？',
      coveredByCardIds: ['card-sealed-1'],
      coverageStatus: 'verified',
      updatedAtMs: nowMs,
    });
    store.upsertNode({
      nodeId: subNode2,
      runId,
      kind: 'card_pack',
      depth: 1,
      status: 'running',
      title: '潮汐祭司暗语破译',
      question: '祭坛碑文中的大潮献祭时刻表如何推算？',
      coveredByCardIds: [],
      coverageStatus: 'gap',
      updatedAtMs: nowMs,
    });

    // Seal Card 1 on disk with real SHA-256
    const sealed = sealCardDeliveryOnDisk({
      projectPath: projectRoot,
      artifactDirRelPath,
      cardId: 'card-sealed-1',
      markdown:
        '# 古天文历法考据官\n\n> 子议题：星盘十九齿与闰月周期如何咬合？\n\n### 星盘历法考据定稿\n十九年七闰齿比完全吻合古巴比伦默冬周期。\n',
    });

    store.upsertCard(
      {
        cardId: 'card-sealed-1',
        runId,
        nodeId: subNode1,
        sisterId: 'canon-archaeologist',
        sisterPersona: '古天文历法考据官',
        question: '星盘十九齿与闰月周期如何咬合？',
        status: 'completed',
        summaryExcerpt: '十九年七闰齿比完全吻合古巴比伦默冬周期。',
        deliveryRelPath: sealed.deliveryRelPath,
        deliverySha256: sealed.deliverySha256,
        deliveryBytes: sealed.deliveryBytes,
        updatedAtMs: nowMs,
      },
      0,
    );

    // Card 2 was interrupted mid-run!
    store.upsertCard(
      {
        cardId: 'card-crashed-2',
        runId,
        nodeId: subNode2,
        sisterId: 'terminology-curator',
        sisterPersona: '古碑铭破译专员',
        question: '祭坛碑文中的大潮献祭时刻表如何推算？',
        status: 'running',
        streamingText: '正在比对碑文第三行残缺楔形文字……',
        updatedAtMs: nowMs,
      },
      1,
    );

    // Also insert an interrupted-on-crash `/read` session + a second dismissable session
    store.insertReadingSession({
      sessionId: 'read-crash-01',
      projectPath: projectRoot,
      slug: '20261112-abyss-tablet',
      title: '深海碑铭原典共读',
      docIds: ['derived:tablet.md'],
      status: 'running',
      currentAction: 'reconstruct',
      turnCount: 2,
      artifactDirRelPath: 'reading/20261112-abyss-tablet',
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    });
    store.insertReadingSession({
      sessionId: 'read-dismiss-02',
      projectPath: projectRoot,
      slug: '20261112-old-draft',
      title: '旧草稿共读',
      docIds: ['derived:old.md'],
      status: 'running',
      currentAction: 'overview',
      turnCount: 1,
      artifactDirRelPath: 'reading/20261112-old-draft',
      createdAtMs: nowMs - 1000,
      updatedAtMs: nowMs - 1000,
    });

    const derivedDir = path.join(projectRoot, 'materials', '.derived');
    mkdirSync(derivedDir, { recursive: true });
    writeFileSync(
      path.join(derivedDir, 'tablet.md'),
      '# 深海碑铭\n朔望大潮之夜，双月同升于海渊之门。',
      'utf8',
    );

    // 1. Simulate app restart reconciliation (`reconcileAllStaleDeepInquiryWorkOnStartup`)!
    const reconciled = reconcileAllStaleDeepInquiryWorkOnStartup();
    expect(reconciled.reconciledRuns).toBe(1);
    expect(reconciled.reconciledReadingSessions).toBe(2);

    // 2. Verify `listInterruptedDeepWorkForProject` surfaces `'deep-inquiry'` and `'deep-read'`!
    const interruptedItems = listInterruptedDeepWorkForProject(projectRoot);
    expect(interruptedItems).toHaveLength(3);
    const inquiryItem = interruptedItems.find((i) => i.id === runId)!;
    expect(inquiryItem.kind).toBe('deep-inquiry');
    expect(inquiryItem.status).toBe('interrupted');
    expect(inquiryItem.resumable).toBe(true);
    expect(inquiryItem.detail).toContain('已封存 1/2 张卡片');

    // 3. Test `dismiss` on `read-dismiss-02`
    const dismissRes = await recoverInterruptedDeepWork({
      projectPath: projectRoot,
      itemIds: ['read-dismiss-02'],
      kind: 'deep-read',
      action: 'dismiss',
    });
    expect(dismissRes.ok).toBe(true);
    expect(dismissRes.dismissedIds).toEqual(['read-dismiss-02']);

    // 4. Test Frontier `resume` on `inq-crash-resume-01`:
    // Track research card LLM calls — MUST ONLY call LLM for `card-crashed-2` and NEVER re-run `card-sealed-1`!
    const researchPromptsSeen: string[] = [];
    let planCallsOnResume = 0;

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          planCallsOnResume += 1;
        }
        if (input.role === 'research') {
          researchPromptsSeen.push(input.userPrompt);
          return {
            text: '### 古碑铭破译定稿\n朔望双月同升每三年出现一次，对应大潮献祭时刻表。',
            inputTokens: 290,
            outputTokens: 150,
            totalTokens: 440,
            modelLabel: 'mock:resumed-sister',
            supportsVision: false,
          };
        }
        if (input.role === 'review') {
          return {
            text: JSON.stringify({ contradictions: [] }),
            inputTokens: 240,
            outputTokens: 50,
            totalTokens: 290,
            modelLabel: 'mock:review',
            supportsVision: false,
          };
        }
        if (input.role === 'synthesis' && input.systemPrompt.includes('divergence')) {
          return {
            text: JSON.stringify({
              gaps: [],
              possibilities: [],
              options: [
                {
                  title: '路线 A：合并默冬历法齿轮与大潮献祭时刻表',
                  summary: '沿双月同升周期推进深海遗迹开启节点。',
                  pros: ['与已封存卡片及碑铭考据完全一致'],
                  cons: ['时间窗口收窄'],
                  recommended: true,
                },
              ],
            }),
            inputTokens: 280,
            outputTokens: 140,
            totalTokens: 420,
            modelLabel: 'mock:synthesis-divergence',
            supportsVision: false,
          };
        }
        return {
          text: '# 深海遗迹考据续传·总报告\n已合并默冬历法齿轮与双月大潮献祭时刻表。',
          inputTokens: 320,
          outputTokens: 160,
          totalTokens: 480,
          modelLabel: 'mock:synthesis',
          supportsVision: false,
        };
      },
    });

    const resumeRes = await recoverInterruptedDeepWork({
      projectPath: projectRoot,
      itemIds: [runId, 'read-crash-01'],
      action: 'resume',
    });
    expect(resumeRes.ok).toBe(true);
    expect(resumeRes.resumedIds).toEqual([runId, 'read-crash-01']);

    const completedDetail = await waitForInquiryRunIdle(projectRoot, runId);
    expect(completedDetail.run?.status).toBe('completed');
    expect(completedDetail.run?.currentPhase).toBe('report');

    // Proof of Frontier L1 + L2/L4 lossless skip:
    // - Plan step was NOT re-run (`planCallsOnResume === 0`)!
    // - `card-sealed-1` was NOT re-run (`researchPromptsSeen` has length 1, ONLY for `card-crashed-2`)!
    expect(planCallsOnResume).toBe(0);
    expect(researchPromptsSeen).toHaveLength(1);
    expect(researchPromptsSeen[0]).toContain('大潮献祭时刻表');

    const finalCheck = getInquiryRunDetail({ projectPath: projectRoot, runId });
    expect(finalCheck.cards.every((c) => c.status === 'completed')).toBe(true);
    expect(listInterruptedDeepWorkForProject(projectRoot)).toHaveLength(0);
  });
});
