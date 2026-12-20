import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type * as C from '@closure/shared-contracts';
import { getProjectsRoot } from '../ipc/pathGuard';
import {
  createAndRecordProjectSnapshot,
  executeProjectConflictResolution,
} from './cloudSyncConflictFinalizer';
import * as Global from './cloudSyncGlobalService';
import * as Merge from './cloudSyncMergeResolver';
import * as Policy from './cloudSyncPolicyGuard';
import * as Pull from './cloudSyncPullApplier';
import * as Snap from './cloudSyncSnapshotService';
import { CloudSyncVaultStore, type StoredCloudSyncConfig } from './cloudSyncVaultStore';
import * as Tree from './portableSyncTree';
import { createS3Backend } from './s3Backend';
import * as T from './types';

const MAX_CAS_RETRIES = 3;
const isCasConflict = (e: unknown) => e instanceof T.CloudSyncError && e.code === 'cas-conflict';
const projectMapKey = (p: string) =>
  process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);

export interface CloudSyncEngineOptions {
  readonly vaultStore?: CloudSyncVaultStore;
  readonly createBackend?: (
    cfg: T.S3BackendConfig,
    creds: T.S3Credentials,
  ) => T.CloudStorageBackend;
  readonly pullDeps?: Pull.PullApplierDeps;
  readonly globalDeps?: Global.CloudSyncGlobalServiceDeps;
  readonly projectsRoot?: () => string;
  readonly allocateLocalProjectId?: (projectPath: string, title: string) => string;
  readonly checkLocalOnly?: (projectPath: string) => boolean;
  readonly chunkSizeBytes?: number;
  readonly now?: () => Date;
}

type SyncOut = {
  status: C.ProjectCloudSyncStatusDto;
  conflicts?: C.CloudSyncConflictItemDto[];
  changed: boolean;
};

export class CloudSyncEngine {
  readonly vaultStore: CloudSyncVaultStore;
  private readonly opts: CloudSyncEngineOptions;
  private readonly listeners = new Set<(event: C.CloudSyncPushEvent) => void>();
  private readonly activeState = new Map<string, C.CloudSyncPushEvent['state']>();
  private readonly pullApplyingProjects = new Map<string, number>();

  constructor(options: CloudSyncEngineOptions = {}) {
    this.opts = options;
    this.vaultStore = options.vaultStore ?? new CloudSyncVaultStore();
  }

  private now = (): Date => (this.opts.now ? this.opts.now() : new Date());
  private nowIso = (): string => this.now().toISOString();
  private makeBackend = (cfg: T.S3BackendConfig, creds: T.S3Credentials) =>
    this.opts.createBackend
      ? this.opts.createBackend(cfg, creds)
      : createS3Backend({ config: cfg, credentials: creds });

