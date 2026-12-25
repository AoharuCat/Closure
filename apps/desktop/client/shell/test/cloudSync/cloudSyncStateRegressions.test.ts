import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN } from '@closure/shared-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { unwatchProject, watchProject } from '../../main/fs/projectWatcher';
import { registerCloudSyncMainWiring } from '../../main/ipc/cloudSyncIpc';
import {
  allowWritableProjectRoot,
  revokeWritableProjectRoot,
} from '@closure/shell-core/core/pathGuard';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { createStrictSecretVault } from '@closure/shell-core/security/strictSecretVault';
import { CloudSyncEngine } from '../../main/cloudSync/cloudSyncEngine';
import { resolveThreeWayTreeMerge } from '@closure/creative-domains/cloudSync/cloudSyncMergeResolver';
import { CloudSyncScheduler } from '@closure/creative-domains/cloudSync/cloudSyncScheduler';
import { CloudSyncVaultStore } from '@closure/creative-domains/cloudSync/cloudSyncVaultStore';
import { encodeVisualManifestV1, readLocalSyncState } from '@closure/creative-domains/cloudSync/portableSyncTree';
import {
  CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH,
  CloudSyncError,
  type CloudObjectMeta,
  type CloudStorageBackend,
  type SyncTreeManifest,
} from '@closure/creative-domains/cloudSync/types';

type PutOpts = Parameters<CloudStorageBackend['putObject']>[2];

class MemoryBackend implements CloudStorageBackend {
  readonly kind = 's3' as const;
  readonly endpointClass = 'public-cloud' as const;
  readonly objects = new Map<string, { body: Uint8Array; etag: string }>();
  failHeadPutRemaining = 0;
  private seq = 0;

  async testConnection() {
    return { ok: true, latencyMs: 1, endpointClass: this.endpointClass };
  }
  async headObject(key: string): Promise<CloudObjectMeta | null> {
    const it = this.objects.get(key);
    return it ? { key, size: it.body.byteLength, etag: it.etag } : null;
  }
  async getObject(key: string) {
    const it = this.objects.get(key);
    return it ? { body: new Uint8Array(it.body), etag: it.etag, size: it.body.byteLength } : null;
  }
  async putObject(key: string, body: Uint8Array, options?: PutOpts) {
    if (this.failHeadPutRemaining > 0 && key.endsWith('/head.json')) {
      this.failHeadPutRemaining -= 1;
      throw new CloudSyncError('cas-conflict', 'simulated CAS race');
    }
    const cur = this.objects.get(key);
    if (options?.ifNoneMatch === '*' && cur) throw new CloudSyncError('cas-conflict', 'exists');
    if (options?.ifMatch && (!cur || cur.etag !== options.ifMatch)) {
      throw new CloudSyncError('cas-conflict', 'etag mismatch');
    }
    const etag = `e-${++this.seq}`;
    this.objects.set(key, { body: new Uint8Array(body), etag });
    return { etag };
  }
  async deleteObject(key: string) {
    this.objects.delete(key);
  }
  async listObjects(prefix: string): Promise<CloudObjectMeta[]> {
    return [...this.objects.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, v]) => ({ key, size: v.body.byteLength, etag: v.etag }));
  }
}

const tempRoots: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-cs-state-'));
  tempRoots.push(dir);
  return dir;
};

function makeProject(dir: string, id: string, ch1: string) {
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(dir, 'project.yaml'),
    `meta:\n  project_id: '${id}'\n  title: 'Test Book'\n  genre: 'fantasy'\n`,
    'utf8',
  );
  writeFileSync(path.join(dir, 'chapters', 'ch1.md'), ch1, 'utf8');
}

