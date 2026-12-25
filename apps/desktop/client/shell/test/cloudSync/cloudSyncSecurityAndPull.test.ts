import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN } from '@closure/shared-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CloudSyncEngine } from '../../main/cloudSync/cloudSyncEngine';
import {
  assertNotShowcaseSync,
  evaluateProjectCloudSyncPolicy,
  validateLocalOnlyPublicCloudOverride,
} from '@closure/creative-domains/cloudSync/cloudSyncPolicyGuard';
import {
  applyCloudSyncPull,
  backfillVisualManifestToRegistry,
  type PullApplierDeps,
} from '../../main/cloudSync/cloudSyncPullApplier';
import { CloudSyncVaultStore } from '@closure/creative-domains/cloudSync/cloudSyncVaultStore';
import {
  extractLocalProjectIdFromYaml,
  readLocalSyncState,
} from '@closure/creative-domains/cloudSync/portableSyncTree';
import {
  CloudSyncError,
  type CloudStorageBackend,
  type VisualManifestV1,
} from '@closure/creative-domains/cloudSync/types';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import {
  getVisualAsset,
  upsertVisualAsset,
} from '@closure/storage-engine/db/visualRegistryRepository';
import { createStrictSecretVault } from '@closure/shell-core/security/strictSecretVault';

const mockState = vi.hoisted(() => ({ userDataDir: '' }));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => mockState.userDataDir || actual.tmpdir(),
    default: { ...actual, homedir: () => mockState.userDataDir || actual.tmpdir() },
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => mockState.userDataDir || os.tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
}));

function makeStubBackend(): CloudStorageBackend {
  return {
    kind: 's3',
    testConnection: async () => ({ ok: true, latencyMs: 1, endpointClass: 'public-cloud' }),
    headObject: async () => null,
    getObject: async () => null,
    putObject: async () => ({ etag: 'e1' }),
    deleteObject: async () => {},
    listObjects: async () => [],
  };
}

