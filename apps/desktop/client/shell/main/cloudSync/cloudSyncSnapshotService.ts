import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type * as C from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import * as Chunk from '@closure/creative-domains/cloudSync/chunkedBlobCodec';
import { assertSafeCloudSyncId, assertValidProjectManifestKey } from '@closure/creative-domains/cloudSync/cloudSyncKeyGuard';
import { assertNotShowcaseSync } from '@closure/creative-domains/cloudSync/cloudSyncPolicyGuard';
import * as Pull from './cloudSyncPullApplier';
import * as Tree from '@closure/creative-domains/cloudSync/portableSyncTree';
import * as T from '@closure/creative-domains/cloudSync/types';

export const DEFAULT_SNAPSHOT_RETENTION = 30;
const sha256Hex = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const jsonBytes = (v: unknown) => Buffer.from(`${JSON.stringify(v, null, 2)}\n`, 'utf8');
const readJson = <R>(body: Uint8Array) => JSON.parse(decodeFileToUtf8(Buffer.from(body))) as R;

export const generateSnapshotId = (now: Date = new Date()) =>
  `${now.toISOString().replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`;
export const utcDayString = (now: Date = new Date()) => now.toISOString().slice(0, 10);

export interface SyncTransferContext {
  readonly backend: T.CloudStorageBackend;
  readonly projectPath: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly virtualEntries?: Readonly<Record<string, Uint8Array>>;
  readonly chunkSizeBytes?: number;
  readonly now?: Date;
  readonly signal?: AbortSignal;
}

export type RemoteHeadBundle = {
  head: T.RemoteHeadPointer;
  tree: T.SyncTreeManifest;
  etag?: string;
};

async function putBlobIfMissing(
  backend: T.CloudStorageBackend,
  sha: string,
  bytes: Uint8Array,
  signal?: AbortSignal,
) {
  const key = T.buildRemoteObjectKey(sha);
  if (!(await backend.headObject(key, signal))) {
    await backend.putObject(key, bytes, { contentType: 'application/octet-stream', signal });
  }
}

export async function uploadBlobToBackend(
  backend: T.CloudStorageBackend,
  bytes: Uint8Array,
  entry: T.SyncTreeEntry,
  options: { chunkSizeBytes?: number; signal?: AbortSignal } = {},
): Promise<T.SyncTreeEntry> {
  const chunkSize = options.chunkSizeBytes ?? Chunk.DEFAULT_BLOB_CHUNK_SIZE_BYTES;
  if (Chunk.shouldChunkBlob(bytes.byteLength, chunkSize)) {
    const { manifest, chunks } = Chunk.splitBlobIntoChunks(bytes, chunkSize);
    for (let i = 0; i < manifest.chunks.length; i += 1) {
      await putBlobIfMissing(backend, manifest.chunks[i]!.sha256, chunks[i]!, options.signal);
    }
    return { ...entry, sha256: manifest.totalSha256, size: manifest.totalSize, chunked: manifest };
  }
  const digest = sha256Hex(bytes);
  await putBlobIfMissing(backend, digest, bytes, options.signal);
  return { ...entry, sha256: digest, size: bytes.byteLength };
}

export async function downloadEntryFromBackend(
  backend: T.CloudStorageBackend,
  entry: T.SyncTreeEntry,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (entry.chunked) {
    return Chunk.reassembleChunks(entry.chunked, async (desc) => {
      const obj = await backend.getObject(T.buildRemoteObjectKey(desc.sha256), signal);
      return obj ? obj.body : null;
    });
  }
  const obj = await backend.getObject(T.buildRemoteObjectKey(entry.sha256), signal);
  if (!obj) throw new T.CloudSyncError('integrity-mismatch', `Missing object for "${entry.path}"`);
  if (sha256Hex(obj.body).toLowerCase() !== entry.sha256.toLowerCase()) {
    throw new T.CloudSyncError('integrity-mismatch', `Checksum mismatch for "${entry.path}"`);
  }
  return obj.body;
}

