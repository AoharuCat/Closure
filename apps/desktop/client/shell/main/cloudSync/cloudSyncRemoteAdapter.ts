import { createHash, randomBytes } from 'node:crypto';
import type * as C from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import * as KG from '@closure/creative-domains/cloudSync/cloudSyncKeyGuard';
import { classifyEndpoint } from '@closure/creative-domains/cloudSync/cloudSyncNetworkGuard';
import * as Snap from './cloudSyncSnapshotService';
import * as T from '@closure/creative-domains/cloudSync/types';

export interface RemoteProjectTarget {
  readonly gitBranch?: string;
  readonly customGitRepoUrl?: string;
  readonly customGitBranch?: string;
  readonly title?: string;
  readonly signal?: AbortSignal;
}
export interface RemoteDownloadEntryOptions extends RemoteProjectTarget {
  readonly headId?: string;
  readonly snapshotId?: string;
}
export interface RemoteHeadBundle {
  readonly head: T.RemoteHeadPointer;
  readonly tree: T.SyncTreeManifest;
  readonly etag?: string;
  readonly gitBranch?: string;
}
interface RemoteTransferBase {
  readonly projectPath: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly virtualEntries?: Readonly<Record<string, Uint8Array>>;
  readonly chunkSizeBytes?: number;
  readonly now?: Date;
  readonly target?: RemoteProjectTarget;
  readonly signal?: AbortSignal;
}
export interface RemotePushProjectTreeParams extends RemoteTransferBase {
  readonly state: T.LocalSyncState;
  readonly localTree: T.SyncTreeManifest;
  readonly overrideEntries?: ReadonlyMap<string, Uint8Array>;
  readonly parentHeadId?: string;
  readonly expectedEtag?: string;
  readonly ifNoneMatch?: '*';
  readonly alreadyUploaded?: boolean;
}
export interface RemotePushProjectTreeResult {
  readonly headId: string;
  readonly updatedAt: string;
  readonly etag?: string;
  readonly gitBranch?: string;
  readonly repoHash?: string;
  readonly tree: T.SyncTreeManifest;
  readonly nextState: T.LocalSyncState;
}
export interface RemoteCreateSnapshotParams extends RemoteTransferBase {
  readonly syncId: string;
  readonly tree: T.SyncTreeManifest;
  readonly trigger: 'manual' | 'daily-auto';
  readonly label?: string;
  readonly headId?: string;
  readonly retentionCount?: number;
}
export interface RemoteGlobalBundleItem {
  readonly scope: T.GlobalSyncBundleEntry['scope'];
  readonly path: string;
  readonly bytes: Uint8Array;
}
export interface RemoteGlobalBundleData {
  readonly bundleId: string;
  readonly updatedAt: string;
  readonly etag?: string;
  readonly manifest: T.GlobalSyncBundleManifest;
  readonly readEntryBytes: (entry: T.GlobalSyncBundleEntry) => Promise<Uint8Array | null>;
}
export interface RemotePushGlobalBundleParams {
  readonly items: readonly RemoteGlobalBundleItem[];
  readonly deviceId: string;
  readonly deviceName: string;
  readonly parentBundleId?: string;
  readonly expectedEtag?: string;
  readonly hadRemoteHead?: boolean;
  readonly now?: Date;
  readonly signal?: AbortSignal;
}

type SnapListOut = Promise<{ removedCount: number; snapshots: C.CloudSyncSnapshotSummaryDto[] }>;
type SnapCreateOut = Promise<{
  snapshot: C.CloudSyncSnapshotSummaryDto;
  manifest: T.RemoteSnapshotManifest;
}>;

/** Unified remote sync adapter shared across S3 and Git/GitHub backends. */
export interface CloudSyncRemoteAdapter {
  readonly kind: C.CloudSyncBackendKind;
  readonly endpoint: string;
  readonly endpointClass: C.CloudSyncEndpointClass;
  readonly repoHash?: string;
  testConnection(signal?: AbortSignal): Promise<C.CloudSyncTestConnectionResult>;
  listRemoteProjects(signal?: AbortSignal): Promise<C.CloudSyncRemoteProjectSummary[]>;
  readProjectHeadAndTree(
    syncId: string,
    target?: RemoteProjectTarget,
  ): Promise<RemoteHeadBundle | null>;
  readProjectTreeByHeadId(
    syncId: string,
    headId: string,
    target?: RemoteProjectTarget,
  ): Promise<T.SyncTreeManifest | null>;
  downloadProjectEntry(
    syncId: string,
    entry: T.SyncTreeEntry,
    opts?: RemoteDownloadEntryOptions,
  ): Promise<Uint8Array>;
  pushProjectTreeCas(params: RemotePushProjectTreeParams): Promise<RemotePushProjectTreeResult>;
  listSnapshots(
    syncId: string,
    target?: RemoteProjectTarget,
  ): Promise<C.CloudSyncSnapshotSummaryDto[]>;
  createSnapshot(params: RemoteCreateSnapshotParams): SnapCreateOut;
  readSnapshotManifest(
    syncId: string,
    snapshotId: string,
    target?: RemoteProjectTarget,
  ): Promise<T.RemoteSnapshotManifest | null>;
  deleteSnapshot(syncId: string, snapshotId: string, target?: RemoteProjectTarget): SnapListOut;
  pruneSnapshots(syncId: string, keepCount?: number, target?: RemoteProjectTarget): SnapListOut;
  readGlobalBundle(signal?: AbortSignal): Promise<RemoteGlobalBundleData | null>;
  pushGlobalBundle(
    params: RemotePushGlobalBundleParams,
  ): Promise<{ bundleId: string; updatedAt: string }>;
}

