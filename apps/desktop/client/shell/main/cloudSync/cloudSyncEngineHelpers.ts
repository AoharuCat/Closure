import { createHash } from 'node:crypto';
import type * as C from '@closure/shared-contracts';
import * as Merge from '@closure/creative-domains/cloudSync/cloudSyncMergeResolver';
import * as Policy from '@closure/creative-domains/cloudSync/cloudSyncPolicyGuard';
import * as Pull from './cloudSyncPullApplier';
import type {
  CloudSyncRemoteAdapter,
  RemoteHeadBundle,
  RemoteProjectTarget,
} from './cloudSyncRemoteAdapter';
import * as Snap from './cloudSyncSnapshotService';
import type { StoredCloudSyncConfig } from '@closure/creative-domains/cloudSync/cloudSyncVaultStore';
import * as Tree from '@closure/creative-domains/cloudSync/portableSyncTree';
import * as T from '@closure/creative-domains/cloudSync/types';

const sha256Hex = (d: Uint8Array) => createHash('sha256').update(d).digest('hex');

export interface AdapterTransferBase {
  readonly root: string;
  readonly adapter: CloudSyncRemoteAdapter;
  readonly config: StoredCloudSyncConfig;
  readonly virtualEntries: Readonly<Record<string, Uint8Array>>;
  readonly chunkSizeBytes?: number;
  readonly now: Date;
  readonly target: RemoteProjectTarget;
  readonly signal?: AbortSignal;
}

export async function pushFastForwardViaAdapter(
  ctx: AdapterTransferBase,
  opts: {
    readonly state: T.LocalSyncState;
    readonly manifest: T.SyncTreeManifest;
    readonly remote: RemoteHeadBundle | null;
    readonly effectiveBaseTree?: T.SyncTreeManifest;
    readonly mode: C.CloudSyncDirection;
    readonly triggerDailySnapshot: boolean;
    readonly title?: string;
  },
): Promise<{ pushed: boolean; state: T.LocalSyncState }> {
  const { root, adapter, config, virtualEntries, chunkSizeBytes, now, target, signal } = ctx;
  const diff = opts.remote
    ? Tree.computeThreeWayTreeDiff(opts.effectiveBaseTree, opts.manifest, opts.remote.tree)
    : null;
  if (
    (diff && diff.upload.length + diff.deleteRemote.length + diff.conflicts.length === 0) ||
    opts.mode === 'pull'
  ) {
    return { pushed: false, state: opts.state };
  }
  const pushed = await adapter.pushProjectTreeCas({
    projectPath: root,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    state: opts.state,
    localTree: opts.manifest,
    parentHeadId: opts.remote?.head.headId,
    expectedEtag: opts.remote?.etag,
    ifNoneMatch: opts.remote ? undefined : '*',
    virtualEntries,
    chunkSizeBytes,
    now,
    target,
    signal,
  });
  let next = pushed.nextState;
  const today = Snap.utcDayString(now);
  if (opts.triggerDailySnapshot && config.dailyAutoSnapshot && next.lastSnapshotDayUtc !== today) {
    const { snapshot } = await adapter.createSnapshot({
      projectPath: root,
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      syncId: next.syncId,
      tree: opts.manifest,
      trigger: 'daily-auto',
      headId: next.lastSyncedHeadId,
      retentionCount: config.snapshotRetentionCount,
      virtualEntries,
      chunkSizeBytes,
      now,
      target: {
        ...target,
        ...(next.gitBranch ? { gitBranch: next.gitBranch } : {}),
        ...(opts.title ? { title: opts.title } : {}),
      },
      signal,
    });
    next = { ...next, lastSnapshotAt: snapshot.createdAt, lastSnapshotDayUtc: today };
    Tree.writeLocalSyncState(root, next);
  }
  return { pushed: true, state: next };
}