function makeDevice(
  root: string,
  name: string,
  backend: MemoryBackend,
  opts: { localOnly?: boolean; enabled?: boolean } = {},
) {
  const vault = createStrictSecretVault({
    platform: 'win32',
    storage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (s) => Buffer.from(`enc:${s}`, 'utf8'),
      decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
    },
  });
  const vaultStore = new CloudSyncVaultStore({
    configDir: path.join(root, `cfg-${name}`),
    vault,
    hostname: () => name,
  });
  const engine = new CloudSyncEngine({
    vaultStore,
    createBackend: () => backend,
    projectsRoot: () => path.join(root, `projects-${name}`),
    checkLocalOnly: () => Boolean(opts.localOnly),
    allocateLocalProjectId: () => (name === 'A' ? '10001' : '20002'),
    pullDeps: {
      sealBackupScheduler: () => ({
        kind: 'backup_scheduler' as const,
        drain: async () => {},
        release: async () => {},
      }),
      sealAtlas: () => ({ invalidateSessionRevision: () => 1, release: () => {} }),
      withLock: async (_p, fn) => fn(),
      captureChapterHashes: () => new Map(),
      unwatchProject: () => false,
      stopDerivedWatchers: async () => {},
      cancelDerivedBus: async () => {},
      drainAndCloseDeepInquiry: async () => {},
      closeProjectSqlite: () => {},
      isGitRepo: async () => false,
      assertWritablePath: () => {},
      invalidateCaches: () => {},
      reconcileAtlas: async () =>
        ({
          present: false,
          valid: true,
          revision: null,
          sessionEpoch: 1,
          validationDiagnostics: [],
          danglingStoryChanges: [],
          clearedStaleSyncConflicts: 0,
          notifiedUi: false,
        }) as never,
      reconcileDerived: async () => ({ warnings: [] }) as never,
      notifyUi: () => {},
    },
  });
  engine.saveConfig({
    action: 'save-config',
    enabled: opts.enabled ?? true,
    autoSync: true,
    dailyAutoSnapshot: false,
    snapshotRetentionCount: 10,
    deviceName: name,
    s3: {
      endpoint: 'https://s3.example.com',
      region: 'us-east-1',
      bucket: 'closure-sync',
      prefix: '',
      forcePathStyle: true,
      allowInsecureHttp: false,
    },
    authInput: { accessKeyId: 'AKIA1234567890', secretAccessKey: 'SECRET1234567890' },
    globalScopes: {
      preferences: true,
      presetHub: true,
      taskModels: true,
      authorHindsight: false,
      tavernCompat: true,
    },
  });
  return { engine, vaultStore };
}

