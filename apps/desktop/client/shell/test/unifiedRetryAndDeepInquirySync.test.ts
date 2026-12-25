import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ModelRetryStatusEvent } from '@closure/shared-contracts';
import { DEFAULT_TRANSIENT_RETRY_DELAYS_MS } from '@closure/model-protocols';

vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP ?? os.tmpdir(), isPackaged: false },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  notifyModelRetryEvent,
  runWithModelRetryObserver,
} from '@closure/shell-core/model/modelRetryContext';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import { subscribeDeepInquiryEvents } from '@closure/creative-domains/runtime/deepInquiry/eventBus';
import {
  runSisterCardsBatch,
  sendSteerMessageToSister,
} from '../main/runtime/deepInquiry/sisterNetwork';
import {
  DynamicRequestLeaseTracker,
  setDeepInquiryModelDriverForTests,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import {
  createInquiryRun,
  getInquiryRunDetail,
  listInquiryRuns,
  stopAndDrainAllInquiryRuns,
} from '../main/runtime/deepInquiry/inquiryGraphV20';
import type { DeepInquiryStreamEvent, InquirySisterCardView } from '@closure/shared-contracts';

let projectDir: string;

beforeEach(async () => {
  projectDir = await fs.mkdtemp(path.join(os.tmpdir(), 'closure-unified-retry-di-'));
  allowPath(projectDir);
});

afterEach(async () => {
  setDeepInquiryModelDriverForTests(null);
  await stopAndDrainAllInquiryRuns(2_000).catch(() => {});
  closeAllDeepInquiryStores();
  revokePath(projectDir);
  await fs.rm(projectDir, { recursive: true, force: true, maxRetries: 5 });
});

describe('Model retry AsyncLocalStorage observer propagation', () => {
  it('propagates scope & targetId across async boundaries without duplicating explicit callbacks', async () => {
    const received: ModelRetryStatusEvent[] = [];
    const explicit: ModelRetryStatusEvent[] = [];

    await runWithModelRetryObserver(
      { scope: 'chat', targetId: 'session-42', onRetry: (e) => received.push(e) },
      async () => {
        await Promise.resolve();
        notifyModelRetryEvent(
          {
            attempt: 2,
            maxRetries: 7,
            delayMs: 3_000,
            nextRetryAt: 123_456,
            reasonCode: 'acp-empty-turn',
            modelId: 'gemini-4-neon-high',
            protocol: 'antigravity-cli',
          },
          (e) => explicit.push(e),
        );
      },
    );

    expect(received).toHaveLength(1);
    expect(explicit).toHaveLength(1);
    expect(received[0]).toMatchObject({
      attempt: 2,
      maxRetries: 7,
      delayMs: 3_000,
      reasonCode: 'acp-empty-turn',
      scope: 'chat',
      targetId: 'session-42',
    });
  });
});

describe('Deep Inquiry backend: live retry state, DAG/card sync, honest all-failed error, and steer termination guard', () => {
  it('syncs inquiry_nodes in real time with card running -> retrying -> running -> completed/error transitions and exposes failed/retrying counts', async () => {
    const store = getDeepInquiryStore(projectDir);
    const runId = 'inq-sync-test-1';
    const now = Date.now();
    store.insertRun({
      summary: {
        runId,
        projectPath: projectDir,
        slug: 'sync-test',
        mode: 'research',
        title: 'Sync Test',
        rootQuestion: '测试节点与卡片实时同步',
        genrePreset: 'auto',
        scalePreset: 'standard',
        status: 'running',
        currentPhase: 'cards',
        dualLoopRound: 0,
        activeSistersCount: 0,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 0,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath: 'research/sync-test',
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

    store.upsertNode(
      {
        nodeId: 'node-card-1',
        runId,
        kind: 'card_pack',
        depth: 1,
        status: 'pending',
        title: '子问题 1',
        question: '问题 1',
        coveredByCardIds: [],
        updatedAtMs: now,
      },
      1,
    );
    store.upsertNode(
      {
        nodeId: 'node-card-2',
        runId,
        kind: 'card_pack',
        depth: 1,
        status: 'pending',
        title: '子问题 2',
        question: '问题 2',
        coveredByCardIds: [],
        updatedAtMs: now,
      },
      2,
    );

    const cards: InquirySisterCardView[] = [
      {
        cardId: 'card-1',
        runId,
        nodeId: 'node-card-1',
        sisterId: 'sister-1',
        sisterPersona: '考据员 A',
        question: '问题 1',
        status: 'pending',
        updatedAtMs: now,
      },
      {
        cardId: 'card-2',
        runId,
        nodeId: 'node-card-2',
        sisterId: 'sister-2',
        sisterPersona: '考据员 B',
        question: '问题 2',
        status: 'pending',
        updatedAtMs: now,
      },
    ];
    cards.forEach((c, i) => store.upsertCard(c, i));

    const observedEvents: DeepInquiryStreamEvent[] = [];
    const unsubscribe = subscribeDeepInquiryEvents((ev) => observedEvents.push(ev));

    let sawRetryingSummary = false;
    let sawRetryingNode = false;

    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input) {
        if (input.retryTargetId === 'card-1') {
          input.onRetry?.({
            attempt: 1,
            maxRetries: DEFAULT_TRANSIENT_RETRY_DELAYS_MS.length,
            delayMs: 3_000,
            nextRetryAt: Date.now() + 3_000,
            reasonCode: 'acp-empty-turn',
          });
          // Verify SQLite immediately projects retrying state on card, parent DAG node, and run summary
          const retryingCard = store.getCard('card-1');
          const retryingNode = store.getNode('node-card-1');
          const liveSummary = store.getRunSummary(runId);
          expect(retryingCard?.status).toBe('retrying');
          expect(retryingCard?.retryState?.reasonCode).toBe('acp-empty-turn');
          if (retryingNode?.status === 'retrying' && retryingNode.retryState?.attempt === 1) {
            sawRetryingNode = true;
          }
          if ((liveSummary?.retryingCardsCount ?? 0) >= 1) {
            sawRetryingSummary = true;
          }
          // Recover with streaming text delta
          input.onDelta?.('恢复后的调研结论正文。');
          expect(store.getCard('card-1')?.status).toBe('running');
          expect(store.getCard('card-1')?.retryState).toBeUndefined();
          return {
            text: '恢复后的调研结论正文。',
            inputTokens: 10,
            outputTokens: 10,
            totalTokens: 20,
            modelLabel: 'test:model',
            supportsVision: false,
          };
        }
        // Card 2 fails
        throw new Error('upstream 503 after retries');
      },
    });

    try {
      await runSisterCardsBatch({
        projectPath: projectDir,
        runId,
        artifactDirRelPath: 'research/sync-test',
        rootQuestion: '测试节点与卡片实时同步',
        genrePreset: 'auto',
        cards,
        sisterParallel: 2,
        leaseTracker: new DynamicRequestLeaseTracker({ unlimitedCeiling: true }),
      });
    } finally {
      unsubscribe();
    }

    expect(sawRetryingNode).toBe(true);
    expect(sawRetryingSummary).toBe(true);
    expect(observedEvents.some((e) => e.kind === 'card-retrying' && e.cardId === 'card-1')).toBe(
      true,
    );

    // Card 1 completed -> node-card-1 completed; Card 2 error -> node-card-2 immediately synced to error (NOT pending!)
    expect(store.getCard('card-1')?.status).toBe('completed');
    expect(store.getNode('node-card-1')?.status).toBe('completed');
    expect(store.getCard('card-2')?.status).toBe('error');
    expect(store.getNode('node-card-2')?.status).toBe('error');
    expect(store.getNode('node-card-2')?.errorReason).toContain('503');

    // Run summary and listRuns expose live failedCardsCount = 1, retryingCardsCount = 0
    const summaryAfter = store.getRunSummary(runId);
    expect(summaryAfter?.failedCardsCount).toBe(1);
    expect(summaryAfter?.retryingCardsCount).toBe(0);
    const listed = listInquiryRuns({ projectPath: projectDir });
    expect(listed.runs[0]?.failedCardsCount).toBe(1);
    expect(listed.runs[0]?.retryingCardsCount).toBe(0);

    // Steer guard: targeting failed card-2 or completed card-1 MUST be rejected with card-already-terminated
    const steerFailed = await sendSteerMessageToSister({
      projectPath: projectDir,
      runId,
      targetCardId: 'card-2',
      intent: 'course_correct',
      message: '请重新补充一下背景',
    });
    expect(steerFailed.ok).toBe(false);
    expect(steerFailed.errorCode).toBe('card-already-terminated');
    expect(steerFailed.receipt).toBeUndefined();

    const steerCompleted = await sendSteerMessageToSister({
      projectPath: projectDir,
      runId,
      targetCardId: 'card-1',
      intent: 'course_correct',
      message: '补充一下已经完成的卡',
    });
    expect(steerCompleted.ok).toBe(false);
    expect(steerCompleted.errorCode).toBe('card-already-terminated');

    // Steer targeting failed DAG node is also rejected
    const steerFailedNode = await sendSteerMessageToSister({
      projectPath: projectDir,
      runId,
      targetNodeId: 'node-card-2',
      intent: 'course_correct',
      message: '补充失败节点',
    });
    expect(steerFailedNode.ok).toBe(false);
    expect(steerFailedNode.errorCode).toBe('card-already-terminated');

    // Verify ZERO dead `queued` steer rows were inserted into SQLite
    expect(store.listSteers(runId)).toHaveLength(0);
  });

  it('transitions full run and failed card_pack nodes honestly to error when all sister cards fail', async () => {
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input) {
        if (input.role === 'coordinator') {
          return {
            text: JSON.stringify({
              subtasks: [
                { title: '维度一', question: '子问题一', sisterId: 's1', sisterPersona: '专家一' },
                { title: '维度二', question: '子问题二', sisterId: 's2', sisterPersona: '专家二' },
              ],
            }),
            inputTokens: 10,
            outputTokens: 20,
            totalTokens: 30,
            modelLabel: 'test:coord',
            supportsVision: false,
          };
        }
        throw new Error('all sister cards failed with 503');
      },
    });

    const created = await createInquiryRun({
      projectPath: projectDir,
      rootQuestion: '全卡失败诚实终态验证',
      scalePreset: 'light',
      sisterParallel: 2,
    });
    expect(created.ok).toBe(true);
    const runId = created.run!.runId;

    // Wait for background graph loop to settle
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const detail = getInquiryRunDetail({ projectPath: projectDir, runId });
      if (detail.run?.status === 'error' || detail.run?.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const detail = getInquiryRunDetail({ projectPath: projectDir, runId });
    expect(detail.run?.status).toBe('error');
    expect(detail.run?.failedCardsCount).toBeGreaterThanOrEqual(2);
    const failedTopicNodes = detail.nodes.filter((n) => n.status === 'error');
    expect(failedTopicNodes.length).toBeGreaterThanOrEqual(1);
    expect(detail.cards.length).toBeGreaterThanOrEqual(2);
    expect(detail.cards.every((c) => c.status === 'error')).toBe(true);

    // Steering a run already in error state is rejected with run-already-terminated
    const steerRun = await sendSteerMessageToSister({
      projectPath: projectDir,
      runId,
      intent: 'course_correct',
      message: '已失败的推演不能排队',
    });
    expect(steerRun.ok).toBe(false);
    expect(steerRun.errorCode).toBe('run-already-terminated');
  }, 20_000);
});