describe('CloudSync security guards, vault Fail-Closed, visual rail protection & 12-step pull order', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-cs-sec-'));
    mockState.userDataDir = tmpRoot;
  });

  afterEach(() => {
    try {
      closeDb();
    } catch {
      /* ignore */
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('hard-denies 00000 showcase sandbox on policy guard, engine, and pull applier', async () => {
    const showcaseDir = path.join(tmpRoot, '00000');
    mkdirSync(showcaseDir, { recursive: true });

    expect(() => assertNotShowcaseSync(showcaseDir)).toThrowError(CloudSyncError);
    try {
      assertNotShowcaseSync(showcaseDir);
    } catch (e) {
      expect((e as CloudSyncError).code).toBe('showcase-denied');
    }

    const vaultStore = new CloudSyncVaultStore({ configDir: path.join(tmpRoot, 'cfg') });
    const engine = new CloudSyncEngine({ vaultStore, createBackend: makeStubBackend });
    const status = await engine.getProjectStatus(showcaseDir);
    expect(status.eligible).toBe(false);
    expect(status.ineligibleReason).toBe('showcase-sandbox');

    await expect(
      engine.setProjectPolicy({ action: 'set-policy', projectPath: showcaseDir, enabled: true }),
    ).rejects.toMatchObject({ code: 'showcase-denied' });
    await expect(
      applyCloudSyncPull({
        projectPath: showcaseDir,
        actionId: 'a1',
        filesToWrite: new Map(),
      }),
    ).rejects.toMatchObject({ code: 'showcase-denied' });
  });

  it('enforces localModelOnly Fail-Closed on public-cloud, allows LAN/loopback, and requires explicit confirmToken', () => {
    const proj = path.join(tmpRoot, 'private-novel');
    mkdirSync(proj, { recursive: true });

    const pubBlocked = evaluateProjectCloudSyncPolicy({
      projectPath: proj,
      endpoint: 'https://s3.us-east-1.amazonaws.com',
      isLocalOnlyOverride: true,
      publicCloudOverrideGranted: false,
    });
    expect(pubBlocked.allowed).toBe(false);
    expect(pubBlocked.publicCloudBlocked).toBe(true);
    expect(pubBlocked.blockCode).toBe('local-only-public-cloud-blocked');

    const lanAllowed = evaluateProjectCloudSyncPolicy({
      projectPath: proj,
      endpoint: 'http://192.168.1.50:9000',
      isLocalOnlyOverride: true,
      publicCloudOverrideGranted: false,
    });
    expect(lanAllowed.allowed).toBe(true);
    expect(lanAllowed.endpointClass).toBe('private-lan');

    const loopbackAllowed = evaluateProjectCloudSyncPolicy({
      projectPath: proj,
      endpoint: 'http://127.0.0.1:9000',
      isLocalOnlyOverride: true,
      publicCloudOverrideGranted: false,
    });
    expect(loopbackAllowed.allowed).toBe(true);
    expect(loopbackAllowed.endpointClass).toBe('loopback');

    expect(() => validateLocalOnlyPublicCloudOverride(true, undefined)).toThrowError(
      CloudSyncError,
    );
    expect(() => validateLocalOnlyPublicCloudOverride(true, 'WRONG_TOKEN')).toThrowError(
      CloudSyncError,
    );
    expect(validateLocalOnlyPublicCloudOverride(true, LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN)).toBe(
      true,
    );

    const pubAuthorized = evaluateProjectCloudSyncPolicy({
      projectPath: proj,
      endpoint: 'https://s3.us-east-1.amazonaws.com',
      isLocalOnlyOverride: true,
      publicCloudOverrideGranted: true,
    });
    expect(pubAuthorized.allowed).toBe(true);
    expect(pubAuthorized.publicCloudBlocked).toBe(false);
  });

  it('enforces StrictSecretVault Fail-Closed (no plaintext fallback) and zero-secret public DTO', () => {
    const unavailableVault = createStrictSecretVault({
      storage: {
        isEncryptionAvailable: () => false,
        encryptString: () => Buffer.alloc(0),
        decryptString: () => '',
      },
    });
    const storeFail = new CloudSyncVaultStore({
      configDir: path.join(tmpRoot, 'vault-fail'),
      vault: unavailableVault,
    });
    expect(() =>
      storeFail.saveCredentials({
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'TOPSECRET_PLAIN_KEY_999',
      }),
    ).toThrowError(CloudSyncError);
    expect(existsSync(storeFail.getVaultPath())).toBe(false);

    const workingVault = createStrictSecretVault({
      storage: {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => 'gnome_libsecret',
        encryptString: (plain) => Buffer.from(Buffer.from(plain, 'utf8').toString('hex'), 'utf8'),
        decryptString: (buf) => Buffer.from(buf.toString('utf8'), 'hex').toString('utf8'),
      },
    });
    const storeOk = new CloudSyncVaultStore({
      configDir: path.join(tmpRoot, 'vault-ok'),
      vault: workingVault,
    });
    storeOk.saveCredentials({
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'TOPSECRET_PLAIN_KEY_999',
      sessionToken: 'SESS_TOKEN_ABC123456',
    });
    const onDisk = readFileSync(storeOk.getVaultPath(), 'utf8');
    expect(onDisk).not.toContain('TOPSECRET_PLAIN_KEY_999');
    expect(onDisk).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(onDisk).not.toContain('SESS_TOKEN_ABC123456');

    const dto = storeOk.getPublicSettingsDto([
      'AKIAIOSFODNN7EXAMPLE',
      'TOPSECRET_PLAIN_KEY_999',
      'SESS_TOKEN_ABC123456',
    ]);
    expect(dto.s3.hasStoredSecret).toBe(true);
    expect(dto.s3.accessKeyIdHint).toBe('AKIA…LE');
    const serialized = JSON.stringify(dto);
    expect(serialized).not.toContain('TOPSECRET_PLAIN_KEY_999');
    expect(serialized).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('prevents adult_only visual asset rail downgrade and preserves deleted_at & blur_override on backfill', () => {
    getDb();
    const projectId = '00009';
    ensureProject({
      projectId,
      name: 'Dual Rail Book',
      type: 'novel',
      localFingerprint: path.join(tmpRoot, 'dual-rail-book'),
    });
    const shaAdult = 'a'.repeat(64);

    // Seed local registry with an adult_only asset, explicit blur_override, and deleted_at tombstone
    upsertVisualAsset({
      assetId: 'vis-r18-1',
      projectId,
      sha256: shaAdult,
      relativePath: 'assets/r18-scene.png',
      mimeType: 'image/png',
      byteLength: 1024,
      width: 512,
      height: 512,
      ratingScope: 'adult_only',
      blurOverride: 'force_blur',
      deletedAt: '2026-12-19T10:00:00.000Z',
      deduplicateBySha256: false,
    });

    // Incoming manifest attempts to downgrade ratingScope to 'general', reset blurOverride to 'auto', and clear deletedAt
    const baseAsset = {
      sha256: shaAdult,
      mimeType: 'image/png' as const,
      byteLength: 1024,
      width: 512,
      height: 512,
      originKind: 'generated' as const,
      parentAssetId: null,
      derivationKind: 'root' as const,
      recipeId: null,
      stylePackId: null,
      sourceHash: null,
      promptFingerprint: null,
      ratingScope: 'general' as const,
      blurOverride: 'auto' as const,
      metadataSource: 'none' as const,
      seed: null,
      metadataJson: null,
      deletedAt: null,
      createdAt: '2026-12-19T09:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    };
    const incoming: VisualManifestV1 = {
      schemaVersion: 1,
      generatedAt: '2026-12-20T00:00:00.000Z',
      assets: [
        { ...baseAsset, assetId: 'vis-r18-1', relativePath: 'assets/r18-scene.png' },
        {
          ...baseAsset,
          assetId: 'vis-r18-clone',
          relativePath: 'assets/r18-copy.png',
          originKind: 'imported',
        },
      ],
      derivations: [],
      uses: [],
    };

    backfillVisualManifestToRegistry(projectId, incoming);

    const row1 = getVisualAsset(projectId, 'vis-r18-1');
    expect(row1?.rail).toBe('adult_only');
    expect(row1?.blurOverride).toBe('force_blur');
    const rawRow1 = getDb()
      .prepare(
        'SELECT rating_scope, deleted_at, blur_override FROM closure_visual_assets WHERE project_id=? AND asset_id=?',
      )
      .get(projectId, 'vis-r18-1') as {
      rating_scope: string;
      deleted_at: string | null;
      blur_override: string;
    };
    expect(rawRow1.rating_scope).toBe('adult_only');
    expect(rawRow1.deleted_at).toBe('2026-12-19T10:00:00.000Z');
    expect(rawRow1.blur_override).toBe('force_blur');

    const rowClone = getVisualAsset(projectId, 'vis-r18-clone');
    expect(rowClone?.rail).toBe('adult_only');
  });

  it('executes the exact 12-step safe Pull landing order with pre-pull Git protection and local projectId stamping', async () => {
    const projectDir = path.join(tmpRoot, 'pull-order-book');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    writeFileSync(
      path.join(projectDir, 'project.yaml'),
      "meta:\n  project_id: '00077'\n  title: 'Before'\n",
      'utf8',
    );
    writeFileSync(path.join(projectDir, 'chapters', 'old.md'), 'remove me', 'utf8');

    const trace: string[] = [];
    const deps: PullApplierDeps = {
      sealBackupScheduler: (owner) => {
        trace.push('1a:sealBackup');
        owner.attach('backup', {
          assertSealed() {},
          async drain() {
            trace.push('1b:backupDrain');
          },
          release() {
            trace.push('12d:backupRelease');
          },
        });
      },
      sealAtlas: () => {
        trace.push('1c:sealAtlas');
        return {
          invalidateSessionRevision: () => 2,
          release: () => trace.push('12c:atlasRelease'),
        };
      },
      withLock: async (_p, fn) => {
        trace.push('2:lockEnter');
        try {
          return await fn();
        } finally {
          trace.push('12a:lockExit');
        }
      },
      captureChapterHashes: () => {
        trace.push('3:captureChapterHashes');
        return new Map([['ch1', 'abc']]);
      },
      unwatchProject: () => {
        trace.push('4a:unwatchProject');
        return true;
      },
      stopDerivedWatchers: async () => {
        trace.push('4b:stopDerivedWatchers');
      },
      cancelDerivedBus: async () => {
        trace.push('5a:cancelDerivedBus');
      },
      drainAndCloseDeepInquiry: async () => {
        trace.push('5b:drainCloseDeepInquiry');
      },
      closeProjectSqlite: () => {
        trace.push('6:closeProjectSqlite');
      },
      isGitRepo: async () => {
        trace.push('7a:isGitRepo');
        return true;
      },
      createPrePullGitNode: async (_root, msg) => {
        trace.push(`7b:prePullGit:${msg}`);
        return { oid: 'oid-safe-001' };
      },
      assertWritablePath: () => {
        if (!trace.includes('8a:assertWritable')) trace.push('8a:assertWritable');
      },
      importHindsight: () => {
        trace.push('8b:importHindsight');
      },
      mergeSwipes: () => {
        trace.push('8c:mergeSwipes');
      },
      backfillVisuals: () => {
        trace.push('9:backfillVisuals');
      },
      invalidateCaches: () => {
        trace.push('10a:invalidateCaches');
      },
      reconcileAtlas: async () => {
        trace.push('10b:reconcileAtlas');
        return {
          present: false,
          valid: true,
          revision: null,
          sessionEpoch: 2,
          validationDiagnostics: [],
          danglingStoryChanges: [],
          clearedStaleSyncConflicts: 0,
          notifiedUi: false,
        };
      },
      reconcileDerived: async () => {
        trace.push('10c:reconcileDerived');
        return { warnings: [] } as unknown as Awaited<
          ReturnType<NonNullable<PullApplierDeps['reconcileDerived']>>
        >;
      },
      watchProject: () => {
        trace.push('12b:watchProject');
      },
      startDerivedWatchers: () => {
        trace.push('12b2:startDerivedWatchers');
      },
      notifyUi: () => {
        trace.push('12e:notifyUi');
      },
    };

    const res = await applyCloudSyncPull({
      projectPath: projectDir,
      actionId: 'pull-42',
      syncId: 'sync-xyz',
      filesToWrite: new Map<string, Uint8Array>([
        ['project.yaml', Buffer.from("meta:\n  title: 'After Pull'\n", 'utf8')],
        ['chapters/ch1.md', Buffer.from('Pulled chapter\n', 'utf8')],
      ]),
      filesToDelete: ['chapters/old.md'],
      hindsightJsonl:
        '{"type":"retracted","data":{"fingerprint":"fp1","source_unit_id":null,"reason":"r","created_at_ms":1}}\n',
      swipesByChapter: new Map([
        ['ch1', '{"chapterId":"ch1","activeSwipeId":null,"maxSwipes":8,"swipes":[]}'],
      ]),
      visualManifest: {
        schemaVersion: 1,
        generatedAt: '2026-12-20T00:00:00.000Z',
        assets: [],
        derivations: [],
        uses: [],
      },
      nextSyncState: {
        schemaVersion: 1,
        syncId: 'sync-xyz',
        enabled: true,
        autoSync: true,
        includeHindsight: true,
        includeSwipes: true,
        publicCloudOverrideGranted: false,
        lastSyncedHeadId: 'head-99',
      },
      deps,
    });

    expect(res.prePullCommitId).toBe('oid-safe-001');
    expect(existsSync(path.join(projectDir, 'chapters', 'old.md'))).toBe(false);
    expect(readFileSync(path.join(projectDir, 'chapters', 'ch1.md'), 'utf8')).toBe(
      'Pulled chapter\n',
    );
    // Local 5-digit meta.project_id '00077' is preserved onto pulled portable project.yaml
    expect(
      extractLocalProjectIdFromYaml(readFileSync(path.join(projectDir, 'project.yaml'), 'utf8')),
    ).toBe('00077');
    expect(readLocalSyncState(projectDir)?.lastSyncedHeadId).toBe('head-99');

    expect(trace).toEqual([
      '1a:sealBackup',
      '1b:backupDrain',
      '1c:sealAtlas',
      '2:lockEnter',
      '3:captureChapterHashes',
      '4a:unwatchProject',
      '4b:stopDerivedWatchers',
      '5a:cancelDerivedBus',
      '5b:drainCloseDeepInquiry',
      '6:closeProjectSqlite',
      '7a:isGitRepo',
      '7b:prePullGit:云同步拉取前保护 · pull-42',
      '8a:assertWritable',
      '8b:importHindsight',
      '8c:mergeSwipes',
      '9:backfillVisuals',
      '10a:invalidateCaches',
      '10b:reconcileAtlas',
      '10c:reconcileDerived',
      '12a:lockExit',
      '12c:atlasRelease',
      '12d:backupRelease',
      '12b:watchProject',
      '12b2:startDerivedWatchers',
      '12e:notifyUi',
    ]);
  });
});
