import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type * as C from '@closure/shared-contracts';
import { getProjectsRoot } from '@closure/shell-core/core/pathGuard';
import {
  type CloudSyncAdapterFactory,
  createCloudSyncAdapterFactory,
} from './cloudSyncAdapterFactory';
import {
  createAndRecordProjectSnapshot,
  executeProjectConflictResolution,
} from './cloudSyncConflictFinalizer';
import {
  buildProjectRemoteTarget,
  executeSyncCasLoop,
  restoreSnapshotViaAdapter,
} from './cloudSyncEngineHelpers';
import * as Global from './cloudSyncGlobalService';
import * as Merge from '@closure/creative-domains/cloudSync/cloudSyncMergeResolver';
import type { CloudSyncDnsResolver } from '@closure/creative-domains/cloudSync/cloudSyncNetworkGuard';
import * as Policy from '@closure/creative-domains/cloudSync/cloudSyncPolicyGuard';
import * as Pull from './cloudSyncPullApplier';
import type { CloudSyncRemoteAdapter } from './cloudSyncRemoteAdapter';
import { CloudSyncVaultStore, type StoredCloudSyncConfig } from '@closure/creative-domains/cloudSync/cloudSyncVaultStore';
import type { GitRemoteAdapterOptions } from './gitBackend';
import * as Tree from '@closure/creative-domains/cloudSync/portableSyncTree';
import * as T from '@closure/creative-domains/cloudSync/types';

const MAX_CAS_RETRIES = 3;
const projectMapKey = (p: string) =>
  process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);

export interface CloudSyncEngineOptions {
  readonly vaultStore?: CloudSyncVaultStore;
  readonly createBackend?: (
    cfg: T.S3BackendConfig,
    creds: T.S3Credentials,
  ) => T.CloudStorageBackend;
  readonly createGitAdapter?: (opts: GitRemoteAdapterOptions) => CloudSyncRemoteAdapter;
  readonly gitMirrorsRoot?: string;
  readonly gitHubApiBaseUrl?: string;
  readonly gitHubOAuthBaseUrl?: string;
  readonly gitDefaultOAuthClientId?: string;
  readonly gitChunkThresholdBytes?: number;
  readonly gitChunkSizeBytes?: number;
  readonly fetchFn?: typeof globalThis.fetch;
  readonly dnsLookup?: CloudSyncDnsResolver;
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
  private readonly factory: CloudSyncAdapterFactory;
  private readonly listeners = new Set<(event: C.CloudSyncPushEvent) => void>();
  private readonly activeState = new Map<string, C.CloudSyncPushEvent['state']>();
  private readonly pullApplyingProjects = new Map<string, number>();

  constructor(options: CloudSyncEngineOptions = {}) {
    this.opts = options;
    this.vaultStore = options.vaultStore ?? new CloudSyncVaultStore();
    this.factory = createCloudSyncAdapterFactory({
      vaultStore: this.vaultStore,
      createBackend: options.createBackend,
      createGitAdapter: options.createGitAdapter,
      gitMirrorsRoot: options.gitMirrorsRoot,
      gitHubApiBaseUrl: options.gitHubApiBaseUrl,
      gitHubOAuthBaseUrl: options.gitHubOAuthBaseUrl,
      gitDefaultOAuthClientId: options.gitDefaultOAuthClientId,
      gitChunkThresholdBytes: options.gitChunkThresholdBytes,
      gitChunkSizeBytes: options.gitChunkSizeBytes ?? options.chunkSizeBytes,
      fetchFn: options.fetchFn,
      dnsLookup: options.dnsLookup,
      now: options.now,
    });
  }

  private now = (): Date => (this.opts.now ? this.opts.now() : new Date());
  private nowIso = (): string => this.now().toISOString();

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

  private prep(projectPath: string, signal?: AbortSignal, requireEnabled = false) {
    Policy.assertNotShowcaseSync(projectPath);
    const root = path.resolve(projectPath);
    const config = this.vaultStore.readConfig();
    if (requireEnabled && !config.enabled) {
      throw new T.CloudSyncError('not-configured', 'Cloud sync is disabled.');
    }
    const state = Policy.ensureLocalProjectSyncState(root, config);
    const target = buildProjectRemoteTarget(state, signal);
    const { adapter } = this.factory.resolveAdapter(target);
    return { root, adapter, config, state, target };
  }

