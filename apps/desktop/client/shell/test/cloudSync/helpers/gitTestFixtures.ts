import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  ALLOW_PUBLIC_GIT_REPO_CONFIRM_TOKEN,
  CloudSyncGlobalScopes,
} from '@closure/shared-contracts';
import {
  CloudSyncEngine,
  type CloudSyncEngineOptions,
} from '../../../main/cloudSync/cloudSyncEngine';
import type { PullApplierDeps } from '../../../main/cloudSync/cloudSyncPullApplier';
import { CloudSyncVaultStore } from '@closure/creative-domains/cloudSync/cloudSyncVaultStore';
import {
  type CloudObjectMeta,
  type CloudPutResult,
  type CloudStorageBackend,
  CloudSyncError,
} from '@closure/creative-domains/cloudSync/types';
import {
  type StrictSecretVault,
  createStrictSecretVault,
} from '@closure/shell-core/security/strictSecretVault';

export const DEFAULT_TEST_SCOPES: CloudSyncGlobalScopes = {
  preferences: true,
  presetHub: true,
  taskModels: true,
  authorHindsight: false,
  tavernCompat: false,
};

export const sha256Hex = (data: Uint8Array | string): string =>
  createHash('sha256').update(data).digest('hex');

export function makeTempDir(bucket: string[], prefix = 'closure-git-sync-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  bucket.push(dir);
  return dir;
}

export async function cleanupTempDirs(bucket: string[]): Promise<void> {
  while (bucket.length > 0) {
    await fs.promises.rm(bucket.pop()!, { recursive: true, force: true });
  }
}

export function createFakeVault(available = true): StrictSecretVault {
  return createStrictSecretVault({
    storage: {
      isEncryptionAvailable: () => available,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptString: (buf: Buffer) => {
        const s = buf.toString('utf8');
        if (!s.startsWith('enc:')) throw new Error('corrupt ciphertext');
        return s.slice(4);
      },
    },
  });
}

export function createNoopPullDeps(): PullApplierDeps {
  const okAtlas = {
    present: false,
    valid: true,
    revision: null,
    sessionEpoch: 1,
    validationDiagnostics: [],
    danglingStoryChanges: [],
    clearedStaleSyncConflicts: 0,
    notifiedUi: false,
  };
  return {
    sealBackupScheduler: (owner) =>
      owner.attach('backup', { assertSealed() {}, async drain() {}, release() {} }),
    sealAtlas: () => ({ invalidateSessionRevision: () => 1, release() {} }),
    withLock: async (_p, fn) => fn(),
    captureChapterHashes: () => new Map(),
    unwatchProject: () => false,
    watchProject: () => {},
    stopDerivedWatchers: async () => {},
    startDerivedWatchers: () => {},
    cancelDerivedBus: async () => {},
    drainAndCloseDeepInquiry: async () => {},
    closeProjectSqlite: () => {},
    isGitRepo: async () => true,
    createPrePullGitNode: async () => ({ oid: 'pre-pull-oid-001' }),
    assertWritablePath: () => {},
    invalidateCaches: () => {},
    reconcileAtlas: async () => okAtlas,
    reconcileDerived: async () => ({ warnings: [] }) as never,
    notifyUi: () => {},
  };
}

export interface SampleBookOptions {
  projectId: string;
  title: string;
  chapters?: Record<string, string>;
  canon?: Record<string, string>;
  swipes?: Record<string, unknown>;
  binaryFiles?: Record<string, Uint8Array>;
  gitSentinel?: string;
  isShowcase?: boolean;
}

export function writeSampleBook(dir: string, opts: SampleBookOptions): string {
  fs.mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  const lines = [
    'meta:',
    `  project_id: '${opts.projectId}'`,
    `  title: '${opts.title}'`,
    '  type: novel',
    '  version: 1',
    ...(opts.isShowcase ? ['is_showcase_sandbox: true'] : []),
    'novel:',
    '  chapters: []',
  ];
  const write = (rel: string, data: Uint8Array | string) => {
    const t = path.join(dir, rel);
    fs.mkdirSync(path.dirname(t), { recursive: true });
    fs.writeFileSync(t, data);
  };
  write('project.yaml', `${lines.join('\n')}\n`);
  for (const [k, v] of Object.entries(opts.chapters ?? { 'ch01.md': 'First chapter content.\n' }))
    write(`chapters/${k}`, v);
  for (const [k, v] of Object.entries(opts.canon ?? {})) write(`canon/${k}`, v);
  for (const [k, v] of Object.entries(opts.swipes ?? {}))
    write(`.closure/chapter-swipes/${k}.json`, `${JSON.stringify(v, null, 2)}\n`);
  for (const [k, v] of Object.entries(opts.binaryFiles ?? {})) write(k, v);
  if (opts.gitSentinel !== undefined) write('.git/HEAD', opts.gitSentinel);
  return dir;
}

