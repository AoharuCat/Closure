import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import * as C from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import { resolveClosureConfigDir, resolveClosureDataDir } from '../bootstrap/closureUserDirs';
import { isSensitiveCustomHeader, readRedactedModelConfigFromDisk } from '../ipc/configIpc';
import {
  acquireGlobalHindsightDbForRead,
  openGlobalHindsightDb,
  openProjectHindsightDb,
} from '../runtime/hindsight/store';
import { assertNoSecretLeakInDto } from '../security/strictSecretVault';
import {
  LOCAL_ONLY_PREFERENCE_KEYS,
  assertSafeCloudSyncId,
  assertSafeRemoteKey,
  assertValidGlobalBundleKey,
  assertValidGlobalPullEntryPath,
  assertValidProjectManifestKey,
  extractPortablePreferencesYaml,
  mergePortablePreferencesYaml,
  sanitizeCloneDirectoryName,
} from './cloudSyncKeyGuard';
import { classifyEndpoint } from './cloudSyncNetworkGuard';
import {
  allocateLocalProjectIdDefault,
  resolveProjectHindsightAllowAdult,
} from './cloudSyncPolicyGuard';
import * as Pull from './cloudSyncPullApplier';
import { downloadEntryFromBackend } from './cloudSyncSnapshotService';
import { CLOUD_SYNC_FORBIDDEN_DTO_KEYS, type StoredCloudSyncConfig } from './cloudSyncVaultStore';
import { exportHindsightToJsonl, importHindsightFromJsonl } from './hindsightJsonlCodec';
import {
  assertNoSymlinkPath,
  assertPortablePathSafe,
  normalizePortablePath,
} from './portablePathRules';
import * as Tree from './portableSyncTree';
import { mergeAndWriteChapterSwipesJson } from './swipesSyncCodec';
import * as T from './types';

export { LOCAL_ONLY_PREFERENCE_KEYS, extractPortablePreferencesYaml, mergePortablePreferencesYaml };

const TAVERN_SUBDIRS = new Set(['presets', 'regex-sets', 'scripts']);
const TAVERN_ROOT_FILES = new Set(['role-routing-matrix.json']);
const PREFS_REL = 'user/preferences.yaml';
const TASK_MODELS_REL = 'model/task-models.yaml';
const MODEL_SKELETON_REL = 'model/redacted-model-skeleton.json';

interface GlobalHeadPointer {
  readonly schemaVersion: 1;
  readonly bundleId: string;
  readonly bundleKey: string;
  readonly updatedAt: string;
  readonly deviceId: string;
  readonly deviceName: string;
}

export interface CloudSyncGlobalServiceDeps {
  readonly configDir?: string;
  readonly dataDir?: string;
  readonly tavernDir?: string;
  readonly globalHindsightDbPath?: string;
  readonly readRedactedModelConfig?: () => C.ModelConfig;
}

const sha256Hex = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

function writeAtomicSafe(target: string, data: Uint8Array | string): void {
  assertNoSymlinkPath(target);
  const dir = path.dirname(target);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  if (typeof data === 'string') atomicWriteFileSync(target, data, 'utf8');
  else atomicWriteFileSync(target, Buffer.from(data));
}

export function buildRedactedModelSkeleton(mc: C.ModelConfig): Record<string, unknown> {
  const keys = (mc.keys ?? []).map((k) => {
    const safeHeaders: Record<string, string> = {};
    if (k.customHeaders && typeof k.customHeaders === 'object') {
      for (const [n, v] of Object.entries(k.customHeaders)) {
        if (!isSensitiveCustomHeader(n, String(v ?? ''))) safeHeaders[n] = String(v ?? '');
      }
    }
    const { apiKey: _k, customHeaders: _h, ...rest } = k as unknown as Record<string, unknown>;
    return {
      ...rest,
      ...(Object.keys(safeHeaders).length > 0 ? { customHeaders: safeHeaders } : {}),
    };
  });
  const skeleton: Record<string, unknown> = {
    ...mc,
    schemaVersion: T.CLOUD_SYNC_SCHEMA_VERSION,
    keys,
  };
  assertNoSecretLeakInDto(skeleton, { forbiddenKeys: CLOUD_SYNC_FORBIDDEN_DTO_KEYS });
  return skeleton;
}

