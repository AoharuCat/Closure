import { BrowserWindow } from 'electron';
import type {
  CloudSyncPushEvent,
  CloudSyncSettingsCommand,
  CloudSyncSettingsCommandResult,
  CloudSyncSettingsReadRequest,
  CloudSyncSettingsReadResult,
  ProjectCloudSyncCommand,
  ProjectCloudSyncCommandResult,
  ProjectCloudSyncReadRequest,
  ProjectCloudSyncReadResult,
  ProjectCloudSyncResolveConflictRequest,
  ProjectCloudSyncResolveConflictResult,
} from '@closure/shared-contracts';
import {
  cloudSyncSettingsCommandSchema,
  cloudSyncSettingsReadRequestSchema,
  projectCloudSyncCommandSchema,
  projectCloudSyncReadRequestSchema,
  projectCloudSyncResolveConflictSchema,
} from '@closure/shared-contracts';
import {
  CLOUD_SYNC_CHANNELS,
  CLOUD_SYNC_EVENT_CHANNEL,
} from '@closure/shared-contracts/contracts/channels';
import {
  CLOUD_SYNC_FORBIDDEN_DTO_KEYS,
  CloudSyncEngine,
  CloudSyncError,
  CloudSyncScheduler,
  DEFAULT_CLOUD_SYNC_SHUTDOWN_BUDGET_MS,
  assertNoGitSecretLeakInDto,
  redactGitSecrets,
} from '../cloudSync';
import { registerProjectWatchObserver } from '../fs/projectWatcher';
import {
  isProjectLockHeld,
  isProjectRestoreSealed,
} from '@closure/storage-engine/fs/projectWriteLock';
import { getLogger } from '@closure/shell-core/logger';
import { hasActiveInquiryRuns } from '../runtime/deepInquiry/inquiryGraphV20';
import { hasActiveDeepReadingSessions } from '../runtime/deepInquiry/readingEngine';
import {
  createDomainActionRegistrar,
  type DomainActionRegistrar,
  type DomainActionRegistrarDefaults,
} from '../security/domainAction';
import { subscribeProjectSaved } from '../sync';
import { isProjectLeaderRunActive } from './agentIpc/runLeaseRegistry';
import { registerProjectLifecycleTeardownHook } from './projectLifecycle';
import { subscribeToolEventsInternal, type ToolEvent } from '@closure/shell-core/core/toolNotify';

export type CloudSyncEngineIpcAdapter = Pick<
  CloudSyncEngine,
  | 'getSettings'
  | 'saveConfig'
  | 'disconnectBackend'
  | 'testConnection'
  | 'listRemoteProjects'
  | 'syncGlobalNow'
  | 'cloneRemoteProject'
  | 'getProjectStatus'
  | 'setProjectPolicy'
  | 'listProjectConflicts'
  | 'listProjectSnapshots'
  | 'syncProject'
  | 'createProjectSnapshot'
  | 'restoreProjectSnapshot'
  | 'deleteProjectSnapshot'
  | 'pruneProjectSnapshots'
  | 'resolveProjectConflict'
  | 'subscribeEvents'
> &
  Partial<
    Pick<
      CloudSyncEngine,
      | 'isProjectPullApplying'
      | 'startGitOAuth'
      | 'pollGitOAuth'
      | 'cancelGitOAuth'
      | 'verifyGitRepo'
      | 'createPrivateGitRepo'
      | 'dispose'
    >
  >;

export type CloudSyncSchedulerAdapter = Pick<
  CloudSyncScheduler,
  | 'notifyProjectOpened'
  | 'notifyProjectChanged'
  | 'notifyProjectClosed'
  | 'hasPendingWork'
  | 'flushWithBudget'
  | 'dispose'
>;

export interface BroadcastWindowLike {
  isDestroyed?: () => boolean;
  webContents?: {
    isDestroyed?: () => boolean;
    send: (channel: string, payload: unknown) => void;
  };
}

export interface RegisterCloudSyncIpcOptions {
  readonly registrarDefaults?: DomainActionRegistrarDefaults;
}

export interface CloudSyncMainWiringOptions extends RegisterCloudSyncIpcOptions {
  readonly engine?: CloudSyncEngineIpcAdapter;
  readonly scheduler?: CloudSyncSchedulerAdapter;
  readonly isProjectBusy?: (projectPath: string) => boolean;
  readonly getWindows?: () => readonly BroadcastWindowLike[];
  readonly onSchedulerError?: (projectPath: string, error: unknown) => void;
}

