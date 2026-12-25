import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN, type ModelConfig } from '@closure/shared-contracts';
import git from 'isomorphic-git';
import { afterEach, describe, expect, it, vi } from 'vitest';
import yaml from 'yaml';
import {
  CLOUD_SYNC_GIT_CHUNKS_INDEX_REL_PATH,
  CLOUD_SYNC_GIT_GLOBAL_BRANCH,
  CLOUD_SYNC_GIT_MANIFEST_REL_PATH,
  CLOUD_SYNC_GIT_SWIPES_REL_PATH,
  DEFAULT_BLOB_CHUNK_SIZE_BYTES,
  GIT_CHUNK_THRESHOLD_BYTES,
  LOCAL_ONLY_PREFERENCE_KEYS,
  extractLocalProjectIdFromYaml,
  readLocalSyncState,
  readRawTreeBlobOids,
} from '../../main/cloudSync';
import { writeStoredConflicts } from '@closure/creative-domains/cloudSync/cloudSyncMergeResolver';
import { commitGitTree, writeRawFilesToGitTree } from '@closure/creative-domains/cloudSync/gitTreeCodec';
import {
  closeAllHindsightDbs,
  closeGlobalHindsightDb,
  openGlobalHindsightDb,
} from '@closure/storage-engine/runtime/hindsight/store';
import {
  DEFAULT_TEST_SCOPES,
  InMemoryS3Backend,
  cleanupTempDirs,
  configureGitEngine,
  createGitDeviceHarness,
  makeTempDir,
  sha256Hex,
  writeSampleBook,
} from './helpers/gitTestFixtures';
import { type MockGitHttpServer, startMockGitHttpServer } from './helpers/mockGitHttpServer';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  safeStorage: { isEncryptionAvailable: () => false },
}));

const tempDirs: string[] = [];
const servers: MockGitHttpServer[] = [];
const disposers: Array<() => void> = [];
const dec = new TextDecoder();
const startServer = async () => {
  const s = await startMockGitHttpServer();
  servers.push(s);
  return s;
};
const readTxt = async (s: MockGitHttpServer, rp: string, ref: string, fp: string) => {
  const b = await s.readServerFileAtRef(rp, ref, fp);
  return b ? dec.decode(b) : null;
};
const writeF = (dir: string, rel: string, data: string) => {
  const t = path.join(dir, rel);
  fs.mkdirSync(path.dirname(t), { recursive: true });
  fs.writeFileSync(t, data, 'utf8');
};
const readF = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
const refsWith = async (s: MockGitHttpServer, rp: string, prefix: string) =>
  Object.keys(await s.listServerRefs(rp)).filter((r) => r.startsWith(prefix));
const mkDev = (opts?: Parameters<typeof createGitDeviceHarness>[1]) => {
  const d = createGitDeviceHarness(tempDirs, opts);
  disposers.push(() => d.engine.dispose());
  return d;
};
const enable = (e: ReturnType<typeof mkDev>['engine'], projectPath: string) =>
  e.setProjectPolicy({ action: 'set-policy', projectPath, enabled: true });
const sampleSwipe = {
  chapterId: 'ch-1',
  activeSwipeId: 'sw-1',
  maxSwipes: 6,
  swipes: [
    {
      swipeId: 'sw-1',
      index: 1,
      source: 'revised',
      createdAtIso: '2026-12-20T01:00:00.000Z',
      charCount: 8,
      sha256: sha256Hex('alt text'),
      bodyMarkdown: 'alt text',
      ratingScope: 'general',
    },
  ],
};

afterEach(async () => {
  vi.restoreAllMocks();
  while (disposers.length > 0) disposers.pop()!();
  closeAllHindsightDbs();
  while (servers.length > 0) await servers.pop()!.close();
  await cleanupTempDirs(tempDirs);
});