interface S3GlobalHead {
  readonly schemaVersion: 1;
  readonly bundleId: string;
  readonly bundleKey: string;
  readonly updatedAt: string;
  readonly deviceId: string;
  readonly deviceName: string;
}

const sha256Hex = (d: Uint8Array) => createHash('sha256').update(d).digest('hex');
const jsonBytes = (v: unknown) => Buffer.from(`${JSON.stringify(v, null, 2)}\n`, 'utf8');
const parseJson = <R>(b: Uint8Array) => JSON.parse(decodeFileToUtf8(Buffer.from(b))) as R;

export function isCloudSyncRemoteAdapter(
  value: CloudSyncRemoteAdapter | T.CloudStorageBackend,
): value is CloudSyncRemoteAdapter {
  return typeof (value as CloudSyncRemoteAdapter).readProjectHeadAndTree === 'function';
}

export function ensureRemoteAdapter(
  backendOrAdapter: CloudSyncRemoteAdapter | T.CloudStorageBackend,
  endpoint: string,
  endpointClass?: C.CloudSyncEndpointClass,
): CloudSyncRemoteAdapter {
  return isCloudSyncRemoteAdapter(backendOrAdapter)
    ? backendOrAdapter
    : createS3RemoteAdapter(
        backendOrAdapter,
        endpoint,
        endpointClass ?? classifyEndpoint(endpoint),
      );
}

function makeS3Ctx(
  backend: T.CloudStorageBackend,
  p: RemoteTransferBase & { overrideEntries?: ReadonlyMap<string, Uint8Array> },
): Snap.SyncTransferContext {
  const virtualEntries = p.overrideEntries?.size
    ? { ...(p.virtualEntries ?? {}), ...Object.fromEntries(p.overrideEntries) }
    : p.virtualEntries;
  return {
    backend,
    projectPath: p.projectPath,
    deviceId: p.deviceId,
    deviceName: p.deviceName,
    virtualEntries,
    chunkSizeBytes: p.chunkSizeBytes,
    now: p.now,
    signal: p.signal ?? p.target?.signal,
  };
}

