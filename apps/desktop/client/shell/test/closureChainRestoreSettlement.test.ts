import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import type { RunChapterChainSummary } from '@closure/shared-contracts';
const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  runtime: {} as Record<string, unknown>,
  phase: '' as 'manual' | 'resume' | 'extract' | '',
  path: '',
  parent: '',
  manualLanded: false,
  run: vi.fn(),
  finish: vi.fn(),
  notify: vi.fn(),
  release: vi.fn(),
  releaseResume: vi.fn(),
  clearedSnapshots: [] as string[],
  ports: {} as Record<string, unknown>,
  controllers: new Map<string, AbortController>(),
}));
vi.mock('electron', () => ({
  ipcMain: {
    handle: (name: string, callback: (...args: unknown[]) => Promise<unknown>) =>
      state.handlers.set(name, callback),
  },
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => process.env.USERPROFILE, isPackaged: false },
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info() {}, warn() {}, error() {}, debug() {} }),
}));
vi.mock('../main/ipc/agentIpc/runLeaseRegistry', () => ({
  getAgentRuntime: () => state.runtime,
  acquireProjectRun: () => ({ ok: true, release: state.release }),
  CHAIN_RUN_LEASE_ID: 'accepted-chain',
  registerStreamAbortController: (sessionId: string, controller: AbortController) =>
    state.controllers.set(sessionId, controller),
  unregisterStreamAbortController: (sessionId: string) => state.controllers.delete(sessionId),
  setChainRunStubSession() {},
}));
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  nativeDialoguePorts: state.ports,
}));
vi.mock('../main/runtime/piDurable/nativeManualChapterRead', () => ({
  readNativeManualChapterDetached: () => {
    if (!state.manualLanded) return undefined;
    const candidate = {
      chapterId: 'chapter001',
      runId: 'accepted-run',
      candidate: { title: 't', content: 'c' },
    };
    return {
      request: { episodeId: 'ep1' },
      checkpoint: {
        snapshot: {
          artifacts: {
            chapter_accept: candidate,
            native_manual_pre_extraction_landing: { candidate },
          },
        },
      },
    };
  },
  readNativeManualChapterLandingDetached: async () =>
    state.manualLanded ? { landed: true } : undefined,
}));
vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting', () => ({
  captureRoutedNativeOperation: () => ({}),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveModel: () => null,
  resolveEmbeddingModel: () => null,
}));
vi.mock('@closure/shell-core/config/taskModelSlots', () => ({
  readTaskModelSlots: () => undefined,
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('../main/sync', async (original) => {
  const actual = await original<typeof import('../main/sync')>();
  return { ...actual, loadProject: () => ({ episode_outlines: [], novel: { chapters: [] } }) };
});
import { sealProjectPersistence } from '@closure/desktop-agent';
import {
  appendMessageToFile,
  closeDb,
  loadMessagesFromFile,
  persistSession,
} from '../../../agent/src/agent/persistence';
import { createSession, getSession } from '../../../agent/src/agent/session';
import { registerClosureChainIpc } from '../main/ipc/closureChainIpc';
import { allowPath } from '@closure/shell-core/core/pathGuard';
const roots: string[] = [];
function deferred() {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((r) => {
      resolve = r;
    }),
    resolve: () => resolve(),
  };
}
function project() {
  const temp = process.env.TEMP!;
  const dir = fs.mkdtempSync(path.join(temp, 'chain-settlement-'));
  roots.push(dir);
  allowPath(dir);
  return dir;
}
function write(id: string) {
  appendMessageToFile(state.path, state.parent, { id, role: 'user', content: id, createdAt: 1 });
}
function authority(sessionId: string) {
  return {
    version: 1,
    revision: 2,
    workId: 'fixture-work',
    sessionId,
    state: 'execution',
    grant: {
      questionId: 'scope',
      questionEntryId: '1',
      answerEntryId: '2',
      answerText: 'Exact accepted fixture scope.',
      scope: {
        taskId: 'accepted-task',
        goal: 'Settlement fixture only',
        targets: [{ domain: 'chapter', id: 'chapter001' }],
        toolIds: ['write_chapter'],
        termination: { kind: 'continuing', condition: 'Until fixture ends' },
      },
      grantedAtMs: 1,
    },
  };
}
registerClosureChainIpc(
  () => null,
  (_event, requested) => ({ projectPath: String(requested), assertCurrent() {} }),
);
beforeEach(() => {
  vi.clearAllMocks();
  state.controllers.clear();
  state.path = project();
  state.parent = '';
  state.manualLanded = false;
  state.runtime = {
    createSession: (input: Parameters<typeof createSession>[0]) => {
      const parent = createSession(input);
      state.parent = parent.id;
      return parent;
    },
    getSession,
    captureChapterRoleToolCandidates: () => ({}),
    questionChannel: { register: async () => ({ kind: 'answered' }), refresh() {} },
    runManualChapter: (...args: unknown[]) => state.run(...args),
    getChainSnapshot: () => undefined,
    runChapterChain: (...args: unknown[]) => state.run(...args),
    loadChainSnapshotForResume: async () => ({
      runId: 'accepted-run',
      status: 'paused',
      currentNodeId: 'brief-reviewer-node',
      completedNodes: [],
      artifacts: { chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'fixture' } } },
    }),
    claimChapterSnapshotForResume: async () => {},
    clearChainSnapshot: (sid: string) => {
      state.clearedSnapshots.push(sid);
    },
    releaseChapterSnapshotResume: state.releaseResume,
    notifyLeaderChainCompleted: (...args: unknown[]) => state.notify(...args),
    reExtractChapter: (...args: unknown[]) => state.run(...args),
    deleteSession: () => {
      write('accepted-cleanup');
    },
  };
  Object.assign(state.ports, {
    prepareNativeManualChapter: async ({
      request,
    }: {
      request: { projectPath: string; actionId: string };
    }) => ({
      author: {
        kind: 'manual-chapter',
        operation: {
          projectPath: request.projectPath,
          sessionId: state.parent,
          originalRequestId: request.actionId,
        },
        inputEntryId: 'entry',
        packetSha256: 'a'.repeat(64),
      },
      chapterId: 'chapter001',
    }),
    requestNativeWorkbenchExecution: async () => {},
    readNativeWorkbench: async ({ sessionId }: { sessionId: string }) => authority(sessionId),
    readNativeWorkbenchPolicy: async () => 'execution',
    finishNativeManualChapter: (...args: unknown[]) => state.finish(...args),
  });
});
afterAll(() => {
  for (const root of roots) closeDb(root);
});

