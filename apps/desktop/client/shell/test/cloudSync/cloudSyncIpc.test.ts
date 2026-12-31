import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CloudSyncPushEvent,
  CloudSyncSettingsDto,
  ProjectCloudSyncStatusDto,
} from '@closure/shared-contracts';
import {
  CLOUD_SYNC_CHANNELS,
  CLOUD_SYNC_EVENT_CHANNEL,
} from '@closure/shared-contracts/contracts/channels';
import { getIpcChannelPolicy } from '@closure/shared-contracts/ipc/channelRegistry';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudSyncError } from '../../main/cloudSync';
import {
  type BroadcastWindowLike,
  type CloudSyncEngineIpcAdapter,
  type CloudSyncSchedulerAdapter,
  broadcastCloudSyncEvent,
  registerCloudSyncIpc,
  registerCloudSyncMainWiring,
} from '../../main/ipc/cloudSyncIpc';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerShowcaseSenderProjectResolver } from '@closure/shell-core/core/showcaseExecutionPolicy';
import type { DomainActionLockRunner } from '../../main/security/domainAction';

const { watcherHandlers, savedHandlers, toolEventHandlers, teardownHandlers } = vi.hoisted(() => ({
  watcherHandlers: new Set<(ev: { type: 'watch' | 'unwatch'; projectPath: string }) => void>(),
  savedHandlers: new Set<(projectPath: string) => void>(),
  toolEventHandlers: new Set<(ev: Record<string, unknown>) => void>(),
  teardownHandlers: new Set<(projectPath: string, mode: 'delete' | 'rename') => void>(),
}));

vi.mock('../../main/ipc/agentIpc/runLeaseRegistry', () => ({
  isProjectLeaderRunActive: vi.fn(() => false),
}));
vi.mock('../../main/fs/projectWatcher', () => ({
  registerProjectWatchObserver: vi.fn((cb) => {
    watcherHandlers.add(cb);
    return () => watcherHandlers.delete(cb);
  }),
}));
vi.mock('../../main/sync', () => ({
  subscribeProjectSaved: vi.fn((cb) => {
    savedHandlers.add(cb);
    return () => savedHandlers.delete(cb);
  }),
}));
vi.mock('@closure/shell-core/core/toolNotify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/shell-core/core/toolNotify')>();
  return {
    ...actual,
    subscribeToolEventsInternal: vi.fn((cb) => {
      toolEventHandlers.add(cb);
      return () => toolEventHandlers.delete(cb);
    }),
  };
});
vi.mock('../../main/ipc/projectLifecycle', () => ({
  registerProjectLifecycleTeardownHook: vi.fn((cb) => {
    teardownHandlers.add(cb);
    return () => teardownHandlers.delete(cb);
  }),
}));
vi.mock('../../main/runtime/deepInquiry/inquiryGraphV20', () => ({
  hasActiveInquiryRuns: vi.fn(() => false),
}));
vi.mock('../../main/runtime/deepInquiry/readingEngine', () => ({
  hasActiveDeepReadingSessions: vi.fn(() => false),
}));

const tempDirs: string[] = [];

function createTempProject(opts: { projectId?: string; isShowcase?: boolean } = {}): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'closure-cloud-sync-ipc-'));
  tempDirs.push(root);
  const dir = opts.isShowcase
    ? path.join(root, 'showcase-sandbox', 'magical-girl-rice-shower')
    : root;
  mkdirSync(dir, { recursive: true });
  allowPath(dir);
  const lines = [
    'meta:',
    `  id: "${opts.projectId ?? '12345'}"`,
    '  name: "Test"',
    '  type: novel',
    '  version: 1',
    ...(opts.isShowcase ? ['is_showcase_sandbox: true'] : []),
  ];
  writeFileSync(path.join(dir, 'project.yaml'), lines.join('\n'), 'utf8');
  return dir;
}

function makeEvent(): IpcMainInvokeEvent {
  const frame = { isDestroyed: () => false };
  return {
    sender: { id: 101, isDestroyed: () => false, mainFrame: frame },
    senderFrame: frame,
  } as unknown as IpcMainInvokeEvent;
}