  subscribeEvents(listener: (event: C.CloudSyncPushEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  isProjectPullApplying(projectPath: string): boolean {
    return (this.pullApplyingProjects.get(projectMapKey(projectPath)) ?? 0) > 0;
  }

  private async withPullApplyingGuard<R>(projectPath: string, fn: () => Promise<R>): Promise<R> {
    const key = projectMapKey(projectPath);
    this.pullApplyingProjects.set(key, (this.pullApplyingProjects.get(key) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const next = (this.pullApplyingProjects.get(key) ?? 1) - 1;
      if (next <= 0) this.pullApplyingProjects.delete(key);
      else this.pullApplyingProjects.set(key, next);
    }
  }

  private emit(ev: C.CloudSyncPushEvent): void {
    if (ev.scope === 'project' && ev.projectPath) {
      this.activeState.set(projectMapKey(ev.projectPath), ev.state);
    }
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch {
        /* isolate */
      }
    }
  }

  private emitProj(
    root: string,
    syncId: string,
    state: C.CloudSyncPushEvent['state'],
    extra?: Partial<C.CloudSyncPushEvent>,
  ) {
    this.emit({
      scope: 'project',
      projectPath: root,
      syncId,
      state,
      updatedAt: this.nowIso(),
      ...extra,
    });
  }

  private resolveBackend(): { backend: T.CloudStorageBackend; config: StoredCloudSyncConfig } {
    const config = this.vaultStore.readConfig();
    if (!config.s3.endpoint || !config.s3.bucket)
      throw new T.CloudSyncError('not-configured', 'Endpoint/bucket missing.');
    const creds = this.vaultStore.readCredentials();
    if (!creds) throw new T.CloudSyncError('not-configured', 'Credentials missing.');
    return { backend: this.makeBackend(config.s3, creds), config };
  }

  private prep(projectPath: string, signal?: AbortSignal, requireEnabled = false) {
    Policy.assertNotShowcaseSync(projectPath);
    const root = path.resolve(projectPath);
    const { backend, config } = this.resolveBackend();
    if (requireEnabled && !config.enabled) {
      throw new T.CloudSyncError('not-configured', 'Cloud sync is disabled.');
    }
    const state = Policy.ensureLocalProjectSyncState(root, config);
    const { deviceId, deviceName } = config;
    const ctx: Snap.SyncTransferContext = {
      backend,
      projectPath: root,
      deviceId,
      deviceName,
      chunkSizeBytes: this.opts.chunkSizeBytes,
      now: this.now(),
      signal,
    };
    return { root, backend, config, state, ctx };
  }

  private checkPolicy(root: string, cfg: StoredCloudSyncConfig, state: T.LocalSyncState) {
    return Policy.assertProjectCloudSyncAllowed({
      projectPath: root,
      endpoint: cfg.s3.endpoint,
      publicCloudOverrideGranted: state.publicCloudOverrideGranted,
      checkLocalOnly: this.opts.checkLocalOnly,
    });
  }

  getSettings = () => this.vaultStore.getPublicSettingsDto();
  saveConfig = (cmd: Extract<C.CloudSyncSettingsCommand, { action: 'save-config' }>) =>
    this.vaultStore.saveSettingsCommand(cmd);
  disconnectBackend = (
    cmd: Extract<C.CloudSyncSettingsCommand, { action: 'disconnect-backend' }>,
  ) => this.vaultStore.disconnectCommand(cmd);
  listProjectConflicts = (p: string) =>
    (Merge.readStoredConflicts(p)?.conflicts ?? []).map(Merge.toPublicConflictItemDto);
  listRemoteProjects = (signal?: AbortSignal) =>
    Snap.listRemoteProjectHeads(this.resolveBackend().backend, signal);

  testConnection = (
    cmd: Extract<C.CloudSyncSettingsCommand, { action: 'test-connection' }>,
    signal?: AbortSignal,
  ) => this.vaultStore.testConnection(cmd, this.makeBackend, signal);

  syncGlobalNow(direction: C.CloudSyncDirection = 'auto', signal?: AbortSignal) {
    const { backend, config } = this.resolveBackend();
    return Global.runGlobalSyncWithStore(
      this.vaultStore,
      backend,
      config,
      direction,
      this.opts.globalDeps,
      (ev) => this.emit(ev),
      this.nowIso,
      signal,
    );
  }

  cloneRemoteProject(
    cmd: Extract<C.CloudSyncSettingsCommand, { action: 'clone-remote-project' }>,
    signal?: AbortSignal,
  ) {
    const { backend, config } = this.resolveBackend();
    const { allocateLocalProjectId, pullDeps } = this.opts;
    return Global.cloneRemoteProjectFromBackend({
      backend,
      endpoint: config.s3.endpoint,
      autoSync: config.autoSync,
      projectsRoot: (this.opts.projectsRoot ?? getProjectsRoot)(),
      ...cmd,
      allocateLocalProjectId,
      backfillVisuals: pullDeps?.backfillVisuals,
      nowIso: this.nowIso(),
      signal,
    });
  }

  async getProjectStatus(projectPath: string): Promise<C.ProjectCloudSyncStatusDto> {
    const root = path.resolve(projectPath);
    const cfg = this.vaultStore.readConfig();
    const { endpoint, bucket } = cfg.s3;
    const isConfigured = Boolean(
      endpoint && bucket && this.vaultStore.getCredentialsSummary().hasStoredSecret,
    );
    return Policy.buildProjectCloudSyncStatusDto({
      projectPath: root,
      endpoint,
      globalEnabled: cfg.enabled,
      globalAutoSync: cfg.autoSync,
      isConfigured,
      state: Tree.readLocalSyncState(root),
      conflictCount: Merge.readStoredConflicts(root)?.conflicts.length ?? 0,
      activeState: this.activeState.get(projectMapKey(root)),
      checkLocalOnly: this.opts.checkLocalOnly,
    });
  }

  async setProjectPolicy(cmd: Extract<C.ProjectCloudSyncCommand, { action: 'set-policy' }>) {
    const root = path.resolve(cmd.projectPath);
    Tree.writeLocalSyncState(
      root,
      Policy.applyProjectPolicyCommand(
        Policy.ensureLocalProjectSyncState(root, this.vaultStore.readConfig()),
        cmd,
      ),
    );
    return this.getProjectStatus(root);
  }

  async listProjectSnapshots(projectPath: string, signal?: AbortSignal) {
    const s = Tree.readLocalSyncState(projectPath);
    return s?.syncId
      ? Snap.listRemoteSnapshots(this.resolveBackend().backend, s.syncId, signal)
      : [];
  }

  private runPull(p: {
    projectPath: string;
    localProjectId?: string;
    actionId: string;
    syncId: string;
    writes: ReadonlyMap<string, Uint8Array>;
    filesToDelete: readonly string[];
    nextSyncState: T.LocalSyncState;
  }) {
    return this.withPullApplyingGuard(p.projectPath, () =>
      Pull.applyCloudSyncPull({
        ...p,
        ...Pull.splitPullPayloads(p.writes),
        onEvent: (e) => this.emit(e),
        deps: this.opts.pullDeps,
      }),
    );
  }

  async syncProject(
    projectPath: string,
    options: {
      mode?: C.CloudSyncDirection;
      actionId?: string;
      triggerDailySnapshot?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<SyncOut> {
    const { root, config, state, ctx: baseCtx } = this.prep(projectPath, options.signal, true);
    let currentState = state;
    const policy = this.checkPolicy(root, config, currentState);
    const mode = options.mode ?? 'auto';
    const existing = Merge.readStoredConflicts(root);
    if (existing?.conflicts.length && mode !== 'pull') {
      return {
        status: await this.getProjectStatus(root),
        conflicts: existing.conflicts.map(Merge.toPublicConflictItemDto),
        changed: false,
      };
    }
    const actionId = options.actionId ?? `sync-${randomBytes(4).toString('hex')}`;
    this.emitProj(root, currentState.syncId, 'syncing', { phase: 'scan' });
    const finish = async (changed: boolean): Promise<SyncOut> => {
      this.emitProj(root, currentState.syncId, 'idle');
      return { status: await this.getProjectStatus(root), changed };
    };
    const dailyOpts = {
      trigger: Boolean(options.triggerDailySnapshot),
      enabled: config.dailyAutoSnapshot,
      retentionCount: config.snapshotRetentionCount,
    };

    try {
      for (let i = 0; i < MAX_CAS_RETRIES; i += 1) {
        const { meta, virtualEntries, scan } = await Policy.scanProjectForCloudSync(
          root,
          currentState,
          config,
          this.nowIso(),
          {
            localModelOnly: policy.localModelOnly,
            exportVisualManifest: Pull.exportVisualManifestFromRegistry,
          },
        );
        if (scan.caseCollisions.length > 0) {
          throw new T.CloudSyncError(
            'path-unsafe',
            `Case collision: ${scan.caseCollisions[0]!.variants.join(', ')}`,
          );
        }
        const ctx: Snap.SyncTransferContext = { ...baseCtx, virtualEntries };
        const remote = await Snap.readRemoteHeadAndTree(
          ctx.backend,
          currentState.syncId,
          ctx.signal,
        );
        if (!remote || remote.head.headId === currentState.lastSyncedHeadId) {
          try {
            const { pushed, state: pushedState } = await Snap.pushFastForwardWithDailySnapshot(
              ctx,
              currentState,
              scan.manifest,
              remote,
              mode,
              dailyOpts,
            );
            currentState = pushedState;
            return finish(pushed);
          } catch (err) {
            if (isCasConflict(err)) continue;
            throw err;
          }
        }
        const dl = (e?: T.SyncTreeEntry) =>
          e ? Snap.downloadEntryFromBackend(ctx.backend, e, ctx.signal) : Promise.resolve(null);
        const merge = await Merge.resolveThreeWayTreeMerge({
          baseTree: currentState.baseTree,
          localTree: scan.manifest,
          remoteTree: remote.tree,
          remoteHeadId: remote.head.headId,
          loadBaseBytes: (r) => dl(currentState.baseTree?.entries[r]),
          loadLocalBytes: async (r) => Snap.readLocalPortableBytes(root, r, virtualEntries),
          loadRemoteBytes: (r) => dl(remote.tree.entries[r]),
        });
        if (merge.conflicts.length > 0) {
          Merge.writeStoredConflicts(root, merge.conflicts, remote.head.headId);
          const dtos = merge.conflicts.map(Merge.toPublicConflictItemDto);
          Policy.recordHardConflictsState(root, currentState, dtos);
          this.emitProj(root, currentState.syncId, 'conflict', { conflictCount: dtos.length });
          return { status: await this.getProjectStatus(root), conflicts: dtos, changed: false };
        }
        const hasPull = merge.filesToWriteLocal.size + merge.filesToDeleteLocal.length > 0;
        const hasPush =
          mode !== 'pull' &&
          merge.mergedTreeEntriesToUpload.size + merge.filesToDeleteRemote.length > 0;
        const synced = Policy.buildSyncedLocalState(
          currentState,
          remote.head.headId,
          this.nowIso(),
          remote.tree,
          remote.etag,
        );
        if (hasPull) {
          await this.runPull({
            projectPath: root,
            localProjectId: meta.localProjectId ?? undefined,
            actionId,
            syncId: currentState.syncId,
            writes: merge.filesToWriteLocal,
            filesToDelete: merge.filesToDeleteLocal,
            nextSyncState: synced,
          });
        } else Tree.writeLocalSyncState(root, synced);
        if (existing?.conflicts.length) Merge.writeStoredConflicts(root, []);
        currentState = synced;
        if (hasPush) {
          try {
            currentState = await Snap.uploadAndPushMergedTree(
              ctx,
              currentState,
              scan.manifest,
              remote,
              merge.mergedTreeEntriesToUpload,
              merge.filesToDeleteRemote,
            );
          } catch (err) {
            if (isCasConflict(err)) continue;
            throw err;
          }
        }
        return finish(hasPull || hasPush);
      }
      throw new T.CloudSyncError('cas-conflict', 'Remote head changed after max retries.');
    } catch (err) {
      this.emitProj(
        root,
        currentState.syncId,
        'error',
        Policy.recordProjectSyncError(root, currentState, err),
      );
      throw err;
    }
  }

  async createProjectSnapshot(
    projectPath: string,
    opts: { label?: string; trigger?: 'manual' | 'daily-auto'; signal?: AbortSignal } = {},
  ) {
    const { root, config, state, ctx } = this.prep(projectPath, opts.signal, true);
    const policy = this.checkPolicy(root, config, state);
    return createAndRecordProjectSnapshot({
      root,
      config,
      state,
      ctx,
      localModelOnly: policy.localModelOnly,
      label: opts.label,
      trigger: opts.trigger,
      now: this.now(),
      getProjectStatus: (r) => this.getProjectStatus(r),
    });
  }

  async restoreProjectSnapshot(
    cmd: Extract<C.ProjectCloudSyncCommand, { action: 'restore-snapshot' }>,
    signal?: AbortSignal,
  ) {
    const { root, config, state, ctx } = this.prep(cmd.projectPath, signal, true);
    const { meta, scan } = await Policy.scanProjectForCloudSync(root, state, config, this.nowIso());
    const { pullResult } = await this.withPullApplyingGuard(root, () =>
      Snap.restoreRemoteSnapshot(
        ctx,
        state.syncId,
        cmd.snapshotId,
        cmd.actionId,
        scan.manifest.entries,
        () => Policy.buildPostConflictLocalState(state, []),
        {
          localProjectId: meta.localProjectId ?? undefined,
          onEvent: (e) => this.emit(e),
          pullDeps: this.opts.pullDeps,
        },
      ),
    );
    Merge.writeStoredConflicts(root, []);
    this.emitProj(root, state.syncId, 'idle', { conflictCount: 0 });
    return {
      snapshotId: cmd.snapshotId,
      status: await this.getProjectStatus(root),
      prePullCommitId: pullResult.prePullCommitId,
    };
  }

  deleteProjectSnapshot = async (projectPath: string, snapshotId: string, signal?: AbortSignal) => {
    const { backend, state } = this.prep(projectPath, signal, true);
    return Snap.deleteRemoteSnapshot(backend, state.syncId, snapshotId, signal);
  };

  pruneProjectSnapshots = async (projectPath: string, keepCount?: number, signal?: AbortSignal) => {
    const { backend, config, state } = this.prep(projectPath, signal, true);
    return Snap.pruneRemoteSnapshots(
      backend,
      state.syncId,
      keepCount ?? config.snapshotRetentionCount,
      signal,
    );
  };

  async resolveProjectConflict(
    req: C.ProjectCloudSyncResolveConflictRequest,
    signal?: AbortSignal,
  ): Promise<C.ProjectCloudSyncResolveConflictResult> {
    const { root, backend, config, state } = this.prep(req.projectPath, signal);
    return executeProjectConflictResolution({
      req,
      root,
      backend,
      config,
      state,
      checkLocalOnly: this.opts.checkLocalOnly,
      nowIso: this.nowIso(),
      signal,
      runPull: (p) => this.runPull(p),
      onResolvedEvent: (remainingCount) =>
        this.emitProj(root, state.syncId, remainingCount ? 'conflict' : 'idle', {
          conflictCount: remainingCount,
        }),
      getProjectStatus: (r) => this.getProjectStatus(r),
    });
  }
}
