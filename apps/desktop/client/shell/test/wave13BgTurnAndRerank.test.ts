import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import type { WorkflowRuntimeOptions } from '@closure/desktop-agent';

const mocks = vi.hoisted(() => ({
  handle: vi.fn(),
  send: vi.fn(),
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
  createRuntime: vi.fn(),
  prepareOrdinaryAuthorRunPlan: vi.fn((projectPath: string) => ({
    planId: `plan:${path.basename(projectPath)}`,
  })),
  getProject: vi.fn<
    (
      projectPath: string,
    ) => { projectId: string; path: string; deletedAt?: string | null } | undefined
  >(() => undefined),
  listProjects: vi.fn<() => Array<{ projectId: string; path: string; deletedAt?: string | null }>>(
    () => [],
  ),
  searchCraft: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: mocks.handle },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));

vi.mock('../main/logger', () => ({ getLogger: () => mocks.logger }));
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: vi.fn(() => ({ keyId: 'k1', modelId: 'm1', protocol: 'openai-compatible' })),
  resolveDefaultNativeModelRef: () => ({ keyId: 'k1', modelId: 'm1' }),
  enrichSlotAssignment: (a: unknown) => a,
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
  resolveRerankModel: vi.fn(() => {
    throw new Error('selected-local-needs-local-resolver');
  }),
}));
vi.mock('../main/ipc/configIpc', () => ({
  readTaskModelSlots: vi.fn(() => undefined),
  readTaskModelPools: vi.fn(() => undefined),
  readModelConfigFromDisk: vi.fn(() => ({ keys: [] })),
  readUserPreferencesFromDisk: vi.fn(() => ({})),
}));
vi.mock('../main/db/projectRepository', () => ({
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  getProject: mocks.getProject,
  listProjects: mocks.listProjects,
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  nativeDialoguePorts: {
    isProjectNativeActive: vi.fn(async () => true),
  },
  prepareOrdinaryAuthorRunPlan: mocks.prepareOrdinaryAuthorRunPlan,
  readSessionPresentationHistory: vi.fn(),
  captureNativeOriginalRequestBookendForProject: vi.fn(async () => ({
    assertCurrent: () => undefined,
  })),
  captureNativeOperationForAuthor: vi.fn(),
}));
vi.mock('../main/db/closureCraftRetrieval', () => ({
  searchCraft: mocks.searchCraft,
}));
vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  createWorkflowRuntime: mocks.createRuntime,
}));

import {
  acquireProjectRun,
  hasActiveStreamAbortController,
  isProjectLeaderRunActive,
  registerAgentIpc,
  releaseProjectRun,
} from '../main/ipc/agentIpc';
import { currentRetrievalQuerySession } from '../main/db/retrievalQuerySession';
import { notifyModelRetryEvent } from '../main/model/modelRetryContext';
import { queryCraftHandler } from '../main/ipc/toolHandlers/closureCraftHandlers';
import {
  rerankCandidates,
  resetRerankResolutionWarningDedupeForTests,
  setLocalRerankResolver,
} from '../main/db/closureRerank';
import type { LocalRerankerProvider } from '../main/model/localReranker/provider';
import type { LocalRerankSession } from '../main/model/localReranker/types';
import { SHOWCASE_SANDBOX_READONLY_ERROR } from '../main/core/showcaseExecutionPolicy';

const NORMAL_PROJECT = path.resolve('/tmp/closure-w13-normal-proj');
const SANDBOX_PROJECT = path.resolve('/tmp/showcase-sandbox/magical-girl-rice-shower');