describe('Git orphan branches, 3-way merge, CAS retry, and .git isolation', () => {
  it('coexists on disjoint orphan branches, strips project_id, keeps branch on rename, isolates .git', async () => {
    const srv = await startServer();
    await srv.ensureRepo('octo/vault');
    const dev = mkDev();
    configureGitEngine(dev.engine, { repoUrl: srv.repoUrl('octo/vault') });
    const sentinel = 'ref: refs/heads/local-sentinel\n';
    const b1 = writeSampleBook(makeTempDir(tempDirs), {
      projectId: '11111',
      title: 'Alpha Story',
      chapters: { 'ch01.md': 'Alpha Ch 1\n' },
      canon: { 'world.yaml': 'era: medieval\n' },
      swipes: { 'ch-1': sampleSwipe },
      gitSentinel: sentinel,
    });
    const b2 = writeSampleBook(makeTempDir(tempDirs), {
      projectId: '22222',
      title: 'Beta Tale',
      chapters: { 'ch01.md': 'Beta Ch 1\n' },
    });
    const mtime0 = fs.statSync(path.join(b1, '.git/HEAD')).mtimeMs;
    await enable(dev.engine, b1);
    await enable(dev.engine, b2);
    await dev.engine.syncProject(b1, { mode: 'push' });
    await dev.engine.syncProject(b2, { mode: 'push' });

    const [st1, st2] = [readLocalSyncState(b1)!, readLocalSyncState(b2)!];
    expect(st1.gitBranch).toMatch(/^book\/alpha-story-[a-z0-9]{8}$/);
    expect(st2.gitBranch).toMatch(/^book\/beta-tale-[a-z0-9]{8}$/);
    expect(st1.gitBranch).not.toBe(st2.gitBranch);
    const [r1, r2] = [`refs/heads/${st1.gitBranch}`, `refs/heads/${st2.gitBranch}`];
    expect((await srv.readServerCommit('octo/vault', r1)).commit.parent).toEqual([]);
    expect((await srv.readServerCommit('octo/vault', r2)).commit.parent).toEqual([]);
    const pYaml = (await readTxt(srv, 'octo/vault', r1, 'project.yaml'))!;
    expect(extractLocalProjectIdFromYaml(pYaml)).toBeNull();
    expect(await readTxt(srv, 'octo/vault', r1, 'chapters/ch01.md')).toBe('Alpha Ch 1\n');
    expect(await readTxt(srv, 'octo/vault', r1, 'canon/world.yaml')).toBe('era: medieval\n');
    expect(await readTxt(srv, 'octo/vault', r1, CLOUD_SYNC_GIT_SWIPES_REL_PATH)).not.toBeNull();
    expect(await readTxt(srv, 'octo/vault', r1, CLOUD_SYNC_GIT_MANIFEST_REL_PATH)).not.toBeNull();

    writeF(b1, 'project.yaml', readF(b1, 'project.yaml').replace('Alpha Story', 'Renamed'));
    await dev.engine.syncProject(b1, { mode: 'push' });
    expect(readLocalSyncState(b1)?.gitBranch).toBe(st1.gitBranch);
    expect(await refsWith(srv, 'octo/vault', 'refs/heads/book/')).toHaveLength(2);
    expect(readF(b1, '.git/HEAD')).toBe(sentinel);
    expect(fs.statSync(path.join(b1, '.git/HEAD')).mtimeMs).toBe(mtime0);
    expect(fs.readdirSync(dev.mirrorsRoot).some((n) => n.endsWith('.git'))).toBe(true);
  });

  it('retries CAS conflict with 3-way auto-merge and pauses on hard conflict until resolved', async () => {
    const srv = await startServer();
    await srv.ensureRepo('octo/collab');
    const url = srv.repoUrl('octo/collab');
    const devA = mkDev({ hostname: 'Dev-A' });
    const devB = mkDev({ hostname: 'Dev-B' });
    configureGitEngine(devA.engine, { repoUrl: url });
    configureGitEngine(devB.engine, { repoUrl: url });
    const bA = writeSampleBook(makeTempDir(tempDirs), {
      projectId: '30001',
      title: 'Collab',
      chapters: { 'ch01.md': 'Base 1\n', 'ch02.md': 'Base 2\n' },
    });
    await enable(devA.engine, bA);
    await devA.engine.syncProject(bA, { mode: 'push' });
    const syncId = readLocalSyncState(bA)!.syncId;
    const bB = (await devB.engine.cloneRemoteProject({ action: 'clone-remote-project', syncId }))
      .projectPath;
    expect(bB).toBeDefined();
    if (!bB) return;

    writeF(bA, 'chapters/ch01.md', 'A 1\n');
    srv.failNextPushWithCas = true;
    expect((await devA.engine.syncProject(bA, { mode: 'auto' })).changed).toBe(true);
    writeF(bB, 'chapters/ch02.md', 'B 2\n');
    expect((await devB.engine.syncProject(bB, { mode: 'auto' })).conflicts).toBeUndefined();
    expect(readF(bB, 'chapters/ch01.md')).toBe('A 1\n');
    expect(readF(bB, 'chapters/ch02.md')).toBe('B 2\n');

    writeF(bA, 'chapters/ch01.md', 'A Conf\n');
    writeF(bB, 'chapters/ch01.md', 'B Conf\n');
    await devA.engine.syncProject(bA, { mode: 'push' });
    const cfOut = await devB.engine.syncProject(bB, { mode: 'auto' });
    expect(cfOut.conflicts?.length).toBeGreaterThan(0);
    expect(readLocalSyncState(bB)?.lastErrorCode).toBe('hard-conflict');
    expect((await devB.engine.syncProject(bB, { mode: 'auto' })).changed).toBe(false);
    const res = await devB.engine.resolveProjectConflict({
      projectPath: bB,
      conflictId: cfOut.conflicts![0]!.conflictId,
      actionId: 'resolve-1',
      resolution: 'keep-local',
    });
    expect(res).toMatchObject({ ok: true, remainingConflicts: [] });
    expect(readF(bB, 'chapters/ch01.md')).toBe('B Conf\n');
  });
});