/** Thin adapter delegating to S3 `CloudStorageBackend` and `cloudSyncSnapshotService`. */
export function createS3RemoteAdapter(
  backend: T.CloudStorageBackend,
  endpoint: string,
  endpointClass: C.CloudSyncEndpointClass = classifyEndpoint(endpoint),
): CloudSyncRemoteAdapter {
  return {
    kind: 's3',
    endpoint,
    endpointClass,
    testConnection: (s) => backend.testConnection(s),
    listRemoteProjects: (s) => Snap.listRemoteProjectHeads(backend, s),
    readProjectHeadAndTree: (id, t) => Snap.readRemoteHeadAndTree(backend, id, t?.signal),
    readProjectTreeByHeadId: (id, h, t) =>
      Snap.readRemoteManifestByHeadId(backend, id, h, t?.signal),
    downloadProjectEntry: (_id, e, o) => Snap.downloadEntryFromBackend(backend, e, o?.signal),
    listSnapshots: (id, t) => Snap.listRemoteSnapshots(backend, id, t?.signal),
    deleteSnapshot: (id, sid, t) => Snap.deleteRemoteSnapshot(backend, id, sid, t?.signal),
    pruneSnapshots: (id, k, t) => Snap.pruneRemoteSnapshots(backend, id, k, t?.signal),

    async pushProjectTreeCas(p) {
      let localTree = p.localTree;
      if (p.alreadyUploaded && p.overrideEntries?.size) {
        const entries: Record<string, T.SyncTreeEntry> = { ...localTree.entries };
        const upOpts = { chunkSizeBytes: p.chunkSizeBytes, signal: p.signal ?? p.target?.signal };
        for (const [rel, bytes] of p.overrideEntries.entries()) {
          const base = entries[rel] ?? {
            path: rel,
            sha256: sha256Hex(bytes),
            size: bytes.byteLength,
          };
          entries[rel] = await Snap.uploadBlobToBackend(backend, bytes, base, upOpts);
        }
        localTree = { ...localTree, entries };
      }
      const nextState = await Snap.pushProjectTreeCas(makeS3Ctx(backend, p), {
        state: { ...p.state, lastSyncedBackend: 's3' },
        localTree,
        parentHeadId: p.parentHeadId,
        expectedEtag: p.expectedEtag,
        ifNoneMatch: p.ifNoneMatch,
        alreadyUploaded: p.alreadyUploaded,
      });
      return {
        headId: nextState.lastSyncedHeadId ?? '',
        updatedAt: nextState.lastSyncedAt ?? (p.now ?? new Date()).toISOString(),
        etag: nextState.remoteEtag,
        tree: nextState.baseTree ?? localTree,
        nextState,
      };
    },

    createSnapshot: (p) =>
      Snap.createRemoteSnapshot(makeS3Ctx(backend, p), p.syncId, p.tree, p.trigger, {
        label: p.label,
        headId: p.headId,
        retentionCount: p.retentionCount,
      }),

    async readSnapshotManifest(syncId, snapshotId, target) {
      const safeSync = KG.assertSafeCloudSyncId(syncId, 'syncId');
      const safeSnap = KG.assertSafeCloudSyncId(snapshotId, 'snapshotId');
      const raw = await backend.getObject(
        T.buildRemoteSnapshotKey(safeSync, safeSnap),
        target?.signal,
      );
      if (!raw) return null;
      const m = parseJson<T.RemoteSnapshotManifest>(raw.body);
      if (!m || m.schemaVersion !== T.CLOUD_SYNC_SCHEMA_VERSION || !m.tree) {
        throw new T.CloudSyncError('integrity-mismatch', `Malformed snapshot: ${safeSnap}`);
      }
      return m;
    },

    async readGlobalBundle(signal) {
      const headObj = await backend.getObject(T.buildRemoteGlobalHeadKey(), signal);
      if (!headObj) return null;
      let head: S3GlobalHead;
      try {
        head = parseJson<S3GlobalHead>(headObj.body);
      } catch {
        return null;
      }
      if (!head?.bundleKey) return null;
      const bObj = await backend.getObject(KG.assertValidGlobalBundleKey(head.bundleKey), signal);
      if (!bObj) return null;
      return {
        bundleId: head.bundleId,
        updatedAt: head.updatedAt,
        etag: headObj.etag,
        manifest: parseJson<T.GlobalSyncBundleManifest>(bObj.body),
        async readEntryBytes(e) {
          const key = KG.assertSafeRemoteKey(e.objectKey, T.CLOUD_SYNC_KEY_PREFIXES.objects);
          const obj = await backend.getObject(key, signal);
          if (!obj) return null;
          if (sha256Hex(obj.body) !== e.sha256.toLowerCase()) {
            throw new T.CloudSyncError('integrity-mismatch', `Global checksum mismatch: ${e.path}`);
          }
          return obj.body;
        },
      };
    },

    async pushGlobalBundle(p) {
      const entries: T.GlobalSyncBundleEntry[] = [];
      const scopes = new Set<string>();
      for (const item of p.items) {
        const sha256 = sha256Hex(item.bytes);
        const objectKey = T.buildRemoteObjectKey(sha256);
        if (!(await backend.headObject(objectKey, p.signal))) {
          await backend.putObject(objectKey, item.bytes, {
            contentType: 'application/octet-stream',
            signal: p.signal,
          });
        }
        entries.push({
          path: item.path,
          scope: item.scope,
          sha256,
          size: item.bytes.byteLength,
          objectKey,
        });
        scopes.add(item.scope);
      }
      const bundleId = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
      const bundleKey = T.buildRemoteGlobalBundleKey(bundleId);
      const updatedAt = (p.now ?? new Date()).toISOString();
      const putJson = (k: string, v: unknown, o?: { ifMatch?: string; ifNoneMatch?: '*' }) =>
        backend.putObject(k, jsonBytes(v), {
          contentType: 'application/json',
          ...o,
          signal: p.signal,
        });
      const manifest: T.GlobalSyncBundleManifest = {
        schemaVersion: T.CLOUD_SYNC_SCHEMA_VERSION,
        bundleId,
        createdAt: updatedAt,
        deviceId: p.deviceId,
        deviceName: p.deviceName,
        scopes: [...scopes].sort(),
        entries,
        ...(p.parentBundleId ? { parentBundleId: p.parentBundleId } : {}),
      };
      await putJson(bundleKey, manifest, { ifNoneMatch: '*' });
      const head: S3GlobalHead = {
        schemaVersion: T.CLOUD_SYNC_SCHEMA_VERSION,
        bundleId,
        bundleKey,
        updatedAt,
        deviceId: p.deviceId,
        deviceName: p.deviceName,
      };
      const cas = !p.hadRemoteHead
        ? { ifNoneMatch: '*' as const }
        : p.expectedEtag
          ? { ifMatch: p.expectedEtag }
          : undefined;
      await putJson(T.buildRemoteGlobalHeadKey(), head, cas);
      return { bundleId, updatedAt };
    },
  };
}
