import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createElectronStub,
  registerDefaultMainIndexStubs,
  type MainIndexStubFactory,
} from './mainIndexStubHarness';
import { rmBestEffort } from './rmBestEffort';

type Gate = { promise: Promise<void>; resolve(): void };
const deferred = (): Gate => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-main-bootstrap-'));
const userDataDir = path.join(tempRoot, 'user-data');
fs.mkdirSync(path.join(tempRoot, 'skills'), { recursive: true });
fs.mkdirSync(userDataDir, { recursive: true });
const prevBg = process.env.CLOSURE_BACKGROUND_WINDOW;
const prevLegacyBg = process.env.ORISON_BACKGROUND_WINDOW;

const state = {
  startup: undefined as Promise<unknown> | undefined,
  listeners: new Map<string, Array<(...args: unknown[]) => void>>(),
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  protocols: new Map<string, (req: { url: string; method?: string }) => unknown>(),
  window: { destroyed: false, minimized: false, restore: vi.fn(), show: vi.fn(), focus: vi.fn() },
  restoreOrder: [] as string[],
};

const s = {
  exit: vi.fn(() => {
    for (const fn of state.listeners.get('quit') ?? []) fn();
  }),
  quit: vi.fn(() => {
    for (const fn of state.listeners.get('will-quit') ?? []) fn({ preventDefault: vi.fn() });
    for (const fn of state.listeners.get('quit') ?? []) fn();
  }),
  windowLoad: vi.fn(),
  warn: vi.fn(),
  fatal: vi.fn(),
  restoreFactory: vi.fn(),
  reconcile: vi.fn(() => ({ observed: {}, failures: [] as string[] })),
};

const orderSpy = (name: string) => vi.fn(() => state.restoreOrder.push(name));

async function bootstrapMain(extra: Readonly<Record<string, MainIndexStubFactory>> = {}) {
  registerDefaultMainIndexStubs({
    userDataDir,
    overrides: {
      electron: () =>
        createElectronStub({
          userDataDir,
          windowLoad: s.windowLoad,
          windowState: state.window,
          quit: s.quit,
          exit: s.exit,
          whenReady: () => ({
            then: (ready: () => unknown) => {
              const p = Promise.resolve().then(ready);
              state.startup = p;
              void p.catch(() => {});
              return p;
            },
          }),
          on: (event, cb) => {
            const list = state.listeners.get(event) ?? [];
            list.push(cb);
            state.listeners.set(event, list);
          },
          ipcHandle: (channel: unknown, handler: unknown) => {
            state.ipcHandlers.set(String(channel), handler as (...args: unknown[]) => unknown);
          },
          protocolHandle: (scheme, handler) => state.protocols.set(scheme, handler),
        }),
      '../main/ipc/gitRestoreCoordinator': () => ({
        createGitRestoreCoordinator: (svcs: unknown) => {
          s.restoreFactory(svcs);
          return vi.fn();
        },
        createGitBranchSwitchCoordinator: () => vi.fn(),
      }),
      ...extra,
    },
    patch: {
      ...(extra['@closure/shell-core/logger']
        ? {}
        : {
            '@closure/shell-core/logger': {
              getLogger: () => ({
                info: vi.fn(),
                debug: vi.fn(),
                warn: s.warn,
                fatal: s.fatal,
                error: vi.fn(),
              }),
            },
          }),
      '../main/ipc/agentIpc/runLeaseRegistry': {
        getAgentRuntime: vi.fn(() => ({ fixture: 'current-runtime' })),
        sealAgentRunsForRestore: orderSpy('agent'),
      },
      '../main/runtime/piDurable/dialogueHostRegistry': {
        sealNativeDialogueForRestore: orderSpy('native'),
      },
      '../main/ipc/backupScheduler': { sealBackupSchedulerForRestore: orderSpy('backup') },
      '../main/runtime/restoreResourceHolds': {
        sealProjectWatchersForRestore: orderSpy('watchers'),
        sealProjectTranscriptsForRestore: orderSpy('transcripts'),
      },
      '../main/db/materialIndexer': { sealMaterialResourcesForRestore: orderSpy('materials') },
      '../main/fs/sourceObserver': { reconcileProjectSources: s.reconcile },
    },
  });
  const mod = await import('../main/index');
  expect(state.startup).toBeDefined();
  await state.startup;
  expect(s.fatal).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(s.windowLoad).toHaveBeenCalledOnce());
  return mod;
}

