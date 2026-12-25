import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { BrowserWindow } from 'electron';
import { WORKSPACE_DIRECTORY_NAME, type InterruptedWorkItem } from '@closure/shared-contracts';
import { AGENT_RESUMABILITY_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { allowPath, revokePath } from '../main/core/pathGuard';
import { rmBestEffort } from './rmBestEffort';

const mocks = vi.hoisted(() => ({
  handle: vi.fn(),
  send: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  updateSessionStatus: vi.fn(),
  listProjects: vi.fn(
    () => [] as Array<{ projectId: string; path: string; deletedAt?: string | null }>,
  ),
  getProject: vi.fn(() => undefined as { projectId: string; path: string } | undefined),
  getSenderWatchedProjectDir: vi.fn((_senderId: number) => undefined as string | undefined),
  listInterruptedChapterChainEntriesDetached: vi.fn(
    () => [] as Array<{ item: InterruptedWorkItem; runId: string }>,
  ),
  invokeResumeChapterChain: vi.fn(async (_event: unknown, _input: unknown) => ({
    status: 'completed',
    runId: 'resumed-chain-1',
    errors: [] as string[],
  })),
  listInterruptedDeconJobs: vi.fn(() => [] as InterruptedWorkItem[]),
  recoverInterruptedDeconJobs: vi.fn(async () => ({
    resumedIds: [] as string[],
    dismissedIds: [] as string[],
    failed: [] as Array<{ id: string; kind?: InterruptedWorkItem['kind']; error: string }>,
  })),
  reconcileOrphanDeconJobs: vi.fn(() => 0),
  listInterruptedCraftDistills: vi.fn(() => [] as InterruptedWorkItem[]),
  recoverInterruptedCraftDistills: vi.fn(async () => ({
    resumedIds: [] as string[],
    dismissedIds: [] as string[],
    failed: [] as Array<{ id: string; kind?: InterruptedWorkItem['kind']; error: string }>,
  })),
  reconcileOrphanCraftDistills: vi.fn(() => 0),
  planWorldBackfillGaps: vi.fn(async () => ({
    gaps: [{ episodeId: 'ep1', chapterId: 'ch-001', reason: 'missing-generation' as const }],
  })),
  publishWorldGenerationForBackfill: vi.fn(async () => ({
    published: true,
    generation: 7,
    generationStatus: 'published' as const,
  })),
  capturedRuntimeOptions: null as Record<string, unknown> | null,
  sessions: [] as Array<{
    id: string;
    projectPath: string;
    status: string;
    title?: string;
    sessionRole?: 'primary' | 'child';
    updatedAt?: number;
    messages?: Array<Record<string, unknown>>;
  }>,
  streamMessageCalls: [] as Array<Record<string, unknown>>,
  resumeBgTaskMock: vi.fn(async (taskId: string) => ({
    ok: true as const,
    taskId,
    childSessionId: `child-${taskId}`,
  })),
  cancelChapterOperationMock: vi.fn(async () => undefined),
  clearChainSnapshotMock: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: mocks.handle },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {
    isEncryptionAvailable: vi.fn(() => false),
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));
vi.mock('../main/logger', () => ({
  getLogger: () => ({ warn: mocks.warn, info: mocks.info, error: mocks.error, debug: vi.fn() }),
}));
vi.mock('../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('../main/ipc/projectIpc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/projectIpc')>()),
  getSenderWatchedProjectDir: mocks.getSenderWatchedProjectDir,
}));
vi.mock('../main/db/projectRepository', () => ({
  SHOWCASE_SANDBOX_PROJECT_ID: '00000',
  listProjects: mocks.listProjects,
  getProject: mocks.getProject,
}));
vi.mock('../main/runtime/piDurable/interruptedChapterChains', () => ({
  listInterruptedChapterChainEntriesDetached: mocks.listInterruptedChapterChainEntriesDetached,
  listInterruptedChapterChainsDetached: () =>
    mocks.listInterruptedChapterChainEntriesDetached().map((e) => e.item),
}));
vi.mock('../main/ipc/closureChainIpc', () => ({
  invokeResumeChapterChain: mocks.invokeResumeChapterChain,
}));
vi.mock('../main/ipc/deconIpc', () => ({
  listInterruptedDeconJobs: mocks.listInterruptedDeconJobs,
  recoverInterruptedDeconJobs: mocks.recoverInterruptedDeconJobs,
  reconcileOrphanDeconJobs: mocks.reconcileOrphanDeconJobs,
}));
vi.mock('../main/ipc/craftIpc', () => ({
  listInterruptedCraftDistills: mocks.listInterruptedCraftDistills,
  recoverInterruptedCraftDistills: mocks.recoverInterruptedCraftDistills,
  reconcileOrphanCraftDistills: mocks.reconcileOrphanCraftDistills,
}));
vi.mock('../main/db/worldStateBackfill', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/db/worldStateBackfill')>()),
  planWorldBackfillGaps: mocks.planWorldBackfillGaps,
}));
vi.mock('../main/ipc/toolHandlers/worldStateHandlers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/ipc/toolHandlers/worldStateHandlers')>()),
  publishWorldGenerationForBackfill: mocks.publishWorldGenerationForBackfill,
}));
vi.mock('../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: vi.fn(),
  handleGenerateTextStream: vi.fn(),
  enrichSlotAssignment: (a: unknown) => a,
  resolveDefaultNativeModelRef: () => ({ keyId: 'k1', modelId: 'm1' }),
  resolveModel: (ref: { keyId: string; modelId: string }) => ({
    ...ref,
    protocol: 'openai-compatible',
    capability: 'text',
  }),
}));
vi.mock('../main/ipc/configIpc', () => ({
  readTaskModelSlots: vi.fn(() => undefined),
  readTaskModelPools: vi.fn(() => undefined),
  readUserPreferencesFromDisk: vi.fn(() => ({})),
  readModelConfigFromDisk: vi.fn(() => ({ keys: [] })),
}));

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    updateSessionStatus: mocks.updateSessionStatus,
    createWorkflowRuntime: vi.fn((options: Record<string, unknown>) => {
      mocks.capturedRuntimeOptions = options;
      return {
        getSession: vi.fn((id: string, explicitProj?: string) => {
          const found = mocks.sessions.find(
            (s) => s.id === id && (!explicitProj || s.projectPath === explicitProj),
          );
          return found ? { ...found, messages: found.messages ?? [] } : undefined;
        }),
        listSessions: vi.fn((projPath?: string) => ({
          sessions: projPath
            ? mocks.sessions.filter((s) => s.projectPath === projPath)
            : mocks.sessions,
        })),
        streamMessage: vi.fn(async (input: Record<string, unknown>) => {
          mocks.streamMessageCalls.push(input);
          const sendEvent = input.sendEvent as ((ev: unknown) => void) | undefined;
          sendEvent?.({ type: 'done', data: { status: 'completed' } });
        }),
        resumeBgTask: mocks.resumeBgTaskMock,
        cancelChapterOperation: mocks.cancelChapterOperationMock,
        clearChainSnapshot: mocks.clearChainSnapshotMock,
        abortRun: vi.fn(async () => true),
      };
    }),
  };
});

