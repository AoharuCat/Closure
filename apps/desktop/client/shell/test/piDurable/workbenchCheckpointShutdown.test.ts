import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NativeDialoguePorts, TextGenerationResponse } from '@closure/shared-contracts';

const { ipcHandles, loggerError, createNode, initRepo, isGitRepo, statusCount, rtSlot, piRts } =
  vi.hoisted(() => ({
    ipcHandles: new Map<string, (...args: unknown[]) => unknown>(),
    loggerError: vi.fn(),
    createNode: vi.fn(),
    initRepo: vi.fn(),
    isGitRepo: vi.fn(),
    statusCount: vi.fn(),
    rtSlot: { factory: undefined as ((...args: unknown[]) => unknown) | undefined },
    piRts: [] as Array<import('../../main/runtime/piDurable/factory').ClosurePiDurableRuntime>,
  }));

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((ch: string, fn: (...a: unknown[]) => unknown) => ipcHandles.set(ch, fn)),
  },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: vi.fn(),
    decryptString: vi.fn(),
  },
}));
vi.mock('../../main/logger', () => ({
  getLogger: () => ({ error: loggerError, warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../main/ipc/codexLoginIpc', () => ({ registerCodexLoginIpc: vi.fn() }));
vi.mock('../../main/ipc/toolExecution', () => ({ handleToolExecute: vi.fn() }));
vi.mock('../../main/ipc/backupScheduler', () => ({ flushProjectBackupNow: vi.fn(async () => {}) }));
vi.mock('../../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
  readTaskModelSlots: () => undefined,
}));
vi.mock('../../main/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: vi.fn(),
    handleGenerateTextStream: vi.fn(),
    resolveModel: vi.fn(() => ({
      keyId: 'offline',
      modelId: 'gemini-2.5-pro',
      protocol: 'openai',
    })),
    resolveDefaultNativeModelRef: () => ({ keyId: 'offline', modelId: 'gemini-2.5-pro' }),
    enrichSlotAssignment: (a: unknown) => a,
  })),
);
vi.mock('../../main/fs/gitOperations', () => ({ createNode, initRepo, isGitRepo, statusCount }));
vi.mock('../../main/runtime/piDurable/factory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../main/runtime/piDurable/factory')>();
  type OpenArgs = Parameters<typeof actual.openClosurePiDurableRuntime>;
  return {
    ...actual,
    openClosurePiDurableRuntime: async (...args: OpenArgs) => {
      const rt = await actual.openClosurePiDurableRuntime(...args);
      piRts.push(rt);
      return rt;
    },
  };
});
vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    createWorkflowRuntime: vi.fn((...args: Parameters<typeof actual.createWorkflowRuntime>) =>
      rtSlot.factory ? rtSlot.factory(...args) : actual.createWorkflowRuntime(...args),
    ),
  };
});

import { createWorkflowRuntime } from '@closure/desktop-agent';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { BetterSqliteAdapter } from '../../main/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '../../main/runtime/piDurable/hostSchema';
import {
  WorkbenchCheckpointError,
  WorkbenchCheckpoints,
  finishWorkbenchCheckpointSafely,
  isHostShutdownCause,
} from '../../main/runtime/piDurable/workbenchCheckpoints';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../main/runtime/piDurable/modelsGateway';
import { registerAgentIpc } from '../../main/ipc/agentIpc';
import { allowPath, revokePath } from '../../main/core/pathGuard';
import { finiteHttpModelResolver } from './finiteModelResolver';
import { rmBestEffort } from './piDurableFixture';

const openedDbs: BetterSqliteAdapter[] = [];
const openedHosts: ClosureDialogueHost[] = [];
const tempRoots: string[] = [];
const cleanups: Array<() => void> = [];
const modelRef = { keyId: 'offline', modelId: 'gemini-2.5-pro' };
const fallbackRef = { keyId: 'default', modelId: 'default' };
const usage = { promptTokens: 5, completionTokens: 5, totalTokens: 10 };
const toolSpec = (id: string) => ({
  id,
  description: id,
  parametersJson: { type: 'object', properties: {} },
});
const wbIdentity = () => ({ workId: '12345', registryId: 'reg-12345' });
const effectOf = (projectPath: string, sessionId: string, originalRequestId: string) => ({
  projectPath,
  sessionId,
  originalRequestId,
  effect: {
    taskId: originalRequestId,
    toolId: 'workbench_write_fixture',
    targets: [{ domain: 'field' as const, id: 'ep-1' }],
  },
});