  private checkPolicy(root: string, cfg: StoredCloudSyncConfig, state: T.LocalSyncState) {
    return Policy.assertProjectCloudSyncAllowed({
      projectPath: root,
      endpoint: Policy.resolveEffectiveProjectEndpoint(cfg, state),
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
    this.factory.resolveAdapter().adapter.listRemoteProjects(signal);
  testConnection = (
    cmd: Extract<C.CloudSyncSettingsCommand, { action: 'test-connection' }>,
    signal?: AbortSignal,
  ) => this.factory.testConnection(cmd, signal);
  startGitOAuth = (
    cmd: Extract<C.CloudSyncSettingsCommand, { action: 'git-oauth-start' }>,
    signal?: AbortSignal,
  ) => this.factory.startGitOAuth(cmd, signal);
  pollGitOAuth = (
    cmd: Extract<C.CloudSyncSettingsCommand, { action: 'git-oauth-poll' }>,
    signal?: AbortSignal,
  ) => this.factory.pollGitOAuth(cmd, signal);
  cancelGitOAuth = (cmd: Extract<C.CloudSyncSettingsCommand, { action: 'git-oauth-cancel' }>) =>
    this.factory.cancelGitOAuth(cmd);
  verifyGitRepo = (
    cmd: Extract<C.CloudSyncSettingsCommand, { action: 'git-verify-repo' }>,
    signal?: AbortSignal,
  ) => this.factory.verifyGitRepo(cmd, signal);
  createPrivateGitRepo = (
    cmd: Extract<C.CloudSyncSettingsCommand, { action: 'git-create-private-repo' }>,
    signal?: AbortSignal,
  ) => this.factory.createPrivateGitRepo(cmd, signal);
  dispose = (): void => {
    this.factory.dispose();
  };

  syncGlobalNow(direction: C.CloudSyncDirection = 'auto', signal?: AbortSignal) {
    const { adapter, config } = this.factory.resolveAdapter();
    return Global.runGlobalSyncWithStore(
      this.vaultStore,
      adapter,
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
    const { adapter, config } = this.factory.resolveAdapter();
    const { allocateLocalProjectId, pullDeps } = this.opts;
    return Global.cloneRemoteProjectFromBackend({
      backend: adapter,
      endpoint: adapter.endpoint,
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
    const state = Tree.readLocalSyncState(root);
    return Policy.buildProjectCloudSyncStatusDto({
      projectPath: root,
      endpoint: Policy.resolveEffectiveProjectEndpoint(cfg, state),
      activeBackend: cfg.backend,
      globalEnabled: cfg.enabled,
      globalAutoSync: cfg.autoSync,
      isConfigured: this.factory.isBackendConfigured(cfg, state),
      state,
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
    const root = path.resolve(projectPath);
    const state = Tree.readLocalSyncState(root);
    if (!state?.syncId) return [];
    const cfg = this.vaultStore.readConfig();
    const policy = Policy.evaluateProjectCloudSyncPolicy({
      projectPath: root,
      endpoint: Policy.resolveEffectiveProjectEndpoint(cfg, state),
      publicCloudOverrideGranted: state.publicCloudOverrideGranted,
      checkLocalOnly: this.opts.checkLocalOnly,
    });
    if (!policy.allowed) return [];
    const target = buildProjectRemoteTarget(state, signal);
    return this.factory.resolveAdapter(target).adapter.listSnapshots(state.syncId, target);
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
    const { root, adapter, config, state } = this.prep(projectPath, options.signal, true);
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

    try {
      const outcome = await executeSyncCasLoop({
        root,
        adapter,
        config,
        initialState: currentState,
        localModelOnly: policy.localModelOnly,
        mode,
        actionId,
        hadExistingConflicts: Boolean(existing?.conflicts.length),
        triggerDailySnapshot: Boolean(options.triggerDailySnapshot),
        chunkSizeBytes: this.opts.chunkSizeBytes,
        maxRetries: MAX_CAS_RETRIES,
        now: this.now,
        signal: options.signal,
        runPull: (p) => this.runPull(p),
        onStateUpdate: (next) => {
          currentState = next;
        },
      });
      if (outcome.kind === 'conflicts') {
        this.emitProj(root, currentState.syncId, 'conflict', {
          conflictCount: outcome.dtos.length,
        });
        return {
          status: await this.getProjectStatus(root),
          conflicts: outcome.dtos,
          changed: false,
        };
      }
      return finish(outcome.changed);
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
    const { root, adapter, config, state } = this.prep(projectPath, opts.signal, true);
    const policy = this.checkPolicy(root, config, state);
    return createAndRecordProjectSnapshot({
      root,
      config,
      state,
      adapter,
      localModelOnly: policy.localModelOnly,
      label: opts.label,
      trigger: opts.trigger,
      chunkSizeBytes: this.opts.chunkSizeBytes,
      now: this.now(),
      signal: opts.signal,
      getProjectStatus: (r) => this.getProjectStatus(r),
    });
  }

  async restoreProjectSnapshot(
    cmd: Extract<C.ProjectCloudSyncCommand, { action: 'restore-snapshot' }>,
    signal?: AbortSignal,
  ) {
    const { root, adapter, config, state, target } = this.prep(cmd.projectPath, signal, true);
    this.checkPolicy(root, config, state);
    const { prePullCommitId } = await restoreSnapshotViaAdapter({
      root,
      adapter,
      config,
      state,
      target,
      snapshotId: cmd.snapshotId,
      actionId: cmd.actionId,
      nowIso: this.nowIso(),
      runPull: (p) => this.runPull(p),
    });
    this.emitProj(root, state.syncId, 'idle', { conflictCount: 0 });
    return {
      snapshotId: cmd.snapshotId,
      status: await this.getProjectStatus(root),
      prePullCommitId,
    };
  }

  deleteProjectSnapshot = async (projectPath: string, snapshotId: string, signal?: AbortSignal) => {
    const { root, adapter, config, state, target } = this.prep(projectPath, signal, true);
    this.checkPolicy(root, config, state);
    return adapter.deleteSnapshot(state.syncId, snapshotId, target);
  };

  pruneProjectSnapshots = async (projectPath: string, keepCount?: number, signal?: AbortSignal) => {
    const { root, adapter, config, state, target } = this.prep(projectPath, signal, true);
    this.checkPolicy(root, config, state);
    return adapter.pruneSnapshots(state.syncId, keepCount ?? config.snapshotRetentionCount, target);
  };

  async resolveProjectConflict(
    req: C.ProjectCloudSyncResolveConflictRequest,
    signal?: AbortSignal,
  ): Promise<C.ProjectCloudSyncResolveConflictResult> {
    const { root, adapter, config, state } = this.prep(req.projectPath, signal);
    return executeProjectConflictResolution({
      req,
      root,
      backend: adapter,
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
