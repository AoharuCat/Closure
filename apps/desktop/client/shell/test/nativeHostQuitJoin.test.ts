import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElectronStub, registerDefaultMainIndexStubs } from './mainIndexStubHarness';

const quitControl = {
  close: vi.fn<() => Promise<void>>(),
  on: vi.fn<(event: string, listener: (...args: unknown[]) => void) => void>(),
};
const restoreAssembly = {
  order: [] as string[],
  execute: vi.fn(),
  factory: vi.fn(),
  setReconciler: vi.fn(),
  reconcile: vi.fn(() => ({ observed: {}, failures: [] as string[] })),
  agent: vi.fn(() => restoreAssembly.order.push('agent')),
  native: vi.fn(() => restoreAssembly.order.push('native')),
  backup: vi.fn(() => restoreAssembly.order.push('backup')),
  watchers: vi.fn(() => restoreAssembly.order.push('watchers')),
  materials: vi.fn(() => restoreAssembly.order.push('materials')),
  transcripts: vi.fn(() => restoreAssembly.order.push('transcripts')),
};
const packagedResourcesDir = fs.mkdtempSync(
  path.join(os.tmpdir(), 'orison-bundled-skills-wiring-'),
);
fs.mkdirSync(path.join(packagedResourcesDir, 'skills'), { recursive: true });
fs.mkdirSync(path.join(packagedResourcesDir, 'user-data'), { recursive: true });
vi.stubGlobal(
  'process',
  Object.create(process, { resourcesPath: { value: packagedResourcesDir, configurable: true } }),
);
const setBundledSkillsRootsSpy = vi.fn();
const setPromptsBaseDirSpy = vi.fn();
const setRestoreRunCheckerSpy = vi.fn();
const registerGitSpy = vi.fn();
const captureRestoreStub = vi.fn();
const restoreRunActiveStub = vi.fn(() => false);
const wireBackupSchedulerSpy = vi.fn();
const windowLoadSpy = vi.fn();
const fatalSpy = vi.fn();

afterAll(() => {
  vi.unstubAllGlobals();
  // Retain the owned fixture under the runner's private TEMP for inspection.
});

// Only returned host/opening/close objects are controlled. No native state/receipt is seeded.
type Deferred = { promise: Promise<void>; resolve(): void; reject(error: Error): void };
type HostRequest = {
  opening: Deferred;
  physical: Deferred;
  closeCalls: number;
  reenter?: () => void;
  construct?: () => void;
};
const lifecycle = vi.hoisted(() => ({
  requests: [] as HostRequest[],
  held: [] as HostRequest[],
  events: [] as string[],
  global: undefined as Deferred | undefined,
  warnings: [] as { fields: unknown; message?: string }[],
  errors: [] as { fields: unknown; message?: string }[],
  mainTerminal: undefined as Deferred | undefined,
  mainOutcome: undefined as 'success' | 'failure' | undefined,
  expectMainFailure: false,
  expectNativeFailure: false,
}));
vi.mock('../main/runtime/piDurable/dialogueHost', async (original) => {
  const actual = await original<typeof import('../main/runtime/piDurable/dialogueHost')>();
  return {
    ...actual,
    openClosureDialogueHost: vi.fn(
      async (options: Parameters<typeof actual.openClosureDialogueHost>[0]) => {
        const request = lifecycle.requests.shift();
        if (!request) throw new Error('unexpected host construction in quit fixture');
        request.construct?.();
        await request.opening.promise;
        const host = await actual.openClosureDialogueHost({
          ...options,
          resolveWorkIdentity: undefined,
          resolveWorkbenchIdentity: undefined,
        });
        const originalClose = host.close;
        host.close = () => {
          request.closeCalls += 1;
          lifecycle.events.push('native-close-started');
          request.reenter?.();
          return request.physical.promise.then(async () => {
            await originalClose();
            lifecycle.events.push('native-close-settled');
          });
        };
        return host;
      },
    ),
  };
});