function createProjectDir(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(root);
  const doc = createEmptyProjectDocument(prefix);
  doc.meta.id = '12345';
  saveProject(root, doc);
  return root;
}

async function openWriteHost(
  prefix: string,
  round2?: TextGenerationResponse,
  log?: (m: string) => void,
) {
  const root = createProjectDir(prefix);
  let round = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async (): Promise<TextGenerationResponse> => {
      round += 1;
      return round === 1
        ? {
            model: modelRef.modelId,
            text: '',
            finishReason: 'tool_use',
            toolCalls: [{ id: 'tc-w', name: 'workbench_write_fixture', arguments: '{}' }],
            usage,
          }
        : (round2 ?? { model: modelRef.modelId, text: '已更新', finishReason: 'stop', usage });
    },
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    ...(log ? { log } : {}),
    resolveWorkbenchIdentity: wbIdentity,
    resolveExternalModel: finiteHttpModelResolver([modelRef, fallbackRef]),
  });
  openedHosts.push(host);
  return { root, host };
}

async function runSingleWriteTurn(
  host: ClosureDialogueHost,
  root: string,
  sessionId: string,
  requestId: string,
  afterPrepare?: () => void,
) {
  await host.ports.setNativeWorkbenchMode!({ projectPath: root, sessionId, state: 'execution' });
  const input = {
    projectPath: root,
    sessionId,
    requestId,
    userContent: '更新大纲',
    permissionMode: 'execution' as const,
    modelRef,
    tools: [toolSpec('workbench_write_fixture')],
    abort: new AbortController().signal,
    onEvent: () => undefined,
  };
  return host.ports.runNativeTurn(input, async () => {
    await host.ports.prepareNativeWorkbenchEffect!(effectOf(root, sessionId, requestId));
    afterPrepare?.();
    return { output: 'updated' };
  });
}

function createMemoryFixture(adapterFactory?: () => Promise<BetterSqliteAdapter>) {
  const db = BetterSqliteAdapter.open(':memory:');
  openedDbs.push(db);
  db.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 0);
    tx.runSync('INSERT INTO closure_pi_bindings VALUES(?,?,?,?,?)', 'c1', 'r1', 'h', '{"o":1}', 0);
  });
  const checkpoints = new WorkbenchCheckpoints('project-unit', adapterFactory ?? (async () => db));
  return { db, checkpoints };
}

async function readCheckpoint(db: BetterSqliteAdapter, where: string, ...params: string[]) {
  const sql = `SELECT record_json FROM closure_pi_workbench_checkpoints WHERE ${where}`;
  const row = await db.get<{ record_json: string }>(sql, ...params);
  return row ? (JSON.parse(row.record_json) as Record<string, unknown>) : undefined;
}

beforeEach(() => {
  vi.clearAllMocks();
  rtSlot.factory = undefined;
  piRts.length = 0;
  isGitRepo.mockResolvedValue(true);
  statusCount.mockResolvedValue(0);
  createNode.mockResolvedValue({ oid: 'pre-oid' });
});

afterEach(async () => {
  rtSlot.factory = undefined;
  while (cleanups.length > 0) cleanups.pop()!();
  await Promise.all(openedHosts.splice(0).map((h) => h.close().catch(() => {})));
  await Promise.all(openedDbs.splice(0).map((d) => d.close().catch(() => {})));
  for (const root of tempRoots.splice(0)) {
    revokePath(root);
    if (path.dirname(root) !== path.resolve(tmpdir())) throw new Error('unowned cleanup');
    rmBestEffort(root);
  }
});