export function createGitDeviceHarness(
  tempDirs: string[],
  opts: Partial<CloudSyncEngineOptions> & { hostname?: string; vault?: StrictSecretVault } = {},
) {
  const root = makeTempDir(tempDirs, 'closure-git-dev-');
  const configDir = path.join(root, 'config');
  const mirrorsRoot = path.join(root, 'mirrors');
  const projectsRoot = path.join(root, 'projects');
  for (const d of [configDir, mirrorsRoot, projectsRoot]) fs.mkdirSync(d, { recursive: true });
  const vault = opts.vault ?? createFakeVault();
  const vaultStore = new CloudSyncVaultStore({
    configDir,
    vault,
    hostname: () => opts.hostname ?? 'Test-Device',
  });
  const engine = new CloudSyncEngine({
    vaultStore,
    gitMirrorsRoot: mirrorsRoot,
    projectsRoot: () => projectsRoot,
    pullDeps: createNoopPullDeps(),
    checkLocalOnly: () => false,
    ...opts,
  });
  return { configDir, mirrorsRoot, projectsRoot, vault, vaultStore, engine };
}

export interface GitCfgOpts {
  repoUrl: string;
  authMode?: 'github-oauth' | 'github-pat' | 'generic-https';
  username?: string;
  token?: string;
  allowInsecureHttp?: boolean;
  allowPublicRepo?: boolean;
  publicRepoConfirmToken?: typeof ALLOW_PUBLIC_GIT_REPO_CONFIRM_TOKEN;
  snapshotRetentionCount?: number;
  globalScopes?: CloudSyncGlobalScopes;
  deviceName?: string;
  dailyAutoSnapshot?: boolean;
}
export function configureGitEngine(engine: CloudSyncEngine, opts: GitCfgOpts) {
  const user = opts.username ?? 'git';
  const pubTok = opts.publicRepoConfirmToken
    ? { publicRepoConfirmToken: opts.publicRepoConfirmToken }
    : {};
  return engine.saveConfig({
    action: 'save-config',
    enabled: true,
    backend: 'git',
    deviceName: opts.deviceName ?? 'Test-PC',
    autoSync: true,
    dailyAutoSnapshot: opts.dailyAutoSnapshot ?? false,
    snapshotRetentionCount: opts.snapshotRetentionCount ?? 30,
    globalScopes: opts.globalScopes ?? DEFAULT_TEST_SCOPES,
    git: {
      authMode: opts.authMode ?? 'generic-https',
      repoUrl: opts.repoUrl,
      username: user,
      allowInsecureHttp: opts.allowInsecureHttp ?? true,
      allowPublicRepo: opts.allowPublicRepo ?? false,
      ...pubTok,
    },
    ...(opts.token ? { gitAuthInput: { username: user, token: opts.token } } : {}),
  });
}

export class InMemoryS3Backend implements CloudStorageBackend {
  readonly kind = 's3' as const;
  readonly store = new Map<string, { body: Uint8Array; etag: string; lastModified: string }>();
  async testConnection() {
    return { ok: true, latencyMs: 1, endpointClass: 'private-lan' as const };
  }
  async headObject(key: string): Promise<CloudObjectMeta | null> {
    const v = this.store.get(key);
    return v ? { key, size: v.body.byteLength, etag: v.etag, lastModified: v.lastModified } : null;
  }
  async getObject(key: string) {
    const v = this.store.get(key);
    return v ? { body: new Uint8Array(v.body), etag: v.etag } : null;
  }
  async putObject(
    key: string,
    body: Uint8Array,
    o?: { ifMatch?: string; ifNoneMatch?: '*' },
  ): Promise<CloudPutResult> {
    const cur = this.store.get(key);
    if (o?.ifNoneMatch === '*' && cur) throw new CloudSyncError('cas-conflict', `Exists: ${key}`);
    if (o?.ifMatch !== undefined && cur?.etag !== o.ifMatch)
      throw new CloudSyncError('cas-conflict', `Mismatch: ${key}`);
    const copy = new Uint8Array(body);
    const etag = sha256Hex(copy).slice(0, 16);
    this.store.set(key, { body: copy, etag, lastModified: new Date().toISOString() });
    return { etag };
  }
  async deleteObject(key: string) {
    this.store.delete(key);
  }
  async listObjects(prefix: string): Promise<CloudObjectMeta[]> {
    return [...this.store.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([k, v]) => ({
        key: k,
        size: v.body.byteLength,
        etag: v.etag,
        lastModified: v.lastModified,
      }));
  }
}