export async function pushMergedTreeViaAdapter(
  ctx: AdapterTransferBase,
  opts: {
    readonly state: T.LocalSyncState;
    readonly scanManifest: T.SyncTreeManifest;
    readonly remote: RemoteHeadBundle;
    readonly pulledEntries: ReadonlyMap<string, Uint8Array>;
    readonly mergedUploads: ReadonlyMap<string, Uint8Array>;
    readonly deleteRemote: readonly string[];
  },
): Promise<T.LocalSyncState> {
  const entries: Record<string, T.SyncTreeEntry> = { ...opts.remote.tree.entries };
  for (const del of opts.deleteRemote) delete entries[del];
  for (const [rel, bytes] of opts.mergedUploads.entries()) {
    entries[rel] = { path: rel, sha256: sha256Hex(bytes), size: bytes.byteLength };
  }
  const isS3 = ctx.adapter.kind === 's3';
  const overrideEntries = isS3
    ? opts.mergedUploads
    : new Map<string, Uint8Array>([...opts.pulledEntries, ...opts.mergedUploads]);
  const pushed = await ctx.adapter.pushProjectTreeCas({
    projectPath: ctx.root,
    deviceId: ctx.config.deviceId,
    deviceName: ctx.config.deviceName,
    state: opts.state,
    localTree: { ...opts.scanManifest, createdAt: ctx.now.toISOString(), entries },
    overrideEntries,
    parentHeadId: opts.remote.head.headId,
    expectedEtag: opts.remote.etag,
    alreadyUploaded: isS3,
    virtualEntries: ctx.virtualEntries,
    chunkSizeBytes: ctx.chunkSizeBytes,
    now: ctx.now,
    target: ctx.target,
    signal: ctx.signal,
  });
  return pushed.nextState;
}

export async function mergeAndApplyRemoteViaAdapter(
  ctx: AdapterTransferBase,
  opts: {
    readonly state: T.LocalSyncState;
    readonly effectiveBaseTree?: T.SyncTreeManifest;
    readonly scanManifest: T.SyncTreeManifest;
    readonly remote: RemoteHeadBundle;
    readonly mode: C.CloudSyncDirection;
    readonly localProjectId?: string;
    readonly actionId: string;
    readonly hadExistingConflicts: boolean;
    readonly runPull: (p: {
      projectPath: string;
      localProjectId?: string;
      actionId: string;
      syncId: string;
      writes: ReadonlyMap<string, Uint8Array>;
      filesToDelete: readonly string[];
      nextSyncState: T.LocalSyncState;
    }) => Promise<unknown>;
  },
): Promise<
  | { readonly kind: 'conflicts'; readonly dtos: C.CloudSyncConflictItemDto[] }
  | {
      readonly kind: 'merged';
      readonly state: T.LocalSyncState;
      readonly hasPull: boolean;
      readonly hasPush: boolean;
      readonly pulledEntries: ReadonlyMap<string, Uint8Array>;
      readonly mergedUploads: ReadonlyMap<string, Uint8Array>;
      readonly deleteRemote: readonly string[];
    }
> {
  const { root, adapter, virtualEntries, now, target } = ctx;
  const { state, effectiveBaseTree, scanManifest, remote, mode } = opts;
  const merge = await Merge.resolveThreeWayTreeMerge({
    baseTree: effectiveBaseTree,
    localTree: scanManifest,
    remoteTree: remote.tree,
    remoteHeadId: remote.head.headId,
    loadBaseBytes: async (r) => {
      const e = effectiveBaseTree?.entries[r];
      if (!e) return null;
      return adapter
        .downloadProjectEntry(state.syncId, e, { ...target, headId: state.lastSyncedHeadId })
        .catch(() => null);
    },
    loadLocalBytes: async (r) => Snap.readLocalPortableBytes(root, r, virtualEntries),
    loadRemoteBytes: async (r) => {
      const e = remote.tree.entries[r];
      return e
        ? adapter.downloadProjectEntry(state.syncId, e, { ...target, headId: remote.head.headId })
        : null;
    },
  });
  if (merge.conflicts.length > 0) {
    Merge.writeStoredConflicts(root, merge.conflicts, remote.head.headId);
    const dtos = merge.conflicts.map(Merge.toPublicConflictItemDto);
    Policy.recordHardConflictsState(root, state, dtos);
    return { kind: 'conflicts', dtos };
  }
  const hasPull = merge.filesToWriteLocal.size + merge.filesToDeleteLocal.length > 0;
  const hasPush =
    mode !== 'pull' && merge.mergedTreeEntriesToUpload.size + merge.filesToDeleteRemote.length > 0;
  const synced = Policy.buildSyncedLocalState(
    state,
    remote.head.headId,
    now.toISOString(),
    remote.tree,
    remote.etag,
    {
      backend: adapter.kind,
      repoHash: adapter.repoHash,
      gitBranch: remote.gitBranch ?? state.gitBranch,
    },
  );
  if (hasPull) {
    await opts.runPull({
      projectPath: root,
      localProjectId: opts.localProjectId,
      actionId: opts.actionId,
      syncId: state.syncId,
      writes: merge.filesToWriteLocal,
      filesToDelete: merge.filesToDeleteLocal,
      nextSyncState: synced,
    });
  } else {
    Tree.writeLocalSyncState(root, synced);
  }
  if (opts.hadExistingConflicts) Merge.writeStoredConflicts(root, []);
  return {
    kind: 'merged',
    state: synced,
    hasPull,
    hasPush,
    pulledEntries: merge.filesToWriteLocal,
    mergedUploads: merge.mergedTreeEntriesToUpload,
    deleteRemote: merge.filesToDeleteRemote,
  };
}