describe('WorkbenchCheckpoints shutdown helpers', () => {
  it('detects host shutdown error causes including nested cause and AggregateError', () => {
    const markers = [
      'native-project-host-closed',
      'pi-dialogue-host-shutdown',
      'pi-dialogue-host-closing',
      'BetterSqliteAdapter is closed',
      'Harness is closed',
    ];
    for (const m of markers) {
      expect(isHostShutdownCause(new Error(m))).toBe(true);
      const err = new WorkbenchCheckpointError('post', 'possible', 'pre', { cause: new Error(m) });
      expect(isHostShutdownCause(err)).toBe(true);
    }
    const agg = new AggregateError([new Error('native-project-host-closed')], 'w');
    expect(isHostShutdownCause(agg)).toBe(true);
    expect(isHostShutdownCause(new Error('git post failed'))).toBe(false);
    expect(isHostShutdownCause(null)).toBe(false);
  });

  it('discardPending clears memory pending without touching DB or throwing on rejected begin', async () => {
    const adapterSpy = vi.fn<() => Promise<BetterSqliteAdapter>>();
    const { db, checkpoints } = createMemoryFixture(adapterSpy);
    adapterSpy.mockResolvedValueOnce(db).mockResolvedValueOnce(db);
    await checkpoints.begin('c1', 'r1');
    expect(adapterSpy).toHaveBeenCalledTimes(2);

    adapterSpy.mockRejectedValue(new Error('native-project-host-closed'));
    checkpoints.discardPending('c1', 'r1');
    await expect(checkpoints.finish('c1', 'r1', 'aborted')).resolves.toBeUndefined();
    expect(adapterSpy).toHaveBeenCalledTimes(2);

    let rejectBegin!: (error: Error) => void;
    const mkPending = () =>
      new Promise<BetterSqliteAdapter>((_, rej) => {
        rejectBegin = rej;
      });
    const inflight = new WorkbenchCheckpoints('p', mkPending);
    const pendingPromise = inflight.begin('c2', 'r2');
    inflight.discardPending('c2', 'r2');
    rejectBegin(new Error('native-project-host-closed'));
    await expect(pendingPromise).rejects.toThrow('native-project-host-closed');
  });

  it('skips post-checkpoint on graceful shutdown and preserves errors when alive or runtimeFailed', async () => {
    const logs: string[] = [];
    const runSafe = (
      cp: WorkbenchCheckpoints,
      status: 'aborted' | 'completed' | 'error',
      closing: boolean,
      failed: boolean,
    ) =>
      finishWorkbenchCheckpointSafely(
        cp,
        { conversationId: 'c1', requestId: 'r1', status, log: (m) => logs.push(m) },
        () => closing,
        () => failed,
      );
    const readRow = (db: BetterSqliteAdapter) =>
      readCheckpoint(db, 'conversation_id=? AND request_id=?', 'c1', 'r1');

    const { db, checkpoints } = createMemoryFixture();
    await checkpoints.begin('c1', 'r1');
    createNode.mockClear();
    expect(await runSafe(checkpoints, 'aborted', true, false)).toBe(true);
    expect(createNode).not.toHaveBeenCalled();
    expect(logs.some((l) => l.includes('skipped post-checkpoint on closing host'))).toBe(true);
    await expect(checkpoints.finish('c1', 'r1', 'completed')).resolves.toBeUndefined();
    expect(await readRow(db)).toMatchObject({ preOid: 'pre-oid', status: 'prepared' });

    let closing = false;
    const race = createMemoryFixture(async () => {
      if (closing) throw new Error('native-project-host-closed');
      return race.db;
    });
    await race.checkpoints.begin('c1', 'r1');
    statusCount.mockImplementationOnce(async () => ((closing = true), 0));
    expect(await runSafe(race.checkpoints, 'completed', false, false)).toBe(true);
    expect(logs.some((l) => l.includes('suppressed post-checkpoint failure'))).toBe(true);

    // Fatal runtime crash (isRuntimeFailed === true) -> NEVER skipped or suppressed.
    let crashed = false;
    const fatal = createMemoryFixture(async () => {
      if (crashed) throw new Error('BetterSqliteAdapter is closed');
      return fatal.db;
    });
    await fatal.checkpoints.begin('c1', 'r1');
    crashed = true;
    const postErr = {
      name: 'WorkbenchCheckpointError',
      message: 'workbench-checkpoint-post-failed',
    };
    await expect(runSafe(fatal.checkpoints, 'error', true, true)).rejects.toMatchObject(postErr);

    // Alive host real Git post failure -> strictly throws & persists post-failed.
    const alive = createMemoryFixture();
    statusCount.mockResolvedValue(1);
    createNode.mockResolvedValueOnce({ oid: 'pre-alive' }).mockRejectedValueOnce(new Error('git'));
    await alive.checkpoints.begin('c1', 'r1');
    await expect(runSafe(alive.checkpoints, 'completed', false, false)).rejects.toMatchObject({
      ...postErr,
      phase: 'post',
      effect: 'possible',
      preOid: 'pre-alive',
    });
    expect(await readRow(alive.db)).toMatchObject({ preOid: 'pre-alive', status: 'post-failed' });
  });
});