import { getBgTaskRegistry } from '@closure/desktop-agent';
import {
  getProjectActiveRuns,
  reconcileStaleProjectRuns,
  registerAgentIpc,
} from '../main/ipc/agentIpc';

const PROJ = realpathSync.native(mkdtempSync(join(tmpdir(), 'agent-resumability-ipc-')));
allowPath(PROJ);

registerAgentIpc(() => ({ webContents: { send: mocks.send } }) as unknown as BrowserWindow);

afterAll(() => {
  revokePath(PROJ);
  rmBestEffort(PROJ);
});

function makeMainFrameEvent(senderId = 1) {
  const mainFrame = { isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
}

function getIpcHandler<T = (...args: unknown[]) => Promise<unknown>>(channel: string): T {
  const entry = mocks.handle.mock.calls.find(([c]) => c === channel);
  expect(entry, `Missing IPC handler for ${channel}`).toBeDefined();
  return entry![1] as T;
}

beforeEach(() => {
  mocks.send.mockClear();
  mocks.updateSessionStatus.mockClear();
  mocks.streamMessageCalls.length = 0;
  mocks.resumeBgTaskMock.mockClear();
  mocks.invokeResumeChapterChain.mockClear();
  mocks.listInterruptedChapterChainEntriesDetached.mockReset().mockReturnValue([]);
  mocks.listInterruptedDeconJobs.mockReset().mockReturnValue([]);
  mocks.recoverInterruptedDeconJobs
    .mockReset()
    .mockResolvedValue({ resumedIds: [], dismissedIds: [], failed: [] });
  mocks.listInterruptedCraftDistills.mockReset().mockReturnValue([]);
  mocks.recoverInterruptedCraftDistills
    .mockReset()
    .mockResolvedValue({ resumedIds: [], dismissedIds: [], failed: [] });
  mocks.getSenderWatchedProjectDir.mockReset().mockReturnValue(undefined);
  mocks.listProjects.mockReset().mockReturnValue([{ projectId: 'p1', path: PROJ }]);
  mocks.getProject.mockReset().mockReturnValue({ projectId: 'p1', path: PROJ });
  mocks.sessions = [];
  getBgTaskRegistry().__clearForTest();
  rmBestEffort(join(PROJ, WORKSPACE_DIRECTORY_NAME, 'bg-tasks.json'));
  for (const k of [...getProjectActiveRuns().keys()]) {
    (getProjectActiveRuns() as Map<string, unknown>).delete(k);
  }
});

describe('agentIpc resumability handlers, reconciliation & world-backfill wiring', () => {
  it('wires planWorldBackfill and publishWorldGeneration into createWorkflowRuntime and nativeDialogue', async () => {
    expect(mocks.capturedRuntimeOptions).toBeTruthy();
    const planFn = mocks.capturedRuntimeOptions!.planWorldBackfill as (
      projectDir: string,
      opts?: { episodeIds?: string[] },
    ) => Promise<unknown>;
    const publishFn = mocks.capturedRuntimeOptions!.publishWorldGeneration as (
      req: Record<string, unknown>,
    ) => Promise<unknown>;
    const nativeDialogue = mocks.capturedRuntimeOptions!.nativeDialogue as Record<string, unknown>;
    expect(typeof planFn).toBe('function');
    expect(typeof publishFn).toBe('function');
    expect(nativeDialogue.planWorldBackfill).toBe(planFn);

    await planFn(PROJ, { episodeIds: ['ep1'] });
    expect(mocks.planWorldBackfillGaps).toHaveBeenCalledWith('p1', PROJ, { episodeIds: ['ep1'] });

    mkdirSync(join(PROJ, 'chapters'), { recursive: true });
    writeFileSync(
      join(PROJ, 'project.yaml'),
      JSON.stringify({
        episode_outlines: [{ id: 'ep1', index: 1 }],
        novel: { chapters: [{ id: 'ch-001', sort_order: 1 }] },
      }),
    );
    writeFileSync(join(PROJ, 'chapters', 'ch-001.md'), '正文内容');

    const pubRes = await publishFn({
      generation: { episodeId: 'ep1', axisOutcomes: {}, recipe: {} },
      writes: [],
    });
    expect(pubRes).toMatchObject({ published: true, generation: 7, generationStatus: 'published' });
    expect(mocks.publishWorldGenerationForBackfill).toHaveBeenCalledOnce();
  });

  it('reconcileStaleProjectRuns marks crash-orphaned running sessions as interrupted and runs orphan pipeline sweeps', async () => {
    mocks.sessions = [
      { id: 'sess-crash-1', projectPath: PROJ, status: 'running', sessionRole: 'primary' },
      { id: 'sess-idle-1', projectPath: PROJ, status: 'idle', sessionRole: 'primary' },
    ];
    await reconcileStaleProjectRuns();

    expect(mocks.updateSessionStatus).toHaveBeenCalledExactlyOnceWith(
      'sess-crash-1',
      'interrupted',
    );
    expect(mocks.reconcileOrphanCraftDistills).toHaveBeenCalledOnce();
    expect(mocks.reconcileOrphanDeconJobs).toHaveBeenCalledOnce();
  });

  it('agent:stream-message forwards resumeTurn, resolves cold watched session, and promotes persisted nativeRecovery on continue', async () => {
    const nativeRef = {
      projectPath: PROJ,
      sessionId: 'sess-ask',
      conversationId: 'conv-ask',
      taskId: '1',
      callId: 'call-1',
    };
    mocks.getSenderWatchedProjectDir.mockReturnValue(PROJ);
    mocks.sessions = [
      {
        id: 'sess-ask',
        projectPath: PROJ,
        status: 'interrupted',
        messages: [
          {
            id: 'msg-fallback-ans',
            role: 'user',
            content: '作者对提问的回答：选方案A',
            createdAt: 1000,
            nativeRecovery: { reference: nativeRef },
          },
        ],
      },
    ];

    const streamHandler = getIpcHandler('agent:stream-message');
    const res = await streamHandler(makeMainFrameEvent(42), {
      sessionId: 'sess-ask',
      content: '',
      resumeTurn: { mode: 'continue' },
    });
    expect(res).toEqual({ status: 'completed' });
    expect(mocks.streamMessageCalls).toHaveLength(1);
    expect(mocks.streamMessageCalls[0]).toMatchObject({
      sessionId: 'sess-ask',
      content: '作者对提问的回答：选方案A',
      recoveredAuthorQuestion: nativeRef,
    });
  });

  it('agent:resume-bg-task validates schema and delegates to runtime.resumeBgTask', async () => {
    const resumeBgHandler = getIpcHandler(AGENT_RESUMABILITY_CHANNELS.resumeBgTask);
    const out = await resumeBgHandler(makeMainFrameEvent(), {
      taskId: 'bg-task-42',
      projectPath: PROJ,
    });
    expect(out).toEqual({ ok: true, taskId: 'bg-task-42', childSessionId: 'child-bg-task-42' });
    expect(mocks.resumeBgTaskMock).toHaveBeenCalledWith('bg-task-42', {
      projectPath: PROJ,
      initiatedBy: 'author',
    });
  });

  it('aggregates all 5 interrupted work kinds (deduplicating chapter-chain sessions) and executes batch resume & dismiss', async () => {
    // 1. Seed interrupted bg-task in .orison/bg-tasks.json
    const wsDir = join(PROJ, WORKSPACE_DIRECTORY_NAME);
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(
      join(wsDir, 'bg-tasks.json'),
      JSON.stringify([
        {
          taskId: 'bg-int-1',
          parentSessionId: 'sess-dialogue-int',
          childSessionId: 'child-bg-1',
          projectPath: PROJ,
          role: 'researcher',
          promptDigest: '查资料',
          prompt: '查资料',
          notify: 'silent',
          status: 'interrupted',
          startedAt: 1000,
          updatedAt: 5000,
        },
      ]),
    );

    // 2. Seed interrupted chapter-chain AND an interrupted session with the SAME id (must deduplicate!) + standalone dialogue-turn
    mocks.listInterruptedChapterChainEntriesDetached.mockReturnValue([
      {
        runId: 'chain-run-99',
        item: {
          kind: 'chapter-chain',
          id: 'sess-chain-int',
          projectPath: PROJ,
          sessionId: 'sess-chain-int',
          chapterId: 'ch-001',
          title: '写章流水线 · 第一章',
          status: 'interrupted',
          updatedAt: 4000,
          resumable: true,
        },
      },
    ]);
    mocks.sessions = [
      {
        id: 'sess-chain-int',
        projectPath: PROJ,
        status: 'interrupted',
        sessionRole: 'primary',
        updatedAt: 4000,
      },
      {
        id: 'sess-dialogue-int',
        projectPath: PROJ,
        status: 'interrupted',
        title: '大纲讨论',
        sessionRole: 'primary',
        updatedAt: 3000,
      },
    ];

    // 3. Seed decon & craft-distill items
    mocks.listInterruptedDeconJobs.mockReturnValue([
      {
        kind: 'decon',
        id: 'decon-job-1',
        projectPath: PROJ,
        title: '拆书任务 · 样本书',
        status: 'interrupted',
        updatedAt: 2000,
        resumable: true,
      },
    ]);
    mocks.listInterruptedCraftDistills.mockReturnValue([
      {
        kind: 'craft-distill',
        id: 'mat-000000000999',
        projectPath: PROJ,
        title: '手艺蒸馏 · 叙事学讲义',
        status: 'interrupted',
        updatedAt: 1000,
        resumable: true,
      },
    ]);
    mocks.recoverInterruptedDeconJobs.mockResolvedValue({
      resumedIds: ['decon-job-1'],
      dismissedIds: [],
      failed: [],
    });
    mocks.recoverInterruptedCraftDistills.mockResolvedValue({
      resumedIds: ['mat-000000000999'],
      dismissedIds: [],
      failed: [],
    });

    const listHandler = getIpcHandler<
      (_e: unknown, raw: unknown) => Promise<{ items: InterruptedWorkItem[] }>
    >(AGENT_RESUMABILITY_CHANNELS.listInterruptedWork);
    const listed = await listHandler(makeMainFrameEvent(), { projectPath: PROJ });
    expect(listed.items.map((i) => `${i.kind}:${i.id}`)).toEqual([
      'bg-task:bg-int-1',
      'chapter-chain:sess-chain-int',
      'dialogue-turn:sess-dialogue-int',
      'decon:decon-job-1',
      'craft-distill:mat-000000000999',
    ]);

    const recoverHandler = getIpcHandler<
      (
        _e: unknown,
        raw: unknown,
      ) => Promise<{ ok: boolean; resumedIds: string[]; dismissedIds: string[]; failed: unknown[] }>
    >(AGENT_RESUMABILITY_CHANNELS.recoverInterruptedWork);

    const resumed = await recoverHandler(makeMainFrameEvent(1), {
      projectPath: PROJ,
      action: 'resume',
    });
    expect(resumed).toEqual({
      ok: true,
      resumedIds: [
        'bg-int-1',
        'decon-job-1',
        'mat-000000000999',
        'sess-chain-int',
        'sess-dialogue-int',
      ],
      dismissedIds: [],
      failed: [],
    });

    await vi.waitFor(() => {
      expect(mocks.invokeResumeChapterChain).toHaveBeenCalledOnce();
      expect(mocks.streamMessageCalls).toHaveLength(1);
    });
    expect(mocks.invokeResumeChapterChain.mock.calls[0]?.[1]).toMatchObject({
      projectPath: PROJ,
      sessionId: 'sess-chain-int',
      expectedRunId: 'chain-run-99',
      chapterId: 'ch-001',
      action: 'continue',
    });
    expect(mocks.streamMessageCalls[0]).toMatchObject({
      sessionId: 'sess-dialogue-int',
      resumeTurn: { mode: 'continue' },
    });

    // Verify dismiss action persists bg-task aborted & resets dialogue-turn idle
    getBgTaskRegistry().__clearForTest();
    writeFileSync(
      join(wsDir, 'bg-tasks.json'),
      JSON.stringify([
        {
          taskId: 'bg-dismiss-1',
          parentSessionId: 'sess-dialogue-int',
          childSessionId: 'child-bg-2',
          projectPath: PROJ,
          role: 'researcher',
          promptDigest: 'p',
          prompt: 'p',
          notify: 'silent',
          status: 'interrupted',
          startedAt: 1000,
          updatedAt: 6000,
        },
      ]),
    );
    mocks.listInterruptedChapterChainEntriesDetached.mockReturnValue([]);
    mocks.listInterruptedDeconJobs.mockReturnValue([]);
    mocks.listInterruptedCraftDistills.mockReturnValue([]);

    const dismissed = await recoverHandler(makeMainFrameEvent(1), {
      projectPath: PROJ,
      itemIds: ['bg-dismiss-1', 'sess-dialogue-int'],
      action: 'dismiss',
    });
    expect(dismissed.ok).toBe(true);
    expect(dismissed.dismissedIds).toEqual(['bg-dismiss-1', 'sess-dialogue-int']);
    expect(mocks.updateSessionStatus).toHaveBeenCalledWith('sess-dialogue-int', 'idle');
    expect(existsSync(join(wsDir, 'bg-tasks.json'))).toBe(true);
    const savedBg = JSON.parse(readFileSync(join(wsDir, 'bg-tasks.json'), 'utf-8')) as Array<{
      taskId: string;
      status: string;
    }>;
    expect(savedBg.find((r) => r.taskId === 'bg-dismiss-1')?.status).toBe('aborted');
  });

  it('prevents duplicate foreground chapter-chain/dialogue recovery when recoverInterruptedWork is triggered concurrently', async () => {
    let releaseChainResume!: () => void;
    mocks.invokeResumeChapterChain.mockImplementation(
      () =>
        new Promise<{ status: string; runId: string; errors: string[] }>((resolve) => {
          releaseChainResume = () =>
            resolve({ status: 'completed', runId: 'chain-dup-1', errors: [] });
        }),
    );
    mocks.listInterruptedChapterChainEntriesDetached.mockReturnValue([
      {
        runId: 'chain-dup-1',
        item: {
          kind: 'chapter-chain',
          id: 'sess-chain-dup',
          projectPath: PROJ,
          sessionId: 'sess-chain-dup',
          chapterId: 'ch-001',
          title: '写章流水线 · 防重入',
          status: 'interrupted',
          updatedAt: 5000,
          resumable: true,
        },
      },
    ]);
    mocks.sessions = [
      {
        id: 'sess-chain-dup',
        projectPath: PROJ,
        status: 'interrupted',
        sessionRole: 'primary',
        updatedAt: 5000,
      },
    ];
    mocks.listInterruptedDeconJobs.mockReturnValue([]);
    mocks.listInterruptedCraftDistills.mockReturnValue([]);

    const recoverHandler = getIpcHandler<
      (
        _e: unknown,
        raw: unknown,
      ) => Promise<{
        ok: boolean;
        resumedIds: string[];
        dismissedIds: string[];
        failed: Array<{ id: string; error: string }>;
      }>
    >(AGENT_RESUMABILITY_CHANNELS.recoverInterruptedWork);
    const listHandler = getIpcHandler<
      (_e: unknown, raw: unknown) => Promise<{ items: InterruptedWorkItem[] }>
    >(AGENT_RESUMABILITY_CHANNELS.listInterruptedWork);

    const first = await recoverHandler(makeMainFrameEvent(1), {
      projectPath: PROJ,
      action: 'resume',
    });
    expect(first.resumedIds).toEqual(['sess-chain-dup']);

    // While queued/in-flight, listInterruptedWork hides it (and does NOT leak it as a dialogue-turn)
    const listedWhileRunning = await listHandler(makeMainFrameEvent(), { projectPath: PROJ });
    expect(listedWhileRunning.items).toEqual([]);

    // Explicit repeat click on the same itemId rejects with already-recovering instead of double-enqueuing
    const second = await recoverHandler(makeMainFrameEvent(1), {
      projectPath: PROJ,
      itemIds: ['sess-chain-dup'],
      action: 'resume',
    });
    expect(second.ok).toBe(false);
    expect(second.failed).toEqual([{ id: 'sess-chain-dup', error: 'already-recovering' }]);
    expect(mocks.invokeResumeChapterChain).toHaveBeenCalledTimes(1);

    releaseChainResume();
    await new Promise((r) => setTimeout(r, 15));
  });

  it('logs structured warn on unexpected SQLite query failure while staying silent on uninitialised DB', async () => {
    const listHandler = getIpcHandler<
      (_e: unknown, raw: unknown) => Promise<{ items: InterruptedWorkItem[] }>
    >(AGENT_RESUMABILITY_CHANNELS.listInterruptedWork);

    mocks.warn.mockClear();
    mocks.listInterruptedDeconJobs.mockImplementationOnce(() => {
      throw new Error('The database connection is not open');
    });
    const uninitListed = await listHandler(makeMainFrameEvent(), { projectPath: PROJ });
    expect(uninitListed.items).toEqual([]);
    expect(mocks.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      'decon: stale-job startup reconciliation failed (non-fatal)',
    );

    mocks.listInterruptedDeconJobs.mockImplementationOnce(() => {
      throw new Error('SQLITE_CORRUPT: database disk image is malformed');
    });
    const corruptListed = await listHandler(makeMainFrameEvent(), { projectPath: PROJ });
    expect(corruptListed.items).toEqual([]);
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.stringContaining('SQLITE_CORRUPT') }),
      'decon: stale-job startup reconciliation failed (non-fatal)',
    );
  });

  it('P2-3: synchronously rejects chapter-chain recovery in discussion mode without pushing resumedIds, and surfaces background error status', async () => {
    mocks.listInterruptedChapterChainEntriesDetached.mockReturnValue([
      {
        runId: 'chain-disc-1',
        item: {
          kind: 'chapter-chain',
          id: 'sess-chain-disc',
          projectPath: PROJ,
          sessionId: 'sess-chain-disc',
          chapterId: 'ch-001',
          title: '写章流水线 · 讨论态拦截',
          status: 'interrupted',
          updatedAt: 6000,
          resumable: true,
        },
      },
    ]);
    mocks.sessions = [
      {
        id: 'sess-chain-disc',
        projectPath: PROJ,
        status: 'interrupted',
        sessionRole: 'primary',
        updatedAt: 6000,
        permissionMode: 'discussion',
      } as (typeof mocks.sessions)[number] & { permissionMode: string },
    ];
    mocks.listInterruptedDeconJobs.mockReturnValue([]);
    mocks.listInterruptedCraftDistills.mockReturnValue([]);

    const recoverHandler = getIpcHandler<
      (
        _e: unknown,
        raw: unknown,
      ) => Promise<{
        ok: boolean;
        resumedIds: string[];
        dismissedIds: string[];
        failed: Array<{ id: string; kind?: string; error: string }>;
      }>
    >(AGENT_RESUMABILITY_CHANNELS.recoverInterruptedWork);

    const rejected = await recoverHandler(makeMainFrameEvent(1), {
      projectPath: PROJ,
      itemIds: ['sess-chain-disc'],
      action: 'resume',
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.resumedIds).toEqual([]);
    expect(rejected.failed).toEqual([
      { id: 'sess-chain-disc', kind: 'chapter-chain', error: 'authority-revoked:discussion-mode' },
    ]);
    expect(mocks.invokeResumeChapterChain).not.toHaveBeenCalled();

    // Now switch to execution mode and verify background `{ status: 'error' }` is logged (not swallowed)
    (mocks.sessions[0] as { permissionMode?: string }).permissionMode = 'execution';
    mocks.error.mockClear();
    mocks.invokeResumeChapterChain.mockResolvedValueOnce({
      status: 'error',
      runId: 'chain-disc-1',
      errors: ['resume-conflict:stale'],
    });
    const accepted = await recoverHandler(makeMainFrameEvent(1), {
      projectPath: PROJ,
      itemIds: ['sess-chain-disc'],
      action: 'resume',
    });
    expect(accepted.ok).toBe(true);
    expect(accepted.resumedIds).toEqual(['sess-chain-disc']);
    await vi.waitFor(() => {
      expect(mocks.error).toHaveBeenCalledWith(
        expect.objectContaining({ errors: ['resume-conflict:stale'] }),
        'recover-interrupted-work: chapter-chain continuation returned error',
      );
    });
  });
});