let app: typeof import('electron').app;
let ipcMain: typeof import('electron').ipcMain;
let applyModelHardLimitsConfig: typeof import('@closure/pi-runtime-host/runtime/piDurable/modelHardLimitsConfig').applyModelHardLimitsConfig;
let openClosureDialogueHost: typeof import('../main/runtime/piDurable/dialogueHost').openClosureDialogueHost;
let closeDb: typeof import('@closure/storage-engine/db').closeDb;
let closeDurableGatewayOnQuit: typeof import('../main/ipc/durableGatewayInstall').closeDurableGatewayOnQuit;
let sealGlobalMaterialResourcesForMaintenance: typeof import('../main/db/materialIndexer').sealGlobalMaterialResourcesForMaintenance;
let registry: typeof import('../main/runtime/piDurable/dialogueHostRegistry');

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void promise.catch(() => {}); // Preserve rejection for the owning await, not an unowned fixture rejection.
  return { promise, resolve, reject };
}
function hostRequest(open = true): HostRequest {
  const value = { opening: deferred(), physical: deferred(), closeCalls: 0 };
  if (open) value.opening.resolve();
  lifecycle.requests.push(value);
  lifecycle.held.push(value);
  return value;
}
function listener(name: string): (...args: unknown[]) => void {
  const fn = quitControl.on.mock.calls.find(([event]) => event === name)?.[1];
  if (!fn) throw new Error(`real main entry did not register ${name}`);
  return fn;
}
function fixtureQuit(): void {
  const preventDefault = vi.fn();
  listener('will-quit')({ preventDefault });
  if (preventDefault.mock.calls.length === 0) listener('quit')();
}
function quit(): void {
  fixtureQuit();
}
const project = (name: string) => path.join(packagedResourcesDir, name);
async function closeStarted(request: HostRequest) {
  await vi.waitFor(() => expect(request.closeCalls).toBe(1), { timeout: 10_000 });
}
async function finalized() {
  await vi.waitFor(() => expect(closeDb).toHaveBeenCalledOnce(), { timeout: 10_000 });
}

