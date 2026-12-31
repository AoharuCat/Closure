import type * as C from '@closure/shared-contracts';
import * as Merge from '@closure/creative-domains/cloudSync/cloudSyncMergeResolver';
import * as Policy from '@closure/creative-domains/cloudSync/cloudSyncPolicyGuard';
import * as Pull from './cloudSyncPullApplier';
import {
  type CloudSyncRemoteAdapter,
  type RemoteProjectTarget,
  ensureRemoteAdapter,
} from './cloudSyncRemoteAdapter';
import * as Snap from './cloudSyncSnapshotService';
import type { StoredCloudSyncConfig } from '@closure/creative-domains/cloudSync/cloudSyncVaultStore';
import * as Tree from '@closure/creative-domains/cloudSync/portableSyncTree';
import type * as T from '@closure/creative-domains/cloudSync/types';

function toTarget(state: T.LocalSyncState, signal?: AbortSignal): RemoteProjectTarget {
  return {
    ...(state.gitBranch ? { gitBranch: state.gitBranch } : {}),
    ...(state.customGitRepoUrl ? { customGitRepoUrl: state.customGitRepoUrl } : {}),
    ...(state.customGitBranch ? { customGitBranch: state.customGitBranch } : {}),
    ...(signal ? { signal } : {}),
  };
}

export interface FinalizeConflictResolutionInput {
  readonly root: string;
  readonly backend: CloudSyncRemoteAdapter | T.CloudStorageBackend;
  readonly config: StoredCloudSyncConfig;
  readonly state: T.LocalSyncState;
  readonly localModelOnly: boolean;
  readonly stored: Merge.StoredConflictsFile;
  readonly plan: Merge.ConflictResolutionPlan;
  readonly nowIso: string;
  readonly signal?: AbortSignal;
}

export async function buildFinalizedConflictStateAndDelta(input: FinalizeConflictResolutionInput) {
  const { root, config, state, stored, plan, nowIso, signal } = input;
  const endpoint = Policy.resolveEffectiveProjectEndpoint(config, state);
  const adapter = ensureRemoteAdapter(input.backend, endpoint);
  const target = toTarget(state, signal);
  const remainingDtos = plan.remainingConflicts.map(Merge.toPublicConflictItemDto);
  const resolvedPaths = Array.from(new Set([...(stored.resolvedPaths ?? []), plan.resolvedPath]));
  const writes = new Map<string, Uint8Array>(plan.filesToWriteLocal);
  const filesToDelete = [...plan.filesToDeleteLocal];
  const fallback = () => ({
    writes,
    filesToDelete,
    nextState: Policy.buildPostConflictLocalState(state, remainingDtos),
    resolvedPaths,
  });

  if (remainingDtos.length > 0 || !stored.remoteHeadId) return fallback();

  let targetTree: T.SyncTreeManifest | null = null;
  let targetEtag: string | undefined;
  let gitBranch = state.gitBranch;
  const currentRemote = await adapter.readProjectHeadAndTree(state.syncId, target);
  if (currentRemote && currentRemote.head.headId === stored.remoteHeadId) {
    targetTree = currentRemote.tree;
    targetEtag = currentRemote.etag;
    gitBranch = currentRemote.gitBranch ?? gitBranch;
  } else {
    targetTree = await adapter.readProjectTreeByHeadId(state.syncId, stored.remoteHeadId, target);
  }
  if (!targetTree) return fallback();

  const { virtualEntries, scan } = await Policy.scanProjectForCloudSync(
    root,
    state,
    config,
    nowIso,
    {
      localModelOnly: input.localModelOnly,
      exportVisualManifest: Pull.exportVisualManifestFromRegistry,
    },
  );
  const dlRemote = (e?: T.SyncTreeEntry) =>
    e
      ? adapter.downloadProjectEntry(state.syncId, e, { ...target, headId: stored.remoteHeadId })
      : Promise.resolve(null);
  const dlBase = (e?: T.SyncTreeEntry) =>
    e
      ? adapter
          .downloadProjectEntry(state.syncId, e, { ...target, headId: state.lastSyncedHeadId })
          .catch(() => null)
      : Promise.resolve(null);
  const merge = await Merge.resolveThreeWayTreeMerge({
    baseTree: state.baseTree,
    localTree: scan.manifest,
    remoteTree: targetTree,
    remoteHeadId: stored.remoteHeadId,
    loadBaseBytes: (r) => dlBase(state.baseTree?.entries[r]),
    loadLocalBytes: async (r) => Snap.readLocalPortableBytes(root, r, virtualEntries),
    loadRemoteBytes: (r) => dlRemote(targetTree.entries[r]),
  });

  const resolvedSet = new Set(resolvedPaths);
  for (const [rel, bytes] of merge.filesToWriteLocal.entries()) {
    if (!resolvedSet.has(rel) && !writes.has(rel)) writes.set(rel, bytes);
  }
  for (const rel of merge.filesToDeleteLocal) {
    if (!resolvedSet.has(rel) && !writes.has(rel) && !filesToDelete.includes(rel))
      filesToDelete.push(rel);
  }

  return {
    writes,
    filesToDelete,
    nextState: Policy.buildSyncedLocalState(
      state,
      stored.remoteHeadId,
      nowIso,
      targetTree,
      targetEtag,
      {
        backend: adapter.kind,
        repoHash: adapter.repoHash,
        gitBranch,
      },
    ),
    resolvedPaths: [],
  };
}

