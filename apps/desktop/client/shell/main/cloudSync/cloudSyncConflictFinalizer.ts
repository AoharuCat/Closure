import type * as C from '@closure/shared-contracts';
import * as Merge from './cloudSyncMergeResolver';
import * as Policy from './cloudSyncPolicyGuard';
import * as Pull from './cloudSyncPullApplier';
import * as Snap from './cloudSyncSnapshotService';
import type { StoredCloudSyncConfig } from './cloudSyncVaultStore';
import * as Tree from './portableSyncTree';
import type * as T from './types';

export interface FinalizeConflictResolutionInput {
  readonly root: string;
  readonly backend: T.CloudStorageBackend;
  readonly config: StoredCloudSyncConfig;
  readonly state: T.LocalSyncState;
  readonly localModelOnly: boolean;
  readonly stored: Merge.StoredConflictsFile;
  readonly plan: Merge.ConflictResolutionPlan;
  readonly nowIso: string;
  readonly signal?: AbortSignal;
}

export interface FinalizeConflictResolutionOutput {
  readonly writes: Map<string, Uint8Array>;
  readonly filesToDelete: string[];
  readonly nextState: T.LocalSyncState;
  readonly resolvedPaths: string[];
}

export async function buildFinalizedConflictStateAndDelta(
  input: FinalizeConflictResolutionInput,
): Promise<FinalizeConflictResolutionOutput> {
  const { root, backend, config, state, stored, plan, nowIso, signal } = input;
  const remainingDtos = plan.remainingConflicts.map(Merge.toPublicConflictItemDto);
  const resolvedPaths = Array.from(new Set([...(stored.resolvedPaths ?? []), plan.resolvedPath]));
  const writes = new Map<string, Uint8Array>(plan.filesToWriteLocal);
  const filesToDelete = [...plan.filesToDeleteLocal];

  if (remainingDtos.length > 0 || !stored.remoteHeadId) {
    return {
      writes,
      filesToDelete,
      nextState: Policy.buildPostConflictLocalState(state, remainingDtos),
      resolvedPaths,
    };
  }

  let targetTree: T.SyncTreeManifest | null = null;
  let targetEtag: string | undefined;
  const currentRemote = await Snap.readRemoteHeadAndTree(backend, state.syncId, signal);
  if (currentRemote && currentRemote.head.headId === stored.remoteHeadId) {
    targetTree = currentRemote.tree;
    targetEtag = currentRemote.etag;
  } else {
    targetTree = await Snap.readRemoteManifestByHeadId(
      backend,
      state.syncId,
      stored.remoteHeadId,
      signal,
    );
  }

  if (!targetTree) {
    return {
      writes,
      filesToDelete,
      nextState: Policy.buildPostConflictLocalState(state, remainingDtos),
      resolvedPaths,
    };
  }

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
  const dl = (e?: T.SyncTreeEntry) =>
    e ? Snap.downloadEntryFromBackend(backend, e, signal) : Promise.resolve(null);
  const merge = await Merge.resolveThreeWayTreeMerge({
    baseTree: state.baseTree,
    localTree: scan.manifest,
    remoteTree: targetTree,
    remoteHeadId: stored.remoteHeadId,
    loadBaseBytes: (r) => dl(state.baseTree?.entries[r]),
    loadLocalBytes: async (r) => Snap.readLocalPortableBytes(root, r, virtualEntries),
    loadRemoteBytes: (r) => dl(targetTree.entries[r]),
  });

  const resolvedSet = new Set(resolvedPaths);
  for (const [rel, bytes] of merge.filesToWriteLocal.entries()) {
    if (!resolvedSet.has(rel) && !writes.has(rel)) writes.set(rel, bytes);
  }
  for (const rel of merge.filesToDeleteLocal) {
    if (!resolvedSet.has(rel) && !writes.has(rel) && !filesToDelete.includes(rel)) {
      filesToDelete.push(rel);
    }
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
    ),
    resolvedPaths: [],
  };
}

export async function executeProjectConflictResolution(opts: {
  readonly req: C.ProjectCloudSyncResolveConflictRequest;
  readonly root: string;
  readonly backend: T.CloudStorageBackend;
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
  const { req, root, backend, config, state, signal } = opts;
  const stored = Merge.readStoredConflicts(root);
  if (!stored) {
    return { ok: false, errorCode: 'hard-conflict', errorMessage: 'No stored conflicts.' };
  }
  const plan = await Merge.buildConflictResolutionPlan({
    stored,
    conflictId: req.conflictId,
    resolution: req.resolution,
    fileResolutions: req.fileResolutions,
    loadRemoteEntryBytes: (e) => Snap.downloadEntryFromBackend(backend, e, signal),
  });
  const policy = Policy.evaluateProjectCloudSyncPolicy({
    projectPath: root,
    endpoint: config.s3.endpoint,
    publicCloudOverrideGranted: state.publicCloudOverrideGranted,
    checkLocalOnly: opts.checkLocalOnly,
  });
  const finalized = await buildFinalizedConflictStateAndDelta({
    root,
    backend,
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
  readonly ctx: Snap.SyncTransferContext;
  readonly localModelOnly: boolean;
  readonly label?: string;
  readonly trigger?: 'manual' | 'daily-auto';
  readonly now: Date;
  readonly getProjectStatus: (root: string) => Promise<C.ProjectCloudSyncStatusDto>;
}) {
  const { root, config, state, ctx } = opts;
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
  const { snapshot } = await Snap.createRemoteSnapshot(
    { ...ctx, virtualEntries },
    state.syncId,
    scan.manifest,
    opts.trigger ?? 'manual',
    {
      label: opts.label,
      headId: state.lastSyncedHeadId,
      retentionCount: config.snapshotRetentionCount,
    },
  );
  Tree.writeLocalSyncState(root, {
    ...state,
    lastSnapshotAt: snapshot.createdAt,
    lastSnapshotDayUtc: Snap.utcDayString(opts.now),
  });
  return { snapshot, status: await opts.getProjectStatus(root) };
}