function triggerWillQuit() {
  const preventDefault = vi.fn();
  const willQuit = state.listeners.get('will-quit')?.[0];
  if (!willQuit) throw new Error('will-quit listener not registered');
  willQuit({ preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  state.listeners.clear();
  state.ipcHandlers.clear();
  state.protocols.clear();
  state.restoreOrder.length = 0;
  state.startup = undefined;
  state.window.destroyed = false;
  state.window.minimized = false;
  vi.stubGlobal(
    'process',
    Object.create(process, { resourcesPath: { value: tempRoot, configurable: true } }),
  );
});

afterEach(() => {
  if (prevBg === undefined) delete process.env.CLOSURE_BACKGROUND_WINDOW;
  else process.env.CLOSURE_BACKGROUND_WINDOW = prevBg;
  if (prevLegacyBg === undefined) delete process.env.ORISON_BACKGROUND_WINDOW;
  else process.env.ORISON_BACKGROUND_WINDOW = prevLegacyBg;
  for (const fn of state.listeners.get('quit') ?? []) fn();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmBestEffort(tempRoot);
});

describe('main/index bootstrap wiring (merged from p1m3, textAgent & bundledSkills)', () => {
  it('registers app.on("second-instance") to restore/show/focus main window unless CLOSURE_BACKGROUND_WINDOW=1, and calls unwatchProject() in Phase 1 quit', async () => {
    const mod = await bootstrapMain();
    const { fetchClosureFile } = await import('../main/orisonFileProtocol');
    const { unwatchProject } = await import('../main/fs/projectWatcher');
    for (const scheme of ['closure-file', 'orison-file']) {
      const handler = state.protocols.get(scheme);
      expect(handler).toBeTypeOf('function');
      const req = { url: `${scheme}:///C:/projects/cover.png`, method: 'POST' };
      vi.mocked(fetchClosureFile).mockClear();
      await handler!(req);
      expect(fetchClosureFile).toHaveBeenCalledExactlyOnceWith(req);
    }
    const secondInstance = state.listeners.get('second-instance') ?? [];
    expect(secondInstance.length).toBeGreaterThanOrEqual(1);
    delete process.env.CLOSURE_BACKGROUND_WINDOW;
    delete process.env.ORISON_BACKGROUND_WINDOW;
    state.window.minimized = true;
    secondInstance[0]!();
    expect(state.window.restore).toHaveBeenCalledOnce();
    expect(state.window.show).toHaveBeenCalledOnce();
    expect(state.window.focus).toHaveBeenCalledOnce();
    state.window.restore.mockClear();
    state.window.show.mockClear();
    state.window.focus.mockClear();
    process.env.CLOSURE_BACKGROUND_WINDOW = '1';
    expect(mod.focusMainWindowOnSecondInstance()).toBe(false);
    secondInstance[0]!();
    expect(state.window.restore).not.toHaveBeenCalled();
    expect(state.window.show).not.toHaveBeenCalled();
    expect(state.window.focus).not.toHaveBeenCalled();
    triggerWillQuit();
    expect(unwatchProject).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(s.exit).toHaveBeenCalledExactlyOnceWith(0));
  });

  it('启动完成并保留迁移/IPC，同时不清扫未证明归属的残留目录', async () => {
    await bootstrapMain();
    const { migrateLegacyGlobalTextAgentProduction, registerAgyTextAgentIpc } = await import(
      '../main/ipc/agyTextAgentIpc'
    );
    const { sweepStaleBridgeHomes } = await import('../main/ipc/agyBridge');
    expect(migrateLegacyGlobalTextAgentProduction).toHaveBeenCalledTimes(1);
    expect(registerAgyTextAgentIpc).toHaveBeenCalledTimes(1);
    expect(sweepStaleBridgeHomes).not.toHaveBeenCalled();
  });

  it('registers export reads once and gives workbench the live runtime getter before renderer load', async () => {
    await bootstrapMain();
    const { registerManuscriptExportIpc } = await import('../main/ipc/manuscriptExportIpc');
    const { registerSourceLifecycleIpc } = await import('../main/ipc/sourceLifecycleIpc');
    const { registerSourceUpdatesIpc } = await import('../main/ipc/sourceUpdatesIpc');
    const { registerWorkbenchIpc } = await import('../main/ipc/workbenchIpc');
    const { registerAgentIpc } = await import('../main/ipc/agentIpc');
    const { getAgentRuntime } = await import('../main/ipc/agentIpc/runLeaseRegistry');
    const { runRoutedNativeOneShot } = await import(
      '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting'
    );
    const w0 = s.windowLoad.mock.invocationCallOrder[0]!;
    expect(registerManuscriptExportIpc).not.toHaveBeenCalled();
    expect(state.ipcHandlers.get('project:manuscript-export-snapshot')).toBeTypeOf('function');
    expect(state.ipcHandlers.get('project:manuscript-export-assert-current')).toBeTypeOf(
      'function',
    );
    expect(state.ipcHandlers.get('manuscript-export:pdf')).toBeTypeOf('function');
    expect(registerSourceLifecycleIpc).toHaveBeenCalledExactlyOnceWith();
    expect(registerSourceUpdatesIpc).toHaveBeenCalledExactlyOnceWith();
    expect(vi.mocked(registerSourceUpdatesIpc).mock.invocationCallOrder[0]).toBeLessThan(w0);
    expect(vi.mocked(registerSourceLifecycleIpc).mock.invocationCallOrder[0]).toBeLessThan(w0);
    expect(registerAgentIpc).toHaveBeenCalledTimes(1);
    expect(registerWorkbenchIpc).toHaveBeenCalledExactlyOnceWith({ runtime: getAgentRuntime });
    expect(vi.mocked(registerAgentIpc).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(registerWorkbenchIpc).mock.invocationCallOrder[0]!,
    );
    expect(vi.mocked(registerWorkbenchIpc).mock.invocationCallOrder[0]).toBeLessThan(w0);
    // First valid main-frame invoke activates manuscript-export lazily.
    const mainFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    };
    await expect(
      state.ipcHandlers.get('project:manuscript-export-snapshot')!(mainEvent),
    ).rejects.toThrow(/lazy-handler-not-registered/);
    expect(registerManuscriptExportIpc).toHaveBeenCalledExactlyOnceWith();
    expect(getAgentRuntime).not.toHaveBeenCalled();
    expect(runRoutedNativeOneShot).not.toHaveBeenCalled();
    const runtime = { fixture: 'replacement-runtime' };
    vi.mocked(getAgentRuntime).mockReturnValueOnce(
      runtime as unknown as ReturnType<typeof getAgentRuntime>,
    );
    expect(vi.mocked(registerWorkbenchIpc).mock.calls[0]![0].runtime()).toBe(runtime);
    expect(getAgentRuntime).toHaveBeenCalledExactlyOnceWith();
  });

  it('wireBundledSkillsDir 在装配序列在位（删调用块 → 零调用 → 红）', async () => {
    await bootstrapMain();
    const { setBundledSkillsRoots } = await import('@closure/desktop-agent');
    expect(setBundledSkillsRoots).toHaveBeenCalledExactlyOnceWith([path.join(tempRoot, 'skills')]);
  });

  it('restore admission receives the synchronous production capture factory', async () => {
    await bootstrapMain();
    const { registerGitIpc } = await import('../main/ipc/gitIpc');
    const { captureAuthorizedNativeProject } = await import('../main/core/nativeProjectAuthority');
    expect(registerGitIpc).toHaveBeenCalledExactlyOnceWith(
      captureAuthorizedNativeProject,
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('restore coordinator receives all synchronous holds and the actual git-restore observer channel', async () => {
    await bootstrapMain();
    const { setRestoreSourceReconciler } = await import('../main/ipc/gitIpc');
    expect(s.restoreFactory).toHaveBeenCalledTimes(1);
    (s.restoreFactory.mock.calls[0]![0] as { sealResources(owner: unknown): void }).sealResources(
      {},
    );
    expect(state.restoreOrder).toEqual([
      'agent',
      'native',
      'backup',
      'watchers',
      'materials',
      'transcripts',
    ]);
    const reconcile = vi.mocked(setRestoreSourceReconciler).mock.calls[0]![0] as (
      p: string,
    ) => Promise<unknown>;
    expect(await reconcile('fixture-project')).toEqual({
      state: 'completed',
      totalFailures: 0,
      failures: [],
    });
    expect(s.reconcile).toHaveBeenCalledWith('fixture-project', { channel: 'git-restore' });
    s.reconcile.mockReturnValueOnce({ observed: {}, failures: ['failed actual source'] });
    expect(await reconcile('fixture-project')).toMatchObject({
      state: 'failed',
      totalFailures: 1,
      failures: ['failed actual source'],
      errorCode: 'reconcile-failed',
    });
  });

  it('setRestoreProjectRunChecker 收到 agentIpc 的 isProjectLeaderRunActive（删装配行 → 零调用 → 红）', async () => {
    await bootstrapMain();
    const { setRestoreProjectRunChecker } = await import('../main/ipc/gitIpc');
    const { isProjectLeaderRunActive } = await import('../main/ipc/agentIpc/runLeaseRegistry');
    expect(setRestoreProjectRunChecker).toHaveBeenCalledExactlyOnceWith(isProjectLeaderRunActive);
  });

  it('wireBackupScheduler 在装配序列在位（删调用行 → 零调用 → 红）', async () => {
    await bootstrapMain();
    const { wireBackupScheduler } = await import('../main/ipc/backupScheduler');
    expect(wireBackupScheduler).toHaveBeenCalledTimes(1);
  });

  it('CR158 the real will-quit entry reaches its overall deadline without claiming an unsettled drain completed', async () => {
    const closeGate = deferred();
    const joined = deferred();
    const closeSpy = vi.fn(() => closeGate.promise);
    await bootstrapMain({
      '../main/runtime/piDurable/globalMaterialOwner': () => ({
        closeAllGlobalMaterialOwners: closeSpy,
      }),
      '@closure/shell-core/logger': () => ({
        getLogger: () => ({
          info: vi.fn(),
          debug: vi.fn(),
          warn: s.warn,
          fatal: s.fatal,
          error: vi.fn((fields: { phase?: string }, msg?: string) => {
            if (
              (fields.phase === 'drain' || fields.phase === 'deadline') &&
              msg === 'native shutdown failed; native receipts retained'
            )
              joined.resolve();
          }),
        }),
        getLogsDirPath: () => process.cwd(),
        installGlobalErrorHandlers: vi.fn(),
        closeDesktopLogs: vi.fn(async () => ({ healthy: true })),
      }),
    });
    vi.useFakeTimers();
    try {
      triggerWillQuit();
      await vi.advanceTimersByTimeAsync(5_999);
      expect(closeSpy).toHaveBeenCalledOnce();
      expect(s.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(s.exit).toHaveBeenCalledExactlyOnceWith(1);
    } finally {
      closeGate.resolve();
      await joined.promise;
    }
  });
});