export interface CloudSyncMainWiringHandle {
  readonly engine: CloudSyncEngineIpcAdapter;
  readonly scheduler: CloudSyncSchedulerAdapter;
  readonly registrar: DomainActionRegistrar;
  readonly hasPendingWork: () => boolean;
  readonly flushWithBudget: (budgetMs?: number) => Promise<void>;
  readonly dispose: () => void;
}

const PROJECT_FILE_MUTATION_TOOL_EVENTS = new Set<ToolEvent['type']>([
  'file:changed',
  'chapter:changed',
  'outline:changed',
  'image:created',
  'memory:changed',
  'hindsight:changed',
]);

function isProjectChangeToolEvent(
  event: ToolEvent,
): event is Extract<ToolEvent, { projectPath: string }> {
  return (
    'projectPath' in event &&
    typeof event.projectPath === 'string' &&
    event.projectPath.trim().length > 0 &&
    PROJECT_FILE_MUTATION_TOOL_EVENTS.has(event.type)
  );
}

function requireGitAction<T>(fn: T | undefined, action: string): T {
  if (!fn) throw new CloudSyncError('not-configured', `Git action unavailable: ${action}`);
  return fn;
}

async function runSafe<T>(fn: () => T | Promise<T>) {
  let result: T | { ok: false; errorCode: CloudSyncError['code']; errorMessage: string };
  try {
    result = await fn();
  } catch (err) {
    result =
      err instanceof CloudSyncError
        ? { ok: false, errorCode: err.code, errorMessage: redactGitSecrets(err.message) }
        : {
            ok: false,
            errorCode: 'unknown',
            errorMessage: redactGitSecrets(err instanceof Error ? err.message : String(err)),
          };
  }
  assertNoGitSecretLeakInDto(result, { forbiddenKeys: CLOUD_SYNC_FORBIDDEN_DTO_KEYS });
  return result;
}

function defaultGetWindows(): readonly BroadcastWindowLike[] {
  return typeof BrowserWindow?.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : [];
}

/** Broadcasts a cloud sync push event to every live renderer window. */
export function broadcastCloudSyncEvent(
  event: CloudSyncPushEvent,
  getWindows: () => readonly BroadcastWindowLike[] = defaultGetWindows,
): void {
  let windows: readonly BroadcastWindowLike[];
  try {
    windows = getWindows();
  } catch {
    return;
  }
  const payload =
    event.errorMessage !== undefined
      ? { ...event, errorMessage: redactGitSecrets(event.errorMessage) }
      : event;
  for (const win of windows) {
    if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.()) {
      continue;
    }
    try {
      win.webContents.send(CLOUD_SYNC_EVENT_CHANNEL, payload);
    } catch {
      // Ignore concurrent window teardown races during broadcast.
    }
  }
}

/** Read-only check combining project locks, restore seal, leader runs, inquiry, and reading sessions. */
export function isCloudSyncProjectBusy(projectPath: string): boolean {
  const safeCheck = (fn: () => boolean): boolean => {
    try {
      return fn();
    } catch {
      return false;
    }
  };
  return (
    safeCheck(() => isProjectLockHeld(projectPath)) ||
    safeCheck(() => isProjectRestoreSealed(projectPath)) ||
    safeCheck(() => isProjectLeaderRunActive(projectPath)) ||
    safeCheck(() => hasActiveInquiryRuns(projectPath)) ||
    safeCheck(() => hasActiveDeepReadingSessions(projectPath))
  );
}