export async function restoreSnapshotViaAdapter(opts: {
  readonly root: string;
  readonly adapter: CloudSyncRemoteAdapter;
  readonly config: StoredCloudSyncConfig;
  readonly state: T.LocalSyncState;
  readonly target: RemoteProjectTarget;
  readonly snapshotId: string;
  readonly actionId: string;
  readonly nowIso: string;
  readonly runPull: (p: {
    projectPath: string;
    localProjectId?: string;
    actionId: string;
    syncId: string;
    writes: ReadonlyMap<string, Uint8Array>;
    filesToDelete: readonly string[];
    nextSyncState: T.LocalSyncState;
  }) => Promise<Pull.ApplyCloudSyncPullResult>;
}): Promise<{ prePullCommitId?: string }> {
  const { root, adapter, config, state, target, snapshotId, actionId, nowIso } = opts;
  const { meta, scan } = await Policy.scanProjectForCloudSync(root, state, config, nowIso);
  const manifest = await adapter.readSnapshotManifest(state.syncId, snapshotId, target);
  if (!manifest) {
    throw new T.CloudSyncError('snapshot-not-found', `Snapshot not found: ${snapshotId}`);
  }
  const downloaded = new Map<string, Uint8Array>();
  for (const [rel, entry] of Object.entries(manifest.tree.entries)) {
    downloaded.set(
      rel,
      await adapter.downloadProjectEntry(state.syncId, entry, {
        ...target,
        headId: manifest.headId,
        snapshotId,
      }),
    );
  }
  const targetPaths = new Set(Object.keys(manifest.tree.entries));
  const filesToDelete = Object.keys(scan.manifest.entries).filter((rel) => {
    const l = rel.toLowerCase();
    return (
      l !== T.CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH.toLowerCase() &&
      l !== T.CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH.toLowerCase() &&
      !l.startsWith('.closure/chapter-swipes/') &&
      !targetPaths.has(rel)
    );
  });
  const pullResult = await opts.runPull({
    projectPath: root,
    localProjectId: meta.localProjectId ?? undefined,
    actionId,
    syncId: state.syncId,
    writes: downloaded,
    filesToDelete,
    nextSyncState: Policy.buildPostConflictLocalState(state, []),
  });
  Merge.writeStoredConflicts(root, []);
  return { prePullCommitId: pullResult.prePullCommitId };
}

const isCasConflict = (e: unknown) => e instanceof T.CloudSyncError && e.code === 'cas-conflict';

export function buildProjectRemoteTarget(
  state: T.LocalSyncState,
  signal?: AbortSignal,
  title?: string,
): RemoteProjectTarget {
  return {
    ...(state.gitBranch ? { gitBranch: state.gitBranch } : {}),
    ...(state.customGitRepoUrl ? { customGitRepoUrl: state.customGitRepoUrl } : {}),
    ...(state.customGitBranch ? { customGitBranch: state.customGitBranch } : {}),
    ...(title ? { title } : {}),
    ...(signal ? { signal } : {}),
  };
}

export async function executeSyncCasLoop(opts: {
  readonly root: string;
  readonly adapter: CloudSyncRemoteAdapter;
  readonly config: StoredCloudSyncConfig;
  readonly initialState: T.LocalSyncState;
  readonly localModelOnly: boolean;
  readonly mode: C.CloudSyncDirection;
  readonly actionId: string;
  readonly hadExistingConflicts: boolean;
  readonly triggerDailySnapshot: boolean;
  readonly chunkSizeBytes?: number;
  readonly maxRetries: number;
  readonly now: () => Date;
  readonly signal?: AbortSignal;
  readonly runPull: (p: {
    projectPath: string;
    localProjectId?: string;
    actionId: string;
    syncId: string;
    writes: ReadonlyMap<string, Uint8Array>;
    filesToDelete: readonly string[];
    nextSyncState: T.LocalSyncState;
  }) => Promise<unknown>;
  readonly onStateUpdate: (next: T.LocalSyncState) => void;
}): Promise<
  | { readonly kind: 'done'; readonly changed: boolean; readonly state: T.LocalSyncState }
  | {
      readonly kind: 'conflicts';
      readonly dtos: C.CloudSyncConflictItemDto[];
      readonly state: T.LocalSyncState;
    }
