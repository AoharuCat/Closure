import type {
  CloudSyncBackendKind,
  CloudSyncConflictItemDto,
  CloudSyncEndpointClass,
  CloudSyncErrorCode,
  CloudSyncGitAuthMode,
  VisualAssetRecord,
  VisualContentRail,
} from '@closure/shared-contracts';

export const CLOUD_SYNC_SCHEMA_VERSION = 1 as const;
export const CLOUD_SYNC_STATE_REL_PATH = '.closure/sync-state.json' as const;
export const CLOUD_SYNC_CONFLICTS_REL_PATH = '.closure/sync-conflicts.json' as const;
export const CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH = '.closure/sync-visual-manifest.json' as const;
export const CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH = '.closure/sync-hindsight.jsonl' as const;
export const CLOUD_SYNC_GLOBAL_HINDSIGHT_KEY = 'global/author-hindsight.jsonl' as const;

export const GIT_CHUNK_THRESHOLD_BYTES = 45 * 1024 * 1024;
export const CLOUD_SYNC_GIT_MANIFEST_REL_PATH = '.closure/cloud-sync-manifest.json' as const;
export const CLOUD_SYNC_GIT_CHUNKS_INDEX_REL_PATH = '.closure/cloud-sync-chunks.json' as const;
export const CLOUD_SYNC_GIT_SWIPES_REL_PATH = '.closure/sync-swipes.json' as const;
export const CLOUD_SYNC_GIT_CHUNKS_DIR_PREFIX = '.closure/sync-chunks/' as const;
export const CLOUD_SYNC_GIT_GLOBAL_MANIFEST_REL_PATH =
  '.closure/cloud-sync-global-manifest.json' as const;
export const CLOUD_SYNC_GIT_GLOBAL_BRANCH = 'config/global' as const;

export const CLOUD_SYNC_KEY_PREFIXES = Object.freeze({
  objects: 'objects/',
  projects: 'projects/',
  snapshots: 'snapshots/',
  global: 'global/',
} as const);

export class CloudSyncError extends Error {
  readonly code: CloudSyncErrorCode;
  readonly statusCode?: number;
  readonly retryable: boolean;