/** Registers all guarded cloud-sync invoke channels with strict secret redaction and lockless network handlers. */
export function registerCloudSyncIpc(
  engine: CloudSyncEngineIpcAdapter,
  options: RegisterCloudSyncIpcOptions = {},
): DomainActionRegistrar {
  const registrar = createDomainActionRegistrar({
    frame: 'main',
    redactDto: { forbiddenKeys: CLOUD_SYNC_FORBIDDEN_DTO_KEYS },
    ...options.registrarDefaults,
  });

  registrar.action<[CloudSyncSettingsReadRequest], CloudSyncSettingsReadResult>({
    channel: CLOUD_SYNC_CHANNELS.settingsRead,
    schema: cloudSyncSettingsReadRequestSchema,
    auth: 'frame-only',
    sandboxWrite: 'allow',
    sandboxPolicy: 'allow-global-in-sandbox',
    pathScope: 'none',
    projectLock: false,
    handler: (_ctx, req) =>
      runSafe(async () =>
        req.action === 'get-status'
          ? { ok: true, action: 'get-status', settings: engine.getSettings() }
          : {
              ok: true,
              action: 'list-remote-projects',
              projects: await engine.listRemoteProjects(),
            },
      ),
  });

  registrar.action<[CloudSyncSettingsCommand], CloudSyncSettingsCommandResult>({
    channel: CLOUD_SYNC_CHANNELS.settingsCommand,
    schema: cloudSyncSettingsCommandSchema,
    auth: 'frame-only',
    sandboxWrite: 'allow',
    sandboxPolicy: 'allow-global-in-sandbox',
    pathScope: 'none',
    projectLock: false,
    handler: (_ctx, cmd) =>
      runSafe(async () => {
        switch (cmd.action) {
          case 'save-config':
            return { ok: true, action: cmd.action, settings: engine.saveConfig(cmd) };
          case 'test-connection':
            return { ok: true, action: cmd.action, test: await engine.testConnection(cmd) };
          case 'sync-global-now':
            return {
              ok: true,
              action: cmd.action,
              sync: await engine.syncGlobalNow(cmd.direction),
            };
          case 'clone-remote-project':
            return { ok: true, action: cmd.action, clone: await engine.cloneRemoteProject(cmd) };
          case 'disconnect-backend':
            return { ok: true, action: cmd.action, settings: engine.disconnectBackend(cmd) };
          case 'git-oauth-start':
            return {
              ok: true,
              action: cmd.action,
              oauth: await requireGitAction(engine.startGitOAuth, cmd.action)(cmd),
            };
          case 'git-oauth-poll':
            return {
              ok: true,
              action: cmd.action,
              oauth: await requireGitAction(engine.pollGitOAuth, cmd.action)(cmd),
            };
          case 'git-oauth-cancel':
            return {
              ok: true,
              action: cmd.action,
              oauth: requireGitAction(engine.cancelGitOAuth, cmd.action)(cmd),
            };
          case 'git-verify-repo':
            return {
              ok: true,
              action: cmd.action,
              repo: await requireGitAction(engine.verifyGitRepo, cmd.action)(cmd),
            };
          case 'git-create-private-repo':
            return {
              ok: true,
              action: cmd.action,
              repo: await requireGitAction(engine.createPrivateGitRepo, cmd.action)(cmd),
            };
        }
      }),
  });

  registrar.action<[ProjectCloudSyncReadRequest], ProjectCloudSyncReadResult>({
    channel: CLOUD_SYNC_CHANNELS.projectRead,
    schema: projectCloudSyncReadRequestSchema,
    auth: 'project-bound',
    sandboxWrite: 'allow',
    sandboxPolicy: 'allow',
    pathScope: 'read',
    projectLock: false,
    handler: (_ctx, req) =>
      runSafe(async () => {
        switch (req.query) {
          case 'status':
            return {
              ok: true,
              query: 'status',
              status: await engine.getProjectStatus(req.projectPath),
            };
          case 'snapshots':
            return {
              ok: true,
              query: 'snapshots',
              snapshots: await engine.listProjectSnapshots(req.projectPath),
            };
          case 'conflicts':
            return {
              ok: true,
              query: 'conflicts',
              conflicts: engine.listProjectConflicts(req.projectPath),
            };
        }
      }),
  });

  registrar.action<[ProjectCloudSyncCommand], ProjectCloudSyncCommandResult>({
    channel: CLOUD_SYNC_CHANNELS.projectCommand,
    schema: projectCloudSyncCommandSchema,
    auth: 'project-bound',
    sandboxWrite: 'write',
    sandboxPolicy: 'deny-showcase-write',
    pathScope: 'write',
    projectLock: false,
    handler: (_ctx, cmd) =>
      runSafe(async () => {
        switch (cmd.action) {
          case 'set-policy':
            return {
              ok: true,
              action: 'set-policy',
              status: await engine.setProjectPolicy(cmd),
            };
          case 'sync-now': {
            const out = await engine.syncProject(cmd.projectPath, { mode: cmd.mode });
            return {
              ok: true,
              action: 'sync-now',
              status: out.status,
              ...(out.conflicts ? { conflicts: out.conflicts } : {}),
            };
          }
          case 'create-snapshot': {
            const out = await engine.createProjectSnapshot(cmd.projectPath, { label: cmd.label });
            return {
              ok: true,
              action: 'create-snapshot',
              snapshot: out.snapshot,
              status: out.status,
            };
          }
          case 'restore-snapshot': {
            const out = await engine.restoreProjectSnapshot(cmd);
            return {
              ok: true,
              action: 'restore-snapshot',
              snapshotId: out.snapshotId,
              status: out.status,
              ...(out.prePullCommitId ? { prePullCommitId: out.prePullCommitId } : {}),
            };
          }
          case 'delete-snapshot':
            return {
              ok: true,
              action: 'delete-snapshot',
              ...(await engine.deleteProjectSnapshot(cmd.projectPath, cmd.snapshotId)),
            };
          case 'prune-snapshots':
            return {
              ok: true,
              action: 'prune-snapshots',
              ...(await engine.pruneProjectSnapshots(cmd.projectPath, cmd.keepCount)),
            };
        }
      }),
  });

  registrar.action<[ProjectCloudSyncResolveConflictRequest], ProjectCloudSyncResolveConflictResult>(
    {
      channel: CLOUD_SYNC_CHANNELS.projectResolveConflict,
      schema: projectCloudSyncResolveConflictSchema,
      auth: 'project-bound',
      sandboxWrite: 'write',
      sandboxPolicy: 'deny-showcase-write',
      pathScope: 'write',
      projectLock: false,
      handler: (_ctx, req) => runSafe(() => engine.resolveProjectConflict(req)),
    },
  );

  return registrar;
}