export function readLocalPortableBytes(
  projectPath: string,
  relPath: string,
  virtualEntries?: Readonly<Record<string, Uint8Array>>,
): Uint8Array | null {
  if (virtualEntries && Object.hasOwn(virtualEntries, relPath)) return virtualEntries[relPath]!;
  const abs = path.join(path.resolve(projectPath), relPath);
  if (!existsSync(abs)) return null;
  return relPath.toLowerCase() === 'project.yaml'
    ? Buffer.from(Tree.stripLocalProjectIdFromYaml(decodeFileToUtf8(readFileSync(abs))), 'utf8')
    : readFileSync(abs);
}

export async function uploadSyncTreeBlobs(
  backend: T.CloudStorageBackend,
  projectPath: string,
  tree: T.SyncTreeManifest,
  options: {
    virtualEntries?: Readonly<Record<string, Uint8Array>>;
    chunkSizeBytes?: number;
    signal?: AbortSignal;
  } = {},
): Promise<T.SyncTreeManifest> {
  const updatedEntries: Record<string, T.SyncTreeEntry> = {};
  for (const rel of Object.keys(tree.entries).sort()) {
    const bytes = readLocalPortableBytes(projectPath, rel, options.virtualEntries);
    if (bytes)
      updatedEntries[rel] = await uploadBlobToBackend(backend, bytes, tree.entries[rel]!, options);
  }
  return { ...tree, entries: updatedEntries };
}

export async function readRemoteHeadAndTree(
  backend: T.CloudStorageBackend,
  syncId: string,
  signal?: AbortSignal,
): Promise<RemoteHeadBundle | null> {
  const safeSyncId = assertSafeCloudSyncId(syncId, 'syncId');
  const headObj = await backend.getObject(T.buildRemoteProjectHeadKey(safeSyncId), signal);
  if (!headObj) return null;
  const head = readJson<T.RemoteHeadPointer>(headObj.body);
  const manifestKey = assertValidProjectManifestKey(safeSyncId, head.manifestKey);
  const mObj = await backend.getObject(manifestKey, signal);
  return mObj ? { head, tree: readJson<T.SyncTreeManifest>(mObj.body), etag: headObj.etag } : null;
}

export async function readRemoteManifestByHeadId(
  backend: T.CloudStorageBackend,
  syncId: string,
  headId: string,
  signal?: AbortSignal,
): Promise<T.SyncTreeManifest | null> {
  const mObj = await backend.getObject(T.buildRemoteProjectManifestKey(syncId, headId), signal);
  return mObj ? readJson<T.SyncTreeManifest>(mObj.body) : null;
}