const mainFrame = { isDestroyed: () => false };
const mainEvent = {
  sender: { id: 1, mainFrame, isDestroyed: () => false },
  senderFrame: mainFrame,
};

it('actual manual handler retains final native acknowledgement and session persistence before releasing its accepted lease', async () => {
  const entered = deferred(),
    body = deferred(),
    finishing = deferred(),
    finish = deferred();
  state.run.mockImplementation(async () => {
    entered.resolve();
    await body.promise;
    state.manualLanded = true;
    write('accepted-body-tail');
    return {
      title: 'candidate',
      output: 'retained',
      metadata: { type: 'workbench-chapter-landed', applied: true },
    };
  });
  state.finish.mockImplementation(async () => {
    finishing.resolve();
    await finish.promise;
    const session = getSession(state.parent)!;
    persistSession({ ...session, status: 'idle' });
    write('accepted-native-final');
  });
  const invoke = state.handlers.get('closure:run-chapter-chain')!(mainEvent, {
    projectPath: state.path,
    actionId: 'accepted-1',
    episodeId: 'ep1',
  });
  await vi.waitFor(() => expect(state.run).toHaveBeenCalled(), { timeout: 10_000 });
  await entered.promise;
  const hold = sealProjectPersistence(state.path);
  let drained = false;
  const drain = hold.drain().then(() => {
    drained = true;
  });
  expect(() => write('unrelated-late')).toThrow('project-restore-in-progress');
  body.resolve();
  await finishing.promise;
  expect(drained).toBe(false);
  expect(state.release).not.toHaveBeenCalled();
  finish.resolve();
  expect(await invoke).toMatchObject({ chapterPersisted: true });
  await drain;
  expect(state.release).toHaveBeenCalledTimes(1);
  expect(loadMessagesFromFile(state.path, state.parent).map((message) => message.id)).toEqual([
    'accepted-body-tail',
    'accepted-native-final',
  ]);
  hold.release();
});

