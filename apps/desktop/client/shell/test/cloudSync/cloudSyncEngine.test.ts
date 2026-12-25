import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelConfig } from '@closure/shared-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';
import { CloudSyncEngine } from '../../main/cloudSync/cloudSyncEngine';
import { LOCAL_ONLY_PREFERENCE_KEYS } from '../../main/cloudSync/cloudSyncGlobalService';
import type { PullApplierDeps } from '../../main/cloudSync/cloudSyncPullApplier';
import { CloudSyncVaultStore } from '@closure/creative-domains/cloudSync/cloudSyncVaultStore';
import {
  extractLocalProjectIdFromYaml,
  readLocalSyncState,
} from '@closure/creative-domains/cloudSync/portableSyncTree';
import {
  CloudSyncError,
  type CloudObjectMeta,
  type CloudPutResult,
  type CloudStorageBackend,
} from '@closure/creative-domains/cloudSync/types';
import { createStrictSecretVault } from '@closure/shell-core/security/strictSecretVault';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
}));

class InMemoryS3Backend implements CloudStorageBackend {
  readonly kind = 's3' as const;
  readonly store = new Map<string, { body: Uint8Array; etag: string; lastModified: string }>();
  failNextCasHeadPut = false;

  async testConnection() {
    return { ok: true, latencyMs: 5, endpointClass: 'private-lan' as const };
  }
  async headObject(key: string): Promise<CloudObjectMeta | null> {
    const item = this.store.get(key);
    return item
      ? { key, size: item.body.byteLength, etag: item.etag, lastModified: item.lastModified }
      : null;
  }
  async getObject(key: string) {
    const item = this.store.get(key);
    return item ? { body: new Uint8Array(item.body), etag: item.etag } : null;
  }
  async putObject(
    key: string,
    body: Uint8Array,
    opts?: { contentType?: string; ifMatch?: string; ifNoneMatch?: '*' },
  ): Promise<CloudPutResult> {
    const existing = this.store.get(key);
    if (this.failNextCasHeadPut && key.endsWith('/head.json')) {
      this.failNextCasHeadPut = false;
      throw new CloudSyncError('cas-conflict', 'Simulated concurrent CAS update', {
        retryable: true,
      });
    }
    if (opts?.ifNoneMatch === '*' && existing) {
      throw new CloudSyncError('cas-conflict', `Object already exists: ${key}`, {
        retryable: true,
      });
    }
    if (opts?.ifMatch !== undefined && (!existing || existing.etag !== opts.ifMatch)) {
      throw new CloudSyncError('cas-conflict', `ETag mismatch on ${key}`, { retryable: true });
    }
    const copy = new Uint8Array(body);
    const etag = createHash('sha256').update(copy).digest('hex').slice(0, 16);
    this.store.set(key, { body: copy, etag, lastModified: new Date().toISOString() });
    return { etag };
  }
  async deleteObject(key: string) {
    this.store.delete(key);
  }
  async listObjects(prefix: string): Promise<CloudObjectMeta[]> {
    const out: CloudObjectMeta[] = [];
    for (const [key, v] of this.store.entries()) {
      if (key.startsWith(prefix)) {
        out.push({ key, size: v.body.byteLength, etag: v.etag, lastModified: v.lastModified });
      }
    }
    return out;
  }
}

function createFakeVault() {
  return createStrictSecretVault({
    storage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptString: (buf: Buffer) => {
        const s = buf.toString('utf8');
        if (!s.startsWith('enc:')) throw new Error('corrupt');
        return s.slice(4);
      },
    },
  });
}

function createNoopPullDeps(onPrePull?: (msg: string) => void): PullApplierDeps {
  return {
    sealBackupScheduler: (owner) => {
      owner.attach('backup', { assertSealed() {}, async drain() {}, release() {} });
    },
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
    createPrePullGitNode: async (_dir, message) => {
      onPrePull?.(message);
      return { oid: 'pre-pull-oid-123' };
    },
    assertWritablePath: () => {},
    invalidateCaches: () => {},
    reconcileAtlas: async () => ({
      present: false,
      valid: true,
      revision: null,
      sessionEpoch: 1,
      validationDiagnostics: [],
      danglingStoryChanges: [],
      clearedStaleSyncConflicts: 0,
      notifiedUi: false,
    }),
    reconcileDerived: async () =>
      ({ warnings: [] }) as unknown as Awaited<
        ReturnType<NonNullable<PullApplierDeps['reconcileDerived']>>
      >,
    notifyUi: () => {},
  };
}