function registerQuitJoinStubs(): void {
  registerDefaultMainIndexStubs({
    userDataDir: path.join(packagedResourcesDir, 'user-data'),
    exclude: [
      '../main/runtime/piDurable/dialogueHostRegistry',
      '../main/runtime/piDurable/dialogueHost',
      '../main/ipc/projectOpenCoordinator',
    ],
    overrides: {
      electron: () =>
        createElectronStub({
          userDataDir: path.join(packagedResourcesDir, 'user-data'),
          appVersion: '0.0.0-test',
          whenReady: () => ({ then: () => Promise.resolve() }),
          on: quitControl.on,
          windowLoad: windowLoadSpy,
          quit: vi.fn(() => {
            fixtureQuit();
            lifecycle.mainOutcome = 'success';
            lifecycle.mainTerminal?.resolve();
          }),
        }),
      '../main/runtime/piDurable/globalMaterialOwner': () => ({
        closeAllGlobalMaterialOwners: quitControl.close,
        readGlobalMaterialOwnerBinding: () => {
          throw new Error('existing journal absent in isolated wiring fixture');
        },
        openGlobalMaterialOwner: vi.fn(),
      }),
      '../main/ipc/gitRestoreCoordinator': () => ({
        createGitRestoreCoordinator: (services: unknown) => {
          restoreAssembly.factory(services);
          return restoreAssembly.execute;
        },
        createGitBranchSwitchCoordinator: () => vi.fn(),
      }),
      '../main/ipc/showcaseSandboxIpc': () => ({
        registerShowcaseSandboxIpc: vi.fn(),
        installShowcasePathWriteGuard: vi.fn(),
        assertNotShowcaseSandboxWrite: vi.fn(),
        purgeShowcaseGlobalSqliteData: vi.fn(() => lifecycle.events.push('showcase-sqlite-purged')),
      }),
      '../main/fs/sourceObserver': () => ({
        reconcileProjectSources: restoreAssembly.reconcile,
        sourceLifecycleReadPort: {},
        resolveProjectWorkIdentity: () => ({ ok: false, errorKind: 'lifecycle-only-fixture' }),
      }),
      '../main/runtime/restoreResourceHolds': () => ({
        sealProjectWatchersForRestore: restoreAssembly.watchers,
        sealProjectTranscriptsForRestore: restoreAssembly.transcripts,
      }),
      '../main/logger': () => ({
        getLogger: () => ({
          info: vi.fn(),
          debug: vi.fn(),
          warn: vi.fn((fields: unknown, message?: string) =>
            lifecycle.warnings.push({ fields, message }),
          ),
          fatal: fatalSpy,
          error: vi.fn((fields: unknown, message?: string) => {
            lifecycle.errors.push({ fields, message });
            if (
              message === 'native shutdown failed; native receipts retained' &&
              ((fields as { phase?: unknown }).phase === 'drain' ||
                (fields as { phase?: unknown }).phase === 'event-unavailable')
            ) {
              lifecycle.mainOutcome = 'failure';
              lifecycle.mainTerminal?.resolve();
            }
          }),
        }),
        getLogsDirPath: () => process.cwd(),
        installGlobalErrorHandlers: vi.fn(),
        closeDesktopLogs: vi.fn(async () => ({ healthy: true })),
      }),
      '../main/db': () => {
        const close = vi.fn(() => lifecycle.events.push('registry-store-closed'));
        return {
          getDb: vi.fn(() => {
            throw new Error('No DB in quit fixture');
          }),
          isDbOpen: vi.fn(() => false),
          closeDb: close,
          closeAllDbs: () => close(),
          registerManagedDbCloser: vi.fn(),
        };
      },
      '@closure/desktop-agent': async (orig) => ({
        ...(await orig<typeof import('@closure/desktop-agent')>()),
        disposeAllSessionTranscriptSinks: vi.fn(() => lifecycle.events.push('transcripts-closed')),
        closeAllDbs: vi.fn(() => lifecycle.events.push('agent-session-dbs-closed')),
        closeProjectSessionDb: vi.fn(),
        setLeaderPersonaProvider: vi.fn(),
        setPromptsBaseDir: setPromptsBaseDirSpy,
        setBundledSkillsRoots: setBundledSkillsRootsSpy,
        cancelBgTasksForProject: () => 0,
      }),
      '../main/bootstrap/identityMigrationStartup': () => ({
        admitRegisteredProjectIdentity: vi.fn(async () => {}),
      }),
      '../main/ipc/durableGatewayInstall': () => ({
        closeDurableGatewayOnQuit: vi.fn(() => lifecycle.events.push('gateway-store-closed')),
        installDurableGatewayShellCore: vi.fn(),
        runDurableStartupRecovery: vi.fn(async () => {}),
        stopDurableRuntimeAdmission: vi.fn(() => lifecycle.events.push('legacy-admission-stopped')),
      }),
      '../main/core/pathGuard': () => ({
        initProjectsRoot: vi.fn(),
        assertSafePath: vi.fn(),
        assertWithinProject: vi.fn(),
        getProjectsRoot: () => packagedResourcesDir,
        allowPath: (value: string) => value,
        allowReadableStaticRoot: vi.fn(),
        normalizeProjectKey: (value: string) => path.resolve(value).toLowerCase(),
      }),
      '../main/fs/projectWatcher': () => ({
        watchProject: vi.fn(),
        unwatchProject: vi.fn(() => lifecycle.events.push('project-unwatched')),
      }),
      '../main/db/projectRepository': () => ({
        SHOWCASE_SANDBOX_PROJECT_ID: '00000',
        getProject: () => undefined,
        clearEphemeralShowcaseProject: vi.fn(),
      }),
      '../main/db/assetCardsIndexer': () => ({
        reindexAssetCards: vi.fn(async () => ({ reindexed: 0 })),
      }),
      '../main/db/settingMdIndexer': () => ({ reindexAllSettingMd: vi.fn(async () => {}) }),
      '../main/ipc/projectFileIpc': () => ({ registerProjectFileIpc: vi.fn() }),
      '../main/ipc/projectMetaIpc': () => ({ registerProjectMetaIpc: vi.fn() }),
      '../main/ipc/backupScheduler': () => ({
        sealBackupSchedulerForRestore: restoreAssembly.backup,
        wireBackupScheduler: wireBackupSchedulerSpy,
        hasBackupSchedulerPendingWork: () => false,
        flushAllForQuitWithBudget: vi.fn(async () => {}),
        AUTO_BACKUP_QUIT_FLUSH_BUDGET_MS: 2_000,
        noteProjectOpened: vi.fn(),
        flushAllPendingForClose: vi.fn(async () => {
          lifecycle.events.push('project-backup-flushed');
        }),
      }),
      '../main/sync': async (orig) => ({
        ...(await orig<typeof import('../main/sync')>()),
        subscribeProjectSaved: vi.fn(),
      }),
      '../main/core/nativeProjectAuthority': () => ({
        captureAuthorizedNativeProject: captureRestoreStub,
      }),
      '../main/ipc/gitIpc': () => ({
        registerGitIpc: registerGitSpy,
        setRestoreProjectRunChecker: setRestoreRunCheckerSpy,
        setRestoreSourceReconciler: restoreAssembly.setReconciler,
      }),
      '../main/ipc/agentIpc': () => ({
        registerAgentIpc: vi.fn(),
      }),
      '../main/ipc/agentIpc/runLeaseRegistry': () => ({
        sealAgentRunsForRestore: restoreAssembly.agent,
        getAgentRuntime: vi.fn(),
        isProjectLeaderRunActive: restoreRunActiveStub,
      }),
      '../main/db/materialIndexer': () => ({
        backfillGlobalMaterials: vi.fn(async () => {}),
        backfillProjectMaterials: vi.fn(async () => {}),
        bindGlobalMaterialOwner: vi.fn(),
        sealGlobalMaterialResourcesForMaintenance: vi.fn(() =>
          lifecycle.events.push('global-resources-sealed'),
        ),
        sealMaterialResourcesForRestore: restoreAssembly.materials,
      }),
      '../main/db/materialWatcher': () => ({
        startGlobalMaterialWatcher: vi.fn(),
        stopGlobalMaterialWatcher: vi.fn(() => lifecycle.events.push('global-watcher-stopped')),
        startProjectMaterialWatcher: vi.fn(),
        stopProjectMaterialWatcher: vi.fn(() =>
          lifecycle.events.push('project-material-watcher-stopped'),
        ),
      }),
      '../main/fs/projectWriteLock': () => ({
        assertProjectRestoreAdmissionOpen: vi.fn(),
        projectWriteKey: (value: string) => value.toLowerCase(),
        withProjectLock: vi.fn(async (_dir: string, fn: () => unknown) => fn()),
        registerShadowWorkspaceLockResolver: vi.fn(() => () => {}),
      }),
      '../main/runtime/piDurable/modelHardLimitsConfig': () => ({
        applyModelHardLimitsConfig: vi.fn(),
      }),
      '../main/runtime/piDurable/modelsGateway': () => ({
        createGatewayModels: () => ({ models: {} }),
      }),
      '../main/runtime/piDurable/runPlanStore': () => ({
        createFileRunBudgetPlanStore: () => ({}),
      }),
    },
  });
}

