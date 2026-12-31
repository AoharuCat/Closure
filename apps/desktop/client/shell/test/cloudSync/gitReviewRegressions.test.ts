import fs from 'node:fs';
import path from 'node:path';
import { ALLOW_PUBLIC_GIT_REPO_CONFIRM_TOKEN } from '@closure/shared-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGitRemoteAdapter } from '../../main/cloudSync/gitBackend';
import { createCloudSyncGitHttpClient } from '@closure/creative-domains/cloudSync/gitHttpClient';
import { parseGitHubOwnerRepo } from '@closure/creative-domains/cloudSync/cloudSyncKeyGuard';
import {
  assertCloudSyncUrlSafe,
  classifyEndpoint,
} from '@closure/creative-domains/cloudSync/cloudSyncNetworkGuard';
import { toCloudSyncErrorInfo } from '@closure/creative-domains/cloudSync/cloudSyncPolicyGuard';
import { readLocalSyncState, writeLocalSyncState } from '@closure/creative-domains/cloudSync/portableSyncTree';
import { CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH } from '@closure/creative-domains/cloudSync/types';
import { broadcastCloudSyncEvent } from '../../main/ipc/cloudSyncIpc';
import {
  closeAllHindsightDbs,
  openProjectHindsightDb,
} from '@closure/storage-engine/runtime/hindsight/store';
import {
  DEFAULT_TEST_SCOPES,
  InMemoryS3Backend,
  cleanupTempDirs,
  configureGitEngine,
  createGitDeviceHarness,
  makeTempDir,
  writeSampleBook,
} from './helpers/gitTestFixtures';
import { type MockGitHttpServer, startMockGitHttpServer } from './helpers/mockGitHttpServer';

const tempDirs: string[] = [];
const servers: MockGitHttpServer[] = [];
const engines: Array<{ dispose(): void }> = [];

async function startServer() {
  const s = await startMockGitHttpServer();
  servers.push(s);
  return s;
}

function seedProjectHindsight(projectPath: string, text: string) {
  const db = openProjectHindsightDb(projectPath);
  const now = Date.now();
  db.prepare(
    `INSERT INTO hs_memory_units (unit_id, fact_type, source, domain, scope, rating_scope, canonical_key, content, status, proof_count, confidence, evidence_ids_json, locked, created_at_ms, updated_at_ms)
     VALUES (?, 'world', 'author_explicit', 'narrative_craft', 'project', 'general', ?, ?, 'active', 1, 0.95, '[]', 0, ?, ?)`,
  ).run(`u-${now}`, `k-${now}`, text, now, now);
}

afterEach(async () => {
  closeAllHindsightDbs();
  while (engines.length > 0) engines.pop()!.dispose();
  while (servers.length > 0) await servers.pop()!.close();
  await cleanupTempDirs(tempDirs);
});