afterEach(() => {
  unwatchProject();
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Cloud sync state machine regressions (#4, #5, #8, #9, #11)', () => {
  it('#4 & #5: keep-local/save-copy converge without loops, snapshot restore pushes forward, CAS catch keeps pulled state', async () => {
    const tmp = makeTempDir();
    const backend = new MemoryBackend();
    const devA = makeDevice(tmp, 'A', backend);
    const devB = makeDevice(tmp, 'B', backend);

    const projA = path.join(tmp, 'proj-a');
    makeProject(projA, '10001', 'Line 1\nBase line\n');
    await devA.engine.syncProject(projA);
    const syncId = readLocalSyncState(projA)!.syncId;

    const cloned = await devB.engine.cloneRemoteProject({
      action: 'clone-remote-project',
      syncId,
    });
    const projB = cloned.projectPath!;

    // Conflict on ch1 + non-conflict ch2 from Device A
    writeFileSync(path.join(projA, 'chapters', 'ch1.md'), 'Line 1\nDevice A edit\n', 'utf8');
    writeFileSync(path.join(projA, 'chapters', 'ch2.md'), 'Chapter 2 from A\n', 'utf8');
    await devA.engine.syncProject(projA);

    writeFileSync(path.join(projB, 'chapters', 'ch1.md'), 'Line 1\nDevice B edit\n', 'utf8');
    const c1 = await devB.engine.syncProject(projB);
    expect(c1.conflicts).toHaveLength(1);

    const r1 = await devB.engine.resolveProjectConflict({
      projectPath: projB,
      conflictId: c1.conflicts![0]!.conflictId,
      actionId: 'res-keep',
      resolution: 'keep-local',
    });
    expect(r1.ok && r1.remainingConflicts.length === 0).toBe(true);
    expect(readFileSync(path.join(projB, 'chapters', 'ch2.md'), 'utf8')).toBe('Chapter 2 from A\n');
    const afterKeep = await devB.engine.syncProject(projB);
    expect(afterKeep.conflicts).toBeUndefined();
    expect(afterKeep.changed).toBe(true);

    // save-copy also converges without conflict loop
    await devA.engine.syncProject(projA);
    expect(readFileSync(path.join(projA, 'chapters', 'ch1.md'), 'utf8')).toBe(
      'Line 1\nDevice B edit\n',
    );
    writeFileSync(path.join(projA, 'chapters', 'ch1.md'), 'Line 1\nA round 2\n', 'utf8');
    await devA.engine.syncProject(projA);
    writeFileSync(path.join(projB, 'chapters', 'ch1.md'), 'Line 1\nB round 2\n', 'utf8');
    const c2 = await devB.engine.syncProject(projB);
    expect(c2.conflicts).toHaveLength(1);
    const r2 = await devB.engine.resolveProjectConflict({
      projectPath: projB,
      conflictId: c2.conflicts![0]!.conflictId,
      actionId: 'res-copy',
      resolution: 'save-copy',
    });
    expect(r2.ok && (r2.savedCopyPaths?.length ?? 0) === 1).toBe(true);
    const afterCopy = await devB.engine.syncProject(projB);
    expect(afterCopy.conflicts).toBeUndefined();
    expect(afterCopy.changed).toBe(true);

    // #5: Snapshot restore keeps baseTree at latest head so restore pushes forward & survives remote edit
    await devA.engine.syncProject(projA);
    const snap = await devA.engine.createProjectSnapshot(projA, { label: 'stable' });
    writeFileSync(path.join(projA, 'chapters', 'ch1.md'), 'Line 1\nV3 overwrite\n', 'utf8');
    await devA.engine.syncProject(projA);
    await devA.engine.restoreProjectSnapshot({
      action: 'restore-snapshot',
      projectPath: projA,
      snapshotId: snap.snapshot.snapshotId,
      actionId: 'restore-1',
    });
    expect((await devA.engine.syncProject(projA)).changed).toBe(true);
    await devB.engine.syncProject(projB);
    expect(readFileSync(path.join(projB, 'chapters', 'ch1.md'), 'utf8')).toBe(
      'Line 1\nB round 2\n',
    );

    // #5: CAS exhaustion after pull must keep pulled lastSyncedHeadId instead of reverting to stale state
    writeFileSync(path.join(projA, 'chapters', 'ch3.md'), 'From A\n', 'utf8');
    await devA.engine.syncProject(projA);
    const pulledTargetHead = readLocalSyncState(projA)!.lastSyncedHeadId!;
    writeFileSync(path.join(projB, 'chapters', 'ch4.md'), 'From B\n', 'utf8');
    backend.failHeadPutRemaining = 10;
    await expect(devB.engine.syncProject(projB)).rejects.toMatchObject({ code: 'cas-conflict' });
    expect(readLocalSyncState(projB)!.lastSyncedHeadId).toBe(pulledTargetHead);
    expect(existsSync(path.join(projB, 'chapters', 'ch3.md'))).toBe(true);

    // #R2-2: Restoring a snapshot while in conflict clears .closure/sync-conflicts.json & unblocks sync
    backend.failHeadPutRemaining = 0;
    await devB.engine.syncProject(projB);
    await devA.engine.syncProject(projA);
    writeFileSync(path.join(projA, 'chapters', 'ch1.md'), 'Line 1\nConflict A\n', 'utf8');
    await devA.engine.syncProject(projA);
    writeFileSync(path.join(projB, 'chapters', 'ch1.md'), 'Line 1\nConflict B\n', 'utf8');
    expect((await devB.engine.syncProject(projB)).conflicts).toHaveLength(1);
    expect((await devB.engine.getProjectStatus(projB)).unresolvedConflictCount).toBe(1);
    await devB.engine.restoreProjectSnapshot({
      action: 'restore-snapshot',
      projectPath: projB,
      snapshotId: snap.snapshot.snapshotId,
      actionId: 'restore-clear-conflict',
    });
    expect(devB.engine.listProjectConflicts(projB)).toEqual([]);
    const postRestoreStatus = await devB.engine.getProjectStatus(projB);
    expect(postRestoreStatus.unresolvedConflictCount).toBe(0);
    expect(postRestoreStatus.state).toBe('idle');
    const postRestoreSync = await devB.engine.syncProject(projB);
    expect(postRestoreSync.conflicts).toBeUndefined();
    expect(postRestoreSync.changed).toBe(true);
  });

  it('#8 & #9: suppresses pull self-triggers and auto-merges one-sided visual manifest + partial canon', async () => {
    const tmp = makeTempDir();
    const p1 = path.join(tmp, 'watch-proj');
    mkdirSync(p1, { recursive: true });
    const fakeEngine = {
      subscribeEvents: () => () => {},
      isProjectPullApplying: () => true,
    } as unknown as CloudSyncEngine;
    const scheduler = {
      notifyProjectOpened: vi.fn(),
      notifyProjectClosed: vi.fn(),
      notifyProjectChanged: vi.fn(),
      hasPendingWork: () => false,
      flushWithBudget: async () => {},
      dispose: () => {},
    } as unknown as CloudSyncScheduler;
    const wiring = registerCloudSyncMainWiring({
      engine: fakeEngine,
      scheduler,
      registrarDefaults: {
        ipc: { handle: vi.fn(), removeHandler: vi.fn() },
        guard: { isMainFrame: () => true },
      } as never,
    });
    allowWritableProjectRoot(p1);
    try {
      watchProject(p1);
      notifyUI({ type: 'file:changed', projectPath: p1, path: 'chapters/c1.md' });
      expect(scheduler.notifyProjectOpened).not.toHaveBeenCalled();
      expect(scheduler.notifyProjectChanged).not.toHaveBeenCalled();
    } finally {
      unwatchProject();
      revokeWritableProjectRoot(p1);
      wiring.dispose();
    }

    const visBytes = Buffer.from(
      encodeVisualManifestV1({
        schemaVersion: 1,
        generatedAt: '2026-12-20T00:00:00.000Z',
        assets: [
          {
            assetId: 'a-r18',
            sha256: 'abc',
            relativePath: 'assets/r18.png',
            mimeType: 'image/png',
            byteLength: 10,
            width: 10,
            height: 10,
            originKind: 'imported',
            parentAssetId: null,
            derivationKind: 'root',
            recipeId: null,
            stylePackId: null,
            sourceHash: null,
            promptFingerprint: null,
            ratingScope: 'adult_only',
            blurOverride: 'auto',
            metadataSource: 'none',
            seed: null,
            metadataJson: null,
            deletedAt: null,
            createdAt: '2026-12-20T00:00:00.000Z',
            updatedAt: '2026-12-20T00:00:00.000Z',
          },
        ],
        derivations: [],
        uses: [],
      }),
      'utf8',
    );
    const makeTree = (entries: SyncTreeManifest['entries']): SyncTreeManifest => ({
      schemaVersion: 1,
      syncId: 's1',
      title: 'T',
      createdAt: '2026-12-20T00:00:00.000Z',
      deviceId: 'd',
      deviceName: 'd',
      includeHindsight: true,
      includeSwipes: true,
      entries,
    });
    const mergeVis = await resolveThreeWayTreeMerge({
      baseTree: makeTree({
        [CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH]: {
          path: CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH,
          sha256: 'old',
          size: 1,
        },
      }),
      localTree: makeTree({}),
      remoteTree: makeTree({
        [CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH]: {
          path: CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH,
          sha256: 'new',
          size: visBytes.byteLength,
        },
      }),
      loadBaseBytes: async () => Buffer.from('{}'),
      loadLocalBytes: async () => null,
      loadRemoteBytes: async () => visBytes,
    });
    expect(mergeVis.conflicts).toHaveLength(0);
    const mergedVisText = Buffer.from(
      mergeVis.filesToWriteLocal.get(CLOUD_SYNC_VISUAL_MANIFEST_REL_PATH)!,
    ).toString('utf8');
    expect(mergedVisText).toContain('adult_only');

    // #9 partial canon conflict preserves clean auto-merged shard alongside conflicting shard
    const baseProj = "meta:\n  title: 'Base'\n  genre: 'fantasy'\n  logline: 'Base logline'\n";
    const localProj =
      "meta:\n  title: 'Local Title'\n  genre: 'fantasy'\n  logline: 'Base logline'\n";
    const remoteProj = "meta:\n  title: 'Base'\n  genre: 'fantasy'\n  logline: 'Remote logline'\n";
    const baseChar = "characters:\n  - id: c1\n    name: 'Alice'\n    role: 'hero'\n";
    const localChar = "characters:\n  - id: c1\n    name: 'Alice Local'\n    role: 'hero'\n";
    const remoteChar = "characters:\n  - id: c1\n    name: 'Alice Remote'\n    role: 'hero'\n";
    const canonMerge = await resolveThreeWayTreeMerge({
      baseTree: makeTree({
        'project.yaml': { path: 'project.yaml', sha256: 'b1', size: 1 },
        'canon/characters.yaml': { path: 'canon/characters.yaml', sha256: 'b2', size: 1 },
      }),
      localTree: makeTree({
        'project.yaml': { path: 'project.yaml', sha256: 'l1', size: 1 },
        'canon/characters.yaml': { path: 'canon/characters.yaml', sha256: 'l2', size: 1 },
      }),
      remoteTree: makeTree({
        'project.yaml': { path: 'project.yaml', sha256: 'r1', size: 1 },
        'canon/characters.yaml': { path: 'canon/characters.yaml', sha256: 'r2', size: 1 },
      }),
      loadBaseBytes: async (p) => Buffer.from(p === 'project.yaml' ? baseProj : baseChar, 'utf8'),
      loadLocalBytes: async (p) =>
        Buffer.from(p === 'project.yaml' ? localProj : localChar, 'utf8'),
      loadRemoteBytes: async (p) =>
        Buffer.from(p === 'project.yaml' ? remoteProj : remoteChar, 'utf8'),
    });
    expect(canonMerge.conflicts.map((c) => c.path)).toEqual(['canon/characters.yaml']);
    expect(canonMerge.filesToWriteLocal.has('project.yaml')).toBe(true);
    const mergedProjText = Buffer.from(canonMerge.filesToWriteLocal.get('project.yaml')!).toString(
      'utf8',
    );
    expect(mergedProjText).toContain('Local Title');
    expect(mergedProjText).toContain('Remote logline');
  });

  it('#11: enforces enabled guard on snapshots, localModelOnly in snapshot manifest, clone confirmToken & Windows reserved name', async () => {
    const tmp = makeTempDir();
    const backend = new MemoryBackend();
    const disabledDev = makeDevice(tmp, 'Off', backend, { enabled: false });
    const projOff = path.join(tmp, 'proj-off');
    makeProject(projOff, '10003', 'Off\n');
    await expect(disabledDev.engine.createProjectSnapshot(projOff)).rejects.toMatchObject({
      code: 'not-configured',
    });
    await expect(
      disabledDev.engine.restoreProjectSnapshot({
        action: 'restore-snapshot',
        projectPath: projOff,
        snapshotId: 'snap-1',
        actionId: 'a1',
      }),
    ).rejects.toMatchObject({ code: 'not-configured' });
    await expect(disabledDev.engine.deleteProjectSnapshot(projOff, 'snap-1')).rejects.toMatchObject(
      { code: 'not-configured' },
    );
    await expect(disabledDev.engine.pruneProjectSnapshots(projOff, 5)).rejects.toMatchObject({
      code: 'not-configured',
    });

    const devA = makeDevice(tmp, 'A', backend, { localOnly: true });
    const devB = makeDevice(tmp, 'B', backend, { localOnly: false });
    const projA = path.join(tmp, 'local-only-proj');
    makeProject(projA, '10001', 'Private\n');
    await devA.engine.setProjectPolicy({
      action: 'set-policy',
      projectPath: projA,
      allowLocalModelOnlyPublicCloud: true,
      confirmToken: LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN,
    });
    await devA.engine.syncProject(projA);
    const snapRes = await devA.engine.createProjectSnapshot(projA, { label: 'local-only-snap' });
    const syncId = readLocalSyncState(projA)!.syncId;
    const rawSnap = await backend.getObject(
      `snapshots/${syncId}/${snapRes.snapshot.snapshotId}.json`,
    );
    expect(JSON.parse(Buffer.from(rawSnap!.body).toString('utf8')).tree.localModelOnly).toBe(true);

    await expect(
      devB.engine.cloneRemoteProject({
        action: 'clone-remote-project',
        syncId,
        targetName: 'CON',
        allowLocalModelOnlyPublicCloud: true,
      }),
    ).rejects.toMatchObject({ code: 'local-only-public-cloud-blocked' });

    const cloned = await devB.engine.cloneRemoteProject({
      action: 'clone-remote-project',
      syncId,
      targetName: 'CON',
      allowLocalModelOnlyPublicCloud: true,
      confirmToken: LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN,
    });
    expect(cloned.ok).toBe(true);
    expect(path.basename(cloned.projectPath!).toLowerCase()).toBe('project-con');
  });
});