it('actual resume handler joins its report/final persistence before snapshot release and lease completion', async () => {
  const parent = createSession({ agentName: 'writer', projectPath: state.path });
  state.parent = parent.id;
  const entered = deferred(),
    leave = deferred(),
    notifyEntered = deferred(),
    notifyLeave = deferred();
  state.run.mockImplementation(async () => {
    entered.resolve();
    await leave.promise;
    write('accepted-resume-tail');
    return { status: 'completed', errors: [] } satisfies RunChapterChainSummary;
  });
  state.notify.mockImplementation(async () => {
    notifyEntered.resolve();
    await notifyLeave.promise;
    write('accepted-report-tail');
    return true;
  });
  const invoke = state.handlers.get('closure:resume-chapter-chain')!(mainEvent, {
    projectPath: state.path,
    sessionId: parent.id,
    action: 'continue',
    expectedRunId: 'accepted-run',
  });
  await vi.waitFor(() => expect(state.run).toHaveBeenCalled(), { timeout: 10_000 });
  await entered.promise;
  const hold = sealProjectPersistence(state.path);
  let done = false;
  const drain = hold.drain().then(() => {
    done = true;
  });
  leave.resolve();
  await notifyEntered.promise;
  expect(done).toBe(false);
  expect(state.release).not.toHaveBeenCalled();
  expect(state.releaseResume).not.toHaveBeenCalled();
  notifyLeave.resolve();
  expect(await invoke).toMatchObject({ status: 'completed' });
  await drain;
  expect(state.release).toHaveBeenCalledTimes(1);
  expect(state.releaseResume).toHaveBeenCalledTimes(1);
  expect(loadMessagesFromFile(state.path, parent.id).map((message) => message.id)).toEqual([
    'accepted-resume-tail',
    'accepted-report-tail',
  ]);
  hold.release();
});

it('actual re-extract handler keeps abort-finally persistence and cleanup in the accepted resource; another project stays available', async () => {
  const entered = deferred(),
    aborted = deferred(),
    leave = deferred();
  state.run.mockImplementation(async (_sessionId: string, input: { abort: AbortSignal }) => {
    entered.resolve();
    await new Promise<void>((resolve) =>
      input.abort.addEventListener(
        'abort',
        () => {
          aborted.resolve();
          resolve();
        },
        { once: true },
      ),
    );
    await leave.promise;
    write('accepted-extract-abort-tail');
    return { ok: false, reason: 'actual fixture abort' };
  });
  const invoke = state.handlers.get('closure:re-extract-chapter')!(mainEvent, {
    projectPath: state.path,
    chapterId: 'chapter001',
  });
  await vi.waitFor(() => expect(state.run).toHaveBeenCalled(), { timeout: 10_000 });
  await entered.promise;
  const hold = sealProjectPersistence(state.path),
    drain = hold.drain();
  const b = project();
  appendMessageToFile(b, 'other', { id: 'other', role: 'user', content: 'other', createdAt: 1 });
  expect(() => write('unrelated-late')).toThrow('project-restore-in-progress');
  expect(state.release).not.toHaveBeenCalled();
  state.controllers.get(state.parent)!.abort(new DOMException('actual stop', 'AbortError'));
  await aborted.promise;
  expect(state.release).not.toHaveBeenCalled();
  leave.resolve();
  expect(await invoke).toMatchObject({ ok: false, reason: 'actual fixture abort' });
  await drain;
  expect(state.release).toHaveBeenCalledTimes(1);
  expect(loadMessagesFromFile(state.path, state.parent).map((message) => message.id)).toEqual([
    'accepted-extract-abort-tail',
    'accepted-cleanup',
  ]);
  hold.release();
});