describe('Wave 2 verifier review regressions (B1, B2, M1, M2, M4, M5, m1)', () => {
  it('[B1] preserves remote virtual sidecar (.closure/sync-hindsight.jsonl) during concurrent merge push on Git and S3', async () => {
    // 1. Git backend
    const server = await startServer();
    await server.ensureRepo('owner/b1-vault');
    const repoUrl = server.repoUrl('owner/b1-vault');
    const devA = createGitDeviceHarness(tempDirs, { hostname: 'DevA' });
    const devB = createGitDeviceHarness(tempDirs, { hostname: 'DevB' });
    engines.push(devA.engine, devB.engine);
    configureGitEngine(devA.engine, { repoUrl, deviceName: 'DevA' });
    configureGitEngine(devB.engine, { repoUrl, deviceName: 'DevB' });

    const bookA = writeSampleBook(path.join(makeTempDir(tempDirs), 'book-a'), {
      projectId: '10001',
      title: 'B1 Git Book',
      chapters: { 'ch01.md': 'Base chapter 1\n' },
    });
    await devA.engine.setProjectPolicy({ action: 'set-policy', projectPath: bookA, enabled: true });
    await devA.engine.syncProject(bookA);
    const syncId = readLocalSyncState(bookA)!.syncId;

    const cloned = await devB.engine.cloneRemoteProject({ action: 'clone-remote-project', syncId });
    const bookB = cloned.projectPath!;
    seedProjectHindsight(bookB, 'Remote B remembered the silver key');
    await devB.engine.syncProject(bookB);

    fs.writeFileSync(path.join(bookA, 'chapters', 'ch02.md'), 'Local A new chapter 2\n', 'utf8');
    const mergedGit = await devA.engine.syncProject(bookA);
    expect(mergedGit.changed).toBe(true);
    const branch = readLocalSyncState(bookA)!.gitBranch!;
    const remoteHsGit = await server.readServerFileAtRef(
      'owner/b1-vault',
      `refs/heads/${branch}`,
      CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH,
    );
    expect(Buffer.from(remoteHsGit!).toString('utf8')).toContain(
      'Remote B remembered the silver key',
    );
    const remoteCh2Git = await server.readServerFileAtRef(
      'owner/b1-vault',
      `refs/heads/${branch}`,
      'chapters/ch02.md',
    );
    expect(Buffer.from(remoteCh2Git!).toString('utf8')).toBe('Local A new chapter 2\n');

    // 2. S3 backend
    const s3 = new InMemoryS3Backend();
    const s3A = createGitDeviceHarness(tempDirs, { hostname: 'S3A', createBackend: () => s3 });
    const s3B = createGitDeviceHarness(tempDirs, { hostname: 'S3B', createBackend: () => s3 });
    engines.push(s3A.engine, s3B.engine);
    const saveS3 = (e: typeof s3A.engine, name: string) =>
      e.saveConfig({
        action: 'save-config',
        enabled: true,
        backend: 's3',
        deviceName: name,
        autoSync: true,
        dailyAutoSnapshot: false,
        snapshotRetentionCount: 10,
        globalScopes: DEFAULT_TEST_SCOPES,
        authInput: { accessKeyId: 'AKIA123456', secretAccessKey: 'SECRET123456' },
        s3: {
          endpoint: 'http://127.0.0.1:9000',
          region: 'auto',
          bucket: 'closure-b1',
          prefix: '',
          forcePathStyle: true,
          allowInsecureHttp: true,
        },
      });
    saveS3(s3A.engine, 'S3A');
    saveS3(s3B.engine, 'S3B');

    const s3BookA = writeSampleBook(path.join(makeTempDir(tempDirs), 's3-a'), {
      projectId: '10002',
      title: 'B1 S3 Book',
      chapters: { 'ch01.md': 'S3 base\n' },
    });
    await s3A.engine.setProjectPolicy({
      action: 'set-policy',
      projectPath: s3BookA,
      enabled: true,
    });
    await s3A.engine.syncProject(s3BookA);
    const s3SyncId = readLocalSyncState(s3BookA)!.syncId;

    const s3Cloned = await s3B.engine.cloneRemoteProject({
      action: 'clone-remote-project',
      syncId: s3SyncId,
    });
    seedProjectHindsight(s3Cloned.projectPath!, 'S3 remote hindsight note');
    await s3B.engine.syncProject(s3Cloned.projectPath!);

    fs.writeFileSync(path.join(s3BookA, 'chapters', 'ch02.md'), 'S3 local ch2\n', 'utf8');
    await s3A.engine.syncProject(s3BookA);
    const latestTree = readLocalSyncState(s3BookA)!.baseTree!;
    expect(latestTree.entries[CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH]).toBeDefined();
    expect(latestTree.entries['chapters/ch02.md']).toBeDefined();
    const hsObj = await s3.getObject(
      `objects/${latestTree.entries[CLOUD_SYNC_HINDSIGHT_JSONL_REL_PATH]!.sha256}`,
    );
    expect(Buffer.from(hsObj!.body).toString('utf8')).toContain('S3 remote hindsight note');
  });

  it('[B2] allows disabling allowPublicRepo and revokes authorization when repoUrl changes', () => {
    const dev = createGitDeviceHarness(tempDirs);
    engines.push(dev.engine);
    const base = { authMode: 'github-pat' as const };
    const pub = {
      allowPublicRepo: true,
      publicRepoConfirmToken: ALLOW_PUBLIC_GIT_REPO_CONFIRM_TOKEN,
    };
    expect(
      configureGitEngine(dev.engine, {
        ...base,
        ...pub,
        repoUrl: 'https://github.com/owner/public-a.git',
      }).git?.allowPublicRepo,
    ).toBe(true);
    expect(
      configureGitEngine(dev.engine, {
        ...base,
        allowPublicRepo: false,
        repoUrl: 'https://github.com/owner/public-a.git',
      }).git?.allowPublicRepo,
    ).toBe(false);
    configureGitEngine(dev.engine, {
      ...base,
      ...pub,
      repoUrl: 'https://github.com/owner/public-a.git',
    });
    const s3 = dev.engine.saveConfig({
      action: 'save-config',
      enabled: true,
      backend: 'git',
      autoSync: true,
      dailyAutoSnapshot: false,
      snapshotRetentionCount: 10,
      globalScopes: DEFAULT_TEST_SCOPES,
      git: {
        authMode: 'github-pat',
        repoUrl: 'https://github.com/owner/public-b.git',
        allowInsecureHttp: false,
      },
    });
    expect(s3.git?.allowPublicRepo).toBe(false);
    configureGitEngine(dev.engine, {
      ...base,
      ...pub,
      repoUrl: 'https://github.com/owner/public-b.git',
    });
    expect(() =>
      configureGitEngine(dev.engine, {
        ...base,
        allowPublicRepo: true,
        repoUrl: 'https://github.com/owner/public-c.git',
      }),
    ).toThrow(/public/i);
  });

  it('[M1] classifies fd00:ec2::254 as public-cloud and rejects metadata/embedded-cred redirects before DNS', async () => {
    expect(classifyEndpoint('http://[fd00:ec2::254]/latest/meta-data')).toBe('public-cloud');
    await expect(
      assertCloudSyncUrlSafe('http://[fd00:ec2::254]/latest/meta-data', {
        allowInsecureHttp: true,
      }),
    ).rejects.toMatchObject({ code: 'ssrf-metadata-blocked' });

    const dnsSpy = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    const client = createCloudSyncGitHttpClient({
      dnsLookup: dnsSpy,
      fetchFn: async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://alice:secret@evil.example/repo.git' },
        }),
    });
    await expect(
      client.request({ url: 'https://git.example/repo.git', method: 'GET' }),
    ).rejects.toMatchObject({ code: 'path-unsafe' });
    // DNS called only once for the initial safe hop, never for the credential-bearing redirect host
    expect(dnsSpy).toHaveBeenCalledTimes(1);
  });

  it('[M2] resets effectiveBaseTree when Wave 1 legacy S3 state (no lastSyncedBackend) switches to Git', async () => {
    const server = await startServer();
    await server.ensureRepo('owner/m2-vault');
    const repoUrl = server.repoUrl('owner/m2-vault');
    const devA = createGitDeviceHarness(tempDirs, { hostname: 'A' });
    const devB = createGitDeviceHarness(tempDirs, { hostname: 'B' });
    engines.push(devA.engine, devB.engine);
    configureGitEngine(devA.engine, { repoUrl, deviceName: 'A' });
    configureGitEngine(devB.engine, { repoUrl, deviceName: 'B' });

    const bookB = writeSampleBook(path.join(makeTempDir(tempDirs), 'm2-b'), {
      projectId: '20001',
      title: 'Legacy Switch',
      chapters: { 'ch01.md': 'Shared\n', 'remote-keep.md': 'Must survive\n' },
    });
    await devB.engine.setProjectPolicy({ action: 'set-policy', projectPath: bookB, enabled: true });
    await devB.engine.syncProject(bookB);
    const bState = readLocalSyncState(bookB)!;

    // Device A has legacy Wave 1 S3 sync state (no lastSyncedBackend) with remote-keep.md in old baseTree, deleted locally
    const bookA = writeSampleBook(path.join(makeTempDir(tempDirs), 'm2-a'), {
      projectId: '20002',
      title: 'Legacy Switch',
      chapters: { 'ch01.md': 'Shared\n' },
    });
    writeLocalSyncState(bookA, {
      schemaVersion: 1,
      syncId: bState.syncId,
      enabled: true,
      autoSync: true,
      includeHindsight: true,
      includeSwipes: true,
      publicCloudOverrideGranted: false,
      lastSyncedHeadId: 'legacy-s3-head-1',
      baseTree: bState.baseTree,
    });

    await devA.engine.syncProject(bookA);
    expect(fs.readFileSync(path.join(bookA, 'chapters', 'remote-keep.md'), 'utf8')).toBe(
      'Must survive\n',
    );
    const remoteKeep = await server.readServerFileAtRef(
      'owner/m2-vault',
      `refs/heads/${bState.gitBranch!}`,
      'chapters/remote-keep.md',
    );
    expect(remoteKeep).not.toBeNull();
  });

  it('[M4 & M5 & m1] handles www.github.com + unknown visibility Fail-Closed, snapshot localModelOnly blocks with 0 outbound calls, and redacts secrets', async () => {
    expect(parseGitHubOwnerRepo('https://www.github.com/octo/vault.git')).toEqual({
      owner: 'octo',
      repo: 'vault',
    });

    const baseCfg = {
      authMode: 'github-pat' as const,
      allowInsecureHttp: false,
      allowPublicRepo: false,
      username: '',
    };
    const adapter = createGitRemoteAdapter({
      config: { ...baseCfg, repoUrl: 'https://www.github.com/octo/vault.git' },
      credentials: { authMode: 'github-pat', token: 'ghp_TestTokenValue12345' },
      mirrorsRoot: makeTempDir(tempDirs),
      dnsLookup: async () => [{ address: '140.82.121.4', family: 4 }],
      fetchFn: async () =>
        new Response(JSON.stringify({ full_name: 'octo/vault' }), { status: 200 }),
    });
    await expect(adapter.testConnection()).rejects.toMatchObject({ code: 'repo-not-private' });

    const outboundSpy = vi.fn(async () => new Response('', { status: 200 }));
    const dev = createGitDeviceHarness(tempDirs, {
      checkLocalOnly: () => true,
      fetchFn: outboundSpy,
    });
    engines.push(dev.engine);
    configureGitEngine(dev.engine, {
      repoUrl: 'http://127.0.0.1:9999/owner/lan.git',
      allowInsecureHttp: true,
    });
    const book = writeSampleBook(path.join(makeTempDir(tempDirs), 'm5-book'), {
      projectId: '30001',
      title: 'Local Only Book',
    });
    await dev.engine.setProjectPolicy({
      action: 'set-policy',
      projectPath: book,
      enabled: true,
      customGitRepoUrl: 'https://github.com/owner/public-cloud.git',
    });
    const blocked = { code: 'local-only-public-cloud-blocked' };
    expect(await dev.engine.listProjectSnapshots(book)).toEqual([]);
    for (const p of [
      dev.engine.restoreProjectSnapshot({
        action: 'restore-snapshot',
        projectPath: book,
        snapshotId: 'snap-1',
        actionId: 'a1',
      }),
      dev.engine.deleteProjectSnapshot(book, 'snap-1'),
      dev.engine.pruneProjectSnapshots(book, 5),
    ]) {
      await expect(p).rejects.toMatchObject(blocked);
    }
    expect(outboundSpy).not.toHaveBeenCalled();

    const info = toCloudSyncErrorInfo(new Error('Failed auth with ghp_LeakedSecretToken123456'));
    expect(info.errorMessage).not.toContain('ghp_LeakedSecretToken123456');
    expect(info.errorMessage).toContain('[REDACTED]');
    const sent: unknown[] = [];
    const win = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: (_c: string, p: unknown) => sent.push(p) },
    };
    broadcastCloudSyncEvent(
      {
        scope: 'project',
        state: 'error',
        errorMessage: 'Push github_pat_VerySecretToken987654',
        updatedAt: new Date().toISOString(),
      },
      () => [win],
    );
    expect(JSON.stringify(sent)).not.toContain('github_pat_VerySecretToken987654');
    expect(JSON.stringify(sent)).toContain('[REDACTED]');
  });
});