// Prime the module graph during collection (matching the original entry fixture)
// so Vitest 5 resolves the async dialogueHost vi.mock factory before case 1 runs.
registerQuitJoinStubs();
await import('../main/index');

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  lifecycle.events.length = 0;
  lifecycle.requests.length = 0;
  lifecycle.held.length = 0;
  lifecycle.global = undefined;
  lifecycle.warnings.length = 0;
  lifecycle.errors.length = 0;
  lifecycle.mainTerminal = deferred();
  lifecycle.mainOutcome = undefined;
  lifecycle.expectMainFailure = false;
  lifecycle.expectNativeFailure = false;
  quitControl.close.mockImplementation(async () => {
    lifecycle.events.push('global-close-started');
    await lifecycle.global?.promise;
    lifecycle.events.push('global-close-settled');
  });
  registerQuitJoinStubs();
  ({ app, ipcMain } = await import('electron'));
  ({ applyModelHardLimitsConfig } = await import(
    '@closure/pi-runtime-host/runtime/piDurable/modelHardLimitsConfig'
  ));
  ({ openClosureDialogueHost } = await import('../main/runtime/piDurable/dialogueHost'));
  ({ closeDb } = await import('@closure/storage-engine/db'));
  ({ closeDurableGatewayOnQuit } = await import('../main/ipc/durableGatewayInstall'));
  ({ sealGlobalMaterialResourcesForMaintenance } = await import('../main/db/materialIndexer'));
  await import('../main/index'); // The real production will-quit entry, not a copied helper.
  registry = await import('../main/runtime/piDurable/dialogueHostRegistry');
});
afterEach(async () => {
  // Settle actual controlled dependencies, then join BOTH native and the real
  // main-entry callback terminal path. Never reset mocks/clear the watchdog on
  // a registry-only join or silently accept a teardown rejection.
  for (const held of lifecycle.held) {
    held.opening.resolve();
    held.physical.resolve();
  }
  lifecycle.global?.resolve();
  if (!quitControl.on.mock.calls.length)
    throw new Error('main registration absent during teardown');
  if (!lifecycle.events.includes('legacy-admission-stopped')) quit();
  const nativeError: unknown = await registry.closeAllDialogueHosts().then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!lifecycle.mainTerminal) throw new Error('main terminal observer absent');
  await lifecycle.mainTerminal.promise;
  try {
    expect(nativeError !== undefined).toBe(lifecycle.expectNativeFailure);
    expect(lifecycle.mainOutcome).toBe(lifecycle.expectMainFailure ? 'failure' : 'success');
    if (lifecycle.expectMainFailure) {
      expect(app.exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(app.quit).not.toHaveBeenCalled();
      // P1R1-#2: failNativeQuit finalizes SQLite & durable gateway once before app.exit(1) to prevent WAL corruption.
      expect(closeDb).toHaveBeenCalledOnce();
      expect(closeDurableGatewayOnQuit).toHaveBeenCalledOnce();
    } else {
      expect(closeDb).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(app.exit).toHaveBeenCalledExactlyOnceWith(0), {
        timeout: 10_000,
      });
      expect(lifecycle.events).toContain('agent-session-dbs-closed');
      expect(lifecycle.events).not.toContain('showcase-sqlite-purged');
    }
  } finally {
    // Actual entry terminal callback has settled before the original public
    // quit event clears its watchdog; fixture evidence remains on disk.
    listener('quit')();
    vi.useRealTimers();
  }
});

function expectOrder(events: readonly string[], ...names: string[]): void {
  for (const name of names)
    expect(
      events.filter((event) => event === name),
      `unique event ${name}`,
    ).toHaveLength(1);
  for (let index = 1; index < names.length; index += 1) {
    expect(events.indexOf(names[index - 1])).toBeLessThan(events.indexOf(names[index]));
  }
}
function expectNativeFailure(): void {
  lifecycle.expectNativeFailure = true;
  lifecycle.expectMainFailure = true;
}
function ownerWarning(target: string, failure: Error) {
  return lifecycle.warnings.find(
    (event) =>
      event.message === 'pi dialogue host close failed; ownership retained' &&
      (event.fields as { projectPath?: unknown }).projectPath === target &&
      (event.fields as { err?: unknown }).err === failure,
  );
}
function authorPorts() {
  const { qualifyNativeAuthorProfileTool: qualify, runNativeOperationTool: run } =
    registry.nativeDialoguePorts;
  if (!qualify || !run) throw new Error('actual native author-profile ports missing');
  return { qualify, run };
}