  constructor(
    code: CloudSyncErrorCode,
    message: string,
    options?: { statusCode?: number; retryable?: boolean; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'CloudSyncError';
    this.code = code;
    this.statusCode = options?.statusCode;
    this.retryable = options?.retryable ?? false;
  }
}

export interface CloudObjectMeta {
  readonly key: string;
  readonly size: number;
  readonly etag?: string;
  readonly lastModified?: string;
}

export interface CloudPutResult {
  readonly etag?: string;
}

export interface CloudStorageBackend {
  readonly kind: 's3';
  testConnection(signal?: AbortSignal): Promise<{
    ok: boolean;
    latencyMs: number;
    endpointClass: CloudSyncEndpointClass;
    errorCode?: CloudSyncErrorCode;
    detail?: string;
  }>;
  headObject(key: string, signal?: AbortSignal): Promise<CloudObjectMeta | null>;
  getObject(key: string, signal?: AbortSignal): Promise<{ body: Uint8Array; etag?: string } | null>;
  putObject(
    key: string,
    body: Uint8Array,
    opts?: {
      contentType?: string;
      ifMatch?: string;
      ifNoneMatch?: '*';
      signal?: AbortSignal;
    },
  ): Promise<CloudPutResult>;
  deleteObject(key: string, signal?: AbortSignal): Promise<void>;
  listObjects(prefix: string, signal?: AbortSignal): Promise<CloudObjectMeta[]>;
}

export interface S3BackendConfig {
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  readonly prefix: string;
  readonly forcePathStyle: boolean;
  readonly allowInsecureHttp: boolean;
}

export interface S3Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export interface GitBackendConfig {
  readonly authMode: CloudSyncGitAuthMode;
  readonly repoUrl: string;
  readonly username: string;
  readonly oauthClientId?: string;
  readonly accountLogin?: string;
  readonly allowInsecureHttp: boolean;
  readonly allowPublicRepo: boolean;
}

export interface GitCredentials {
  readonly authMode: CloudSyncGitAuthMode;
  readonly username?: string;
  readonly token?: string;
}

export interface ChunkDescriptor {
  readonly index: number;
  readonly sha256: string;
  readonly size: number;
}

export interface ChunkedBlobManifest {
  readonly schemaVersion: 1;
  readonly totalSize: number;
  readonly totalSha256: string;
  readonly chunkSize: number;
  readonly chunks: readonly ChunkDescriptor[];
}

export interface SyncTreeEntry {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs?: number;
  readonly chunked?: ChunkedBlobManifest;
}

export interface SyncTreeManifest {
  readonly schemaVersion: 1;
  readonly syncId: string;
  readonly title: string;
  readonly createdAt: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly includeHindsight: boolean;
  readonly includeSwipes: boolean;
  readonly localModelOnly?: boolean;
  readonly entries: Record<string, SyncTreeEntry>;
}

export interface RemoteHeadPointer {
  readonly schemaVersion: 1;
  readonly syncId: string;
  readonly headId: string;
  readonly parentHeadId?: string;
  readonly manifestKey: string;
  readonly manifestSha256: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly localModelOnly?: boolean;
}

export interface RemoteSnapshotManifest {
  readonly schemaVersion: 1;
  readonly snapshotId: string;
  readonly syncId: string;
  readonly createdAt: string;
  readonly trigger: 'manual' | 'daily-auto';
  readonly label?: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly headId?: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly tree: SyncTreeManifest;
}

export interface LocalSyncState {
  readonly schemaVersion: 1;
  readonly syncId: string;
  readonly enabled: boolean;
  readonly autoSync: boolean;
  readonly includeHindsight: boolean;
  readonly includeSwipes: boolean;
  readonly publicCloudOverrideGranted: boolean;
  readonly lastSyncedHeadId?: string;
  readonly lastSyncedBackend?: CloudSyncBackendKind;
  readonly lastSyncedRepoHash?: string;
  readonly gitBranch?: string;
  readonly customGitRepoUrl?: string;
  readonly customGitBranch?: string;
  readonly lastSyncedAt?: string;
  readonly lastSnapshotAt?: string;
  readonly lastSnapshotDayUtc?: string;
  readonly remoteEtag?: string;
  readonly baseTree?: SyncTreeManifest;
  readonly lastErrorCode?: CloudSyncErrorCode;
  readonly lastErrorMessage?: string;
  readonly unresolvedConflicts?: readonly CloudSyncConflictItemDto[];
}

export interface VisualManifestAssetItem {
  readonly assetId: string;
  readonly sha256: string;
  readonly relativePath: string;
  readonly mimeType: VisualAssetRecord['mimeType'];
  readonly byteLength: number;
  readonly width: number;
  readonly height: number;
  readonly originKind: VisualAssetRecord['originKind'];
  readonly parentAssetId: string | null;
  readonly derivationKind: VisualAssetRecord['derivationKind'];
  readonly recipeId: string | null;
  readonly stylePackId: string | null;
  readonly sourceHash: string | null;
  readonly promptFingerprint: string | null;
  readonly ratingScope: VisualContentRail;
  readonly blurOverride: VisualAssetRecord['blurOverride'];
  readonly metadataSource: VisualAssetRecord['metadataSource'];
  readonly seed: number | null;
  readonly metadataJson: string | null;
  readonly deletedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface VisualManifestDerivationItem {
  readonly derivationId: string;
  readonly parentAssetId: string;
  readonly childAssetId: string;
  readonly derivationKind: VisualAssetRecord['derivationKind'];
  readonly operationId: string | null;
  readonly paramsJson: string | null;
  readonly createdAt: string;
}

export interface VisualManifestUseItem {
  readonly useId: string;
  readonly assetId: string;
  readonly targetKind: string;
  readonly subjectId: string;
  readonly slot: string;
  readonly stageId: string | null;
  readonly personaId: string | null;
  readonly passageAnchorHash: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface VisualManifestV1 {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly assets: readonly VisualManifestAssetItem[];
  readonly derivations: readonly VisualManifestDerivationItem[];
  readonly uses: readonly VisualManifestUseItem[];
}

export interface GlobalSyncBundleEntry {
  readonly path: string;
  readonly scope: 'preferences' | 'presetHub' | 'taskModels' | 'authorHindsight' | 'tavernCompat';
  readonly sha256: string;
  readonly size: number;
  readonly objectKey: string;
}

export interface GlobalSyncBundleManifest {
  readonly schemaVersion: 1;
  readonly bundleId: string;
  readonly parentBundleId?: string;
  readonly createdAt: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly scopes: readonly string[];
  readonly entries: readonly GlobalSyncBundleEntry[];
}

const SAFE_REMOTE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function requireSafeId(id: string, label: string): string {
  const trimmed = typeof id === 'string' ? id.trim() : '';
  if (!SAFE_REMOTE_ID_RE.test(trimmed)) {
    throw new CloudSyncError('path-unsafe', `Unsafe cloud sync ${label}: "${String(id)}"`);
  }
  return trimmed;
}

export function buildRemoteObjectKey(sha256: string): string {
  const safe = requireSafeId(sha256, 'sha256').toLowerCase();
  return `${CLOUD_SYNC_KEY_PREFIXES.objects}${safe}`;
}

export function buildRemoteProjectManifestKey(syncId: string, headId?: string): string {
  const safeSync = requireSafeId(syncId, 'syncId');
  if (headId) {
    return `${CLOUD_SYNC_KEY_PREFIXES.projects}${safeSync}/manifests/${requireSafeId(headId, 'headId')}.json`;
  }
  return `${CLOUD_SYNC_KEY_PREFIXES.projects}${safeSync}/manifest.json`;
}

export function buildRemoteProjectHeadKey(syncId: string): string {
  return `${CLOUD_SYNC_KEY_PREFIXES.projects}${requireSafeId(syncId, 'syncId')}/head.json`;
}

export function buildRemoteSnapshotKey(syncId: string, snapshotId: string): string {
  return `${CLOUD_SYNC_KEY_PREFIXES.snapshots}${requireSafeId(syncId, 'syncId')}/${requireSafeId(snapshotId, 'snapshotId')}.json`;
}

export function buildRemoteGlobalHeadKey(): string {
  return `${CLOUD_SYNC_KEY_PREFIXES.global}head.json`;
}

export function buildRemoteGlobalBundleKey(bundleId: string): string {
  return `${CLOUD_SYNC_KEY_PREFIXES.global}bundle-${requireSafeId(bundleId, 'bundleId')}.json`;
}