function walkDir(
  baseDir: string,
  cur: string,
  prefix: string,
  keep: (rel: string) => boolean,
  out: Array<{ rel: string; bytes: Uint8Array }>,
): void {
  if (!existsSync(cur)) return;
  for (const d of readdirSync(cur, { withFileTypes: true })) {
    if (d.isSymbolicLink()) continue;
    const abs = path.join(cur, d.name);
    const rel = normalizePortablePath(path.relative(baseDir, abs));
    if (d.isDirectory()) walkDir(baseDir, abs, prefix, keep, out);
    else if (d.isFile() && keep(rel)) {
      const full = assertPortablePathSafe(normalizePortablePath(`${prefix}/${rel}`));
      out.push({ rel: full, bytes: readFileSync(abs) });
    }
  }
}

function resolveDirs(deps?: CloudSyncGlobalServiceDeps) {
  const configDir = path.resolve(deps?.configDir ?? resolveClosureConfigDir());
  const dataDir = path.resolve(deps?.dataDir ?? resolveClosureDataDir());
  return {
    configDir,
    tavernDir: path.resolve(deps?.tavernDir ?? path.join(dataDir, 'tavern-compat')),
  };
}

function collectLocalScopes(scopes: C.CloudSyncGlobalScopes, deps?: CloudSyncGlobalServiceDeps) {
  const { configDir, tavernDir } = resolveDirs(deps);
  const items: Array<{ scope: T.GlobalSyncBundleEntry['scope']; path: string; bytes: Uint8Array }> =
    [];
  const addWalk = (
    scope: T.GlobalSyncBundleEntry['scope'],
    dir: string,
    prefix: string,
    keep: (r: string) => boolean,
  ) => {
    const tmp: Array<{ rel: string; bytes: Uint8Array }> = [];
    walkDir(dir, dir, prefix, keep, tmp);
    for (const c of tmp) items.push({ scope, path: c.rel, bytes: c.bytes });
  };

  if (scopes.preferences) {
    const p = path.join(configDir, 'user', 'preferences.yaml');
    if (existsSync(p)) {
      assertNoSymlinkPath(p);
      const portable = extractPortablePreferencesYaml(decodeFileToUtf8(readFileSync(p)));
      if (portable.trim())
        items.push({ scope: 'preferences', path: PREFS_REL, bytes: Buffer.from(portable, 'utf8') });
    }
  }
  if (scopes.presetHub)
    addWalk(
      'presetHub',
      path.join(configDir, 'preset-hub'),
      'preset-hub',
      (r) => !r.startsWith('.') && !r.endsWith('.tmp'),
    );
  if (scopes.taskModels) {
    const tm = path.join(configDir, 'model', 'task-models.yaml');
    if (existsSync(tm)) {
      assertNoSymlinkPath(tm);
      items.push({ scope: 'taskModels', path: TASK_MODELS_REL, bytes: readFileSync(tm) });
    }
    addWalk(
      'taskModels',
      path.join(configDir, 'model', 'task-model-presets'),
      'model/task-model-presets',
      (r) => /\.ya?ml$/i.test(r),
    );
    try {
      const skel = buildRedactedModelSkeleton(
        (deps?.readRedactedModelConfig ?? readRedactedModelConfigFromDisk)(),
      );
      items.push({
        scope: 'taskModels',
        path: MODEL_SKELETON_REL,
        bytes: Buffer.from(`${JSON.stringify(skel, null, 2)}\n`, 'utf8'),
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'StrictSecretVaultError') {
        throw new T.CloudSyncError('auth-failed', `Secret leak in model skeleton: ${err.message}`, {
          cause: err,
        });
      }
    }
  }
  if (scopes.authorHindsight) {
    const reader = acquireGlobalHindsightDbForRead(deps?.globalHindsightDbPath);
    if (reader) {
      try {
        const jsonl = exportHindsightToJsonl(reader.db, { allowAdult: false });
        if (jsonl.trim())
          items.push({
            scope: 'authorHindsight',
            path: T.CLOUD_SYNC_GLOBAL_HINDSIGHT_KEY,
            bytes: Buffer.from(jsonl, 'utf8'),
          });
      } finally {
        reader.dispose();
      }
    }
  }
  if (scopes.tavernCompat && existsSync(tavernDir)) {
    addWalk('tavernCompat', tavernDir, 'tavern-compat', (r) => {
      const p = r.split('/');
      return p.length === 1
        ? TAVERN_ROOT_FILES.has(p[0]!)
        : p.length === 2 && TAVERN_SUBDIRS.has(p[0]!) && p[1]!.toLowerCase().endsWith('.json');
    });
  }
  return items;
}

function applyPulledEntry(
  entry: T.GlobalSyncBundleEntry,
  bytes: Uint8Array,
  deps?: CloudSyncGlobalServiceDeps,
) {
  const rel = assertValidGlobalPullEntryPath(
    entry.scope,
    assertPortablePathSafe(entry.path),
    TAVERN_ROOT_FILES,
    TAVERN_SUBDIRS,
  );
  const { configDir, tavernDir } = resolveDirs(deps);
  if (entry.scope === 'preferences') {
    const t = path.join(configDir, 'user', 'preferences.yaml');
    const prev = existsSync(t) ? decodeFileToUtf8(readFileSync(t)) : '';
    writeAtomicSafe(t, mergePortablePreferencesYaml(prev, decodeFileToUtf8(Buffer.from(bytes))));
  } else if (entry.scope === 'authorHindsight') {
    importHindsightFromJsonl(
      openGlobalHindsightDb(deps?.globalHindsightDbPath),
      decodeFileToUtf8(Buffer.from(bytes)),
      { allowAdult: false },
    );
  } else if (entry.scope === 'taskModels' && rel === MODEL_SKELETON_REL) {
    assertNoSecretLeakInDto(JSON.parse(decodeFileToUtf8(Buffer.from(bytes))), {
      forbiddenKeys: CLOUD_SYNC_FORBIDDEN_DTO_KEYS,
    });
    writeAtomicSafe(path.join(configDir, 'model', 'redacted-model-skeleton.remote.json'), bytes);
  } else if (entry.scope === 'tavernCompat') {
    writeAtomicSafe(path.join(tavernDir, rel.slice('tavern-compat/'.length)), bytes);
  } else {
    writeAtomicSafe(path.join(configDir, rel), bytes);
  }
}

export async function syncGlobalConfiguration(
  backend: T.CloudStorageBackend,
  config: {
    readonly globalScopes: C.CloudSyncGlobalScopes;
    readonly deviceId: string;
    readonly deviceName: string;
  },
  direction: C.CloudSyncDirection = 'auto',
  deps?: CloudSyncGlobalServiceDeps,
  signal?: AbortSignal,
): Promise<C.CloudSyncGlobalSyncResult> {
  const scopes = config.globalScopes;
  const pushed = new Set<string>();
  const pulled = new Set<string>();
  const headKey = T.buildRemoteGlobalHeadKey();
  const headObj = await backend.getObject(headKey, signal);
  let remoteHead: GlobalHeadPointer | null = null;
  if (headObj) {
    try {
      remoteHead = JSON.parse(decodeFileToUtf8(Buffer.from(headObj.body))) as GlobalHeadPointer;
    } catch {
      /* ignore */
    }
  }
  if ((direction === 'pull' || direction === 'auto') && remoteHead) {
    const bundleKey = assertValidGlobalBundleKey(remoteHead.bundleKey);
    const bObj = await backend.getObject(bundleKey, signal);
    if (bObj) {
      const bundle = JSON.parse(
        decodeFileToUtf8(Buffer.from(bObj.body)),
      ) as T.GlobalSyncBundleManifest;
      for (const e of bundle.entries) {
        if (!scopes[e.scope]) continue;
        const safeObjKey = assertSafeRemoteKey(e.objectKey, T.CLOUD_SYNC_KEY_PREFIXES.objects);
        const obj = await backend.getObject(safeObjKey, signal);
        if (!obj) continue;
        if (sha256Hex(obj.body) !== e.sha256.toLowerCase()) {
          throw new T.CloudSyncError('integrity-mismatch', `Global checksum mismatch: ${e.path}`);
        }
        applyPulledEntry(e, obj.body, deps);
        pulled.add(e.scope);
      }
    }
  }
  if (direction === 'push' || direction === 'auto') {
    const entries: T.GlobalSyncBundleEntry[] = [];
    for (const item of collectLocalScopes(scopes, deps)) {
      const sha256 = sha256Hex(item.bytes);
      const objectKey = T.buildRemoteObjectKey(sha256);
      if (!(await backend.headObject(objectKey, signal))) {
        await backend.putObject(objectKey, item.bytes, {
          contentType: 'application/octet-stream',
          signal,
        });
      }
      entries.push({
        path: item.path,
        scope: item.scope,
        sha256,
        size: item.bytes.byteLength,
        objectKey,
      });
      pushed.add(item.scope);
    }
    const bundleId = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
    const bundleKey = T.buildRemoteGlobalBundleKey(bundleId);
    const nowIso = new Date().toISOString();
    const putJson = (k: string, v: unknown, o?: { ifMatch?: string; ifNoneMatch?: '*' }) =>
      backend.putObject(k, Buffer.from(`${JSON.stringify(v, null, 2)}\n`, 'utf8'), {
        contentType: 'application/json',
        ...o,
        signal,
      });
    await putJson(
      bundleKey,
      {
        schemaVersion: T.CLOUD_SYNC_SCHEMA_VERSION,
        bundleId,
        createdAt: nowIso,
        deviceId: config.deviceId,
        deviceName: config.deviceName,
        scopes: [...pushed].sort(),
        entries,
        ...(remoteHead?.bundleId ? { parentBundleId: remoteHead.bundleId } : {}),
      } satisfies T.GlobalSyncBundleManifest,
      { ifNoneMatch: '*' },
    );
    await putJson(
      headKey,
      {
        schemaVersion: T.CLOUD_SYNC_SCHEMA_VERSION,
        bundleId,
        bundleKey,
        updatedAt: nowIso,
        deviceId: config.deviceId,
        deviceName: config.deviceName,
      } satisfies GlobalHeadPointer,
      !headObj ? { ifNoneMatch: '*' } : headObj.etag ? { ifMatch: headObj.etag } : undefined,
    );
  }
  return {
    ok: true,
    direction,
    updatedAt: new Date().toISOString(),
    pushedScopes: [...pushed].sort(),
    pulledScopes: [...pulled].sort(),
  };
}

export async function runGlobalSyncWithStore(
  vaultStore: { writeConfig(cfg: StoredCloudSyncConfig): void },
  backend: T.CloudStorageBackend,
  config: StoredCloudSyncConfig,
  direction: C.CloudSyncDirection,
  deps: CloudSyncGlobalServiceDeps | undefined,
  emit: (ev: C.CloudSyncPushEvent) => void,
  nowIso: () => string,
  signal?: AbortSignal,
): Promise<C.CloudSyncGlobalSyncResult> {
  emit({ scope: 'global', state: 'syncing', phase: 'global', updatedAt: nowIso() });
  try {
    const res = await syncGlobalConfiguration(backend, config, direction, deps, signal);
    vaultStore.writeConfig({
      ...config,
      lastGlobalSyncAt: res.updatedAt,
      lastErrorCode: undefined,
      lastErrorMessage: undefined,
    });
    emit({ scope: 'global', state: 'idle', updatedAt: res.updatedAt });
    return res;
  } catch (err) {
    const errorCode: C.CloudSyncErrorCode = err instanceof T.CloudSyncError ? err.code : 'unknown';
    const errorMessage = err instanceof Error ? err.message : String(err);
    vaultStore.writeConfig({ ...config, lastErrorCode: errorCode, lastErrorMessage: errorMessage });
    emit({ scope: 'global', state: 'error', errorCode, errorMessage, updatedAt: nowIso() });
    throw err;
  }
}

/** Clones a remote project into a new local directory and assigns a fresh local 5-digit projectId. */
export async function cloneRemoteProjectFromBackend(opts: {
  readonly backend: T.CloudStorageBackend;
  readonly endpoint: string;
  readonly autoSync: boolean;
  readonly projectsRoot: string;
  readonly syncId: string;
  readonly targetName?: string;
  readonly allowLocalModelOnlyPublicCloud?: boolean;
  readonly confirmToken?: string;
  readonly allocateLocalProjectId?: (projectPath: string, title: string) => string;
  readonly backfillVisuals?: (projectId: string, manifest: T.VisualManifestV1) => void;
  readonly nowIso: string;
  readonly signal?: AbortSignal;
}): Promise<C.CloudSyncCloneProjectResult> {
  const syncId = assertSafeCloudSyncId(opts.syncId, 'syncId');
  const headObj = await opts.backend.getObject(T.buildRemoteProjectHeadKey(syncId), opts.signal);
  if (!headObj) throw new T.CloudSyncError('not-configured', `Remote project not found: ${syncId}`);
  const head = JSON.parse(decodeFileToUtf8(Buffer.from(headObj.body))) as T.RemoteHeadPointer;
  const publicCloudOverride =
    opts.allowLocalModelOnlyPublicCloud === true &&
    opts.confirmToken === C.LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN;
  if (
    head.localModelOnly &&
    classifyEndpoint(opts.endpoint) === 'public-cloud' &&
    !publicCloudOverride
  ) {
    throw new T.CloudSyncError(
      'local-only-public-cloud-blocked',
      'Explicit confirmation token required to clone a localModelOnly project from public cloud.',
    );
  }
  const manifestKey = assertValidProjectManifestKey(syncId, head.manifestKey);
  const mObj = await opts.backend.getObject(manifestKey, opts.signal);
  if (!mObj) throw new T.CloudSyncError('integrity-mismatch', `Missing manifest: ${syncId}`);
  const tree = JSON.parse(decodeFileToUtf8(Buffer.from(mObj.body))) as T.SyncTreeManifest;

  const baseRoot = path.resolve(opts.projectsRoot);
  if (!existsSync(baseRoot)) mkdirSync(baseRoot, { recursive: true });
  const dirBase = sanitizeCloneDirectoryName(opts.targetName?.trim() || head.title || syncId);
  let targetDir = path.join(baseRoot, dirBase);
  for (let i = 1; existsSync(targetDir); i += 1) targetDir = path.join(baseRoot, `${dirBase}-${i}`);
  mkdirSync(targetDir, { recursive: true });

  const localId = allocateLocalProjectIdDefault(
    targetDir,
    opts.targetName?.trim() || head.title || dirBase,
    opts.allocateLocalProjectId,
  );
  const downloaded = new Map<string, Uint8Array>();
  for (const [rel, entry] of Object.entries(tree.entries)) {
    downloaded.set(
      assertPortablePathSafe(rel),
      await downloadEntryFromBackend(opts.backend, entry, opts.signal),
    );
  }
  const parts = Pull.splitPullPayloads(downloaded);
  for (const [rel, bytes] of parts.filesToWrite.entries()) {
    const abs = path.join(targetDir, rel);
    const content =
      rel.toLowerCase() === 'project.yaml'
        ? Tree.applyLocalProjectIdToYaml(decodeFileToUtf8(Buffer.from(bytes)), localId)
        : bytes;
    writeAtomicSafe(abs, content);
  }
  if (parts.hindsightJsonl?.trim()) {
    const allowAdult = resolveProjectHindsightAllowAdult(targetDir);
    importHindsightFromJsonl(openProjectHindsightDb(targetDir), parts.hindsightJsonl, {
      allowAdult,
    });
  }
  for (const [chId, json] of parts.swipesByChapter.entries())
    mergeAndWriteChapterSwipesJson(targetDir, chId, json);
  if (parts.visualManifest)
    (opts.backfillVisuals ?? Pull.backfillVisualManifestToRegistry)(localId, parts.visualManifest);

  Tree.writeLocalSyncState(targetDir, {
    schemaVersion: T.CLOUD_SYNC_SCHEMA_VERSION,
    syncId,
    enabled: true,
    autoSync: opts.autoSync,
    includeHindsight: tree.includeHindsight,
    includeSwipes: tree.includeSwipes,
    publicCloudOverrideGranted: publicCloudOverride,
    lastSyncedHeadId: head.headId,
    lastSyncedAt: opts.nowIso,
    remoteEtag: headObj.etag,
    baseTree: tree,
  });
  return { ok: true, projectPath: targetDir, projectId: localId, syncId };
}