describe('Large file chunking and integrity verification', () => {
  it('checks 45 MiB constants, chunks oversized blobs, reassembles losslessly, rejects tampering', async () => {
    expect(GIT_CHUNK_THRESHOLD_BYTES).toBe(47_185_920);
    expect(DEFAULT_BLOB_CHUNK_SIZE_BYTES).toBe(41_943_040);
    const srv = await startServer();
    await srv.ensureRepo('octo/chunks');
    const url = srv.repoUrl('octo/chunks');
    const cOpts = { gitChunkThresholdBytes: 64 * 1024, gitChunkSizeBytes: 32 * 1024 };
    const [devA, devB, devC] = [mkDev(cOpts), mkDev(cOpts), mkDev()];
    for (const d of [devA, devB, devC]) configureGitEngine(d.engine, { repoUrl: url });
    const bigBytes = randomBytes(100 * 1024);
    const bigSha = sha256Hex(bigBytes);
    const bA = writeSampleBook(makeTempDir(tempDirs), {
      projectId: '40001',
      title: 'Chunked',
      binaryFiles: { 'assets/large.bin': bigBytes },
    });
    await enable(devA.engine, bA);
    await devA.engine.syncProject(bA, { mode: 'push' });

    const st = readLocalSyncState(bA)!;
    const ref = `refs/heads/${st.gitBranch}`;
    const gitdir = srv.getRepoGitdir('octo/chunks');
    const commit = await srv.readServerCommit('octo/chunks', ref);
    const raw = await readRawTreeBlobOids(gitdir, commit.oid);
    expect(raw.has('assets/large.bin')).toBe(false);
    expect(raw.has(CLOUD_SYNC_GIT_CHUNKS_INDEX_REL_PATH)).toBe(true);
    const pfx = `.closure/sync-chunks/${bigSha}.part`;
    const parts = [...raw.keys()].filter((k) => k.startsWith(pfx)).sort();
    expect(parts).toHaveLength(4);

    const c = await devB.engine.cloneRemoteProject({
      action: 'clone-remote-project',
      syncId: st.syncId,
    });
    const clonedPath = c.projectPath;
    expect(clonedPath).toBeDefined();
    if (!clonedPath) return;
    expect(sha256Hex(fs.readFileSync(path.join(clonedPath, 'assets/large.bin')))).toBe(bigSha);
    expect(fs.existsSync(path.join(clonedPath, '.closure/sync-chunks'))).toBe(false);

    const files = new Map<string, Uint8Array>();
    for (const [rel, meta] of raw.entries()) {
      const copy = new Uint8Array((await git.readBlob({ fs, gitdir, oid: meta.oid })).blob);
      if (rel === parts[0]) copy[0] = (copy[0]! ^ 0xff) & 0xff;
      files.set(rel, copy);
    }
    const treeOid = await writeRawFilesToGitTree(gitdir, files);
    await commitGitTree({ gitdir, treeOid, parents: [commit.oid], message: 'tamper', ref });
    const cloneBad = devC.engine.cloneRemoteProject({
      action: 'clone-remote-project',
      syncId: st.syncId,
    });
    await expect(cloneBad).rejects.toMatchObject({ code: 'integrity-mismatch' });
  });
});

