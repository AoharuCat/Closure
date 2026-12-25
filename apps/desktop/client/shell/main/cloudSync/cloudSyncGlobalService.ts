import path from 'node:path';
import * as C from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '@closure/shared-contracts/fs/decodeText';
import {
  resolveClosureConfigDir,
  resolveClosureDataDir,
} from '@closure/shell-core/bootstrap/closureUserDirs';
import {
  atomicWriteFileAsync,
  ensureDirAsync,
  existsAsync,
  readBufferOrNullAsync,
  readDirEntriesAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import { isSensitiveCustomHeader } from '@closure/shell-core/config/modelKeyFileReader';
import { readRedactedModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import {
  acquireGlobalHindsightDbForRead,
  openGlobalHindsightDb,
  openProjectHindsightDb,
} from '@closure/storage-engine/runtime/hindsight/store';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import {
  LOCAL_ONLY_PREFERENCE_KEYS,
  assertSafeCloudSyncId,
  assertValidGlobalPullEntryPath,
  extractPortablePreferencesYaml,
  mergePortablePreferencesYaml,
  sanitizeCloneDirectoryName,
} from '@closure/creative-domains/cloudSync/cloudSyncKeyGuard';
import { classifyEndpoint } from '@closure/creative-domains/cloudSync/cloudSyncNetworkGuard';
import {
  allocateLocalProjectIdDefault,
  resolveProjectHindsightAllowAdult,
} from '@closure/creative-domains/cloudSync/cloudSyncPolicyGuard';
import * as Pull from './cloudSyncPullApplier';
import { type CloudSyncRemoteAdapter, ensureRemoteAdapter } from './cloudSyncRemoteAdapter';
import { CLOUD_SYNC_FORBIDDEN_DTO_KEYS, type StoredCloudSyncConfig } from '@closure/creative-domains/cloudSync/cloudSyncVaultStore';
import { redactGitSecrets } from '@closure/creative-domains/cloudSync/gitHttpClient';
import { exportHindsightToJsonl, importHindsightFromJsonl } from '@closure/creative-domains/cloudSync/hindsightJsonlCodec';
import {
  assertNoSymlinkPath,
  assertPortablePathSafe,
  normalizePortablePath,
} from '@closure/creative-domains/cloudSync/portablePathRules';
import * as Tree from '@closure/creative-domains/cloudSync/portableSyncTree';
import { mergeAndWriteChapterSwipesJson } from '@closure/creative-domains/cloudSync/swipesSyncCodec';
import * as T from '@closure/creative-domains/cloudSync/types';

export { LOCAL_ONLY_PREFERENCE_KEYS, extractPortablePreferencesYaml, mergePortablePreferencesYaml };

const TAVERN_SUBDIRS = new Set(['presets', 'regex-sets', 'scripts']);
const TAVERN_ROOT_FILES = new Set(['role-routing-matrix.json']);
const PREFS_REL = 'user/preferences.yaml';
const TASK_MODELS_REL = 'model/task-models.yaml';
const MODEL_SKELETON_REL = 'model/redacted-model-skeleton.json';

export interface CloudSyncGlobalServiceDeps {
  readonly configDir?: string;
  readonly dataDir?: string;
  readonly tavernDir?: string;
  readonly globalHindsightDbPath?: string;
  readonly readRedactedModelConfig?: () => C.ModelConfig;
}

async function writeAtomicSafeAsync(target: string, data: Uint8Array | string): Promise<void> {
  assertNoSymlinkPath(target);
  await ensureDirAsync(path.dirname(target));
  if (typeof data === 'string') await atomicWriteFileAsync(target, data, 'utf8');
  else await atomicWriteFileAsync(target, Buffer.from(data));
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

async function walkDirAsync(
  baseDir: string,
  cur: string,
  prefix: string,
  keep: (rel: string) => boolean,
  out: Array<{ rel: string; bytes: Uint8Array }>,
): Promise<void> {
  for (const d of await readDirEntriesAsync(cur)) {
    if (d.isSymbolicLink()) continue;
    const abs = path.join(cur, d.name);
    const rel = normalizePortablePath(path.relative(baseDir, abs));
    if (d.isDirectory()) await walkDirAsync(baseDir, abs, prefix, keep, out);
    else if (d.isFile() && keep(rel)) {
      const full = assertPortablePathSafe(normalizePortablePath(`${prefix}/${rel}`));
      const bytes = await readBufferOrNullAsync(abs);
      if (bytes) out.push({ rel: full, bytes });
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

async function collectLocalScopesAsync(
  scopes: C.CloudSyncGlobalScopes,
  deps?: CloudSyncGlobalServiceDeps,
) {
  const { configDir, tavernDir } = resolveDirs(deps);
  const items: Array<{ scope: T.GlobalSyncBundleEntry['scope']; path: string; bytes: Uint8Array }> =
    [];
  const addWalk = async (
    scope: T.GlobalSyncBundleEntry['scope'],
    dir: string,
    prefix: string,
    keep: (r: string) => boolean,
  ) => {
    const tmp: Array<{ rel: string; bytes: Uint8Array }> = [];
    await walkDirAsync(dir, dir, prefix, keep, tmp);
    for (const c of tmp) items.push({ scope, path: c.rel, bytes: c.bytes });
  };

  if (scopes.preferences) {
    const p = path.join(configDir, 'user', 'preferences.yaml');
    if (await existsAsync(p)) {
      assertNoSymlinkPath(p);
      const bytes = await readBufferOrNullAsync(p);
      const portable = bytes ? extractPortablePreferencesYaml(decodeFileToUtf8(bytes)) : '';
      if (portable.trim())
        items.push({ scope: 'preferences', path: PREFS_REL, bytes: Buffer.from(portable, 'utf8') });
    }
  }
  if (scopes.presetHub)
    await addWalk(
      'presetHub',
      path.join(configDir, 'preset-hub'),
      'preset-hub',
      (r) => !r.startsWith('.') && !r.endsWith('.tmp'),
    );
  if (scopes.taskModels) {
    const tm = path.join(configDir, 'model', 'task-models.yaml');
    if (await existsAsync(tm)) {
      assertNoSymlinkPath(tm);
      const bytes = await readBufferOrNullAsync(tm);
      if (bytes) items.push({ scope: 'taskModels', path: TASK_MODELS_REL, bytes });
    }
    await addWalk(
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
  if (scopes.tavernCompat && (await existsAsync(tavernDir))) {
    await addWalk('tavernCompat', tavernDir, 'tavern-compat', (r) => {
      const p = r.split('/');
      return p.length === 1
        ? TAVERN_ROOT_FILES.has(p[0]!)
        : p.length === 2 && TAVERN_SUBDIRS.has(p[0]!) && p[1]!.toLowerCase().endsWith('.json');
    });
  }
  return items;
}

async function applyPulledEntryAsync(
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
    const prevBytes = await readBufferOrNullAsync(t);
    const prev = prevBytes ? decodeFileToUtf8(prevBytes) : '';
    await writeAtomicSafeAsync(
      t,
      mergePortablePreferencesYaml(prev, decodeFileToUtf8(Buffer.from(bytes))),
    );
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
    await writeAtomicSafeAsync(
      path.join(configDir, 'model', 'redacted-model-skeleton.remote.json'),
      bytes,
    );
  } else if (entry.scope === 'tavernCompat') {
    await writeAtomicSafeAsync(path.join(tavernDir, rel.slice('tavern-compat/'.length)), bytes);
  } else {
    await writeAtomicSafeAsync(path.join(configDir, rel), bytes);
  }
}

export async function syncGlobalConfiguration(
  backendOrAdapter: CloudSyncRemoteAdapter | T.CloudStorageBackend,
  config: {
    readonly globalScopes: C.CloudSyncGlobalScopes;
    readonly deviceId: string;
    readonly deviceName: string;
  },
  direction: C.CloudSyncDirection = 'auto',
  deps?: CloudSyncGlobalServiceDeps,
  signal?: AbortSignal,
): Promise<C.CloudSyncGlobalSyncResult> {
  const adapter = ensureRemoteAdapter(backendOrAdapter, '');
  const scopes = config.globalScopes;
  const pushed = new Set<string>();
  const pulled = new Set<string>();
  const remote = await adapter.readGlobalBundle(signal);
  if ((direction === 'pull' || direction === 'auto') && remote) {
    for (const e of remote.manifest.entries) {
      if (!scopes[e.scope]) continue;
      const bytes = await remote.readEntryBytes(e);
      if (!bytes) continue;
      await applyPulledEntryAsync(e, bytes, deps);
      pulled.add(e.scope);
    }
  }
  if (direction === 'push' || direction === 'auto') {
    const items = await collectLocalScopesAsync(scopes, deps);
    for (const item of items) pushed.add(item.scope);
    await adapter.pushGlobalBundle({
      items,
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      parentBundleId: remote?.bundleId,
      expectedEtag: remote?.etag,
      hadRemoteHead: Boolean(remote),
      signal,
    });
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
  backend: CloudSyncRemoteAdapter | T.CloudStorageBackend,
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
    const errorMessage = redactGitSecrets(err instanceof Error ? err.message : String(err));
    vaultStore.writeConfig({ ...config, lastErrorCode: errorCode, lastErrorMessage: errorMessage });
    emit({ scope: 'global', state: 'error', errorCode, errorMessage, updatedAt: nowIso() });
    throw err;
  }
}

/** Clones a remote project into a new local directory and assigns a fresh local 5-digit projectId. */
export async function cloneRemoteProjectFromBackend(opts: {
  readonly backend: CloudSyncRemoteAdapter | T.CloudStorageBackend;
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
  const adapter = ensureRemoteAdapter(opts.backend, opts.endpoint);
  const bundle = await adapter.readProjectHeadAndTree(syncId, { signal: opts.signal });
  if (!bundle) throw new T.CloudSyncError('not-configured', `Remote project not found: ${syncId}`);
  const { head, tree } = bundle;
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

  const baseRoot = path.resolve(opts.projectsRoot);
  await ensureDirAsync(baseRoot);
  const dirBase = sanitizeCloneDirectoryName(opts.targetName?.trim() || head.title || syncId);
  let targetDir = path.join(baseRoot, dirBase);
  for (let i = 1; await existsAsync(targetDir); i += 1)
    targetDir = path.join(baseRoot, `${dirBase}-${i}`);
  await ensureDirAsync(targetDir);

  const localId = allocateLocalProjectIdDefault(
    targetDir,
    opts.targetName?.trim() || head.title || dirBase,
    opts.allocateLocalProjectId,
  );
  const downloaded = new Map<string, Uint8Array>();
  for (const [rel, entry] of Object.entries(tree.entries)) {
    downloaded.set(
      assertPortablePathSafe(rel),
      await adapter.downloadProjectEntry(syncId, entry, {
        headId: head.headId,
        gitBranch: bundle.gitBranch,
        signal: opts.signal,
      }),
    );
  }
  const parts = Pull.splitPullPayloads(downloaded);
  for (const [rel, bytes] of parts.filesToWrite.entries()) {
    const abs = path.join(targetDir, rel);
    const content =
      rel.toLowerCase() === 'project.yaml'
        ? Tree.applyLocalProjectIdToYaml(decodeFileToUtf8(Buffer.from(bytes)), localId)
        : bytes;
    await writeAtomicSafeAsync(abs, content);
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
    lastSyncedBackend: adapter.kind,
    ...(adapter.repoHash ? { lastSyncedRepoHash: adapter.repoHash } : {}),
    ...(bundle.gitBranch ? { gitBranch: bundle.gitBranch } : {}),
    lastSyncedAt: opts.nowIso,
    remoteEtag: bundle.etag,
    baseTree: tree,
  });
  return { ok: true, projectPath: targetDir, projectId: localId, syncId };
}