/** Instantiates and wires cloud sync engine, scheduler, IPC routes, push broadcast, and lifecycle hooks. */
export function registerCloudSyncMainWiring(
  options: CloudSyncMainWiringOptions = {},
): CloudSyncMainWiringHandle {
  const engine = options.engine ?? new CloudSyncEngine();
  const isProjectBusy = options.isProjectBusy ?? isCloudSyncProjectBusy;
  const onSchedulerError =
    options.onSchedulerError ??
    ((projectPath: string, error: unknown) => {
      try {
        getLogger().warn(
          {
            projectPath,
            err: redactGitSecrets(error instanceof Error ? error.message : String(error)),
          },
          'cloud sync scheduled run failed',
        );
      } catch {
        // Logger may be unavailable during early teardown.
      }
    });
  const scheduler =
    options.scheduler ??
    new CloudSyncScheduler({ engine, isProjectBusy, onError: onSchedulerError });
  const getWindows = options.getWindows ?? defaultGetWindows;

  const unsubscribers: Array<() => void> = [
    engine.subscribeEvents((event) => {
      broadcastCloudSyncEvent(event, getWindows);
    }),
    registerProjectWatchObserver((ev) => {
      if (engine.isProjectPullApplying?.(ev.projectPath)) return;
      if (ev.type === 'watch') scheduler.notifyProjectOpened(ev.projectPath);
      else scheduler.notifyProjectClosed(ev.projectPath);
    }),
    subscribeProjectSaved((projectPath) => {
      if (!engine.isProjectPullApplying?.(projectPath)) {
        scheduler.notifyProjectChanged(projectPath);
      }
    }),
    subscribeToolEventsInternal((event) => {
      if (isProjectChangeToolEvent(event) && !engine.isProjectPullApplying?.(event.projectPath)) {
        scheduler.notifyProjectChanged(event.projectPath);
      }
    }),
    registerProjectLifecycleTeardownHook((projectPath) => {
      scheduler.notifyProjectClosed(projectPath);
    }),
  ];

  const registrar = registerCloudSyncIpc(engine, {
    registrarDefaults: options.registrarDefaults,
  });

  let disposed = false;
  return {
    engine,
    scheduler,
    registrar,
    hasPendingWork: () => scheduler.hasPendingWork(),
    flushWithBudget: (budgetMs = DEFAULT_CLOUD_SYNC_SHUTDOWN_BUDGET_MS) =>
      scheduler.flushWithBudget(budgetMs),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      for (const unsub of unsubscribers.splice(0)) {
        try {
          unsub();
        } catch {
          // Best-effort unsubscribe during shutdown.
        }
      }
      scheduler.dispose();
      registrar.dispose();
      try {
        engine.dispose?.();
      } catch {
        // Best-effort engine teardown during shutdown.
      }
    },
  };
}