function createMockIpc() {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  return {
    handlers,
    ipc: {
      handle: (ch: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => {
        handlers.set(ch, fn);
      },
      removeHandler: (ch: string) => {
        handlers.delete(ch);
      },
    },
    invoke: async <T>(ch: string, event: IpcMainInvokeEvent, ...args: unknown[]): Promise<T> => {
      const fn = handlers.get(ch);
      if (!fn) throw new Error(`missing handler: ${ch}`);
      return (await fn(event, ...args)) as T;
    },
  };
}

const makeSettings = (): CloudSyncSettingsDto => ({
  enabled: true,
  backend: 's3',
  deviceId: 'dev-1',
  deviceName: 'Test-PC',
  autoSync: true,
  dailyAutoSnapshot: true,
  snapshotRetentionCount: 30,
  s3: {
    endpoint: 'https://s3.example.com',
    region: 'auto',
    bucket: 'bucket-1',
    prefix: 'closure/',
    forcePathStyle: true,
    allowInsecureHttp: false,
    hasStoredSecret: true,
    accessKeyIdHint: 'AKIA…12',
    endpointClass: 'public-cloud',
  },
  globalScopes: {
    preferences: true,
    presetHub: true,
    taskModels: true,
    authorHindsight: false,
    tavernCompat: false,
  },
});

const makeStatus = (projectPath: string): ProjectCloudSyncStatusDto => ({
  projectPath,
  eligible: true,
  syncId: 'sync-1',
  state: 'idle',
  enabled: true,
  autoSync: true,
  includeHindsight: true,
  includeSwipes: false,
  localModelOnly: false,
  endpointClass: 'public-cloud',
  publicCloudBlocked: false,
  publicCloudOverrideGranted: false,
  pendingLocalChanges: 0,
  unresolvedConflictCount: 0,
});

function createMockEngine(projectPath: string) {
  const listeners = new Set<(event: CloudSyncPushEvent) => void>();
  const settings = makeSettings();
  const status = makeStatus(projectPath);
  const snap = {
    snapshotId: 'snap-1',
    syncId: 'sync-1',
    createdAt: '2026-12-20T00:00:00.000Z',
    trigger: 'manual' as const,
    deviceName: 'Test-PC',
    fileCount: 3,
    totalBytes: 512,
  };
  const now = '2026-12-20T00:00:00.000Z';
  const engine: CloudSyncEngineIpcAdapter = {
    getSettings: vi.fn(() => settings),
    saveConfig: vi.fn(() => settings),
    disconnectBackend: vi.fn(() => ({ ...settings, enabled: false })),
    testConnection: vi.fn(async () => ({
      ok: true,
      latencyMs: 42,
      endpointClass: 'public-cloud' as const,
    })),
    listRemoteProjects: vi.fn(async () => []),
    syncGlobalNow: vi.fn(async (d = 'auto') => ({
      ok: true,
      direction: d,
      updatedAt: now,
      pushedScopes: ['preferences'],
      pulledScopes: [],
    })),
    cloneRemoteProject: vi.fn(async (c) => ({
      ok: true,
      syncId: c.syncId,
      projectPath,
      projectId: '12345',
    })),
    getProjectStatus: vi.fn(async () => status),
    setProjectPolicy: vi.fn(async () => status),
    listProjectConflicts: vi.fn(() => []),
    listProjectSnapshots: vi.fn(async () => [snap]),
    syncProject: vi.fn(async () => ({ status, changed: true })),
    createProjectSnapshot: vi.fn(async () => ({ snapshot: snap, status })),
    restoreProjectSnapshot: vi.fn(async () => ({
      snapshotId: 'snap-1',
      status,
      prePullCommitId: 'abc123',
    })),
    deleteProjectSnapshot: vi.fn(async () => ({ removedCount: 1, snapshots: [] })),
    pruneProjectSnapshots: vi.fn(async () => ({ removedCount: 0, snapshots: [snap] })),
    resolveProjectConflict: vi.fn(async (r) => ({
      ok: true as const,
      conflictId: r.conflictId,
      status,
      remainingConflicts: [],
    })),
    subscribeEvents: vi.fn((fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }),
  };
  return {
    engine,
    emit: (ev: CloudSyncPushEvent) => {
      for (const listener of listeners) listener(ev);
    },
  };
}

const createMockScheduler = (): CloudSyncSchedulerAdapter => ({
  notifyProjectOpened: vi.fn(),
  notifyProjectChanged: vi.fn(),
  notifyProjectClosed: vi.fn(),
  hasPendingWork: vi.fn(() => false),
  flushWithBudget: vi.fn(async () => undefined),
  dispose: vi.fn(),
});

afterEach(() => {
  vi.restoreAllMocks();
  registerShowcaseSenderProjectResolver(null);
  watcherHandlers.clear();
  savedHandlers.clear();
  toolEventHandlers.clear();
  teardownHandlers.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    revokePath(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('cloudSyncIpc', () => {
  it('dispatches all 5 guarded invoke channels and maps CloudSyncError cleanly', async () => {
    const projectDir = createTempProject();
    const mockIpc = createMockIpc();
    const { engine } = createMockEngine(projectDir);
    const ev = makeEvent();
    registerShowcaseSenderProjectResolver(() => projectDir);

    const registrar = registerCloudSyncIpc(engine, { registrarDefaults: { ipc: mockIpc.ipc } });
    expect(registrar.channels()).toEqual(Object.values(CLOUD_SYNC_CHANNELS));
    for (const ch of registrar.channels()) expect(getIpcChannelPolicy(ch)).toBeDefined();

    const { settingsRead, settingsCommand, projectRead, projectCommand, projectResolveConflict } =
      CLOUD_SYNC_CHANNELS;
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      [settingsRead, { action: 'get-status' }, { action: 'get-status' }],
      [settingsRead, { action: 'list-remote-projects' }, { action: 'list-remote-projects' }],
      [settingsCommand, { action: 'test-connection' }, { action: 'test-connection' }],
      [
        settingsCommand,
        { action: 'sync-global-now', direction: 'push' },
        { action: 'sync-global-now' },
      ],
      [
        settingsCommand,
        { action: 'clone-remote-project', syncId: 'sync-1' },
        { action: 'clone-remote-project' },
      ],
      [
        settingsCommand,
        { action: 'disconnect-backend', clearStoredAuth: true },
        { action: 'disconnect-backend' },
      ],
      [projectRead, { projectPath: projectDir, query: 'status' }, { query: 'status' }],
      [projectRead, { projectPath: projectDir, query: 'snapshots' }, { query: 'snapshots' }],
      [projectRead, { projectPath: projectDir, query: 'conflicts' }, { query: 'conflicts' }],
      [
        projectCommand,
        { action: 'sync-now', projectPath: projectDir, mode: 'auto' },
        { action: 'sync-now' },
      ],
      [
        projectCommand,
        { action: 'create-snapshot', projectPath: projectDir, label: 'L' },
        { action: 'create-snapshot' },
      ],
      [
        projectCommand,
        {
          action: 'restore-snapshot',
          projectPath: projectDir,
          snapshotId: 'snap-1',
          actionId: 'a1',
        },
        { action: 'restore-snapshot', snapshotId: 'snap-1' },
      ],
      [
        projectCommand,
        { action: 'delete-snapshot', projectPath: projectDir, snapshotId: 'snap-1' },
        { action: 'delete-snapshot', removedCount: 1 },
      ],
      [
        projectCommand,
        { action: 'prune-snapshots', projectPath: projectDir, keepCount: 5 },
        { action: 'prune-snapshots', removedCount: 0 },
      ],
      [
        projectResolveConflict,
        { projectPath: projectDir, conflictId: 'cf-1', actionId: 'a2', resolution: 'keep-local' },
        { conflictId: 'cf-1' },
      ],
    ];
    for (const [ch, req, expected] of cases) {
      await expect(mockIpc.invoke(ch, ev, req)).resolves.toMatchObject({ ok: true, ...expected });
    }

    vi.mocked(engine.listRemoteProjects).mockRejectedValueOnce(
      new CloudSyncError('auth-failed', 'Invalid signature'),
    );
    await expect(
      mockIpc.invoke(CLOUD_SYNC_CHANNELS.settingsRead, ev, { action: 'list-remote-projects' }),
    ).resolves.toEqual({ ok: false, errorCode: 'auth-failed', errorMessage: 'Invalid signature' });
    registrar.dispose();
  });

  it('fails closed via redactDto when forbidden secret fields appear in DTOs', async () => {
    const projectDir = createTempProject();
    const mockIpc = createMockIpc();
    const { engine } = createMockEngine(projectDir);
    const ev = makeEvent();
    registerCloudSyncIpc(engine, { registrarDefaults: { ipc: mockIpc.ipc } });

    for (const key of ['secretAccessKey', 'sessionToken', 'accessKeyId'] as const) {
      vi.mocked(engine.getSettings).mockReturnValueOnce({
        ...makeSettings(),
        [key]: 'leaked',
      } as unknown as CloudSyncSettingsDto);
      await expect(
        mockIpc.invoke(CLOUD_SYNC_CHANNELS.settingsRead, ev, { action: 'get-status' }),
      ).rejects.toThrow();
    }
  });

  it('keeps projectLock disabled on network commands and blocks 00000 showcase writes', async () => {
    const projectDir = createTempProject();
    const showcaseDir = createTempProject({ projectId: '00000', isShowcase: true });
    const mockIpc = createMockIpc();
    const { engine } = createMockEngine(projectDir);
    const withLockSpy = vi.fn();
    const withLock: DomainActionLockRunner = async (dir, fn) => {
      withLockSpy(dir);
      return await fn();
    };
    const ev = makeEvent();
    registerCloudSyncIpc(engine, { registrarDefaults: { ipc: mockIpc.ipc, withLock } });

    registerShowcaseSenderProjectResolver(() => projectDir);
    await mockIpc.invoke(CLOUD_SYNC_CHANNELS.projectCommand, ev, {
      action: 'sync-now',
      projectPath: projectDir,
    });
    await mockIpc.invoke(CLOUD_SYNC_CHANNELS.projectResolveConflict, ev, {
      projectPath: projectDir,
      conflictId: 'cf-1',
      actionId: 'a3',
      resolution: 'take-remote',
    });
    expect(withLockSpy).not.toHaveBeenCalled();

    registerShowcaseSenderProjectResolver(() => showcaseDir);
    await expect(
      mockIpc.invoke(CLOUD_SYNC_CHANNELS.projectCommand, ev, {
        action: 'sync-now',
        projectPath: showcaseDir,
      }),
    ).rejects.toThrow();
    await expect(
      mockIpc.invoke(CLOUD_SYNC_CHANNELS.projectResolveConflict, ev, {
        projectPath: showcaseDir,
        conflictId: 'cf-1',
        actionId: 'a4',
        resolution: 'keep-local',
      }),
    ).rejects.toThrow();
    await expect(
      mockIpc.invoke(CLOUD_SYNC_CHANNELS.projectRead, ev, {
        projectPath: showcaseDir,
        query: 'status',
      }),
    ).resolves.toMatchObject({ ok: true, query: 'status' });
  });

  it('broadcasts push events only to live renderer windows', () => {
    const liveSend = vi.fn();
    const throwingSend = vi.fn(() => {
      throw new Error('destroyed mid-send');
    });
    const skippedSend = vi.fn();
    const windows: BroadcastWindowLike[] = [
      { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: liveSend } },
      { isDestroyed: () => true, webContents: { isDestroyed: () => false, send: skippedSend } },
      { isDestroyed: () => false, webContents: { isDestroyed: () => true, send: skippedSend } },
      { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: throwingSend } },
    ];
    const payload: CloudSyncPushEvent = {
      scope: 'project',
      projectPath: '/tmp/book',
      syncId: 'sync-1',
      state: 'syncing',
      phase: 'upload',
      updatedAt: '2026-12-20T00:00:00.000Z',
    };
    broadcastCloudSyncEvent(payload, () => windows);
    expect(liveSend).toHaveBeenCalledExactlyOnceWith(CLOUD_SYNC_EVENT_CHANNEL, payload);
    expect(skippedSend).not.toHaveBeenCalled();
    expect(throwingSend).toHaveBeenCalledTimes(1);
  });

  it('wires watcher, projectSaved, toolEvents, teardown, shutdown budget, and idempotent dispose', async () => {
    const projectDir = createTempProject();
    const mockIpc = createMockIpc();
    const { engine, emit } = createMockEngine(projectDir);
    const scheduler = createMockScheduler();
    const send = vi.fn();
    vi.mocked(scheduler.hasPendingWork).mockReturnValue(true);

    const wiring = registerCloudSyncMainWiring({
      engine,
      scheduler,
      registrarDefaults: { ipc: mockIpc.ipc },
      getWindows: () => [
        { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } },
      ],
    });

    for (const cb of watcherHandlers) cb({ type: 'watch', projectPath: projectDir });
    expect(scheduler.notifyProjectOpened).toHaveBeenCalledExactlyOnceWith(projectDir);

    for (const cb of savedHandlers) cb(projectDir);
    for (const cb of toolEventHandlers) {
      cb({ type: 'chapter:changed', projectPath: projectDir, chapterId: 'ch-1' });
      cb({
        type: 'backup:auto',
        projectPath: projectDir,
        status: 'committed',
        files: 1,
        tagged: false,
        reason: 'debounce',
      });
      cb({ type: 'cli:text-agent-fallback' });
    }
    expect(scheduler.notifyProjectChanged).toHaveBeenCalledTimes(2);

    for (const cb of watcherHandlers) cb({ type: 'unwatch', projectPath: projectDir });
    for (const cb of teardownHandlers) cb(projectDir, 'delete');
    expect(scheduler.notifyProjectClosed).toHaveBeenCalledTimes(2);

    const ev: CloudSyncPushEvent = {
      scope: 'global',
      state: 'idle',
      updatedAt: '2026-12-20T00:00:00.000Z',
    };
    emit(ev);
    expect(send).toHaveBeenCalledExactlyOnceWith(CLOUD_SYNC_EVENT_CHANNEL, ev);

    expect(wiring.hasPendingWork()).toBe(true);
    await wiring.flushWithBudget(8_000);
    expect(scheduler.flushWithBudget).toHaveBeenCalledExactlyOnceWith(8_000);

    wiring.dispose();
    wiring.dispose();
    expect(watcherHandlers.size + savedHandlers.size + toolEventHandlers.size).toBe(0);
    expect(teardownHandlers.size + mockIpc.handlers.size).toBe(0);
    expect(scheduler.dispose).toHaveBeenCalledTimes(1);
  });
});