export async function executeProjectConflictResolution(opts: {
  readonly req: C.ProjectCloudSyncResolveConflictRequest;
  readonly root: string;
  readonly backend: CloudSyncRemoteAdapter | T.CloudStorageBackend;
  readonly config: StoredCloudSyncConfig;
  readonly state: T.LocalSyncState;
  readonly checkLocalOnly?: (projectPath: string) => boolean;
  readonly nowIso: string;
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
  readonly onResolvedEvent: (remainingCount: number) => void;
  readonly getProjectStatus: (root: string) => Promise<C.ProjectCloudSyncStatusDto>;
}): Promise<C.ProjectCloudSyncResolveConflictResult> {
  const { req, root, config, state, signal } = opts;
  const endpoint = Policy.resolveEffectiveProjectEndpoint(config, state);
  const adapter = ensureRemoteAdapter(opts.backend, endpoint);
  const target = toTarget(state, signal);
  const stored = Merge.readStoredConflicts(root);
  if (!stored) {
    return { ok: false, errorCode: 'hard-conflict', errorMessage: 'No stored conflicts.' };
  }
  const plan = await Merge.buildConflictResolutionPlan({
    stored,
    conflictId: req.conflictId,
    resolution: req.resolution,
    fileResolutions: req.fileResolutions,
    loadRemoteEntryBytes: (e) =>
      adapter.downloadProjectEntry(state.syncId, e, { ...target, headId: stored.remoteHeadId }),
  });
  const policy = Policy.evaluateProjectCloudSyncPolicy({
    projectPath: root,
    endpoint,
    publicCloudOverrideGranted: state.publicCloudOverrideGranted,
    checkLocalOnly: opts.checkLocalOnly,
  });
  const finalized = await buildFinalizedConflictStateAndDelta({
    root,
    backend: adapter,
    config,
    state,
    localModelOnly: policy.localModelOnly,
    stored,
    plan,
    nowIso: opts.nowIso,
    signal,
  });
  const remaining = plan.remainingConflicts.map(Merge.toPublicConflictItemDto);
  const localId = Policy.readProjectMetaInfo(root).localProjectId ?? undefined;
  if (finalized.writes.size + finalized.filesToDelete.length > 0) {
    await opts.runPull({
      projectPath: root,
      localProjectId: localId,
      actionId: req.actionId,
      syncId: state.syncId,
      writes: finalized.writes,
      filesToDelete: finalized.filesToDelete,
      nextSyncState: finalized.nextState,
    });
  } else {
    Tree.writeLocalSyncState(root, finalized.nextState);
  }
  Merge.writeStoredConflicts(
    root,
    plan.remainingConflicts,
    remaining.length > 0 ? stored.remoteHeadId : undefined,
    finalized.resolvedPaths,
  );
  opts.onResolvedEvent(remaining.length);
  return {
    ok: true,
    conflictId: req.conflictId,
    status: await opts.getProjectStatus(root),
    remainingConflicts: remaining,
    ...(plan.savedCopyPaths.length ? { savedCopyPaths: plan.savedCopyPaths } : {}),
  };
}

export async function createAndRecordProjectSnapshot(opts: {
  readonly root: string;
  readonly config: StoredCloudSyncConfig;
  readonly state: T.LocalSyncState;
  readonly adapter: CloudSyncRemoteAdapter;
  readonly localModelOnly: boolean;
  readonly label?: string;
  readonly trigger?: 'manual' | 'daily-auto';
  readonly chunkSizeBytes?: number;
  readonly now: Date;
  readonly signal?: AbortSignal;
  readonly getProjectStatus: (root: string) => Promise<C.ProjectCloudSyncStatusDto>;
}) {
  const { root, config, state, adapter } = opts;
  const { virtualEntries, scan } = await Policy.scanProjectForCloudSync(
    root,
    state,
    config,
    opts.now.toISOString(),
    {
      localModelOnly: opts.localModelOnly,
      exportVisualManifest: Pull.exportVisualManifestFromRegistry,
    },
  );
  const { snapshot } = await adapter.createSnapshot({
    projectPath: root,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    syncId: state.syncId,
    tree: scan.manifest,
    trigger: opts.trigger ?? 'manual',
    label: opts.label,
    headId: state.lastSyncedHeadId,
    retentionCount: config.snapshotRetentionCount,
    virtualEntries,
    chunkSizeBytes: opts.chunkSizeBytes,
    now: opts.now,
    target: toTarget(state, opts.signal),
    signal: opts.signal,
  });
  Tree.writeLocalSyncState(root, {
    ...state,
    lastSnapshotAt: snapshot.createdAt,
    lastSnapshotDayUtc: Snap.utcDayString(opts.now),
  });
  return { snapshot, status: await opts.getProjectStatus(root) };
}
