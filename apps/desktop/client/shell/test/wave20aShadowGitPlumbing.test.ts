import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BRANCH_JOURNAL_FILENAME,
  MAX_ACTIVE_BRANCH_WORKSPACES_PER_PROJECT,
  WORKSPACE_DIRECTORY_NAME,
  type BranchJournalOp,
} from '@closure/shared-contracts';
import { closeAllDbs } from '../main/db/index';
import { openProjectSqliteDatabase } from '../main/db/projectDatabase';
import { withProjectLock } from '../main/fs/projectWriteLock';
import { statusCount } from '../main/ipc/gitIpc';
import {
  allowWritableProjectRoot,
  assertWritableSafePath,
  revokeWritableProjectRoot,
} from '../main/core/pathGuard';
import {
  SHOWCASE_SANDBOX_READONLY_ERROR,
  SHOWCASE_SANDBOX_SUBDIR,
  isShowcaseSandboxReadonlyError,
} from '../main/core/showcaseExecutionPolicy';
import { openProjectHindsightDb } from '../main/runtime/hindsight/store';
import {
  commitShadowTreeToProjectBranch,
  createMainMergeCommitFromFiles,
  discardProjectBranchRef,
  ensureProjectGitBaselineCommit,
  materializeCommitTreeToDir,
  normalizeRelPosixPath,
  readCommitFileMap,
} from '../main/runtime/deepInquiry/branchGitPlumbing';
import {
  appendBranchJournalOp,
  cleanupShadowBranchWorkspace,
  createShadowBranchWorkspace,
  listActiveShadowWorkspacesForProject,
  readBranchJournal,
  resolveShadowWorkspaceContext,
  scanOrphanShadowWorkspaces,
  updateShadowWorkspaceHeadCommit,
} from '../main/runtime/deepInquiry/branchShadowWorkspace';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const sha256File = (filePath: string): string =>
  createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

function writeText(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf-8');
}