describe('Annotated tag snapshots, retention pruning, and restore', () => {
  it('creates manual & daily-auto tags, prunes beyond retention, and restores cleanly', async () => {
    const srv = await startServer();
    await srv.ensureRepo('octo/snaps');
    let tickMs = Date.parse('2026-12-20T01:00:00.000Z');
    const dev = mkDev({ now: () => new Date(tickMs) });
    configureGitEngine(dev.engine, {
      repoUrl: srv.repoUrl('octo/snaps'),
      snapshotRetentionCount: 2,
      dailyAutoSnapshot: true,
    });
    const b = writeSampleBook(makeTempDir(tempDirs), {
      projectId: '50001',
      title: 'Snaps',
      chapters: { 'ch01.md': 'v1\n' },
    });
    await enable(dev.engine, b);
    await dev.engine.syncProject(b, { mode: 'push', triggerDailySnapshot: true });
    expect((await dev.engine.listProjectSnapshots(b))[0]?.trigger).toBe('daily-auto');
    const refs1 = await srv.listServerRefs('octo/snaps');
    const tagOid = Object.entries(refs1).find(([r]) => r.startsWith('refs/tags/backup/'))![1];
    const tag = await git.readTag({ fs, gitdir: srv.getRepoGitdir('octo/snaps'), oid: tagOid });
    expect(tag.tag.message).toContain('---closure-snapshot-meta---');

    tickMs += 60_000;
    writeF(b, 'chapters/ch01.md', 'v2\n');
    await dev.engine.syncProject(b, { mode: 'push' });
    const s2 = await dev.engine.createProjectSnapshot(b, { label: 'second' });
    tickMs += 60_000;
    writeF(b, 'chapters/ch01.md', 'v3\n');
    await dev.engine.syncProject(b, { mode: 'push' });
    const s3 = await dev.engine.createProjectSnapshot(b, { label: 'third' });
    const left = (await dev.engine.listProjectSnapshots(b)).map((s) => s.snapshotId);
    expect(left).toEqual([s3.snapshot.snapshotId, s2.snapshot.snapshotId]);
    expect(await refsWith(srv, 'octo/snaps', 'refs/tags/backup/')).toHaveLength(2);

    writeStoredConflicts(
      b,
      [
        {
          conflictId: 'cf-old',
          path: 'chapters/ch01.md',
          kind: 'text',
          localSha256: 'a',
          remoteSha256: 'b',
          localUpdatedAt: '2026-12-20T01:02:00.000Z',
        },
      ],
      '0'.repeat(40),
    );
    await dev.engine.restoreProjectSnapshot({
      action: 'restore-snapshot',
      projectPath: b,
      snapshotId: s2.snapshot.snapshotId,
      actionId: 'restore-1',
    });
    expect(readF(b, 'chapters/ch01.md')).toBe('v2\n');
    expect(dev.engine.listProjectConflicts(b)).toEqual([]);
    expect(readLocalSyncState(b)?.baseTree).toBeDefined();
    tickMs += 60_000;
    writeF(b, 'chapters/ch01.md', 'v4\n');
    expect((await dev.engine.syncProject(b, { mode: 'push' })).changed).toBe(true);
  });
});