> {
  let currentState = opts.initialState;
  for (let i = 0; i < opts.maxRetries; i += 1) {
    const now = opts.now();
    const { meta, virtualEntries, scan } = await Policy.scanProjectForCloudSync(
      opts.root,
      currentState,
      opts.config,
      now.toISOString(),
      {
        localModelOnly: opts.localModelOnly,
        exportVisualManifest: Pull.exportVisualManifestFromRegistry,
      },
    );
    if (scan.caseCollisions.length > 0) {
      throw new T.CloudSyncError(
        'path-unsafe',
        `Case collision: ${scan.caseCollisions[0]!.variants.join(', ')}`,
      );
    }
    const scanTarget = buildProjectRemoteTarget(currentState, opts.signal, meta.title);
    const remote = await opts.adapter.readProjectHeadAndTree(currentState.syncId, scanTarget);
    const prevBackend =
      currentState.lastSyncedBackend ??
      (currentState.baseTree || currentState.lastSyncedHeadId ? 's3' : undefined);
    const backendChanged = Boolean(prevBackend && prevBackend !== opts.adapter.kind);
    const repoChanged = Boolean(
      opts.adapter.kind === 'git' &&
        currentState.lastSyncedRepoHash &&
        opts.adapter.repoHash &&
        currentState.lastSyncedRepoHash !== opts.adapter.repoHash,
    );
    const effectiveBaseTree = backendChanged || repoChanged ? undefined : currentState.baseTree;
    const sameRemoteHead = Boolean(
      !backendChanged &&
        !repoChanged &&
        remote &&
        remote.head.headId === currentState.lastSyncedHeadId,
    );
    const xfer: AdapterTransferBase = {
      root: opts.root,
      adapter: opts.adapter,
      config: opts.config,
      virtualEntries,
      chunkSizeBytes: opts.chunkSizeBytes,
      now,
      target: scanTarget,
      signal: opts.signal,
    };

    if (!remote || sameRemoteHead) {
      try {
        const res = await pushFastForwardViaAdapter(xfer, {
          state: currentState,
          manifest: scan.manifest,
          remote,
          effectiveBaseTree,
          mode: opts.mode,
          triggerDailySnapshot: opts.triggerDailySnapshot,
          title: meta.title,
        });
        currentState = res.state;
        opts.onStateUpdate(currentState);
        return { kind: 'done', changed: res.pushed, state: currentState };
      } catch (err) {
        if (isCasConflict(err)) continue;
        throw err;
      }
    }

    const merged = await mergeAndApplyRemoteViaAdapter(xfer, {
      state: currentState,
      effectiveBaseTree,
      scanManifest: scan.manifest,
      remote,
      mode: opts.mode,
      localProjectId: meta.localProjectId ?? undefined,
      actionId: opts.actionId,
      hadExistingConflicts: opts.hadExistingConflicts,
      runPull: opts.runPull,
    });
    if (merged.kind === 'conflicts') {
      return { kind: 'conflicts', dtos: merged.dtos, state: currentState };
    }
    currentState = merged.state;
    opts.onStateUpdate(currentState);
    if (merged.hasPush) {
      try {
        currentState = await pushMergedTreeViaAdapter(
          {
            ...xfer,
            now: opts.now(),
            target: buildProjectRemoteTarget(currentState, opts.signal, meta.title),
          },
          {
            state: currentState,
            scanManifest: scan.manifest,
            remote,
            pulledEntries: merged.pulledEntries,
            mergedUploads: merged.mergedUploads,
            deleteRemote: merged.deleteRemote,
          },
        );
        opts.onStateUpdate(currentState);
      } catch (err) {
        if (isCasConflict(err)) continue;
        throw err;
      }
    }
    return { kind: 'done', changed: merged.hasPull || merged.hasPush, state: currentState };
  }
  throw new T.CloudSyncError('cas-conflict', 'Remote head changed after max retries.');
}