describe('Wave 20A Shadow Git Plumbing & Isolated Shadow Workspace', () => {
  let tmpRoot: string;
  let mainProjectDir: string;
  let userDataDir: string;
  const activeRunCleanups: Array<{
    mainProjectPath: string;
    runId: string;
    shadowWorkspacePath?: string;
  }> = [];

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-w20a-shadow-'));
    mainProjectDir = path.join(tmpRoot, 'novel-main');
    userDataDir = path.join(tmpRoot, 'user-data');
    fs.mkdirSync(mainProjectDir, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });
    allowWritableProjectRoot(mainProjectDir);

    writeText(
      path.join(mainProjectDir, 'project.yaml'),
      'meta:\n  version: 1\n  title: 星海迷航\nnovel:\n  chapters:\n    - id: ch-01\n',
    );
    writeText(path.join(mainProjectDir, 'chapters', 'ch-01.md'), '# 第一章\n初始正文。\n');
    writeText(path.join(mainProjectDir, 'chapters', 'obsolete.md'), '# 旧废稿\n待删除。\n');
    writeText(path.join(mainProjectDir, 'settings', 'hero.md'), '# 主角\n初始设定。\n');
  });

  afterEach(async () => {
    for (const item of activeRunCleanups.splice(0, activeRunCleanups.length)) {
      try {
        await cleanupShadowBranchWorkspace(item);
      } catch {
        /* ignore */
      }
    }
    try {
      closeAllDbs();
    } catch {
      /* ignore */
    }
    revokeWritableProjectRoot(mainProjectDir);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('commits shadow edits onto refs/heads/di/<runId> while leaving main HEAD, index, and files 100% untouched', async () => {
    const reg = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      parentProjectId: '10042',
      runId: 'run-alpha-01',
      effectiveRatingTrack: 'dual_track_adult',
      userDataDir,
    });
    activeRunCleanups.push({
      mainProjectPath: mainProjectDir,
      runId: reg.runId,
      shadowWorkspacePath: reg.shadowWorkspacePath,
    });

    expect(reg.shadowWorkspacePath.replaceAll('\\', '/')).toContain(
      '/inquiry-workspaces/10042/run-alpha-01',
    );
    expect(reg.shadowWorkspacePath.replaceAll('\\', '/')).not.toContain('/.closure/');
    expect(() => assertWritableSafePath(reg.shadowWorkspacePath)).not.toThrow();
    expect(fs.existsSync(path.join(mainProjectDir, '.git', 'worktrees'))).toBe(false);
    expect(fs.existsSync(path.join(mainProjectDir, '.git', 'commondir'))).toBe(false);

    const resolvedExact = resolveShadowWorkspaceContext(reg.shadowWorkspacePath);
    const resolvedNested = resolveShadowWorkspaceContext(
      path.join(reg.shadowWorkspacePath, 'chapters', 'ch-01.md'),
    );
    expect(resolvedExact?.parentProjectId).toBe('10042');
    expect(resolvedExact?.effectiveRatingTrack).toBe('dual_track_adult');
    expect(resolvedNested?.runId).toBe('run-alpha-01');

    const mainHeadFileBefore = fs.readFileSync(path.join(mainProjectDir, '.git', 'HEAD'), 'utf-8');
    const mainHeadOidBefore = await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' });
    const mainIndexHashBefore = sha256File(path.join(mainProjectDir, '.git', 'index'));

    // Parallel edits on main and shadow + noise files + journal ops.
    writeText(path.join(mainProjectDir, 'chapters', 'ch-01.md'), '# 第一章\n主线并行编辑中。\n');
    writeText(
      path.join(reg.shadowWorkspacePath, 'project.yaml'),
      'meta:\n  version: 2\n  title: 星海迷航·深推分支\nnovel:\n  chapters:\n    - id: ch-01\n',
    );
    writeText(
      path.join(reg.shadowWorkspacePath, 'settings', 'new-arc.md'),
      '# 新篇章设定\n分支推演结论。\n',
    );
    writeText(path.join(reg.shadowWorkspacePath, '.env'), 'SECRET=123\n');
    writeText(path.join(reg.shadowWorkspacePath, '.env.local'), 'TOKEN=abc\n');
    writeText(path.join(reg.shadowWorkspacePath, 'draft.tmp'), 'temp\n');
    writeText(path.join(reg.shadowWorkspacePath, 'backup.bak'), 'bak\n');
    writeText(path.join(reg.shadowWorkspacePath, WORKSPACE_DIRECTORY_NAME, 'scratch.db'), 'sqlite');

    expect(await readBranchJournal(reg.shadowWorkspacePath)).toBeNull();
    const op1: BranchJournalOp = {
      opId: 'op-1',
      kind: 'world_table_define',
      createdAt: '2026-12-05T00:00:00.000Z',
      payload: { table: 'factions' },
      summary: 'Define factions table',
    };
    expect((await appendBranchJournalOp(reg.shadowWorkspacePath, op1)).ops).toHaveLength(1);
    expect((await appendBranchJournalOp(reg.shadowWorkspacePath, op1)).ops).toHaveLength(1);
    const journalReadBack = await readBranchJournal(reg.shadowWorkspacePath);
    expect(journalReadBack?.branchName).toBe('di/run-alpha-01');
    expect(journalReadBack?.baseCommitOid).toBe(reg.baseCommitOid);

    const committed = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: reg.shadowWorkspacePath,
      branchName: reg.branchName,
      baseCommitOid: reg.baseCommitOid,
      parentCommitOid: reg.headCommitOid,
      message: '[DeepInquiry] shadow iteration 1',
      preservedTopLevelDirs: ['materials'],
    });
    updateShadowWorkspaceHeadCommit(reg.shadowWorkspacePath, committed.commitOid);

    expect(committed.changedPaths).toEqual([
      BRANCH_JOURNAL_FILENAME,
      'project.yaml',
      'settings/new-arc.md',
    ]);
    expect(
      await git.resolveRef({ fs, dir: mainProjectDir, ref: `refs/heads/${reg.branchName}` }),
    ).toBe(committed.commitOid);

    // Verify main .git/HEAD, .git/index, and main working tree are 100% untouched.
    expect(fs.readFileSync(path.join(mainProjectDir, '.git', 'HEAD'), 'utf-8')).toBe(
      mainHeadFileBefore,
    );
    expect(await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' })).toBe(mainHeadOidBefore);
    expect(sha256File(path.join(mainProjectDir, '.git', 'index'))).toBe(mainIndexHashBefore);
    expect(fs.readFileSync(path.join(mainProjectDir, 'project.yaml'), 'utf-8')).toContain(
      'title: 星海迷航\n',
    );
    expect(fs.readFileSync(path.join(mainProjectDir, 'chapters', 'ch-01.md'), 'utf-8')).toContain(
      '主线并行编辑中',
    );
    expect(fs.existsSync(path.join(mainProjectDir, 'settings', 'new-arc.md'))).toBe(false);
    expect(fs.existsSync(path.join(mainProjectDir, BRANCH_JOURNAL_FILENAME))).toBe(false);

    const branchFiles = await readCommitFileMap({
      mainProjectPath: mainProjectDir,
      commitOid: committed.commitOid,
    });
    expect(branchFiles.has(BRANCH_JOURNAL_FILENAME)).toBe(true);
    expect(decoder.decode(branchFiles.get('settings/new-arc.md')!)).toContain('分支推演结论');
    for (const excluded of [
      '.env',
      '.env.local',
      'draft.tmp',
      'backup.bak',
      `${WORKSPACE_DIRECTORY_NAME}/scratch.db`,
    ]) {
      expect(branchFiles.has(excluded)).toBe(false);
    }
  });

  it('preserves materials/ base tree OID untouched without copying and safely detaches link on cleanup', async () => {
    const materialsRefPath = path.join(mainProjectDir, 'materials', 'ref-lore.bin');
    const materialsDerivedPath = path.join(mainProjectDir, 'materials', '.derived', 'cache.tmp');
    fs.mkdirSync(path.dirname(materialsRefPath), { recursive: true });
    fs.mkdirSync(path.dirname(materialsDerivedPath), { recursive: true });
    const binaryFixture = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x42, 0x99]);
    fs.writeFileSync(materialsRefPath, binaryFixture);
    fs.writeFileSync(materialsDerivedPath, 'derived-should-not-commit');

    const reg = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      parentProjectId: '10043',
      runId: 'run-materials',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    activeRunCleanups.push({
      mainProjectPath: mainProjectDir,
      runId: reg.runId,
      shadowWorkspacePath: reg.shadowWorkspacePath,
    });

    expect(reg.materialsSourcePath).toBe(path.join(reg.mainProjectPath, 'materials'));
    const shadowMaterialsPath = path.join(reg.shadowWorkspacePath, 'materials');
    if (fs.existsSync(shadowMaterialsPath)) {
      expect(fs.lstatSync(shadowMaterialsPath).isSymbolicLink()).toBe(true);
    }

    const gitdir = path.join(reg.mainProjectPath, '.git');
    const baseCommit = await git.readCommit({ fs, gitdir, oid: reg.baseCommitOid });
    const baseMaterialsEntry = (
      await git.readTree({ fs, gitdir, oid: baseCommit.commit.tree })
    ).tree.find((e) => e.path === 'materials');
    expect(baseMaterialsEntry?.type).toBe('tree');

    writeText(path.join(reg.shadowWorkspacePath, 'settings', 'hero.md'), '# 主角\n分支更新。\n');
    const committed = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: reg.shadowWorkspacePath,
      branchName: reg.branchName,
      baseCommitOid: reg.baseCommitOid,
      parentCommitOid: reg.headCommitOid,
      message: '[DeepInquiry] keep materials untouched',
      preservedTopLevelDirs: ['materials'],
    });

    const branchCommit = await git.readCommit({ fs, gitdir, oid: committed.commitOid });
    const branchMaterialsEntry = (
      await git.readTree({ fs, gitdir, oid: branchCommit.commit.tree })
    ).tree.find((e) => e.path === 'materials');
    expect(branchMaterialsEntry?.oid).toBe(baseMaterialsEntry?.oid);

    const branchFiles = await readCommitFileMap({
      mainProjectPath: mainProjectDir,
      commitOid: committed.commitOid,
    });
    expect(Buffer.from(branchFiles.get('materials/ref-lore.bin')!).equals(binaryFixture)).toBe(
      true,
    );
    expect(branchFiles.has('materials/.derived/cache.tmp')).toBe(false);

    await cleanupShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: reg.runId,
      shadowWorkspacePath: reg.shadowWorkspacePath,
    });
    expect(fs.existsSync(reg.shadowWorkspacePath)).toBe(false);
    expect(fs.existsSync(materialsRefPath)).toBe(true);
    expect(fs.readFileSync(materialsRefPath).equals(binaryFixture)).toBe(true);
  });

  it('copies project.sqlite & hindsight.sqlite into shadow isolation and closes handles cleanly before rm', async () => {
    const mainDb = openProjectSqliteDatabase(mainProjectDir);
    mainDb
      .prepare(
        'INSERT INTO project_ledger_entries (ledger_id, project_id, kind, chapter_id, rating_scope, payload_json, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('ledger-1', '10044', 'note', 'ch-01', 'general', '{"ok":true}', Date.now());

    const mainHindsight = openProjectHindsightDb(mainProjectDir);
    mainHindsight
      .prepare(
        `INSERT INTO hs_directives (directive_id, unit_id, domain, scope, rating_scope, chapter_id, entity_refs_json, canonical_key, content, positive_replacement, source, priority, status, superseded_by, locked, created_at_ms, updated_at_ms)
         VALUES (?, NULL, 'prose_style', 'project', 'general', NULL, '[]', 'k1', '少用排比', NULL, 'author_explicit', 10, 'active', NULL, 0, ?, ?)`,
      )
      .run('dir-1', Date.now(), Date.now());

    const reg = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      parentProjectId: '10044',
      runId: 'run-sqlite',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    activeRunCleanups.push({
      mainProjectPath: mainProjectDir,
      runId: reg.runId,
      shadowWorkspacePath: reg.shadowWorkspacePath,
    });

    const shadowProjectDb = openProjectSqliteDatabase(reg.shadowWorkspacePath);
    const copiedLedger = shadowProjectDb
      .prepare('SELECT payload_json FROM project_ledger_entries WHERE ledger_id = ?')
      .get('ledger-1') as { payload_json: string } | undefined;
    expect(copiedLedger?.payload_json).toBe('{"ok":true}');

    shadowProjectDb
      .prepare(
        'INSERT INTO project_ledger_entries (ledger_id, project_id, kind, chapter_id, rating_scope, payload_json, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('shadow-only', '10044', 'note', 'ch-01', 'general', '{"shadow":true}', Date.now());

    const shadowHindsightDb = openProjectHindsightDb(reg.shadowWorkspacePath);
    const copiedDirective = shadowHindsightDb
      .prepare('SELECT content FROM hs_directives WHERE directive_id = ?')
      .get('dir-1') as { content: string } | undefined;
    expect(copiedDirective?.content).toBe('少用排比');
    expect(
      mainDb.prepare('SELECT 1 FROM project_ledger_entries WHERE ledger_id = ?').get('shadow-only'),
    ).toBeUndefined();

    // Cleanup while shadow DBs are still open must close handles before removing directory (Windows EBUSY-safe).
    await cleanupShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: reg.runId,
      shadowWorkspacePath: reg.shadowWorkspacePath,
    });
    expect(fs.existsSync(reg.shadowWorkspacePath)).toBe(false);
    expect(resolveShadowWorkspaceContext(reg.shadowWorkspacePath)).toBeNull();
    expect(() => assertWritableSafePath(reg.shadowWorkspacePath)).toThrow();
  });

  it('enforces MAX_ACTIVE_BRANCH_WORKSPACES_PER_PROJECT = 3 and detects orphan workspaces', async () => {
    const created: Array<{ runId: string; shadowWorkspacePath: string }> = [];
    for (let i = 1; i <= MAX_ACTIVE_BRANCH_WORKSPACES_PER_PROJECT; i += 1) {
      const reg = await createShadowBranchWorkspace({
        mainProjectPath: mainProjectDir,
        parentProjectId: '10045',
        runId: `run-${i}`,
        effectiveRatingTrack: 'all_ages',
        userDataDir,
      });
      created.push({ runId: reg.runId, shadowWorkspacePath: reg.shadowWorkspacePath });
      activeRunCleanups.push({
        mainProjectPath: mainProjectDir,
        runId: reg.runId,
        shadowWorkspacePath: reg.shadowWorkspacePath,
      });
    }
    expect(listActiveShadowWorkspacesForProject(mainProjectDir)).toHaveLength(3);

    await expect(
      createShadowBranchWorkspace({
        mainProjectPath: mainProjectDir,
        parentProjectId: '10045',
        runId: 'run-4',
        effectiveRatingTrack: 'all_ages',
        userDataDir,
      }),
    ).rejects.toThrow(/Maximum active shadow branch workspaces/i);
    expect(fs.existsSync(path.join(userDataDir, 'inquiry-workspaces', '10045', 'run-4'))).toBe(
      false,
    );

    const orphanDir = path.join(userDataDir, 'inquiry-workspaces', '10045', 'orphan-crash-99');
    fs.mkdirSync(orphanDir, { recursive: true });
    expect(
      await scanOrphanShadowWorkspaces({
        mainProjectPath: mainProjectDir,
        parentProjectId: '10045',
        userDataDir,
      }),
    ).toEqual([orphanDir]);

    await cleanupShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      runId: created[0]!.runId,
      shadowWorkspacePath: created[0]!.shadowWorkspacePath,
    });
    const fourth = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      parentProjectId: '10045',
      runId: 'run-4',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    activeRunCleanups.push({
      mainProjectPath: mainProjectDir,
      runId: fourth.runId,
      shadowWorkspacePath: fourth.shadowWorkspacePath,
    });
    expect(listActiveShadowWorkspacesForProject(mainProjectDir)).toHaveLength(3);
  });

  it('Fail-Closed blocks 00000 showcase sandbox with zero disk writes', async () => {
    const showcaseDir = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
    fs.mkdirSync(showcaseDir, { recursive: true });
    writeText(path.join(showcaseDir, 'project.yaml'), 'meta:\n  version: 1\n');

    let caughtByPath: unknown;
    try {
      await createShadowBranchWorkspace({
        mainProjectPath: showcaseDir,
        runId: 'run-showcase-path',
        effectiveRatingTrack: 'all_ages',
        userDataDir,
      });
    } catch (err) {
      caughtByPath = err;
    }
    expect(isShowcaseSandboxReadonlyError(caughtByPath)).toBe(true);
    expect((caughtByPath as Error).message).toBe(SHOWCASE_SANDBOX_READONLY_ERROR);
    expect(fs.existsSync(path.join(showcaseDir, '.git'))).toBe(false);
    expect(fs.existsSync(path.join(userDataDir, 'inquiry-workspaces'))).toBe(false);

    await expect(
      createShadowBranchWorkspace({
        mainProjectPath: mainProjectDir,
        parentProjectId: '00000',
        runId: 'run-showcase-id',
        effectiveRatingTrack: 'all_ages',
        userDataDir,
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    expect(fs.existsSync(path.join(userDataDir, 'inquiry-workspaces', '00000'))).toBe(false);
    await expect(ensureProjectGitBaselineCommit(showcaseDir)).rejects.toThrow(
      SHOWCASE_SANDBOX_READONLY_ERROR,
    );
  });

  it('creates a true 2-parent merge commit with pre-merge snapshot, clean index, and temp ref cleanup', async () => {
    const reg = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      parentProjectId: '10046',
      runId: 'run-merge-01',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    activeRunCleanups.push({
      mainProjectPath: mainProjectDir,
      runId: reg.runId,
      shadowWorkspacePath: reg.shadowWorkspacePath,
    });

    writeText(
      path.join(mainProjectDir, 'chapters', 'ch-01.md'),
      '# 第一章\n作者未提交的新增段落。\n',
    );
    writeText(path.join(reg.shadowWorkspacePath, 'settings', 'villain.md'), '# 反派\n分支创建。\n');
    await appendBranchJournalOp(reg.shadowWorkspacePath, {
      opId: 'op-merge-1',
      kind: 'hindsight_retain_project',
      createdAt: '2026-12-05T00:00:00.000Z',
      payload: { content: '分支记忆' },
    });

    const branchCommitted = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: reg.shadowWorkspacePath,
      branchName: reg.branchName,
      baseCommitOid: reg.baseCommitOid,
      parentCommitOid: reg.headCommitOid,
      message: '[DeepInquiry] branch work ready',
      preservedTopLevelDirs: ['materials'],
    });

    const mergedFiles = new Map<string, Uint8Array | null>([
      ['settings/villain.md', encoder.encode('# 反派\n分支创建。\n')],
      ['chapters/obsolete.md', null],
      [BRANCH_JOURNAL_FILENAME, encoder.encode('{"should":"strip"}')],
    ]);

    const mergeResult = await withProjectLock(mainProjectDir, () =>
      createMainMergeCommitFromFiles({
        mainProjectPath: mainProjectDir,
        branchName: reg.branchName,
        branchHeadOid: branchCommitted.commitOid,
        mergedFiles,
        commitMessage: '[DeepInquiry] Merge branch di/run-merge-01',
        deleteBranchAfter: true,
        alreadyLocked: true,
      }),
    );

    expect(mergeResult.mainBranch).toBe('main');
    expect(mergeResult.preMergeSnapshotOid).not.toBe(reg.baseCommitOid);
    expect(mergeResult.writtenPaths).toEqual(['settings/villain.md']);
    expect(mergeResult.deletedPaths).toEqual(['chapters/obsolete.md']);

    const preMergeMap = await readCommitFileMap({
      mainProjectPath: mainProjectDir,
      commitOid: mergeResult.preMergeSnapshotOid,
    });
    expect(decoder.decode(preMergeMap.get('chapters/ch-01.md')!)).toContain('作者未提交的新增段落');

    const mergeCommit = await git.readCommit({
      fs,
      dir: mainProjectDir,
      oid: mergeResult.mergeCommitOid,
    });
    expect(mergeCommit.commit.parent).toEqual([
      mergeResult.preMergeSnapshotOid,
      branchCommitted.commitOid,
    ]);
    expect(await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' })).toBe(
      mergeResult.mergeCommitOid,
    );

    expect(fs.readFileSync(path.join(mainProjectDir, 'settings', 'villain.md'), 'utf-8')).toContain(
      '分支创建',
    );
    expect(fs.existsSync(path.join(mainProjectDir, 'chapters', 'obsolete.md'))).toBe(false);
    expect(fs.existsSync(path.join(mainProjectDir, BRANCH_JOURNAL_FILENAME))).toBe(false);
    expect(await statusCount(mainProjectDir)).toBe(0);
    await expect(
      git.resolveRef({ fs, dir: mainProjectDir, ref: `refs/heads/${reg.branchName}` }),
    ).rejects.toThrow();
  });

  it('discards branch ref and materializes commit tree cleanly without touching main', async () => {
    const reg = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      parentProjectId: '10047',
      runId: 'run-discard-01',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    activeRunCleanups.push({
      mainProjectPath: mainProjectDir,
      runId: reg.runId,
      shadowWorkspacePath: reg.shadowWorkspacePath,
    });

    const materializedDir = path.join(tmpRoot, 'materialized-check');
    const mat = await materializeCommitTreeToDir({
      mainProjectPath: mainProjectDir,
      commitOid: reg.baseCommitOid,
      targetDir: materializedDir,
      excludeTopLevelDirs: ['materials'],
    });
    expect(mat.fileCount).toBeGreaterThanOrEqual(4);
    expect(fs.existsSync(path.join(materializedDir, 'chapters', 'ch-01.md'))).toBe(true);

    const headBefore = await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' });
    expect(
      (
        await discardProjectBranchRef({
          mainProjectPath: mainProjectDir,
          branchName: reg.branchName,
        })
      ).deleted,
    ).toBe(true);
    expect(
      (
        await discardProjectBranchRef({
          mainProjectPath: mainProjectDir,
          branchName: reg.branchName,
        })
      ).deleted,
    ).toBe(false);
    await expect(
      discardProjectBranchRef({ mainProjectPath: mainProjectDir, branchName: 'main' }),
    ).rejects.toThrow(/protected or active branch/i);
    expect(await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' })).toBe(headBefore);
  });

  it('[P0-1] defaults materials/ preservation when preservedTopLevelDirs is omitted and blocks materials/ merge mutation', async () => {
    const matPath = path.join(mainProjectDir, 'materials', 'canon-map.bin');
    fs.mkdirSync(path.dirname(matPath), { recursive: true });
    const bytes = Buffer.from([1, 2, 3, 4, 5]);
    fs.writeFileSync(matPath, bytes);

    const reg = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      parentProjectId: '10048',
      runId: 'run-default-mat',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    activeRunCleanups.push({
      mainProjectPath: mainProjectDir,
      runId: reg.runId,
      shadowWorkspacePath: reg.shadowWorkspacePath,
    });

    writeText(
      path.join(reg.shadowWorkspacePath, 'settings', 'hero.md'),
      '# 主角\n省略 preservedTopLevelDirs 测试。\n',
    );
    // Intentionally OMIT preservedTopLevelDirs — 'materials' MUST still be preserved automatically.
    const committed = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: reg.shadowWorkspacePath,
      branchName: reg.branchName,
      baseCommitOid: reg.baseCommitOid,
      parentCommitOid: reg.headCommitOid,
      message: '[DeepInquiry] omit preservedTopLevelDirs',
    });

    const branchFiles = await readCommitFileMap({
      mainProjectPath: mainProjectDir,
      commitOid: committed.commitOid,
    });
    expect(Buffer.from(branchFiles.get('materials/canon-map.bin')!).equals(bytes)).toBe(true);

    // Direct materials/ deletion or overwrite via createMainMergeCommitFromFiles must be rejected pre-snapshot.
    await expect(
      createMainMergeCommitFromFiles({
        mainProjectPath: mainProjectDir,
        branchName: reg.branchName,
        branchHeadOid: committed.commitOid,
        mergedFiles: new Map([['materials/canon-map.bin', null]]),
        commitMessage: 'should reject materials delete',
      }),
    ).rejects.toThrow(/materials/i);
    expect(fs.readFileSync(matPath).equals(bytes)).toBe(true);
  });

  it('[P0-2] cleanupShadowBranchWorkspace Fail-Closed rejects mainProjectPath, arbitrary dirs, and parent dirs', async () => {
    const arbitraryDir = path.join(tmpRoot, 'unrelated-user-folder');
    writeText(path.join(arbitraryDir, 'keep.txt'), 'must-survive');
    const inquiryParentDir = path.join(userDataDir, 'inquiry-workspaces', '10049');
    writeText(path.join(inquiryParentDir, 'sibling-run', 'keep.txt'), 'sibling-must-survive');

    await expect(
      cleanupShadowBranchWorkspace({
        mainProjectPath: mainProjectDir,
        runId: 'ghost',
        shadowWorkspacePath: mainProjectDir,
      }),
    ).rejects.toThrow();
    await expect(
      cleanupShadowBranchWorkspace({
        mainProjectPath: mainProjectDir,
        runId: 'ghost',
        shadowWorkspacePath: path.join(mainProjectDir, 'chapters'),
      }),
    ).rejects.toThrow();
    await expect(
      cleanupShadowBranchWorkspace({
        mainProjectPath: mainProjectDir,
        runId: 'ghost',
        shadowWorkspacePath: arbitraryDir,
      }),
    ).rejects.toThrow(/inquiry-workspaces/i);
    await expect(
      cleanupShadowBranchWorkspace({
        mainProjectPath: mainProjectDir,
        runId: 'ghost',
        shadowWorkspacePath: inquiryParentDir,
      }),
    ).rejects.toThrow(/inquiry-workspaces/i);

    expect(fs.existsSync(path.join(mainProjectDir, 'project.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(arbitraryDir, 'keep.txt'))).toBe(true);
    expect(fs.existsSync(path.join(inquiryParentDir, 'sibling-run', 'keep.txt'))).toBe(true);
  });

  it('[P1-1 & P1-3b] rejects leading slashes, untracked .env, dangerous executables, detached HEAD pre-snapshot, and 00000 journal append', async () => {
    expect(() => normalizeRelPosixPath('/etc/passwd')).toThrow(/path separator/i);
    expect(() => normalizeRelPosixPath('\\server\\share\\file')).toThrow(/path separator/i);

    const reg = await createShadowBranchWorkspace({
      mainProjectPath: mainProjectDir,
      parentProjectId: '10050',
      runId: 'run-p1-1',
      effectiveRatingTrack: 'all_ages',
      userDataDir,
    });
    activeRunCleanups.push({
      mainProjectPath: mainProjectDir,
      runId: reg.runId,
      shadowWorkspacePath: reg.shadowWorkspacePath,
    });

    const branchCommit = await commitShadowTreeToProjectBranch({
      mainProjectPath: mainProjectDir,
      shadowWorkspacePath: reg.shadowWorkspacePath,
      branchName: reg.branchName,
      baseCommitOid: reg.baseCommitOid,
      parentCommitOid: reg.headCommitOid,
      message: 'noop branch commit',
    });

    // Make main dirty so we can prove pre-validation fails BEFORE creating preMergeSnapshotOid or writing valid siblings.
    writeText(path.join(mainProjectDir, 'chapters', 'ch-01.md'), '# 第一章\n保持未提交。\n');
    const headBefore = await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' });

    for (const badPath of ['/etc/passwd', '.env', '.env.local', 'settings/evil.exe']) {
      await expect(
        createMainMergeCommitFromFiles({
          mainProjectPath: mainProjectDir,
          branchName: reg.branchName,
          branchHeadOid: branchCommit.commitOid,
          mergedFiles: new Map<string, Uint8Array | null>([
            ['settings/should-not-write.md', encoder.encode('atomic precheck')],
            [badPath, encoder.encode('bad')],
          ]),
          commitMessage: 'should fail before snapshot',
        }),
      ).rejects.toThrow();
      expect(await git.resolveRef({ fs, dir: mainProjectDir, ref: 'HEAD' })).toBe(headBefore);
      expect(fs.existsSync(path.join(mainProjectDir, 'settings', 'should-not-write.md'))).toBe(
        false,
      );
    }

    // Detached HEAD must Fail-Closed instead of silently writing refs/heads/main.
    fs.writeFileSync(path.join(mainProjectDir, '.git', 'HEAD'), `${headBefore}\n`, 'utf-8');
    await expect(
      createMainMergeCommitFromFiles({
        mainProjectPath: mainProjectDir,
        branchName: reg.branchName,
        branchHeadOid: branchCommit.commitOid,
        mergedFiles: new Map([['settings/after-detach.md', encoder.encode('nope')]]),
        commitMessage: 'should reject detached HEAD',
      }),
    ).rejects.toThrow(/detached HEAD/i);
    fs.writeFileSync(path.join(mainProjectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf-8');

    // appendBranchJournalOp Fail-Closed on 00000 showcase sandbox.
    const showcaseDir = path.join(tmpRoot, SHOWCASE_SANDBOX_SUBDIR);
    fs.mkdirSync(showcaseDir, { recursive: true });
    await expect(
      appendBranchJournalOp(showcaseDir, {
        opId: 'op-showcase',
        kind: 'world_table_define',
        createdAt: '2026-12-05T00:00:00.000Z',
        payload: {},
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    expect(fs.existsSync(path.join(showcaseDir, BRANCH_JOURNAL_FILENAME))).toBe(false);
  });

  it('[P2-1a] enforces max-3 cap under concurrent createShadowBranchWorkspace and avoids sanitized runId collisions', async () => {
    const results = await Promise.allSettled(
      ['run/a', 'run:a', 'run*a', 'run?a', 'run|a'].map((runId) =>
        createShadowBranchWorkspace({
          mainProjectPath: mainProjectDir,
          parentProjectId: '10051',
          runId,
          effectiveRatingTrack: 'all_ages',
          userDataDir,
        }),
      ),
    );
    const fulfilled = results.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof createShadowBranchWorkspace>>> =>
        r.status === 'fulfilled',
    );
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    for (const f of fulfilled) {
      activeRunCleanups.push({
        mainProjectPath: mainProjectDir,
        runId: f.value.runId,
        shadowWorkspacePath: f.value.shadowWorkspacePath,
      });
    }

    expect(fulfilled).toHaveLength(MAX_ACTIVE_BRANCH_WORKSPACES_PER_PROJECT);
    expect(rejected).toHaveLength(2);
    expect(new Set(fulfilled.map((f) => f.value.shadowWorkspacePath)).size).toBe(3);
    expect(new Set(fulfilled.map((f) => f.value.branchName)).size).toBe(3);
  });
});