function writeSampleBook(dir: string, projectId: string, chapterText: string) {
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(dir, 'project.yaml'),
    `meta:\n  project_id: '${projectId}'\n  title: 'Test Novel'\nnovel:\n  chapters: []\n`,
    'utf8',
  );
  writeFileSync(path.join(dir, 'chapters', 'ch1.md'), chapterText, 'utf8');
}

describe('CloudSyncEngine end-to-end state machine', () => {
  let tmpRoot: string;
  let backend: InMemoryS3Backend;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-cs-eng-'));
    backend = new InMemoryS3Backend();
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeDeviceEngine(
    name: string,
    extra: Partial<ConstructorParameters<typeof CloudSyncEngine>[0]> = {},
  ) {
    const configDir = path.join(tmpRoot, `cfg-${name}`);
    const projectsDir = path.join(tmpRoot, `projects-${name}`);
    mkdirSync(projectsDir, { recursive: true });
    const vaultStore = new CloudSyncVaultStore({
      configDir,
      vault: createFakeVault(),
      hostname: () => name,
    });
    const engine = new CloudSyncEngine({
      vaultStore,
      createBackend: () => backend,
      pullDeps: createNoopPullDeps(),
      projectsRoot: () => projectsDir,
      checkLocalOnly: () => false,
      ...extra,
    });
    engine.saveConfig({
      action: 'save-config',
      enabled: true,
      autoSync: true,
      dailyAutoSnapshot: true,
      snapshotRetentionCount: 2,
      deviceName: name,
      s3: {
        endpoint: 'https://s3.example.com',
        region: 'us-east-1',
        bucket: 'novel-sync',
        prefix: 'vault',
        forcePathStyle: true,
        allowInsecureHttp: false,
      },
      authInput: {
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      },
      globalScopes: {
        preferences: true,
        presetHub: true,
        taskModels: true,
        authorHindsight: false,
        tavernCompat: false,
      },
    });
    return { engine, configDir, projectsDir };
  }

  it('pushes, clones with a fresh 5-digit projectId, retries CAS conflicts, and auto-merges 3-way edits', async () => {
    const devA = makeDeviceEngine('device-a');
    const devB = makeDeviceEngine('device-b', { allocateLocalProjectId: () => '00042' });

    const bookA = path.join(devA.projectsDir, 'book-a');
    writeSampleBook(bookA, '00007', 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5\n');
    await devA.engine.setProjectPolicy({ action: 'set-policy', projectPath: bookA, enabled: true });

    // Simulate one-shot CAS conflict during initial push -> should retry and succeed
    backend.failNextCasHeadPut = true;
    const pushRes = await devA.engine.syncProject(bookA);
    expect(pushRes.changed).toBe(true);
    const syncId = readLocalSyncState(bookA)!.syncId;

    const remotes = await devB.engine.listRemoteProjects();
    expect(remotes).toHaveLength(1);
    expect(remotes[0]!.syncId).toBe(syncId);

    // Device B clones -> gets brand-new local 5-digit projectId '00042'
    const cloneRes = await devB.engine.cloneRemoteProject({
      action: 'clone-remote-project',
      syncId,
      targetName: 'Cloned Book',
    });
    expect(cloneRes.ok).toBe(true);
    expect(cloneRes.projectId).toBe('00042');
    const clonedYaml = readFileSync(path.join(cloneRes.projectPath!, 'project.yaml'), 'utf8');
    expect(extractLocalProjectIdFromYaml(clonedYaml)).toBe('00042');

    // Divergent non-overlapping edits on Device A (line 1) & Device B (line 5)
    writeFileSync(
      path.join(bookA, 'chapters', 'ch1.md'),
      'Line 1 (A)\nLine 2\nLine 3\nLine 4\nLine 5\n',
      'utf8',
    );
    await devA.engine.syncProject(bookA);

    writeFileSync(
      path.join(cloneRes.projectPath!, 'chapters', 'ch1.md'),
      'Line 1\nLine 2\nLine 3\nLine 4\nLine 5 (B)\n',
      'utf8',
    );
    const mergeRes = await devB.engine.syncProject(cloneRes.projectPath!);
    expect(mergeRes.conflicts).toBeUndefined();
    expect(mergeRes.changed).toBe(true);
    const mergedText = readFileSync(path.join(cloneRes.projectPath!, 'chapters', 'ch1.md'), 'utf8');
    expect(mergedText).toContain('Line 1 (A)');
    expect(mergedText).toContain('Line 5 (B)');
    // Device B keeps its own local 5-digit project_id after pull
    expect(
      extractLocalProjectIdFromYaml(
        readFileSync(path.join(cloneRes.projectPath!, 'project.yaml'), 'utf8'),
      ),
    ).toBe('00042');
  });

  it('detects hard conflicts, pauses auto-push, and resolves via keep-local, take-remote, and save-copy', async () => {
    const devA = makeDeviceEngine('device-a');
    const devB = makeDeviceEngine('device-b', { allocateLocalProjectId: () => '00051' });

    const bookA = path.join(devA.projectsDir, 'conflict-book');
    writeSampleBook(bookA, '00011', 'Shared line\n');
    await devA.engine.setProjectPolicy({ action: 'set-policy', projectPath: bookA, enabled: true });
    await devA.engine.syncProject(bookA);
    const syncId = readLocalSyncState(bookA)!.syncId;

    const cloned = await devB.engine.cloneRemoteProject({ action: 'clone-remote-project', syncId });
    const bookB = cloned.projectPath!;

    // Both edit the exact same line differently -> hard conflict
    writeFileSync(path.join(bookA, 'chapters', 'ch1.md'), 'Remote version A\n', 'utf8');
    await devA.engine.syncProject(bookA);
    writeFileSync(path.join(bookB, 'chapters', 'ch1.md'), 'Local version B\n', 'utf8');

    const conflictSync = await devB.engine.syncProject(bookB);
    expect(conflictSync.conflicts).toHaveLength(1);
    expect(conflictSync.status.state).toBe('conflict');

    // Subsequent auto-push is paused while conflict remains unresolved
    const paused = await devB.engine.syncProject(bookB, { mode: 'push' });
    expect(paused.changed).toBe(false);
    expect(paused.conflicts).toHaveLength(1);

    // Test resolution: save-copy preserves local and creates .sync-conflict-* sibling
    const conflictId = conflictSync.conflicts![0]!.conflictId;
    const savedCopy = await devB.engine.resolveProjectConflict({
      projectPath: bookB,
      conflictId,
      actionId: 'act-copy',
      resolution: 'save-copy',
    });
    expect(savedCopy.ok).toBe(true);
    if (savedCopy.ok) {
      expect(savedCopy.remainingConflicts).toHaveLength(0);
      expect(savedCopy.savedCopyPaths).toHaveLength(1);
      expect(readFileSync(path.join(bookB, 'chapters', 'ch1.md'), 'utf8')).toBe(
        'Local version B\n',
      );
      expect(readFileSync(path.join(bookB, savedCopy.savedCopyPaths![0]!), 'utf8')).toBe(
        'Remote version A\n',
      );
    }

    // Trigger another conflict to verify take-remote and keep-local
    writeFileSync(path.join(bookA, 'chapters', 'ch1.md'), 'Remote V2\n', 'utf8');
    await devA.engine.syncProject(bookA);
    writeFileSync(path.join(bookB, 'chapters', 'ch1.md'), 'Local V2\n', 'utf8');
    const c2 = await devB.engine.syncProject(bookB);
    const takeRemote = await devB.engine.resolveProjectConflict({
      projectPath: bookB,
      conflictId: c2.conflicts![0]!.conflictId,
      actionId: 'act-remote',
      resolution: 'take-remote',
    });
    expect(takeRemote.ok).toBe(true);
    expect(readFileSync(path.join(bookB, 'chapters', 'ch1.md'), 'utf8')).toBe('Remote V2\n');

    writeFileSync(path.join(bookA, 'chapters', 'ch1.md'), 'Remote V3\n', 'utf8');
    await devA.engine.syncProject(bookA);
    writeFileSync(path.join(bookB, 'chapters', 'ch1.md'), 'Local V3\n', 'utf8');
    const c3 = await devB.engine.syncProject(bookB);
    const keepLocal = await devB.engine.resolveProjectConflict({
      projectPath: bookB,
      conflictId: c3.conflicts![0]!.conflictId,
      actionId: 'act-local',
      resolution: 'keep-local',
    });
    expect(keepLocal.ok).toBe(true);
    expect(readFileSync(path.join(bookB, 'chapters', 'ch1.md'), 'utf8')).toBe('Local V3\n');
  });

  it('creates snapshots, enforces retention pruning, and restores with pre-pull Git protection', async () => {
    const prePullMessages: string[] = [];
    let tick = Date.parse('2026-12-20T01:00:00.000Z');
    const devA = makeDeviceEngine('snap-dev', {
      pullDeps: createNoopPullDeps((msg) => prePullMessages.push(msg)),
      now: () => new Date((tick += 60_000)),
    });
    const book = path.join(devA.projectsDir, 'snap-book');
    writeSampleBook(book, '00021', 'Draft V1\n');
    await devA.engine.setProjectPolicy({ action: 'set-policy', projectPath: book, enabled: true });

    const s1 = await devA.engine.createProjectSnapshot(book, { label: 'v1' });
    writeFileSync(path.join(book, 'chapters', 'ch1.md'), 'Draft V2\n', 'utf8');
    const s2 = await devA.engine.createProjectSnapshot(book, { label: 'v2' });
    writeFileSync(path.join(book, 'chapters', 'ch1.md'), 'Draft V3\n', 'utf8');
    const s3 = await devA.engine.createProjectSnapshot(book, { label: 'v3' });

    // Retention is 2 -> s1 pruned automatically, s3 & s2 remain
    const list = await devA.engine.listProjectSnapshots(book);
    expect(list.map((x) => x.snapshotId)).toEqual([s3.snapshot.snapshotId, s2.snapshot.snapshotId]);
    expect(list.some((x) => x.snapshotId === s1.snapshot.snapshotId)).toBe(false);

    // Restore s2 -> rolls chapter back to Draft V2 and triggers pre-pull Git node
    const restored = await devA.engine.restoreProjectSnapshot({
      action: 'restore-snapshot',
      projectPath: book,
      snapshotId: s2.snapshot.snapshotId,
      actionId: 'restore-01',
    });
    expect(restored.prePullCommitId).toBe('pre-pull-oid-123');
    expect(prePullMessages[0]).toContain('restore-01');
    expect(readFileSync(path.join(book, 'chapters', 'ch1.md'), 'utf8')).toBe('Draft V2\n');
  });

  it('syncs global scopes with strict preference exclusions and zero-secret model skeleton', async () => {
    const mockModelConfig = {
      keys: [
        {
          id: 'k1',
          label: 'OpenAI',
          protocol: 'openai',
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'sk-proj-SUPERSECRETVALUE123456',
          customHeaders: {
            Authorization: 'Bearer sk-secret-header-token-99999',
            'X-Custom-Tenant': 'studio-team',
          },
          models: ['gpt-4o'],
        },
      ],
      taskModels: {},
      pools: [],
    } as unknown as ModelConfig;

    const devA = makeDeviceEngine('global-a', {
      globalDeps: {
        configDir: path.join(tmpRoot, 'gcfg-a'),
        dataDir: path.join(tmpRoot, 'gdata-a'),
        readRedactedModelConfig: () => mockModelConfig,
      },
    });
    const devB = makeDeviceEngine('global-b', {
      globalDeps: {
        configDir: path.join(tmpRoot, 'gcfg-b'),
        dataDir: path.join(tmpRoot, 'gdata-b'),
        readRedactedModelConfig: () => mockModelConfig,
      },
    });

    // Seed Device A global config with portable + local-only preference keys + preset-hub + task-model-presets
    mkdirSync(path.join(tmpRoot, 'gcfg-a', 'user'), { recursive: true });
    mkdirSync(path.join(tmpRoot, 'gcfg-a', 'preset-hub'), { recursive: true });
    mkdirSync(path.join(tmpRoot, 'gcfg-a', 'model', 'task-model-presets'), { recursive: true });
    writeFileSync(
      path.join(tmpRoot, 'gcfg-a', 'user', 'preferences.yaml'),
      yaml.stringify({
        language: 'zh-CN',
        themeMode: 'dark',
        wallpaperUrl: 'file:///C:/machine-a-wall.png',
        readingFontFamily: 'MachineA-Font',
        closeBehavior: 'minimize',
        showTrayIcon: true,
        interfaceScale: 1.25,
        updateManifestUrl: 'https://internal-a.local/manifest.json',
      }),
      'utf8',
    );
    writeFileSync(
      path.join(tmpRoot, 'gcfg-a', 'preset-hub', 'style.json'),
      '{"name":"noir"}\n',
      'utf8',
    );
    writeFileSync(
      path.join(tmpRoot, 'gcfg-a', 'model', 'task-models.yaml'),
      'writer: gpt-4o\n',
      'utf8',
    );
    writeFileSync(
      path.join(tmpRoot, 'gcfg-a', 'model', 'task-model-presets', 'fast.yaml'),
      'name: fast\n',
      'utf8',
    );

    // Seed Device B with its own local-only prefs that MUST survive pull
    mkdirSync(path.join(tmpRoot, 'gcfg-b', 'user'), { recursive: true });
    writeFileSync(
      path.join(tmpRoot, 'gcfg-b', 'user', 'preferences.yaml'),
      yaml.stringify({ wallpaperUrl: 'file:///D:/machine-b-wall.png', interfaceScale: 1.0 }),
      'utf8',
    );

    const pushRes = await devA.engine.syncGlobalNow('push');
    expect(pushRes.pushedScopes).toEqual(['preferences', 'presetHub', 'taskModels']);

    // Assert ZERO secrets exist anywhere in the remote S3 store!
    for (const obj of backend.store.values()) {
      const asText = Buffer.from(obj.body).toString('utf8');
      expect(asText).not.toContain('sk-proj-SUPERSECRETVALUE123456');
      expect(asText).not.toContain('sk-secret-header-token-99999');
    }

    const pullRes = await devB.engine.syncGlobalNow('pull');
    expect(pullRes.pulledScopes).toEqual(['preferences', 'presetHub', 'taskModels']);

    const mergedPrefs = yaml.parse(
      readFileSync(path.join(tmpRoot, 'gcfg-b', 'user', 'preferences.yaml'), 'utf8'),
    ) as Record<string, unknown>;
    expect(mergedPrefs.language).toBe('zh-CN');
    expect(mergedPrefs.themeMode).toBe('dark');
    expect(mergedPrefs.wallpaperUrl).toBe('file:///D:/machine-b-wall.png');
    expect(mergedPrefs.interfaceScale).toBe(1.0);
    for (const localKey of LOCAL_ONLY_PREFERENCE_KEYS) {
      if (localKey !== 'wallpaperUrl' && localKey !== 'interfaceScale') {
        expect(mergedPrefs[localKey]).toBeUndefined();
      }
    }
    expect(existsSync(path.join(tmpRoot, 'gcfg-b', 'preset-hub', 'style.json'))).toBe(true);
    expect(
      existsSync(path.join(tmpRoot, 'gcfg-b', 'model', 'task-model-presets', 'fast.yaml')),
    ).toBe(true);
    const pulledSkeleton = JSON.parse(
      readFileSync(
        path.join(tmpRoot, 'gcfg-b', 'model', 'redacted-model-skeleton.remote.json'),
        'utf8',
      ),
    ) as { keys: Array<{ apiKey?: string; customHeaders?: Record<string, string> }> };
    expect(pulledSkeleton.keys[0]!.apiKey).toBeUndefined();
    expect(pulledSkeleton.keys[0]!.customHeaders).toEqual({ 'X-Custom-Tenant': 'studio-team' });
  });
});