describe('actual main entry joins native registry shutdown ownership', () => {
  it('pending real native close keeps quit, gateway and SQLite finalization pending', async () => {
    const held = hostRequest();
    await registry.ensureDialogueHost(project('pending'));
    quit();
    await closeStarted(held);
    expect(closeDb).not.toHaveBeenCalled();
    expect(closeDurableGatewayOnQuit).not.toHaveBeenCalled();
    expect(app.quit).not.toHaveBeenCalled();
    expect(app.exit).not.toHaveBeenCalled();
    held.physical.resolve();
    await finalized();
    expectOrder(
      lifecycle.events,
      'native-close-settled',
      'global-close-settled',
      'gateway-store-closed',
      'registry-store-closed',
    );
  });

  it('captures an original opening before close starts and refuses later admission', async () => {
    const held = hostRequest(false);
    const opening = registry.ensureDialogueHost(project('opening'));
    expect(registry.ensureDialogueHost(project('opening'))).toBe(opening);
    quit();
    await expect(registry.ensureDialogueHost(project('after-quit'))).rejects.toThrow(
      'pi-dialogue-host-shutdown',
    );
    expect(held.closeCalls).toBe(0);
    expect(closeDb).not.toHaveBeenCalled();
    held.opening.resolve();
    await opening;
    await closeStarted(held);
    expect(closeDb).not.toHaveBeenCalled();
    held.physical.resolve();
    await finalized();
  });

  it('repeated and reentrant quit share the same close promise and one physical close', async () => {
    const held = hostRequest();
    await registry.ensureDialogueHost(project('repeat'));
    const first = registry.closeAllDialogueHosts();
    held.reenter = () => {
      expect(registry.closeAllDialogueHosts()).toBe(first);
      quit();
    };
    expect(registry.closeAllDialogueHosts()).toBe(first);
    quit();
    quit();
    await closeStarted(held);
    expect(closeDb).not.toHaveBeenCalled();
    held.physical.resolve();
    await first;
    await finalized();
    expect(held.closeCalls).toBe(1);
    expect(quitControl.close).toHaveBeenCalledOnce();
  });

  it('a synchronously reentrant host factory cannot escape the original quit cohort', async () => {
    const held = hostRequest();
    held.construct = quit;
    const opening = registry.ensureDialogueHost(project('factory-reentry'));
    await opening;
    await closeStarted(held);
    expect(closeDb).not.toHaveBeenCalled();
    expect(app.quit).not.toHaveBeenCalled();
    held.physical.resolve();
    await registry.closeAllDialogueHosts();
    await finalized();
    expect(held.closeCalls).toBe(1);
  });

  it('successful unwatch releases only its settled identity and admits a fresh host', async () => {
    const held = hostRequest();
    const target = project('reopen');
    const first = await registry.ensureDialogueHost(target);
    const closing = registry.closeDialogueHostsForProject(target);
    await closeStarted(held);
    await expect(registry.ensureDialogueHost(target)).rejects.toThrow('pi-dialogue-host-closing');
    held.physical.resolve();
    await closing;
    const next = hostRequest();
    const second = await registry.ensureDialogueHost(target);
    expect(second).not.toBe(first);
    quit();
    await closeStarted(next);
    next.physical.resolve();
    await finalized();
    expect(held.closeCalls).toBe(1);
    expect(next.closeCalls).toBe(1);
  });

  it('project-unwatch close remains owned and joined by concurrent quit', async () => {
    const held = hostRequest();
    const target = project('unwatch');
    await registry.ensureDialogueHost(target);
    const closing = registry.closeDialogueHostsForProject(target);
    await closeStarted(held);
    expect(registry.closeDialogueHostsForProject(target)).toBe(closing);
    quit();
    expect(closeDb).not.toHaveBeenCalled();
    held.physical.resolve();
    await closing;
    await registry.closeAllDialogueHosts().then(() => {
      expect(lifecycle.events).toContain('native-close-settled');
    });
  });

  it('project-unwatch pending ownership blocks new host reuse and quits only after settlement', async () => {
    const held = hostRequest();
    const target = project('unwatch-pending');
    await registry.ensureDialogueHost(target);
    const closing = registry.closeDialogueHostsForProject(target);
    await closeStarted(held);
    quit();
    await expect(registry.ensureDialogueHost(target)).rejects.toThrow('pi-dialogue-host-shutdown');
    expect(closeDb).not.toHaveBeenCalled();
    held.physical.resolve();
    await closing;
    await finalized();
    expect(held.closeCalls).toBe(1);
  });

  it('native close rejection reaches failed quit without destroying gateway or SQLite', async () => {
    expectNativeFailure();
    const target = project('failure');
    const held = hostRequest();
    await registry.ensureDialogueHost(target);
    quit();
    await closeStarted(held);
    const failure = new Error('actual owned close failed');
    held.physical.reject(failure);
    const rejected = await registry.closeAllDialogueHosts().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(rejected).toBeInstanceOf(AggregateError);
    expect((rejected as AggregateError).errors).toContain(failure);
    expect(ownerWarning(target, failure)?.fields).toMatchObject({
      projectPath: target,
      projectKey: target.toLowerCase(),
      err: failure,
    });
    await lifecycle.mainTerminal?.promise;
    expect(lifecycle.errors).toContainEqual(
      expect.objectContaining({
        message: 'native shutdown failed; native receipts retained',
        fields: expect.objectContaining({ phase: 'drain', nativeErrors: [[failure.message]] }),
      }),
    );
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledExactlyOnceWith(1), {
      timeout: 10_000,
    });
    expect(app.quit).not.toHaveBeenCalled();
    expect(closeDb).toHaveBeenCalledOnce();
    expect(closeDurableGatewayOnQuit).toHaveBeenCalledOnce();
    expect(quitControl.close).not.toHaveBeenCalled();
  });

  it('failed unwatch close stays retained and cannot become a clean later quit', async () => {
    expectNativeFailure();
    const held = hostRequest();
    const target = project('failed-unwatch');
    await registry.ensureDialogueHost(target);
    const closing = registry.closeDialogueHostsForProject(target);
    await closeStarted(held);
    const failure = new Error('unwatch physical failure');
    held.physical.reject(failure);
    await expect(closing).resolves.toBeUndefined(); // Public best-effort is not a physical completion proof.
    quit();
    await expect(registry.closeAllDialogueHosts()).rejects.toThrow();
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledExactlyOnceWith(1), {
      timeout: 10_000,
    });
    expect(closeDb).toHaveBeenCalledOnce();
    expect(held.closeCalls).toBe(1);
  });

  it('one failed close still holds other real closes until their physical settlement', async () => {
    expectNativeFailure();
    const badProject = project('bad');
    const bad = hostRequest();
    await registry.ensureDialogueHost(badProject);
    const slow = hostRequest();
    await registry.ensureDialogueHost(project('slow'));
    quit();
    await closeStarted(bad);
    await closeStarted(slow);
    const failure = new Error('one close failed');
    bad.physical.reject(failure);
    // Unrelated warnings cannot satisfy this exact project/message/error event.
    await vi.waitFor(() => expect(ownerWarning(badProject, failure)).toBeDefined(), {
      timeout: 10_000,
    });
    expect(app.exit).not.toHaveBeenCalled();
    expect(closeDb).not.toHaveBeenCalled();
    slow.physical.resolve();
    await expect(registry.closeAllDialogueHosts()).rejects.toThrow();
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledExactlyOnceWith(1), {
      timeout: 10_000,
    });
  });

  it('opening failure during shutdown is rejected, not mistaken for an empty registry', async () => {
    expectNativeFailure();
    const held = hostRequest(false);
    const target = project('open-fails');
    const opening = registry.ensureDialogueHost(target);
    quit();
    const failure = new Error('original opening failed');
    held.opening.reject(failure);
    await expect(opening).rejects.toBe(failure);
    await expect(registry.closeAllDialogueHosts()).rejects.toThrow();
    await vi.waitFor(() => expect(app.exit).toHaveBeenCalledExactlyOnceWith(1), {
      timeout: 10_000,
    });
    expect(closeDb).toHaveBeenCalledOnce();
    expect(held.closeCalls).toBe(0);
  });

  it('no-host global material drain retains ordering and the original finalization path', async () => {
    lifecycle.global = deferred();
    quit();
    await vi.waitFor(() => expect(quitControl.close).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(closeDb).not.toHaveBeenCalled();
    expect(closeDurableGatewayOnQuit).not.toHaveBeenCalled();
    expect(lifecycle.events.filter((event) => event === 'global-watcher-stopped')).toHaveLength(2);
    expect(lifecycle.events).toContain('global-close-started');
    expect(lifecycle.events.indexOf('global-watcher-stopped')).toBeLessThan(
      lifecycle.events.indexOf('global-close-started'),
    );
    expectOrder(lifecycle.events, 'global-resources-sealed', 'global-close-started');
    lifecycle.global.resolve();
    await finalized();
    expectOrder(
      lifecycle.events,
      'global-close-settled',
      'transcripts-closed',
      'gateway-store-closed',
      'registry-store-closed',
    );
    await expect(registry.ensureDialogueHost(project('never-admitted'))).rejects.toThrow(
      'pi-dialogue-host-shutdown',
    );
  });

  it('reentrant global sealing shares the already-published original quit barrier', async () => {
    lifecycle.global = deferred();
    const originalSeal = vi
      .mocked(sealGlobalMaterialResourcesForMaintenance)
      .getMockImplementation();
    if (!originalSeal) throw new Error('original fixture seal absent');
    vi.mocked(sealGlobalMaterialResourcesForMaintenance).mockImplementationOnce(() => {
      quit();
      return originalSeal();
    });
    quit();
    await vi.waitFor(() => expect(quitControl.close).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(closeDb).not.toHaveBeenCalled();
    lifecycle.global.resolve();
    await finalized();
    expect(quitControl.close).toHaveBeenCalledOnce();
  });

  it('same-turn unwatch refuses both direct author-profile paths with canonical project identity', async () => {
    const target = project('MixedCase');
    const held = hostRequest();
    const host = await registry.ensureDialogueHost(target);
    const qualify = vi.spyOn(host.ports, 'qualifyNativeAuthorProfileTool');
    const run = vi.spyOn(host.ports, 'runNativeOperationTool');
    const closing = registry.closeDialogueHostsForProject(target);
    expect(held.closeCalls).toBe(0); // Actual close has not started; the original identity is already closing.
    const ports = authorPorts();
    const input = { projectPath: target } as Parameters<typeof ports.qualify>[0];
    const operation = {
      role: 'author-profile-auto',
      operation: { projectPath: target },
    } as Parameters<typeof ports.run>[0];
    await expect(ports.qualify(input)).rejects.toThrow('pi-dialogue-host-closing');
    await expect(ports.run(operation, async () => undefined)).rejects.toThrow(
      'pi-dialogue-host-closing',
    );
    expect(qualify).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    held.physical.resolve();
    await closing;
    quit();
    await finalized();
  });

  it('direct author-profile admission rechecks the original opening after an await races unwatch', async () => {
    const target = project('await-race');
    const held = hostRequest(false);
    const opening = registry.ensureDialogueHost(target);
    const ports = authorPorts();
    const input = { projectPath: target } as Parameters<typeof ports.qualify>[0];
    const operation = {
      role: 'author-profile-auto',
      operation: { projectPath: target },
    } as Parameters<typeof ports.run>[0];
    const qualify = ports.qualify(input);
    const run = ports.run(operation, async () => undefined);
    const q = expect(qualify).rejects.toThrow('pi-dialogue-host-closing');
    const r = expect(run).rejects.toThrow('pi-dialogue-host-closing');
    const closing = registry.closeDialogueHostsForProject(target);
    held.opening.resolve();
    await opening;
    await q;
    await r;
    held.physical.resolve();
    await closing;
    quit();
    await finalized();
  });

  it('proven pre-factory config failure preserves its request rejection but permits replacement and clean quit', async () => {
    const target = project('pre-owner');
    const failure = new Error('pre-owner configuration failure');
    let unwatch: Promise<void> | undefined;
    vi.mocked(applyModelHardLimitsConfig).mockImplementationOnce(() => {
      unwatch = registry.closeDialogueHostsForProject(target);
      throw failure;
    });
    await expect(registry.ensureDialogueHost(target)).rejects.toBe(failure);
    expect(openClosureDialogueHost).not.toHaveBeenCalled(); // Actual original factory callsite not reached.
    expect(unwatch).toBeDefined();
    await unwatch;
    const held = hostRequest();
    await registry.ensureDialogueHost(target);
    expect(openClosureDialogueHost).toHaveBeenCalledOnce();
    quit();
    await closeStarted(held);
    held.physical.resolve();
    await finalized();
  });

  it('post-factory opening rejection retains uncertain ownership and refuses overlapping replacement', async () => {
    expectNativeFailure();
    const target = project('uncertain');
    const held = hostRequest(false);
    const opening = registry.ensureDialogueHost(target);
    const failure = new Error('factory entered before opening failure');
    expect(openClosureDialogueHost).toHaveBeenCalledOnce();
    held.opening.reject(failure);
    await expect(opening).rejects.toBe(failure);
    expect(registry.ensureDialogueHost(target)).toBe(opening);
    await expect(registry.ensureDialogueHost(target)).rejects.toBe(failure);
    expect(openClosureDialogueHost).toHaveBeenCalledOnce();
    await registry.closeDialogueHostsForProject(target);
    await expect(registry.ensureDialogueHost(target)).rejects.toThrow('pi-dialogue-host-closing');
    quit();
    await expect(registry.closeAllDialogueHosts()).rejects.toThrow();
    await lifecycle.mainTerminal?.promise;
    await vi.waitFor(() => expect(closeDb).toHaveBeenCalledOnce(), { timeout: 10_000 });
  });

  it('the real project-unwatch handler continues remaining cleanup while raw close failure fails overall quit', async () => {
    expectNativeFailure();
    const target = project('real-unwatch');
    const held = hostRequest();
    await registry.ensureDialogueHost(target);
    const actual =
      await vi.importActual<typeof import('../main/ipc/projectIpc')>('../main/ipc/projectIpc');
    actual.registerProjectIpc();
    const handler = (name: string) => {
      const found = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === name)?.[1];
      if (!found) throw new Error(`real project handler absent: ${name}`);
      return found;
    };
    const mainFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false, once: vi.fn() },
      senderFrame: mainFrame,
    } as unknown as Parameters<Parameters<typeof ipcMain.handle>[1]>[0];
    await handler('project:watch')(mainEvent, target);
    await handler('project:unwatch')(mainEvent);
    await closeStarted(held);
    const failure = new Error('real project-unwatch native close failed');
    held.physical.reject(failure);
    await vi.waitFor(() => expect(ownerWarning(target, failure)).toBeDefined(), {
      timeout: 10_000,
    });
    expectOrder(
      lifecycle.events,
      'project-unwatched',
      'project-material-watcher-stopped',
      'project-backup-flushed',
    );
    quit();
    await expect(registry.closeAllDialogueHosts()).rejects.toThrow();
    await lifecycle.mainTerminal?.promise;
    await vi.waitFor(() => expect(closeDb).toHaveBeenCalledOnce(), { timeout: 10_000 });
  });

  it('pending native close at the original 6000ms deadline fails without clean finalization', async () => {
    lifecycle.expectMainFailure = true;
    const held = hostRequest();
    await registry.ensureDialogueHost(project('deadline-close'));
    vi.useFakeTimers();
    quit();
    await vi.advanceTimersByTimeAsync(0);
    expect(held.closeCalls).toBe(1);
    // P1R1 subStageBudgetMs = min(3000, floor(graceBudgetMs * 0.6)) = 3000ms bounds hung native close
    await vi.advanceTimersByTimeAsync(2_999);
    expect(app.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(app.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(closeDb).toHaveBeenCalledOnce();
    expect(closeDurableGatewayOnQuit).toHaveBeenCalledOnce();
    expect(quitControl.close).not.toHaveBeenCalled();
    expect(held.closeCalls).toBe(1);
    expect(lifecycle.mainOutcome).toBe('failure');
  });

  it('pending original opening at the original 6000ms deadline remains owned and fails quit', async () => {
    lifecycle.expectMainFailure = true;
    const held = hostRequest(false);
    const opening = registry.ensureDialogueHost(project('deadline-opening'));
    vi.useFakeTimers();
    quit();
    // P1R1 subStageBudgetMs = min(3000, floor(graceBudgetMs * 0.6)) = 3000ms bounds hung native close
    await vi.advanceTimersByTimeAsync(2_999);
    expect(app.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(app.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(registry.closeAllDialogueHosts()).toBe(registry.closeAllDialogueHosts());
    expect(held.closeCalls).toBe(0);
    expect(closeDb).toHaveBeenCalledOnce();
    expect(app.quit).not.toHaveBeenCalled();
    held.opening.resolve();
    await opening;
    await closeStarted(held);
    expect(closeDb).toHaveBeenCalledOnce();
    expect(lifecycle.mainOutcome).toBe('failure');
  });

  it('absent quit event with pending native close fails immediately without an unarmed clean path', async () => {
    lifecycle.expectMainFailure = true;
    const held = hostRequest();
    await registry.ensureDialogueHost(project('missing-event'));
    vi.useFakeTimers();
    listener('will-quit')(undefined);
    expect(app.exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(vi.getTimerCount()).toBe(0);
    await closeStarted(held);
    expect(quitControl.close).not.toHaveBeenCalled();
    expect(app.quit).not.toHaveBeenCalled();
    expect(closeDb).toHaveBeenCalledOnce();
    expect(closeDurableGatewayOnQuit).toHaveBeenCalledOnce();
    expect(lifecycle.mainOutcome).toBe('failure');
  });

  it('a pending global drain is joined by actual main-entry teardown after native close settles', async () => {
    lifecycle.global = deferred();
    const held = hostRequest();
    await registry.ensureDialogueHost(project('teardown-main'));
    quit();
    await closeStarted(held);
    held.physical.resolve();
    await registry.closeAllDialogueHosts();
    await vi.waitFor(() => expect(quitControl.close).toHaveBeenCalledOnce(), { timeout: 10_000 });
    expect(lifecycle.mainOutcome).toBeUndefined();
    expect(closeDb).not.toHaveBeenCalled();
    // afterEach must resolve global I/O and join the genuine main callback; a
    // registry-only join cannot satisfy its assertions or clear the watchdog.
  });

  it('event-order evidence rejects both an omitted stage and an unexpected duplicate', async () => {
    expect(() => expectOrder(['first'], 'first', 'last')).toThrow('unique event last');
    expect(() => expectOrder(['first', 'last', 'last'], 'first', 'last')).toThrow(
      'unique event last',
    );
    quit();
    await finalized();
  });
});