it('refuses terminal error chapter snapshot cleanly, seals stale paused checkpoint, and avoids live-record-corrupt', async () => {
  const parent = createSession({ agentName: 'writer', projectPath: state.path });
  state.parent = parent.id;
  state.clearedSnapshots.length = 0;
  let resumedRunExecuted = false;
  state.run.mockImplementation(async () => {
    resumedRunExecuted = true;
    return { status: 'completed', errors: [] };
  });
  const persisted: unknown[] = [];
  const fakeOp = {
    projectPath: state.path,
    sessionId: 'director-child',
    originalRequestId: 'child:director-child',
  };
  const fakeRef = {
    projectPath: state.path,
    parentSessionId: parent.id,
    runId: 'err-run-1',
    revision: 4,
    snapshotHash: 'hash-4',
  };
  state.runtime.loadChainSnapshotForResume = async () => ({
    runId: 'err-run-1',
    status: 'error',
    resumable: true,
    errors: ['native-enhanced-chapter-original-mismatch'],
    currentNodeId: 'draft-writer-agent',
    completedNodes: ['brief-compiler-node'],
    artifacts: { chapter_brief_input: { episodeId: 'ep4', brief: { goal: 'fixture' } } },
  });
  state.ports.readNativeChapterCheckpoint = async () => ({
    ref: fakeRef,
    operation: fakeOp,
    snapshot: {
      runId: 'err-run-1',
      status: 'error',
      resumable: true,
      errors: ['native-enhanced-chapter-original-mismatch'],
    },
  });
  state.ports.persistNativeChapterCheckpoint = async (input: unknown) => {
    persisted.push(input);
    return { ...fakeRef, revision: 5 };
  };

  const result = (await state.handlers.get('closure:resume-chapter-chain')!(mainEvent, {
    projectPath: state.path,
    sessionId: parent.id,
    action: 'continue',
    expectedRunId: 'err-run-1',
  })) as RunChapterChainSummary;

  expect(result.status).toBe('error');
  expect(result.runId).toBe('err-run-1');
  expect(result.errors?.[0]).toContain('chapter_chain_terminal_error:');
  expect(result.errors?.[0]).not.toContain('live-record-corrupt');
  expect(resumedRunExecuted).toBe(false);
  expect(state.clearedSnapshots).toEqual([parent.id]);
  expect(persisted).toHaveLength(1);
  expect((persisted[0] as { snapshot: { resumable: boolean } }).snapshot.resumable).toBe(false);

  // Already-terminal checkpoint error from loadChainSnapshotForResume also returns structured refusal.
  state.clearedSnapshots.length = 0;
  state.runtime.loadChainSnapshotForResume = async () => {
    throw new Error('native-chapter-checkpoint-terminal');
  };
  const terminalRes = (await state.handlers.get('closure:resume-chapter-chain')!(mainEvent, {
    projectPath: state.path,
    sessionId: parent.id,
    action: 'continue',
    expectedRunId: 'err-run-2',
  })) as RunChapterChainSummary;
  expect(terminalRes.status).toBe('error');
  expect(terminalRes.runId).toBe('err-run-2');
  expect(terminalRes.errors?.[0]).toContain('chapter_chain_terminal_error:');
  expect(state.clearedSnapshots).toEqual([parent.id]);
});