describe('Wave 13 Slice 2: shell runLeaderEventTurn wrapper & query_craft local reranker fallback', () => {
  let installedOptions: WorkflowRuntimeOptions;

  beforeAll(() => {
    mocks.createRuntime.mockReturnValue({
      getSession: vi.fn((id: string) => {
        if (id === 'leader-normal') return { id, projectPath: NORMAL_PROJECT, status: 'idle' };
        if (id === 'leader-sandbox') return { id, projectPath: SANDBOX_PROJECT, status: 'idle' };
        return undefined;
      }),
      listSessions: vi.fn(() => ({ sessions: [] })),
      abortRun: vi.fn(() => true),
      runChapterChain: vi.fn(),
    });
    registerAgentIpc(() => ({ webContents: { send: mocks.send } }) as unknown as BrowserWindow);
    installedOptions = mocks.createRuntime.mock.calls[0]?.[0] as WorkflowRuntimeOptions;
  });

  beforeEach(() => {
    mocks.prepareOrdinaryAuthorRunPlan.mockClear();
    mocks.getProject.mockReset();
    mocks.listProjects.mockReset().mockReturnValue([]);
    mocks.searchCraft.mockReset().mockResolvedValue([]);
    mocks.logger.warn.mockClear();
    mocks.logger.info.mockClear();
    resetRerankResolutionWarningDedupeForTests();
  });

  afterEach(() => {
    releaseProjectRun(NORMAL_PROJECT, 'leader-normal');
    releaseProjectRun(NORMAL_PROJECT, 'other-leader');
    setLocalRerankResolver(() => null);
  });

  it('wires runLeaderEventTurn with runPlan, backgroundRerankIdentity, modelRetryObserver, project gate, and abort tracking', async () => {
    expect(typeof installedOptions.runLeaderEventTurn).toBe('function');
    mocks.getProject.mockReturnValue({ projectId: '00001', path: NORMAL_PROJECT });

    const observedEvents: Array<{ type: string; data: unknown }> = [];
    let observedRunPlan: { readonly planId: string } | undefined;
    let observedRerankIdentity: ReturnType<typeof currentRetrievalQuerySession> | undefined;
    let activeDuringRun = false;
    let abortTrackedDuringRun = false;

    const controller = new AbortController();
    await installedOptions.runLeaderEventTurn!({
      sessionId: 'leader-normal',
      projectPath: NORMAL_PROJECT,
      kind: 'bg_completed_event',
      content: 'DeepInquiry completed',
      abortController: controller,
      sendEvent: (event) => observedEvents.push(event as { type: string; data: unknown }),
      executeStream: async (overrides) => {
        observedRunPlan = overrides?.runPlan;
        observedRerankIdentity = currentRetrievalQuerySession();
        activeDuringRun = isProjectLeaderRunActive(NORMAL_PROJECT);
        abortTrackedDuringRun = hasActiveStreamAbortController('leader-normal');
        notifyModelRetryEvent({
          attempt: 1,
          maxRetries: 3,
          delayMs: 1000,
          nextRetryAt: Date.now() + 1000,
          reasonCode: 'network-error',
          modelId: 'm1',
          protocol: 'openai-compatible',
        });
      },
    });

    expect(mocks.prepareOrdinaryAuthorRunPlan).toHaveBeenCalledWith(NORMAL_PROJECT);
    expect(observedRunPlan).toEqual({ planId: `plan:${path.basename(NORMAL_PROJECT)}` });
    expect(observedRerankIdentity?.rerankIdentity).toEqual({
      projectId: '00001',
      requestId: 'leader-event:bg_completed_event:leader-normal',
      logicalQueryId: 'leader-event:bg_completed_event:leader-normal',
      priority: 'background',
      signal: controller.signal,
    });
    expect(observedEvents).toContainEqual(
      expect.objectContaining({
        type: 'model_retry',
        data: expect.objectContaining({ targetId: 'leader-normal', attempt: 1 }),
      }),
    );
    expect(activeDuringRun).toBe(true);
    expect(abortTrackedDuringRun).toBe(true);
    // Outer finally always cleans up both run lease and abort controller tracking
    expect(isProjectLeaderRunActive(NORMAL_PROJECT)).toBe(false);
    expect(hasActiveStreamAbortController('leader-normal')).toBe(false);
  });

  it('blocks 00000 showcase sandbox in runLeaderEventTurn before touching run-budget-plans or executeStream', async () => {
    const executeStream = vi.fn(async () => undefined);
    await expect(
      installedOptions.runLeaderEventTurn!({
        sessionId: 'leader-sandbox',
        projectPath: SANDBOX_PROJECT,
        kind: 'chain_completed_event',
        content: 'chain done',
        abortController: new AbortController(),
        sendEvent: () => undefined,
        executeStream,
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

    expect(mocks.prepareOrdinaryAuthorRunPlan).not.toHaveBeenCalled();
    expect(executeStream).not.toHaveBeenCalled();
    expect(hasActiveStreamAbortController('leader-sandbox')).toBe(false);
  });

  it('defers with project_run_active when another session holds the project leader gate', async () => {
    const held = acquireProjectRun(NORMAL_PROJECT, 'other-leader');
    expect(held.ok).toBe(true);
    const executeStream = vi.fn(async () => undefined);

    try {
      await expect(
        installedOptions.runLeaderEventTurn!({
          sessionId: 'leader-normal',
          projectPath: NORMAL_PROJECT,
          kind: 'bg_completed_event',
          content: 'bg done',
          abortController: new AbortController(),
          sendEvent: () => undefined,
          executeStream,
        }),
      ).rejects.toThrow('project_run_active|heldBy=other-leader');
      expect(executeStream).not.toHaveBeenCalled();
    } finally {
      if (held.ok) held.release();
    }
  });

  it('Bonus D: queryCraftHandler builds background rerankIdentity when retrievalQuerySession and nativeTurnReference are absent, avoiding selected-local-needs-local-resolver', async () => {
    mocks.getProject.mockReturnValue({ projectId: '00001', path: NORMAL_PROJECT });
    const abort = new AbortController().signal;

    await queryCraftHandler({
      params: { query: '猫娘政治路线考据', craft_type: 'kaogu', k: 5 },
      projectDir: NORMAL_PROJECT,
      sessionId: 'sess-kaogu-1',
      abort,
    });

    expect(mocks.searchCraft).toHaveBeenCalledTimes(1);
    const [, passedOpts] = mocks.searchCraft.mock.calls[0] as [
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
    expect(passedOpts.rerankIdentity?.projectId).toBe('00001');
    expect(passedOpts.rerankIdentity?.priority).toBe('background');
    expect(passedOpts.rerankIdentity?.requestId).toMatch(/^query-craft-bg:00001:sess-kaogu-1:/);
    expect(passedOpts.rerankIdentity?.logicalQueryId).toBe(passedOpts.rerankIdentity?.requestId);
    expect(passedOpts.rerankIdentity?.signal).toBe(abort);

    // Verify passing that fallback identity into real rerankCandidates hits local GTE Reranker
    // instead of falling through to remote resolveRerankModel (`selected-local-needs-local-resolver`).
    const scoreSpy = vi.fn(async (_batch: readonly string[]) => [0.91, 0.42]);
    const localProvider: LocalRerankerProvider = {
      selectionRevision: 'gte-local-rev-1',
      withSession: async <T>(
        _context: unknown,
        fn: (session: LocalRerankSession, ownedSignal: AbortSignal) => Promise<T>,
      ): Promise<T> =>
        fn(
          {
            fingerprint: 'gte-multilingual-q8',
            tokenizer: {
              count: async (text: string) => Math.max(1, Math.ceil(text.length / 2)),
              countPair: async (q: string, d: string) =>
                Math.max(1, Math.ceil((q.length + d.length) / 2)),
            },
            score: async () => [0.91, 0.42],
            dispose: async () => undefined,
          },
          abort,
        ),
      score: async (
        _ctx: unknown,
        _query: string,
        batch: readonly string[],
        onDispatched?: () => void,
        onReturned?: (count: number) => void,
      ): Promise<number[]> => {
        onDispatched?.();
        const vals = await scoreSpy(batch);
        onReturned?.(vals.length);
        return vals;
      },
    } as unknown as LocalRerankerProvider;

    setLocalRerankResolver((identity) => ({
      provider: localProvider,
      context: { ...identity, selectionRevision: localProvider.selectionRevision },
    }));

    const hits = [
      { id: 'doc-1', bodyText: '政治路线考据史料一' },
      { id: 'doc-2', bodyText: '政治路线考据史料二' },
    ];
    const evidence = hits.map((h) => ({
      candidateId: h.id,
      sourceRevision: `rev-${h.id}`,
      textKind: 'text' as const,
      body: h.bodyText,
      sourceStart: 0,
      primarySpan: { start: 0, end: h.bodyText.length },
    }));

    const reranked = await rerankCandidates('政治路线考据', hits, 2, {
      identity:
        passedOpts.rerankIdentity as import('../main/model/localReranker/types').RerankRequestIdentity,
      evidence,
      resolveModel: () => {
        throw new Error('selected-local-needs-local-resolver');
      },
    });

    expect(scoreSpy).toHaveBeenCalledTimes(1);
    expect(reranked.map((h) => h.id)).toEqual(['doc-1', 'doc-2']);
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  it('Bonus D: queryCraftHandler leaves rerankIdentity undefined for 00000 showcase sandbox or unregistered projectDir', async () => {
    const abort = new AbortController().signal;

    // 1) 00000 showcase sandbox
    mocks.getProject.mockReturnValue({ projectId: '00000', path: SANDBOX_PROJECT });
    await queryCraftHandler({
      params: { query: '示范书考据', k: 5 },
      projectDir: SANDBOX_PROJECT,
      sessionId: 'sess-sandbox',
      abort,
    });
    expect(mocks.searchCraft.mock.calls[0]?.[1]?.rerankIdentity).toBeUndefined();

    // 2) Unregistered project
    mocks.searchCraft.mockClear();
    mocks.getProject.mockReturnValue(undefined);
    await queryCraftHandler({
      params: { query: '未注册考据', k: 5 },
      projectDir: path.resolve('/tmp/unregistered-proj'),
      sessionId: 'sess-unreg',
      abort,
    });
    expect(mocks.searchCraft.mock.calls[0]?.[1]?.rerankIdentity).toBeUndefined();
  });

  it('Bonus D: preserves explicit retrievalQuerySession and nativeTurnReference foreground precedence', async () => {
    mocks.getProject.mockReturnValue({ projectId: '00001', path: NORMAL_PROJECT });
    const abort = new AbortController().signal;

    const sessionIdentity = {
      projectId: '00001',
      requestId: 'explicit-session-req',
      logicalQueryId: 'explicit-session-req',
      priority: 'background' as const,
      signal: abort,
    };
    await queryCraftHandler({
      params: { query: '会话级优先', k: 5 },
      projectDir: NORMAL_PROJECT,
      sessionId: 'sess-1',
      abort,
      retrievalQuerySession: { rerankIdentity: sessionIdentity } as never,
    });
    expect(mocks.searchCraft.mock.calls[0]?.[1]?.rerankIdentity).toBe(sessionIdentity);

    mocks.searchCraft.mockClear();
    await queryCraftHandler({
      params: { query: '原生回合优先', k: 5 },
      projectDir: NORMAL_PROJECT,
      sessionId: 'sess-1',
      abort,
      nativeTurnReference: {
        sessionId: 'sess-1',
        originalRequestId: 'turn:sess-1:msg-1',
        toolOccurrence: { callId: 'call-1', sourceMessageId: 'msg-1', toolName: 'query_craft' },
      } as never,
    });
    expect(mocks.searchCraft.mock.calls[0]?.[1]?.rerankIdentity).toEqual({
      projectId: '00001',
      requestId: 'turn:sess-1:msg-1',
      logicalQueryId: 'call-1',
      priority: 'foreground',
      signal: abort,
    });
  });
});