describe('Global config branch, customGitRepoUrl policy, showcase guard, and S3<->Git switch', () => {
  it('syncs sanitized global config on orphan config/global, strips secrets & adult_only hindsight', async () => {
    const srv = await startServer();
    await srv.ensureRepo('octo/global');
    const url = srv.repoUrl('octo/global');
    const [gA, gB] = [makeTempDir(tempDirs), makeTempDir(tempDirs)];
    const [hsA, hsB] = [path.join(gA, 'hs.db'), path.join(gB, 'hs.db')];
    const scopes = { ...DEFAULT_TEST_SCOPES, presetHub: false, authorHindsight: true };
    const modelCfg = {
      keys: [{ id: 'k1', provider: 'openai', apiKey: 'sk-proj-NEVERLEAK1234567890' }],
    } as unknown as ModelConfig;
    const devA = mkDev({
      globalDeps: {
        configDir: gA,
        globalHindsightDbPath: hsA,
        readRedactedModelConfig: () => modelCfg,
      },
    });
    const devB = mkDev({ globalDeps: { configDir: gB, globalHindsightDbPath: hsB } });
    configureGitEngine(devA.engine, { repoUrl: url, globalScopes: scopes });
    configureGitEngine(devB.engine, { repoUrl: url, globalScopes: scopes });

    const prefA = { language: 'zh-CN', wallpaperUrl: 'file:///A.png', closeBehavior: 'hide' };
    writeF(gA, 'user/preferences.yaml', yaml.stringify(prefA));
    writeF(gB, 'user/preferences.yaml', yaml.stringify({ wallpaperUrl: 'file:///B.png' }));
    const dbA = openGlobalHindsightDb(hsA);
    const ins = dbA.prepare(
      `INSERT INTO hs_memory_units (unit_id, fact_type, source, domain, scope, rating_scope, canonical_key, content, status, proof_count, confidence, evidence_ids_json, locked, created_at_ms, updated_at_ms)
       VALUES (?, 'world', 'author_explicit', 'prose_style', 'global', ?, ?, ?, 'active', 1, 0.9, '[]', 0, 100, 100)`,
    );
    ins.run('u-gen', 'general', 'k-gen', 'Safe author style');
    ins.run('u-adult', 'adult_only', 'k-adult', 'SECRET ADULT MEMORY');
    closeGlobalHindsightDb(hsA);

    await devA.engine.syncGlobalNow('push');
    const ref = `refs/heads/${CLOUD_SYNC_GIT_GLOBAL_BRANCH}`;
    expect((await srv.readServerCommit('octo/global', ref)).commit.parent).toEqual([]);
    const skel = await readTxt(srv, 'octo/global', ref, 'model/redacted-model-skeleton.json');
    expect(skel).not.toContain('sk-proj-NEVERLEAK1234567890');
    const hs = (await readTxt(srv, 'octo/global', ref, 'global/author-hindsight.jsonl'))!;
    expect(hs).toContain('Safe author style');
    expect(hs).not.toContain('SECRET ADULT MEMORY');

    await devB.engine.syncGlobalNow('pull');
    const pB = yaml.parse(readF(gB, 'user/preferences.yaml')) as Record<string, unknown>;
    expect(pB.language).toBe('zh-CN');
    expect(pB.wallpaperUrl).toBe('file:///B.png');
    for (const k of LOCAL_ONLY_PREFERENCE_KEYS) {
      if (k !== 'wallpaperUrl') expect(pB[k]).toBeUndefined();
    }
  });

  it('enforces localModelOnly on customGitRepoUrl override, revokes grant on change, blocks 00000', async () => {
    const srv = await startServer();
    await srv.ensureRepo('octo/lan');
    const showcase = writeSampleBook(
      path.join(makeTempDir(tempDirs), 'showcase-sandbox', 'magical-girl-rice-shower'),
      { projectId: '00000', title: 'Showcase', isShowcase: true },
    );
    const localBook = writeSampleBook(makeTempDir(tempDirs), {
      projectId: '60001',
      title: 'Private',
    });
    const dev = mkDev({ checkLocalOnly: (p) => path.resolve(p) === path.resolve(localBook) });
    configureGitEngine(dev.engine, { repoUrl: srv.repoUrl('octo/lan') });
    const setP = (extra: Record<string, unknown>, projectPath = localBook) =>
      dev.engine.setProjectPolicy({ action: 'set-policy', projectPath, ...extra });

    await setP({ enabled: true, customGitRepoUrl: 'https://github.com/octo/pub.git' });
    await expect(dev.engine.syncProject(localBook, { mode: 'push' })).rejects.toMatchObject({
      code: 'local-only-public-cloud-blocked',
    });
    const g = await setP({
      allowLocalModelOnlyPublicCloud: true,
      confirmToken: LOCAL_ONLY_PUBLIC_CLOUD_CONFIRM_TOKEN,
    });
    expect(g.publicCloudOverrideGranted).toBe(true);
    expect(
      (await setP({ customGitRepoUrl: 'https://github.com/octo/other.git' }))
        .publicCloudOverrideGranted,
    ).toBe(false);
    await expect(
      setP({ customGitRepoUrl: 'https://github.com/octo/x.git' }, showcase),
    ).rejects.toMatchObject({ code: 'showcase-denied' });
    await expect(dev.engine.syncProject(showcase, { mode: 'push' })).rejects.toMatchObject({
      code: 'showcase-denied',
    });
    await expect(dev.engine.createProjectSnapshot(showcase)).rejects.toMatchObject({
      code: 'showcase-denied',
    });
  });

  it('switches S3 -> Git -> S3 preserving credentials and resetting baseTree across backends', async () => {
    const srv = await startServer();
    await srv.ensureRepo('octo/switch');
    const url = srv.repoUrl('octo/switch');
    const dev = mkDev({ createBackend: () => new InMemoryS3Backend() });
    const s3Base = {
      action: 'save-config' as const,
      enabled: true,
      backend: 's3' as const,
      deviceName: 'Switch-PC',
      autoSync: true,
      dailyAutoSnapshot: false,
      snapshotRetentionCount: 10,
      globalScopes: DEFAULT_TEST_SCOPES,
    };
    dev.engine.saveConfig({
      ...s3Base,
      s3: {
        endpoint: 'http://127.0.0.1:9000',
        region: 'us-east-1',
        bucket: 'my-bucket',
        prefix: 'closure/',
        forcePathStyle: true,
        allowInsecureHttp: true,
      },
      authInput: { accessKeyId: 'AKIA123456', secretAccessKey: 'SECRET123456' },
    });
    const b = writeSampleBook(makeTempDir(tempDirs), {
      projectId: '70001',
      title: 'Switch',
      chapters: { 'ch01.md': 'On S3\n' },
    });
    await enable(dev.engine, b);
    await dev.engine.syncProject(b, { mode: 'push' });
    expect(readLocalSyncState(b)?.lastSyncedBackend).toBe('s3');

    const gs = configureGitEngine(dev.engine, { repoUrl: url, token: 'ghp_KeepMeAcross1234' });
    expect(gs).toMatchObject({
      backend: 'git',
      s3: { endpoint: 'http://127.0.0.1:9000', bucket: 'my-bucket', hasStoredSecret: true },
      git: { hasStoredToken: true },
    });
    expect((await dev.engine.syncProject(b, { mode: 'push' })).changed).toBe(true);
    expect(readLocalSyncState(b)?.lastSyncedBackend).toBe('git');
    const gRef = `refs/heads/${readLocalSyncState(b)!.gitBranch}`;
    expect(await readTxt(srv, 'octo/switch', gRef, 'chapters/ch01.md')).toBe('On S3\n');
    expect(dev.engine.saveConfig(s3Base)).toMatchObject({
      backend: 's3',
      s3: { hasStoredSecret: true },
      git: { repoUrl: url, hasStoredToken: true },
    });
  });
});