describe('Dialogue host & stream runtime shutdown checkpoint integration', () => {
  it('returns aborted without workbench-checkpoint-post-failed when host closes during suspended ask_author', async () => {
    const hostLogs: string[] = [];
    const askRound2: TextGenerationResponse = {
      model: modelRef.modelId,
      text: '方向一 / 方向二',
      finishReason: 'tool_use',
      toolCalls: [{ id: 'tc-ask', name: 'ask_author', arguments: '{"question":"选哪个？"}' }],
      usage,
    };
    const { root, host } = await openWriteHost('ckpt-shutdown-int-', askRound2, (m) =>
      hostLogs.push(m),
    );
    let askStarted!: () => void;
    const askEntered = new Promise<void>((r) => {
      askStarted = r;
    });
    let releaseAsk: ((result: { output: string }) => void) | undefined;
    cleanups.push(() => releaseAsk?.({ output: 'cleanup' }));
    const tools = [toolSpec('workbench_write_fixture'), toolSpec('ask_author')];
    const wiredPorts: NativeDialoguePorts = {
      ...host.ports,
      supportsExternalModel: async () => false,
      runNativeTurn: (input) =>
        host.ports.runNativeTurn(
          { ...input, modelRef, tools, toolCandidates: undefined, resolveTools: undefined },
          async (call) => {
            if (call.toolName === 'workbench_write_fixture') {
              await host.ports.prepareNativeWorkbenchEffect!(
                effectOf(root, input.sessionId, input.requestId),
              );
              return { output: 'outline updated' };
            }
            if (call.toolName === 'ask_author') {
              askStarted();
              return new Promise<{ output: string }>((r) => {
                releaseAsk = r;
              });
            }
            return { output: 'ok' };
          },
        ),
    };

    const runtime = createWorkflowRuntime({ nativeDialogue: wiredPorts });
    const session = runtime.createSession({ agentName: 'leader', projectPath: root });
    await host.ports.setNativeWorkbenchMode!({
      projectPath: root,
      sessionId: session.id,
      state: 'execution',
    });

    const events: Array<{ type: string; data: unknown }> = [];
    const ac = new AbortController();
    const streamPromise = runtime
      .streamMessage({
        sessionId: session.id,
        content: '更新大纲并提问',
        abortSignal: ac.signal,
        sendEvent: (e) => events.push(e),
      })
      .then(
        () => undefined,
        (err: unknown) => err,
      );

    await askEntered;
    expect(createNode).toHaveBeenCalledTimes(1);
    expect(ac.signal.aborted).toBe(false);

    const closePromise = host.close();
    releaseAsk?.({ output: 'interrupted-by-quit' });
    const caught = await streamPromise;
    await closePromise;

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).name).toBe('AbortError');
    expect((caught as Error).message).not.toContain('workbench-checkpoint-post-failed');
    expect((caught as Error).message).not.toContain('Harness is closed');
    expect(runtime.getSession(session.id)?.status).toBe('aborted');
    expect(runtime.getSession(session.id)?.error).toBeUndefined();
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(
      events.some(
        (e) => e.type === 'done' && (e.data as { status?: string })?.status === 'aborted',
      ),
    ).toBe(true);
    expect(createNode).toHaveBeenCalledTimes(1);
    expect(hostLogs.some((l) => l.includes('post-checkpoint'))).toBe(true);
  });

  it('does not swallow fatal runtimeFailed storage crash on live host as aborted', async () => {
    const { root, host } = await openWriteHost('ckpt-runtime-fail-');
    const outcomeOrErr = await runSingleWriteTurn(host, root, 'fatal-s1', 'fatal-req-1', () => {
      piRts.at(-1)!.adapter.appendBeforeCommitHook(() => {
        throw new Error('simulated-fatal-sqlite-before-commit');
      });
    }).then(
      (res) => ({ kind: 'resolved' as const, res }),
      (err: unknown) => ({ kind: 'rejected' as const, err }),
    );
    if (outcomeOrErr.kind === 'resolved') {
      expect(outcomeOrErr.res.status).toBe('error');
    } else {
      expect(outcomeOrErr.err).toBeInstanceOf(Error);
      expect((outcomeOrErr.err as Error).name).not.toBe('AbortError');
    }
  });

  it('still throws WorkbenchCheckpointError and persists post-failed when host is alive', async () => {
    statusCount.mockResolvedValue(1);
    createNode.mockResolvedValueOnce({ oid: 'pre-live-oid' }).mockRejectedValueOnce(new Error('x'));
    const { root, host } = await openWriteHost('ckpt-alive-fail-');
    await expect(runSingleWriteTurn(host, root, 'alive-s1', 'alive-req-1')).rejects.toMatchObject({
      name: 'WorkbenchCheckpointError',
      message: 'workbench-checkpoint-post-failed',
      phase: 'post',
      effect: 'possible',
      preOid: 'pre-live-oid',
    });
    await host.close();
    const db = BetterSqliteAdapter.open(
      path.join(root, '.closure', 'runtime', 'pi-durable.sqlite'),
    );
    openedDbs.push(db);
    const row = await readCheckpoint(db, 'request_id=?', 'alive-req-1');
    expect(row).toMatchObject({ preOid: 'pre-live-oid', status: 'post-failed' });
  });

  it('agentIpc treats shutdown AbortError after done(aborted) as aborted, but not after error event', async () => {
    const root = createProjectDir('ckpt-agentipc-abort-');
    allowPath(root);
    const sentEvents: Array<{ type: string; data: unknown }> = [];
    let emitType: 'aborted' | 'error' = 'aborted';
    rtSlot.factory = () => ({
      getSession: () => ({ id: 'ipc-s1', projectPath: root, permissionMode: 'execution' }),
      streamMessage: async (input: { sendEvent: (e: { type: string; data: unknown }) => void }) => {
        const ev =
          emitType === 'aborted'
            ? { type: 'done', data: { status: 'aborted' } }
            : { type: 'error', data: { message: 'boom' } };
        input.sendEvent(ev);
        throw new DOMException('native dialogue turn aborted', 'AbortError');
      },
    });
    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (_c: string, p: { type: string; data: unknown }) => sentEvents.push(p),
      },
    } as unknown as import('electron').BrowserWindow;
    registerAgentIpc(() => fakeWin);

    const mainFrame = { routingId: 1 };
    const invoke = () =>
      ipcHandles.get('agent:stream-message')!(
        { sender: { id: 1, isDestroyed: () => false, mainFrame }, senderFrame: mainFrame },
        { sessionId: 'ipc-s1', content: 'test' },
      );

    expect(await invoke()).toEqual({ status: 'aborted', message: 'native dialogue turn aborted' });
    expect(loggerError).not.toHaveBeenCalled();
    expect(sentEvents.some((e) => e.type === 'error')).toBe(false);
    expect(sentEvents.filter((e) => e.type === 'done')).toHaveLength(1);

    emitType = 'error';
    sentEvents.length = 0;
    expect(await invoke()).toEqual({ status: 'error', message: 'native dialogue turn aborted' });
    expect(loggerError).toHaveBeenCalledOnce();
  });
});