export async function listRemoteProjectHeads(
  backend: T.CloudStorageBackend,
  signal?: AbortSignal,
): Promise<C.CloudSyncRemoteProjectSummary[]> {
  const objects = await backend.listObjects(T.CLOUD_SYNC_KEY_PREFIXES.projects, signal);
  const out: C.CloudSyncRemoteProjectSummary[] = [];
  for (const obj of objects) {
    if (!obj.key.endsWith('/head.json')) continue;
    const raw = await backend.getObject(obj.key, signal);
    if (!raw) continue;
    try {
      const h = readJson<T.RemoteHeadPointer>(raw.body);
      if (h?.schemaVersion !== T.CLOUD_SYNC_SCHEMA_VERSION || !h.syncId) continue;
      out.push({
        syncId: h.syncId,
        title: h.title,
        headId: h.headId,
        updatedAt: h.updatedAt,
        deviceName: h.deviceName,
        fileCount: h.fileCount,
        totalBytes: h.totalBytes,
        ...(h.localModelOnly !== undefined ? { localModelOnly: h.localModelOnly } : {}),
      });
    } catch {
      /* ignore */
    }
  }
  return out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

export async function pushProjectTreeCas(
  ctx: SyncTransferContext,
  opts: {
    state: T.LocalSyncState;
    localTree: T.SyncTreeManifest;
    parentHeadId?: string;
    expectedEtag?: string;
    ifNoneMatch?: '*';
    alreadyUploaded?: boolean;
  },
): Promise<T.LocalSyncState> {
  const tree = opts.alreadyUploaded
    ? opts.localTree
    : await uploadSyncTreeBlobs(ctx.backend, ctx.projectPath, opts.localTree, ctx);
  const headId = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const manifestKey = T.buildRemoteProjectManifestKey(opts.state.syncId, headId);
  const manifestBytes = jsonBytes(tree);
  await ctx.backend.putObject(manifestKey, manifestBytes, {
    contentType: 'application/json',
    ifNoneMatch: '*',
    signal: ctx.signal,
  });
  await ctx.backend.putObject(T.buildRemoteProjectManifestKey(opts.state.syncId), manifestBytes, {
    contentType: 'application/json',
    signal: ctx.signal,
  });
  const entries = Object.values(tree.entries);
  const nowIso = (ctx.now ?? new Date()).toISOString();
  const head: T.RemoteHeadPointer = {
    schemaVersion: T.CLOUD_SYNC_SCHEMA_VERSION,
    syncId: opts.state.syncId,
    headId,
    ...(opts.parentHeadId ? { parentHeadId: opts.parentHeadId } : {}),
    manifestKey,
    manifestSha256: sha256Hex(manifestBytes),
    title: tree.title,
    updatedAt: nowIso,
    deviceId: ctx.deviceId,
    deviceName: ctx.deviceName,
    fileCount: entries.length,
    totalBytes: entries.reduce((sum, e) => sum + e.size, 0),
    ...(tree.localModelOnly !== undefined ? { localModelOnly: tree.localModelOnly } : {}),
  };
  const putRes = await ctx.backend.putObject(
    T.buildRemoteProjectHeadKey(opts.state.syncId),
    jsonBytes(head),
    {
      contentType: 'application/json',
      ...(opts.ifNoneMatch ? { ifNoneMatch: opts.ifNoneMatch } : {}),
      ...(opts.expectedEtag ? { ifMatch: opts.expectedEtag } : {}),
      signal: ctx.signal,
    },
  );
  const next: T.LocalSyncState = {
    ...opts.state,
    enabled: true,
    lastSyncedHeadId: headId,
    lastSyncedAt: nowIso,
    remoteEtag: putRes.etag,
    baseTree: tree,
    lastErrorCode: undefined,
    lastErrorMessage: undefined,
    unresolvedConflicts: undefined,
  };
  Tree.writeLocalSyncState(ctx.projectPath, next);
  return next;
}

export async function uploadAndPushMergedTree(
  ctx: SyncTransferContext,
  state: T.LocalSyncState,
  scanManifest: T.SyncTreeManifest,
  remote: RemoteHeadBundle,
  mergedUploads: ReadonlyMap<string, Uint8Array>,
  deleteRemote: readonly string[],
): Promise<T.LocalSyncState> {
  const entries: Record<string, T.SyncTreeEntry> = { ...remote.tree.entries };
  for (const del of deleteRemote) delete entries[del];
  for (const [rel, bytes] of mergedUploads.entries()) {
    entries[rel] = await uploadBlobToBackend(
      ctx.backend,
      bytes,
      { path: rel, sha256: sha256Hex(bytes), size: bytes.byteLength },
      ctx,
    );
  }
  const nowIso = (ctx.now ?? new Date()).toISOString();
  return pushProjectTreeCas(ctx, {
    state,
    localTree: { ...scanManifest, createdAt: nowIso, entries },
    parentHeadId: remote.head.headId,
    expectedEtag: remote.etag,
    alreadyUploaded: true,
  });
}

export async function pushFastForwardWithDailySnapshot(
  ctx: SyncTransferContext,
  state: T.LocalSyncState,
  manifest: T.SyncTreeManifest,
  remote: RemoteHeadBundle | null,
  mode: C.CloudSyncDirection,
  dailyOpts: { trigger: boolean; enabled: boolean; retentionCount: number },
): Promise<{ pushed: boolean; state: T.LocalSyncState }> {
  const diff = remote ? Tree.computeThreeWayTreeDiff(state.baseTree, manifest, remote.tree) : null;
  if (
    (diff && diff.upload.length + diff.deleteRemote.length + diff.conflicts.length === 0) ||
    mode === 'pull'
  ) {
    return { pushed: false, state };
  }
  const next = await pushProjectTreeCas(ctx, {
    state,
    localTree: manifest,
    parentHeadId: remote?.head.headId,
    expectedEtag: remote?.etag,
    ifNoneMatch: remote ? undefined : '*',
  });
  const today = utcDayString(ctx.now ?? new Date());
  if (dailyOpts.trigger && dailyOpts.enabled && next.lastSnapshotDayUtc !== today) {
    const { snapshot } = await createRemoteSnapshot(ctx, next.syncId, manifest, 'daily-auto', {
      headId: next.lastSyncedHeadId,
      retentionCount: dailyOpts.retentionCount,
    });
    const updated = { ...next, lastSnapshotAt: snapshot.createdAt, lastSnapshotDayUtc: today };
    Tree.writeLocalSyncState(ctx.projectPath, updated);
    return { pushed: true, state: updated };
  }
  return { pushed: true, state: next };
}

export function toSnapshotSummaryDto(m: T.RemoteSnapshotManifest): C.CloudSyncSnapshotSummaryDto {
  const {
    snapshotId,
    syncId,
    createdAt,
    trigger,
    label,
    deviceName,
    fileCount,
    totalBytes,
    headId,
  } = m;
  return {
    snapshotId,
    syncId,
    createdAt,
    trigger,
    deviceName,
    fileCount,
    totalBytes,
    ...(label ? { label } : {}),
    ...(headId ? { headId } : {}),
  };
}

export async function listRemoteSnapshots(
  backend: T.CloudStorageBackend,
  syncId: string,
  signal?: AbortSignal,
) {
  const safeSyncId = assertSafeCloudSyncId(syncId, 'syncId');
  const objects = await backend.listObjects(
    `${T.CLOUD_SYNC_KEY_PREFIXES.snapshots}${safeSyncId}/`,
    signal,
  );
  const out: C.CloudSyncSnapshotSummaryDto[] = [];
  for (const meta of objects) {
    if (!meta.key.endsWith('.json')) continue;
    const raw = await backend.getObject(meta.key, signal);
    if (!raw) continue;
    try {
      const m = readJson<T.RemoteSnapshotManifest>(raw.body);
      if (m?.schemaVersion === T.CLOUD_SYNC_SCHEMA_VERSION && m.snapshotId)
        out.push(toSnapshotSummaryDto(m));
    } catch {
      /* skip */
    }
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

export async function pruneRemoteSnapshots(
  backend: T.CloudStorageBackend,
  syncId: string,
  keepCount = DEFAULT_SNAPSHOT_RETENTION,
  signal?: AbortSignal,
) {
  const limit = Math.max(1, Math.min(365, Math.floor(keepCount)));
  const all = await listRemoteSnapshots(backend, syncId, signal);
  if (all.length <= limit) return { removedCount: 0, snapshots: all };
  const toDelete = all.slice(limit);
  for (const s of toDelete)
    await backend.deleteObject(T.buildRemoteSnapshotKey(syncId, s.snapshotId), signal);
  return { removedCount: toDelete.length, snapshots: all.slice(0, limit) };
}

export async function deleteRemoteSnapshot(
  backend: T.CloudStorageBackend,
  syncId: string,
  snapshotId: string,
  signal?: AbortSignal,
) {
  const key = T.buildRemoteSnapshotKey(syncId, snapshotId);
  if (!(await backend.headObject(key, signal))) {
    throw new T.CloudSyncError('snapshot-not-found', `Snapshot not found: ${snapshotId}`);
  }
  await backend.deleteObject(key, signal);
  return { removedCount: 1, snapshots: await listRemoteSnapshots(backend, syncId, signal) };
}

export async function createRemoteSnapshot(
  ctx: SyncTransferContext,
  syncId: string,
  tree: T.SyncTreeManifest,
  trigger: 'manual' | 'daily-auto',
  opts: { label?: string; headId?: string; retentionCount?: number } = {},
): Promise<{ snapshot: C.CloudSyncSnapshotSummaryDto; manifest: T.RemoteSnapshotManifest }> {
  assertNotShowcaseSync(ctx.projectPath);
  const now = ctx.now ?? new Date();
  const uploaded = await uploadSyncTreeBlobs(ctx.backend, ctx.projectPath, tree, ctx);
  const entries = Object.values(uploaded.entries);
  const snapshotId = generateSnapshotId(now);
  const manifest: T.RemoteSnapshotManifest = {
    schemaVersion: T.CLOUD_SYNC_SCHEMA_VERSION,
    snapshotId,
    syncId,
    createdAt: now.toISOString(),
    trigger,
    ...(opts.label ? { label: opts.label } : {}),
    deviceId: ctx.deviceId,
    deviceName: ctx.deviceName,
    ...(opts.headId ? { headId: opts.headId } : {}),
    fileCount: entries.length,
    totalBytes: entries.reduce((sum, e) => sum + e.size, 0),
    tree: uploaded,
  };
  await ctx.backend.putObject(T.buildRemoteSnapshotKey(syncId, snapshotId), jsonBytes(manifest), {
    contentType: 'application/json',
    ifNoneMatch: '*',
    signal: ctx.signal,
  });
  await pruneRemoteSnapshots(
    ctx.backend,
    syncId,
    opts.retentionCount ?? DEFAULT_SNAPSHOT_RETENTION,
    ctx.signal,
  );
  return { snapshot: toSnapshotSummaryDto(manifest), manifest };
}

export async function restoreRemoteSnapshot(
  ctx: SyncTransferContext,
  syncId: string,
  snapshotId: string,
  actionId: string,
  currentEntries: Readonly<Record<string, T.SyncTreeEntry>>,
  nextStateOf: (manifest: T.RemoteSnapshotManifest) => T.LocalSyncState,
  opts: {
    localProjectId?: string;
    onEvent?: (e: C.CloudSyncPushEvent) => void;
    pullDeps?: Pull.PullApplierDeps;
  } = {},
): Promise<{ pullResult: Pull.ApplyCloudSyncPullResult; manifest: T.RemoteSnapshotManifest }> {
  assertNotShowcaseSync(ctx.projectPath);
  const raw = await ctx.backend.getObject(T.buildRemoteSnapshotKey(syncId, snapshotId), ctx.signal);
  if (!raw) throw new T.CloudSyncError('snapshot-not-found', `Snapshot not found: ${snapshotId}`);
  const manifest = readJson<T.RemoteSnapshotManifest>(raw.body);
  if (!manifest || manifest.schemaVersion !== T.CLOUD_SYNC_SCHEMA_VERSION || !manifest.tree) {
    throw new T.CloudSyncError('integrity-mismatch', `Malformed snapshot manifest: ${snapshotId}`);
  }
  const downloaded = new Map<string, Uint8Array>();
  for (const [rel, entry] of Object.entries(manifest.tree.entries)) {
    downloaded.set(rel, await downloadEntryFromBackend(ctx.backend, entry, ctx.signal));
  }
  const targetPaths = new Set(Object.keys(manifest.tree.entries));
  const filesToDelete = Object.keys(currentEntries).filter((rel) => {
    const l = rel.toLowerCase();
    return (
      l !== T.CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH.toLowerCase() &&
      l !== T.CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH.toLowerCase() &&
      !l.startsWith('.closure/chapter-swipes/') &&
      !targetPaths.has(rel)
    );
  });
  const pullResult = await Pull.applyCloudSyncPull({
    projectPath: ctx.projectPath,
    localProjectId: opts.localProjectId,
    actionId,
    syncId,
    ...Pull.splitPullPayloads(downloaded),
    filesToDelete,
    nextSyncState: nextStateOf(manifest),
    onEvent: opts.onEvent,
    deps: opts.pullDeps,
  });
  return { pullResult, manifest };
}
