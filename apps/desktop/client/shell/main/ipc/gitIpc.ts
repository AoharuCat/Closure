import { BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import git from 'isomorphic-git';
import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { canManageAuthorDualTrackProject } from './dualTrackShellHelpers';
import { createDomainActionRegistrar } from '../security/domainAction';
import { assertSafePath, assertWritableSafePath } from '../core/pathGuard';
import {
  assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject,
  buildProjectChapterTrackMap,
  isShowcaseSandboxReadonlyError,
  resolveProjectEffectiveRatingTrack,
} from '../core/showcaseExecutionPolicy';
import { getLogger } from '../logger';
import { isProjectLockHeld, projectWriteKey, withProjectLock } from '../fs/projectWriteLock';
import { DEFAULT_PROJECT_GITIGNORE, ensureExistingWorkspaceGitIgnores } from '../fs/localHistory';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
  hasMacosSystemJunkSegment,
  isMacosSystemJunkName,
  shouldExcludeChapterFromTrack,
  type ChapterTrackMetadata,
  type GitCommitEntry,
  type GitFileDiff,
} from '@closure/shared-contracts';
import { gitRestoreInputSchema, type GitRestoreResult } from '@closure/shared-contracts';
import { createNativeRestoreWriteOwner } from '../runtime/piDurable/nativeRestoreAuthorWrite';
import {
  reconcileAtlasAfterGitTransition,
  reconcileDerivedIndexesAfterGitTransition,
  sealAtlasForGitTransition,
  type ExecuteGitBranchSwitch,
  type ExecuteGitRestore,
  type GitBranchSwitchInput,
  type GitBranchSwitchResult,
} from './gitRestoreCoordinator';
import { chapterIdOfChapterFilePath } from '../db/mentionLedgerDegrade';
import { hasDocumentAdultFrontmatter, parseFrontmatterExplicitRatingScope } from '../db/settingMd';
import * as dbMod from '../db/index';
import * as projectRepoMod from '../db/projectRepository';
import {
  collectProjectAdultMaterialRelKeys,
  collectProjectAdultVisualAssetRelKeys,
  hasAdultRestrictedTextContent,
  isProjectFileAdultRestricted,
  isProjectYamlAdultRestricted,
  isRestrictedAdultRelativePath,
  normalizeRelPathPreserveCase,
  stripRestrictedTextBlocks,
} from '../core/restrictedBlockSanitizer';

const winFoldSegment = (segment: string): string => segment.toLowerCase().replace(/[. ]+$/u, '');

const PROTECTED_GIT_SEGMENTS = new Set([
  '.git',
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  'node_modules',
]);

/**
 * Wave 7 M9: Returns true if `filepath` lies under `.closure/`, `.orison/`, `.git/`, or `node_modules/`.
 * Protected runtime paths must never be staged into Project Git commits, even if `.gitignore` is absent.
 */
export function isProtectedGitRuntimePath(filepath: string): boolean {
  const normalized = filepath.replaceAll('\\', '/').replace(/^\/+/, '');
  if (!normalized) return false;
  if (hasMacosSystemJunkSegment(normalized)) return true;
  for (const seg of normalized.split('/')) {
    const folded = winFoldSegment(seg);
    if (folded.length === 0 && seg.length > 0) return true;
    if (PROTECTED_GIT_SEGMENTS.has(folded)) return true;
  }
  return false;
}

async function isGitRepo(dir: string): Promise<boolean> {
  try {
    await getGitRoot(dir);
    return true;
  } catch {
    return false;
  }
}

// C4.2 W1（backupScheduler）：调度器 flush 前置检查需要「是否 repo」判定（版本管理
// opt-in 未开的项目常态跳过）——同层直接 import 函数，不走 IPC 自绕（mirror initRepo
// export 先例）。
export { isGitRepo };

export async function getGitRoot(dir: string): Promise<string> {
  const projectRoot = await fs.promises.realpath(dir);
  const root = await git.findRoot({ fs, filepath: projectRoot });
  if ((await fs.promises.realpath(root)) !== projectRoot) {
    throw new Error('版本管理仓库必须位于当前项目目录，不能使用上级目录的仓库。');
  }
  return projectRoot;
}

async function listCommits(dir: string, depth: number): Promise<GitCommitEntry[]> {
  const root = await getGitRoot(dir);

  // Collect commits from all branches for full graph
  const branchNames = await git.listBranches({ fs, dir: root });
  const seen = new Set<string>();
  const allEntries: Array<{
    oid: string;
    commit: { message: string; author: { name: string; timestamp: number }; parent: string[] };
  }> = [];

  for (const branch of branchNames) {
    try {
      const logs = await git.log({ fs, dir: root, ref: branch, depth });
      for (const entry of logs) {
        if (!seen.has(entry.oid)) {
          seen.add(entry.oid);
          allEntries.push(entry);
        }
      }
    } catch {
      /* skip unresolvable branches */
    }
  }

  // Sort by timestamp descending
  allEntries.sort((a, b) => b.commit.author.timestamp - a.commit.author.timestamp);

  // Build oid -> tag map
  const tags = await git.listTags({ fs, dir: root });
  const tagMap = new Map<string, string>();
  for (const tag of tags) {
    try {
      const resolved = await git.resolveRef({ fs, dir: root, ref: `refs/tags/${tag}` });
      tagMap.set(resolved, tag);
    } catch {
      /* skip */
    }
  }

  return allEntries.map((entry) => ({
    oid: entry.oid,
    parents: entry.commit.parent,
    message: entry.commit.message.trim(),
    author: entry.commit.author.name,
    timestamp: entry.commit.author.timestamp,
    tag: tagMap.get(entry.oid),
  }));
}

async function getCommitDiff(dir: string, oid: string): Promise<GitFileDiff[]> {
  const root = await getGitRoot(dir);
  const parentOid = (await git.readCommit({ fs, dir: root, oid })).commit.parent[0] ?? undefined;
  const currentTree = git.TREE({ ref: oid });
  const parentTree = parentOid ? git.TREE({ ref: parentOid }) : undefined;
  const results: GitFileDiff[] = [];
  await git.walk({
    fs,
    dir: root,
    trees: parentTree ? [parentTree, currentTree] : [currentTree],
    map: async (filepath, entries) => {
      if (!entries || filepath === '.') return;
      if (parentTree) {
        const [parent, current] = entries;
        const pBlob = (parent ? await parent.type() : null) === 'blob';
        const cBlob = (current ? await current.type() : null) === 'blob';
        if (!pBlob && !cBlob) return;
        const pOid = pBlob && parent ? await parent.oid() : null;
        const cOid = cBlob && current ? await current.oid() : null;
        if (pOid === cOid) return;
        results.push({
          filepath,
          status: !pOid && cOid ? 'added' : pOid && !cOid ? 'deleted' : 'modified',
        });
      } else if (entries[0] && (await entries[0].type()) === 'blob') {
        results.push({ filepath, status: 'added' });
      }
    },
  });
  return results;
}

export async function getFileAtCommit(
  dir: string,
  oid: string,
  filepath: string,
): Promise<string | null> {
  const root = await getGitRoot(dir);
  try {
    const { blob } = await git.readBlob({
      fs,
      dir: root,
      oid,
      filepath,
    });
    return new TextDecoder().decode(blob);
  } catch {
    return null;
  }
}

export interface GitFileAtCommitDetail {
  filepath: string;
  oid: string;
  parentOid: string | null;
  status: 'added' | 'modified' | 'deleted' | 'unchanged';
  content: string | null;
  parentContent: string | null;
  unifiedDiff: string;
  truncated: boolean;
}

export interface GitBranchInfo {
  name: string;
  headOid: string;
  isCurrent: boolean;
  isIfBranch: boolean;
  displayLabel: string;
  latestMessage?: string;
  latestTimestamp?: number;
}

export interface GitBranchListResult {
  currentBranch: string;
  branches: GitBranchInfo[];
}

interface DiffEdit {
  op: 'equal' | 'delete' | 'insert';
  line: string;
  oldLineNo?: number;
  newLineNo?: number;
}

function buildLineEdits(oldLines: string[], newLines: string[]): DiffEdit[] {
  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }
  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const edits: DiffEdit[] = [];
  for (let i = 0; i < prefixLen; i += 1) {
    edits.push({ op: 'equal', line: oldLines[i]!, oldLineNo: i + 1, newLineNo: i + 1 });
  }

  const midOld = oldLines.slice(prefixLen, oldLines.length - suffixLen);
  const midNew = newLines.slice(prefixLen, newLines.length - suffixLen);

  if (midOld.length === 0 && midNew.length === 0) {
    // identical
  } else if (midOld.length * midNew.length <= 900_000) {
    const m = midOld.length;
    const n = midNew.length;
    const width = n + 1;
    const dp = new Int32Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        dp[i * width + j] =
          midOld[i] === midNew[j]
            ? dp[(i + 1) * width + (j + 1)]! + 1
            : Math.max(dp[(i + 1) * width + j]!, dp[i * width + (j + 1)]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        edits.push({
          op: 'equal',
          line: midOld[i]!,
          oldLineNo: prefixLen + i + 1,
          newLineNo: prefixLen + j + 1,
        });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
        edits.push({ op: 'delete', line: midOld[i]!, oldLineNo: prefixLen + i + 1 });
        i += 1;
      } else {
        edits.push({ op: 'insert', line: midNew[j]!, newLineNo: prefixLen + j + 1 });
        j += 1;
      }
    }
    while (i < m) {
      edits.push({ op: 'delete', line: midOld[i]!, oldLineNo: prefixLen + i + 1 });
      i += 1;
    }
    while (j < n) {
      edits.push({ op: 'insert', line: midNew[j]!, newLineNo: prefixLen + j + 1 });
      j += 1;
    }
  } else {
    // Bounded fallback for massive files (> ~950 changed lines per side): emit clean block replacement.
    for (let i = 0; i < midOld.length; i += 1) {
      edits.push({ op: 'delete', line: midOld[i]!, oldLineNo: prefixLen + i + 1 });
    }
    for (let j = 0; j < midNew.length; j += 1) {
      edits.push({ op: 'insert', line: midNew[j]!, newLineNo: prefixLen + j + 1 });
    }
  }

  for (let k = 0; k < suffixLen; k += 1) {
    const oi = oldLines.length - suffixLen + k;
    const ni = newLines.length - suffixLen + k;
    edits.push({ op: 'equal', line: oldLines[oi]!, oldLineNo: oi + 1, newLineNo: ni + 1 });
  }
  return edits;
}

/**
 * Wave 7 M9: Computes a bounded unified diff between two text snapshots without external git binaries.
 */
export function computeUnifiedDiff(
  oldText: string | null,
  newText: string | null,
  filepath: string,
  options?: {
    oldLabel?: string;
    newLabel?: string;
    contextLines?: number;
    maxChars?: number;
  },
): { diff: string; truncated: boolean } {
  const contextLines = Math.max(0, Math.min(10, options?.contextLines ?? 3));
  const maxChars = Math.max(512, options?.maxChars ?? 8_000);
  const oldNormalized = oldText === null ? null : oldText.replace(/\r\n/g, '\n');
  const newNormalized = newText === null ? null : newText.replace(/\r\n/g, '\n');

  if (oldNormalized === newNormalized) {
    return { diff: '', truncated: false };
  }

  const oldLines = oldNormalized === null || oldNormalized === '' ? [] : oldNormalized.split('\n');
  const newLines = newNormalized === null || newNormalized === '' ? [] : newNormalized.split('\n');
  const edits = buildLineEdits(oldLines, newLines);

  const changeIndices: number[] = [];
  for (let idx = 0; idx < edits.length; idx += 1) {
    if (edits[idx]!.op !== 'equal') changeIndices.push(idx);
  }
  if (changeIndices.length === 0) {
    return { diff: '', truncated: false };
  }

  const hunks: Array<{ start: number; end: number }> = [];
  for (const chIdx of changeIndices) {
    const start = Math.max(0, chIdx - contextLines);
    const end = Math.min(edits.length - 1, chIdx + contextLines);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const headerOld = options?.oldLabel ?? (oldText === null ? '/dev/null' : `a/${filepath}`);
  const headerNew = options?.newLabel ?? (newText === null ? '/dev/null' : `b/${filepath}`);
  const outLines: string[] = [`--- ${headerOld}`, `+++ ${headerNew}`];

  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    let oldStart = 0;
    let newStart = 0;
    const bodyLines: string[] = [];

    for (let k = hunk.start; k <= hunk.end; k += 1) {
      const e = edits[k]!;
      if (e.op === 'equal') {
        if (oldStart === 0 && e.oldLineNo) oldStart = e.oldLineNo;
        if (newStart === 0 && e.newLineNo) newStart = e.newLineNo;
        oldCount += 1;
        newCount += 1;
        bodyLines.push(` ${e.line}`);
      } else if (e.op === 'delete') {
        if (oldStart === 0 && e.oldLineNo) oldStart = e.oldLineNo;
        oldCount += 1;
        bodyLines.push(`-${e.line}`);
      } else {
        if (newStart === 0 && e.newLineNo) newStart = e.newLineNo;
        newCount += 1;
        bodyLines.push(`+${e.line}`);
      }
    }
    if (oldStart === 0) oldStart = oldCount === 0 ? 0 : 1;
    if (newStart === 0) newStart = newCount === 0 ? 0 : 1;
    outLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    outLines.push(...bodyLines);
  }

  const full = outLines.join('\n');
  if (full.length <= maxChars) {
    return { diff: full, truncated: false };
  }
  return {
    diff: `${full.slice(0, maxChars)}\n... (diff 已截断，原始长度 ${full.length} 字符)`,
    truncated: true,
  };
}

/**
 * Wave 7 M9: Reads a single file's content at commit `oid` PLUS its unified diff vs parent commit
 * without touching the working tree (`git.checkout` is never called).
 */
export async function getFileAtCommitWithDiff(
  dir: string,
  oid: string,
  filepath: string,
  options?: { contextLines?: number; maxChars?: number },
): Promise<GitFileAtCommitDetail> {
  const root = await getGitRoot(dir);
  const cleanRel = filepath.replaceAll('\\', '/').replace(/^\/+/, '');
  const fullOid = oid.length === 40 ? oid : await git.expandOid({ fs, dir: root, oid });
  const commit = await git.readCommit({ fs, dir: root, oid: fullOid });
  const parentOid = commit.commit.parent[0] ?? null;

  const content = await getFileAtCommit(root, fullOid, cleanRel);
  const parentContent = parentOid ? await getFileAtCommit(root, parentOid, cleanRel) : null;

  let status: GitFileAtCommitDetail['status'];
  if (parentContent === null && content !== null) {
    status = 'added';
  } else if (parentContent !== null && content === null) {
    status = 'deleted';
  } else if (parentContent !== content) {
    status = 'modified';
  } else {
    status = 'unchanged';
  }

  const { diff, truncated } = computeUnifiedDiff(parentContent, content, cleanRel, options);
  return {
    filepath: cleanRel,
    oid: fullOid,
    parentOid,
    status,
    content,
    parentContent,
    unifiedDiff: diff,
    truncated,
  };
}

function notifyGitChanged(projectPath: string) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.())
      continue;
    try {
      win.webContents.send('tool:event', { type: 'git:changed', projectPath });
    } catch {}
  }
}

/** git 节点作者（时间线展示用；全部节点统一）。 */
const GIT_AUTHOR = { name: 'Closure', email: 'user@closure.local' };
/**
 * CR-28（dogfood R2）：新项目首节点消息——初始内容（project.yaml + 先行落盘的封面）
 * 落地那一刻由 commitProjectCreateNode 挂上。详设要求首节点含初始内容，而不是空节点。
 */
const PROJECT_CREATE_COMMIT_MESSAGE = '项目创建';
/**
 * 存量/导入目录 opt-in 开启版本管理时的首节点消息（git:init 入口——磁盘上已有内容，
 * 首节点捕获导入现场）。
 */
const VERSIONING_INIT_COMMIT_MESSAGE = '开启版本管理';

/** Initialize version management for a non-repo project folder (idempotent; empty dirs skip initial commit). */
const INIT_MANAGED_ROOT_ENTRIES = new Set([
  '.git',
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  '.gitignore',
]);

function hasNonManagedEntriesForInit(dir: string): boolean {
  try {
    return fs
      .readdirSync(dir)
      .some(
        (name) =>
          !isMacosSystemJunkName(name) && !INIT_MANAGED_ROOT_ENTRIES.has(winFoldSegment(name)),
      );
  } catch {
    return false;
  }
}

function ensureRootProjectGitignoreIfMissing(dir: string): void {
  try {
    const p = path.join(dir, '.gitignore');
    if (!fs.existsSync(p)) atomicWriteFileSync(p, DEFAULT_PROJECT_GITIGNORE, 'utf-8');
  } catch {
    /* best-effort */
  }
}

async function initRepoUnlocked(dir: string): Promise<{ initialized: boolean }> {
  if (await isGitRepo(dir)) return { initialized: false };
  ensureExistingWorkspaceGitIgnores(dir);
  const hasUserContent = hasNonManagedEntriesForInit(dir);
  await git.init({ fs, dir, defaultBranch: 'main' });
  if (process.platform === 'linux') {
    try {
      await git.setConfig({ fs, dir, path: 'core.fileMode', value: false });
    } catch {
      /* best-effort */
    }
  }
  if (hasUserContent) {
    ensureRootProjectGitignoreIfMissing(dir);
  }
  const stagedAny = await stageAllChanges(dir);
  if (!stagedAny) return { initialized: true };
  await git.commit({ fs, dir, message: VERSIONING_INIT_COMMIT_MESSAGE, author: GIT_AUTHOR });
  notifyGitChanged(dir);
  return { initialized: true };
}

export async function initRepo(dir: string): Promise<{ initialized: boolean }> {
  return isProjectLockHeld(dir)
    ? initRepoUnlocked(dir)
    : withProjectLock(dir, () => initRepoUnlocked(dir));
}

/** CR-28：新项目首节点「项目创建」（仅在 unborn HEAD 生效；失败 warn 不抛，不阻塞创建）。 */
export async function commitProjectCreateNode(dir: string): Promise<{ committed: boolean }> {
  try {
    if (!(await isGitRepo(dir))) return { committed: false };
    const root = await getGitRoot(dir);
    const runUnlocked = async (): Promise<{ committed: boolean }> => {
      try {
        await git.resolveRef({ fs, dir: root, ref: 'HEAD' });
        return { committed: false };
      } catch {
        /* unborn */
      }
      if (!(await stageAllChanges(root))) return { committed: false };
      await git.commit({
        fs,
        dir: root,
        message: PROJECT_CREATE_COMMIT_MESSAGE,
        author: GIT_AUTHOR,
      });
      try {
        notifyGitChanged(root);
      } catch {
        /* best-effort */
      }
      try {
        (await import('./backupScheduler')).noteSemanticCheckpointCommitted(root);
      } catch {
        /* best-effort */
      }
      return { committed: true };
    };
    return isProjectLockHeld(root) ? await runUnlocked() : await withProjectLock(root, runUnlocked);
  } catch (err) {
    getLogger().warn(
      { dir, err },
      'git first node (项目创建) failed — project creation continues without it',
    );
    return { committed: false };
  }
}

/**
 * dogfood R2 #26：statusMatrix 全量暂存（createNode / initRepo / 首节点共用）。两处坑：
 * ① isomorphic-git 的 `git.add` **不接受工作区不存在的文件**（真 git 可以）——删件（如
 * 「删除对话」移走的 session jsonl）必须走 `git.remove` 暂存，否则整个快照 NotFoundError
 * 全炸；② statusMatrix 对「同尺寸 + 同秒改写」走 stat 快径**误报未变**（真 git 有
 * racy-git 重哈希防御，isomorphic-git 没有——集成测试实测抓到 v1→v2 被漏），故不信
 * workdir===1，凡在工作区的文件一律 add（幂等，未变文件重暂存无副作用，代价是快照
 * 全量哈希一遍——项目规模下可接受，换快照不漏改）。
 * 返回是否暂存了任何内容（调用方据此决定是否跳过空节点）。
 */
export async function stageAllChanges(root: string): Promise<boolean> {
  ensureExistingWorkspaceGitIgnores(root);
  const matrix = await git.statusMatrix({ fs, dir: root });
  let stagedAny = false;
  for (const [filepath, head, workdir, stage] of matrix) {
    const isProtected = isProtectedGitRuntimePath(filepath);
    if (workdir === 0) {
      if (head === 1 || stage !== 0) {
        await git.remove({ fs, dir: root, filepath });
        stagedAny = true;
      }
    } else if (isProtected) {
      if (head === 1 || stage !== 0) {
        await git.remove({ fs, dir: root, filepath });
        stagedAny = true;
      }
    } else {
      try {
        const st = fs.lstatSync(path.join(root, filepath));
        if (st.isSymbolicLink() || !st.isFile()) continue;
      } catch {
        continue;
      }
      await git.add({ fs, dir: root, filepath });
      stagedAny = true;
    }
  }
  return stagedAny;
}

/**
 * Wave 7 M9: Stages non-runtime working tree changes (including `git.remove` for deletions)
 * and compares the resulting Git index against `HEAD` so callers can detect zero-diff states
 * accurately without creating empty commits.
 */
export async function stageChangedFiles(root: string): Promise<{
  stagedAny: boolean;
  changedFiles: string[];
  changedCount: number;
  headOid: string | null;
}> {
  const stagedAny = await stageAllChanges(root);
  let headOid: string | null = null;
  try {
    headOid = await git.resolveRef({ fs, dir: root, ref: 'HEAD' });
  } catch {
    headOid = null;
  }
  if (!headOid) {
    const tracked = (await git.listFiles({ fs, dir: root })).filter(
      (fp) => !isProtectedGitRuntimePath(fp),
    );
    return {
      stagedAny: tracked.length > 0,
      changedFiles: tracked,
      changedCount: tracked.length,
      headOid: null,
    };
  }
  const changedFiles: string[] = [];
  for (const [filepath, head, , stage] of await git.statusMatrix({ fs, dir: root })) {
    if (isProtectedGitRuntimePath(filepath) && head === 0 && stage === 0) continue;
    if (head !== stage) changedFiles.push(filepath);
  }
  return { stagedAny, changedFiles, changedCount: changedFiles.length, headOid };
}

/** Unlocked commit helper for callers already holding `withProjectLock` or `withRestoreProjectLock`. */
export async function createNodeUnlocked(
  dir: string,
  message: string,
  tag?: string,
): Promise<{ oid: string }> {
  const root = await getGitRoot(dir);
  await stageAllChanges(root);
  const oid = await git.commit({ fs, dir: root, message, author: GIT_AUTHOR });
  if (tag) await git.tag({ fs, dir: root, ref: tag, object: oid });
  notifyGitChanged(root);
  return { oid };
}

export async function createNode(
  dir: string,
  message: string,
  tag?: string,
): Promise<{ oid: string }> {
  return isProjectLockHeld(dir)
    ? createNodeUnlocked(dir, message, tag)
    : withProjectLock(dir, () => createNodeUnlocked(dir, message, tag));
}

async function listBranches(dir: string): Promise<string[]> {
  const root = await getGitRoot(dir);
  return git.listBranches({ fs, dir: root });
}

export async function currentBranch(dir: string): Promise<string> {
  const root = await getGitRoot(dir);
  const branch = await git.currentBranch({ fs, dir: root });
  return branch ?? 'HEAD';
}

export function normalizeIfBranchName(rawName: string, ensureIfPrefix = false): string {
  const trimmed = String(rawName ?? '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\/+|\/+$/g, '');
  if (!trimmed) {
    throw new Error('分支名称不能为空');
  }
  const slug = trimmed.replace(/\s+/g, '-');
  if (
    slug.startsWith('-') ||
    slug.includes('..') ||
    slug.includes('@{') ||
    slug.endsWith('.lock') ||
    slug.endsWith('.') ||
    /[~^:?*[\]\u0000-\u001f\u007f]/.test(slug) ||
    slug.split('/').some((seg) => !seg || seg === '.' || seg.endsWith('.lock'))
  ) {
    throw new Error(`分支名称不合法：${rawName}`);
  }
  if (
    ensureIfPrefix &&
    slug !== 'main' &&
    slug !== 'master' &&
    !slug.startsWith('if/') &&
    !slug.startsWith('if-')
  ) {
    return `if/${slug}`;
  }
  return slug;
}

export async function listBranchDetails(dir: string): Promise<GitBranchListResult> {
  const root = await getGitRoot(dir);
  const [branchNames, activeBranch] = await Promise.all([
    git.listBranches({ fs, dir: root }),
    currentBranch(root),
  ]);
  const branches: GitBranchInfo[] = [];
  for (const name of branchNames) {
    let headOid = '';
    let latestMessage: string | undefined;
    let latestTimestamp: number | undefined;
    try {
      headOid = await git.resolveRef({ fs, dir: root, ref: name });
      const logs = await git.log({ fs, dir: root, ref: name, depth: 1 });
      if (logs[0]) {
        latestMessage = logs[0].commit.message.trim().split('\n')[0];
        latestTimestamp = logs[0].commit.author.timestamp;
      }
    } catch {
      /* Unborn branch or unreadable ref. */
    }
    branches.push({
      name,
      headOid,
      isCurrent: name === activeBranch,
      isIfBranch: name.startsWith('if/') || name.startsWith('if-'),
      displayLabel: name === 'main' ? '主线剧情 (main)' : name,
      ...(latestMessage !== undefined ? { latestMessage } : {}),
      ...(latestTimestamp !== undefined ? { latestTimestamp } : {}),
    });
  }
  branches.sort((a, b) =>
    a.name === 'main'
      ? -1
      : b.name === 'main'
        ? 1
        : a.isCurrent !== b.isCurrent
          ? a.isCurrent
            ? -1
            : 1
          : (b.latestTimestamp ?? 0) - (a.latestTimestamp ?? 0),
  );
  return { currentBranch: activeBranch, branches };
}

async function autoSaveDirtyWorktreeUnderLock(
  root: string,
  branchLabel: string,
): Promise<{ oid?: string; saved: boolean }> {
  const staged = await stageChangedFiles(root);
  if (staged.changedCount <= 0) return { saved: false };
  const oid = await git.commit({
    fs,
    dir: root,
    message: `[支线暂存] 离开「${branchLabel}」时自动保存`,
    author: GIT_AUTHOR,
  });
  return { oid, saved: true };
}

async function switchOrCreateBranchUnderLock(
  root: string,
  targetBranch: string,
  options: { create: boolean; fromOid?: string },
): Promise<{ headOid: string; created: boolean }> {
  if (options.create)
    await git.branch({
      fs,
      dir: root,
      ref: targetBranch,
      ...(options.fromOid ? { object: options.fromOid } : {}),
    });
  await git.checkout({ fs, dir: root, ref: targetBranch, force: true });
  try {
    (await import('../sync')).invalidateParsedProjectDocumentCache(root);
  } catch {
    /* best-effort */
  }
  notifyGitChanged(root);
  return { headOid: await git.resolveRef({ fs, dir: root, ref: 'HEAD' }), created: options.create };
}

/**
 * Wave 7 M9: Direct safe branch switcher (`main` <-> `if/<slug>`) for standalone/IPC callers
 * when full multi-resource coordinator is not assembled (e.g. unit tests), still enforcing
 * project write lock, active-run check, zero-loss dirty auto-save, source observation, and
 * SQLite derived index reconciliation.
 */
export async function executeGitBranchSwitchDirect(
  input: GitBranchSwitchInput,
): Promise<GitBranchSwitchResult> {
  const projectPath = path.resolve(input.projectPath);
  let previousBranch = 'HEAD';
  const work = async (): Promise<GitBranchSwitchResult> => {
    assertNoActiveProjectRunForRestore(projectPath);
    const root = await getGitRoot(projectPath);
    previousBranch = await currentBranch(root);
    const targetBranch = normalizeIfBranchName(input.branchName, Boolean(input.ensureIfPrefix));
    const branches = await listBranches(root);
    const branchExists = branches.includes(targetBranch);
    if (!branchExists && !input.createIfMissing) {
      return {
        ok: false,
        projectPath: root,
        previousBranch,
        currentBranch: previousBranch,
        createdBranch: false,
        reconciled: false,
        error: { code: 'branch-not-found', detail: `未找到剧情分支「${targetBranch}」` },
      };
    }
    if (branchExists && targetBranch === previousBranch && !input.fromOid) {
      return {
        ok: true,
        projectPath: root,
        previousBranch,
        currentBranch: targetBranch,
        createdBranch: false,
        headOid: await git.resolveRef({ fs, dir: root, ref: 'HEAD' }),
        reconciled: true,
      };
    }
    const resolvedTargetOid = branchExists
      ? await git.resolveRef({ fs, dir: root, ref: targetBranch })
      : input.fromOid
        ? await git.expandOid({ fs, dir: root, oid: input.fromOid })
        : await git.resolveRef({ fs, dir: root, ref: 'HEAD' });
    const actionId = input.actionId?.trim() || `branch-switch-direct-${randomUUID()}`;
    const atlasOwner = createNativeRestoreWriteOwner(
      { projectPath: root, targetOid: resolvedTargetOid, actionId },
      { projectPath: root, assertCurrent() {} },
      { namespace: 'project', workId: 'direct-branch-switch', registryId: '00000' },
    );
    const atlasGate = sealAtlasForGitTransition(atlasOwner, 'git-branch-switch');
    let switchedBranch = false;
    let reconciled = true;
    let saved: { oid?: string; saved: boolean };
    let switched: { headOid: string; created: boolean };
    try {
      try {
        await (await import('../db/derivedIndexBus')).cancelAndDrainProject(root);
      } catch {
        /* ignore */
      }
      try {
        (await import('../db/projectDatabase')).closeProjectSqliteDatabase(root);
      } catch {
        /* ignore */
      }
      try {
        const [ig, re] = await Promise.all([
          import('../runtime/deepInquiry/inquiryGraphV20'),
          import('../runtime/deepInquiry/readingEngine'),
        ]);
        await Promise.allSettled([
          ig.stopAndDrainAllInquiryRunsForProject?.(root, 3_000),
          re.stopAndDrainAllReadingSessionsForProject?.(root, 3_000),
        ]);
      } catch {
        /* best-effort inquiry drain */
      }
      try {
        (await import('../runtime/deepInquiry/sqliteStore')).closeDeepInquiryStoreForProject(root);
      } catch {
        /* ignore */
      }
      saved = await autoSaveDirtyWorktreeUnderLock(root, previousBranch);
      const baseFromOid = input.fromOid
        ? await git.expandOid({ fs, dir: root, oid: input.fromOid })
        : (saved.oid ?? (await git.resolveRef({ fs, dir: root, ref: 'HEAD' })));
      switched = await switchOrCreateBranchUnderLock(root, targetBranch, {
        create: !branchExists,
        fromOid: !branchExists ? baseFromOid : undefined,
      });
      switchedBranch = true;
      atlasGate.invalidateSessionRevision();
      try {
        if (restoreSourceReconciler) {
          reconciled = (await restoreSourceReconciler(root)).state === 'completed';
        } else {
          const summary = (await import('../fs/sourceObserver')).reconcileProjectSources(root, {
            channel: 'git-restore',
          });
          reconciled = !('error' in summary) && summary.failures.length === 0;
        }
      } catch {
        reconciled = false;
      }
    } finally {
      atlasGate.release();
    }
    let projectId = '';
    try {
      projectId = (await import('../db/projectRepository')).getProject(root)?.projectId ?? '';
    } catch {
      projectId = '';
    }
    if (projectId) await reconcileDerivedIndexesAfterGitTransition(root, projectId);
    else if (switchedBranch) await reconcileAtlasAfterGitTransition(root, '');
    try {
      (await import('./backupScheduler')).noteSemanticCheckpointCommitted(root);
    } catch {
      /* ignore */
    }
    return {
      ok: true,
      projectPath: root,
      previousBranch,
      currentBranch: targetBranch,
      createdBranch: switched.created,
      ...(saved.oid ? { autoSavedPreOid: saved.oid } : {}),
      headOid: switched.headOid,
      reconciled,
    };
  };
  try {
    return isProjectLockHeld(projectPath) ? await work() : await withProjectLock(projectPath, work);
  } catch (err) {
    return {
      ok: false,
      projectPath,
      previousBranch,
      currentBranch: previousBranch,
      createdBranch: false,
      reconciled: false,
      error: {
        code: 'branch-switch-failed',
        detail: (err instanceof Error ? err.message : String(err)).slice(0, 512),
      },
    };
  }
}

async function createBranchUnlocked(dir: string, name: string, fromOid?: string): Promise<void> {
  const root = await getGitRoot(dir);
  await git.branch({ fs, dir: root, ref: name, object: fromOid });
}

async function createBranch(dir: string, name: string, fromOid?: string): Promise<void> {
  if (isProjectLockHeld(dir)) {
    await createBranchUnlocked(dir, name, fromOid);
    return;
  }
  await withProjectLock(dir, () => createBranchUnlocked(dir, name, fromOid));
}

export async function checkoutBranch(dir: string, name: string): Promise<void> {
  const result = await executeGitBranchSwitchDirect({
    projectPath: dir,
    branchName: name,
    createIfMissing: false,
    ensureIfPrefix: false,
  });
  if (!result.ok) {
    throw new Error(result.error?.detail ?? `切换分支失败：${name}`);
  }
}

/**
 * Aligns restore dirty detection with `readStatusCount`: ignores protected runtime paths
 * and untracked-only files (`head === 0 && stage === 0`), while preserving any tracked
 * worktree or staged change so real restores still record a commit.
 */
export function isRestoreWorktreeDirtyRow([filepath, head, workdir, stage]: readonly [
  string,
  number,
  number,
  number,
]): boolean {
  if (isProtectedGitRuntimePath(filepath)) return false;
  if (head === 0 && stage === 0) return false;
  return head !== stage || workdir !== 1;
}

/**
 * Restore the working tree to the state of `oid` and record it as a new node
 * on the current branch. Keeps history linear: no restore-* branches and no
 * detached HEAD — "going back" is itself a step forward on the timeline, so
 * the version being left behind stays reachable.
 */
async function restoreVersion(
  dir: string,
  oid: string,
  message: string,
  assertCurrent: () => Promise<void>,
  afterCheckout: () => void,
  beforeCommit: () => void,
): Promise<{ oid: string }> {
  const root = await getGitRoot(dir);
  await assertCurrent();
  // Materialize the snapshot into worktree + index without moving HEAD.
  await git.checkout({ fs, dir: root, ref: oid, force: true, noUpdateHead: true });
  afterCheckout();
  // Already at that state? Don't record an empty node.
  const matrix = await git.statusMatrix({ fs, dir: root });
  const dirty = matrix.some(isRestoreWorktreeDirtyRow);
  if (!dirty) {
    notifyGitChanged(root);
    return { oid: await git.resolveRef({ fs, dir: root, ref: 'HEAD' }) };
  }
  beforeCommit();
  const newOid = await git.commit({
    fs,
    dir: root,
    message,
    author: GIT_AUTHOR,
  });
  notifyGitChanged(root);
  return { oid: newOid };
}

// C4.2 W1（backupScheduler）：dirty 前置检查（防抖 flush 不虚发——无变更不动作）复用
// 本判定，export 同层直调（mirror initRepo / isGitRepo export 先例）。
async function readStatusCount(dir: string): Promise<number> {
  const root = await getGitRoot(dir);
  const matrix = await git.statusMatrix({ fs, dir: root });
  let count = 0;
  for (const [filepath, head, workdir, stage] of matrix) {
    if (isProtectedGitRuntimePath(filepath) && head === 0 && stage === 0) continue;
    if (head !== 1 || workdir !== 1 || stage !== 1) count++;
  }
  return count;
}

/** Keep Git's awaited content reads in the same FIFO as atomic project writers. */
export async function statusCount(dir: string): Promise<number> {
  // Backup flushes and workbench checkpoints already hold this canonical project
  // lock. Re-entering its FIFO would wait on the caller itself.
  if (isProjectLockHeld(dir)) return await readStatusCount(dir);
  return await withProjectLock(dir, () => readStatusCount(dir));
}

/** Coalesce concurrent renderer `git:status-count` polls per project so UI bursts do not queue N full-tree statusMatrix scans behind writers. */
const inflightIpcStatusCounts = new Map<string, Promise<number>>();
// ── C4.2 W2（design §2.2 / D5）：恢复的在途 run 拦截 ──
//
// gitIpc 保持叶模块（不反向依赖 agentIpc 的重注册表图——它的 import 链会把 runtime /
// 网关 / config 全量拖进 gitIpc 消费方）：「该项目是否有在途 run」判定经注入缝装配
//（mirror setGenerateTextFn 装配先例），生产装配点 = main/index registerAllIpc（漏装配 =
// 拦截静默失效，由 mainIndex 装配序列测试钉死）。UI TimelinePanel 的 run 预检只是体验面，
// 本 handler 是服务端权威拦截——预检窗口期漏检也到不了工作区。

/** 「该项目是否有在途 run」判定缝（生产 = agentIpc.isProjectLeaderRunActive）。 */
type ProjectRunActiveChecker = (projectPath: string) => boolean;
/** Main assembly injects actual native invalidation + canonical source restore reconciliation. */
type RestoreSourceReconciler = (projectPath: string) => Promise<GitRestoreResult['reconcile']>;
let restoreSourceReconciler: RestoreSourceReconciler | undefined;
export function setRestoreSourceReconciler(reconcile: RestoreSourceReconciler | undefined): void {
  restoreSourceReconciler = reconcile;
}

let projectRunActiveChecker: ProjectRunActiveChecker | null = null;

/** 装配缝：注入在途 run 判定（undefined 归一 null 容忍 mock 缺导出）；null 复位。 */
export function setRestoreProjectRunChecker(fn: ProjectRunActiveChecker | null | undefined): void {
  projectRunActiveChecker = fn ?? null;
}

/** 说人话拒绝消息（UI restoreFailed toast 如实透出；shell 无 locale 面不做 i18n）。 */
export const RESTORE_RUN_ACTIVE_MESSAGE = '有正在进行的任务，结束后再恢复';

/**
 * 恢复前在途 run 拦截（模式 B 抛错——本通道既有错误面就是 throw + UI catch toast）。
 * restore 会 force checkout 整个工作区，与在途 leader run（写章链 / 对话车道写盘）并发
 * = 恢复物化的旧快照被 run 后续写入半途覆盖、或 run 的半写状态污染恢复结果，必须在
 * 物化前拦下。checker 未装配时放行（fail-open——装配由 wiring 测试钉死，不做 fail-closed
 * 把恢复功能整体堵死）。
 */
export function assertNoActiveProjectRunForRestore(projectPath: string): void {
  if (projectRunActiveChecker !== null && projectRunActiveChecker(projectPath)) {
    throw new Error(RESTORE_RUN_ACTIVE_MESSAGE);
  }
}

/** Injected by main assembly; keeps ordinary Git utilities independent of the project IPC graph. */
export type CaptureRestoreAuthorization = (
  event: IpcMainInvokeEvent,
  requestedProject: unknown,
) => {
  readonly projectPath: string;
  assertCurrent(): void;
};

const ADULT_STRIP_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;

async function readCommitBlobTextSafe(
  root: string,
  oid: string | null | undefined,
  filepath: string,
): Promise<{ text: string | null; binary: boolean }> {
  if (!oid) return { text: null, binary: false };
  try {
    const { blob } = await git.readBlob({ fs, dir: root, oid, filepath });
    const buf = Buffer.from(blob);
    return buf.byteLength > 4 * 1024 * 1024 || buf.includes(0) || !isUtf8(buf)
      ? { text: null, binary: true }
      : { text: new TextDecoder().decode(blob), binary: false };
  } catch {
    return { text: null, binary: false };
  }
}

function isRecordExplicitlyAdult(rec: Record<string, unknown>): boolean {
  if (parseFrontmatterExplicitRatingScope(rec) === 'adult_only') return true;
  for (const nested of [rec.distributionPolicy, rec.distribution_policy]) {
    if (
      nested &&
      typeof nested === 'object' &&
      !Array.isArray(nested) &&
      parseFrontmatterExplicitRatingScope(nested as Record<string, unknown>) === 'adult_only'
    )
      return true;
  }
  return false;
}

function yamlValueContainsAdultSignal(
  value: unknown,
  adultCategories: ReadonlySet<string>,
  depth = 0,
): boolean {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === 'string') return hasAdultRestrictedTextContent(value);
  if (Array.isArray(value))
    return value.some((item) => yamlValueContainsAdultSignal(item, adultCategories, depth + 1));
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (isRecordExplicitlyAdult(rec)) return true;
    const cat =
      typeof rec.customCategory === 'string'
        ? rec.customCategory.trim().toLowerCase()
        : typeof rec.custom_category === 'string'
          ? rec.custom_category.trim().toLowerCase()
          : '';
    if (cat && adultCategories.has(cat)) return true;
    for (const v of Object.values(rec))
      if (yamlValueContainsAdultSignal(v, adultCategories, depth + 1)) return true;
  }
  return false;
}

async function collectAdultCustomCategories(
  dir: string,
  root: string,
  oids: ReadonlyArray<string | null | undefined>,
): Promise<Set<string>> {
  const cats = new Set<string>();
  const parseSchema = (raw: string) => {
    try {
      const doc = yaml.parse(raw.replace(/^\uFEFF/, '')) as Record<string, unknown> | null;
      for (const cat of Array.isArray(doc?.customCategories) ? doc.customCategories : []) {
        if (cat && typeof cat === 'object' && (cat as Record<string, unknown>).adultOnly === true) {
          const rawId = (cat as Record<string, unknown>).id;
          if (typeof rawId === 'string' && rawId.trim()) cats.add(rawId.trim().toLowerCase());
        }
      }
    } catch {
      /* ignore */
    }
  };
  const diskSchema = path.resolve(dir, 'settings', 'card-schema.yaml');
  if (fs.existsSync(diskSchema)) {
    try {
      parseSchema(fs.readFileSync(diskSchema, 'utf8'));
    } catch {
      /* ignore */
    }
  }
  for (const oid of new Set(oids.filter((x): x is string => Boolean(x)))) {
    const hist = await readCommitBlobTextSafe(root, oid, 'settings/card-schema.yaml');
    if (hist.text) parseSchema(hist.text);
  }
  return cats;
}

function isHistoricalProjectYamlBlobRestricted(
  text: string,
  adultCategories: ReadonlySet<string>,
): boolean {
  const raw = text.replace(/^\uFEFF/, '');
  if (hasAdultRestrictedTextContent(raw)) return true;
  try {
    return yamlValueContainsAdultSignal(yaml.parse(raw) as unknown, adultCategories);
  } catch {
    return true;
  }
}

async function collectHistoricalAdultChapterIds(
  root: string,
  oids: ReadonlyArray<string | null | undefined>,
): Promise<Set<string>> {
  const ids = new Set<string>();
  const scanOids = new Set<string>(oids.filter((x): x is string => Boolean(x)));
  const headRef = oids.find((x): x is string => Boolean(x));
  if (headRef) {
    try {
      for (const c of await git.log({ fs, dir: root, ref: headRef, depth: 32 }))
        scanOids.add(c.oid);
    } catch {
      /* partial mock */
    }
  }
  const seenOv = new Set<string>();
  const seenPy = new Set<string>();
  for (const oid of scanOids) {
    const ov = await readCommitBlobTextSafe(root, oid, 'settings/chapter-rule-overrides.json');
    if (ov.text && !seenOv.has(ov.text)) {
      seenOv.add(ov.text);
      try {
        const parsed = JSON.parse(ov.text.replace(/^\uFEFF/, '')) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [chId, raw] of Object.entries(parsed)) {
            if (
              raw &&
              typeof raw === 'object' &&
              !Array.isArray(raw) &&
              isRecordExplicitlyAdult(raw as Record<string, unknown>)
            )
              ids.add(chId.trim().toLowerCase());
          }
        }
      } catch {
        /* ignore */
      }
    }
    const py = await readCommitBlobTextSafe(root, oid, 'project.yaml');
    if (py.text && !seenPy.has(py.text)) {
      seenPy.add(py.text);
      try {
        const doc = yaml.parse(py.text.replace(/^\uFEFF/, '')) as Record<string, unknown> | null;
        const novel =
          doc?.novel && typeof doc.novel === 'object'
            ? (doc.novel as Record<string, unknown>)
            : undefined;
        for (const item of [
          ...(Array.isArray(novel?.chapters) ? novel.chapters : []),
          ...(Array.isArray(doc?.episode_outlines) ? doc.episode_outlines : []),
        ]) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          if (!isRecordExplicitlyAdult(rec)) continue;
          if (typeof rec.id === 'string' && rec.id.trim()) ids.add(rec.id.trim().toLowerCase());
          if (Array.isArray(rec.sections)) {
            for (const sec of rec.sections) {
              const cf =
                sec && typeof sec === 'object'
                  ? (sec as Record<string, unknown>).content_file
                  : undefined;
              const m =
                typeof cf === 'string'
                  ? cf.replaceAll('\\', '/').match(/^chapters\/([^/]+)\.md$/i)
                  : null;
              if (m?.[1]) ids.add(m[1].toLowerCase());
            }
          }
        }
      } catch {
        /* ignore */
      }
    }
  }
  return ids;
}

function createGitHistoryTrackGuard(
  dir: string,
  root: string,
  oids: ReadonlyArray<string | null | undefined>,
) {
  const trackDecision = resolveProjectEffectiveRatingTrack(dir);
  let trackMapLower: Map<string, ChapterTrackMetadata> | undefined;
  let histAdultIdsPromise: Promise<Set<string>> | undefined;
  let adultCategoriesPromise: Promise<Set<string>> | undefined;
  let adultMaterialKeys: Set<string> | undefined;
  let adultVisualKeys: Set<string> | undefined;
  let projectYamlRestricted: boolean | undefined;
  const makeDbDeps = () => {
    try {
      const getDbFn = typeof dbMod.getDb === 'function' ? dbMod.getDb : undefined;
      const getProjectFn =
        typeof projectRepoMod.getProject === 'function' ? projectRepoMod.getProject : undefined;
      if (!getDbFn || !getProjectFn) return undefined;
      return {
        getDb: getDbFn,
        getProject: getProjectFn,
        listProjects:
          typeof projectRepoMod.listProjects === 'function'
            ? projectRepoMod.listProjects
            : undefined,
        warn: (m: Record<string, unknown>, msg: string) => getLogger().warn(m, msg),
      };
    } catch {
      return undefined;
    }
  };
  const getAdultMaterialKeys = () =>
    (adultMaterialKeys ??= (() => {
      const d = makeDbDeps();
      return d ? collectProjectAdultMaterialRelKeys(dir, root, d) : new Set<string>();
    })());
  const getAdultVisualKeys = () =>
    (adultVisualKeys ??= (() => {
      const d = makeDbDeps();
      return d ? collectProjectAdultVisualAssetRelKeys(dir, root, d) : new Set<string>();
    })());
  const lookupTrackMetaLower = (chLower: string) => {
    if (!trackMapLower) {
      trackMapLower = new Map();
      for (const [k, v] of buildProjectChapterTrackMap(dir)) trackMapLower.set(k.toLowerCase(), v);
    }
    return trackMapLower.get(chLower);
  };
  const isPathRestricted = async (rawFilepath: string): Promise<boolean> => {
    const relKeepCase = normalizeRelPathPreserveCase(rawFilepath);
    const norm = relKeepCase.toLowerCase();
    if (
      !norm ||
      isProtectedGitRuntimePath(norm) ||
      norm === 'settings/chapter-rule-overrides.json' ||
      isRestrictedAdultRelativePath(relKeepCase)
    )
      return true;
    if (norm === 'project.yaml' && (projectYamlRestricted ??= isProjectYamlAdultRestricted(dir)))
      return true;
    const fullPath = path.resolve(root, relKeepCase);
    const resolvedPath = fs.existsSync(fullPath) ? fs.realpathSync.native(fullPath) : fullPath;
    const chId = chapterIdOfChapterFilePath(resolvedPath, root);
    if (chId) {
      const chLower = chId.toLowerCase();
      if (shouldExcludeChapterFromTrack(lookupTrackMetaLower(chLower), trackDecision.track))
        return true;
      if (
        (await (histAdultIdsPromise ??= collectHistoricalAdultChapterIds(root, oids))).has(chLower)
      )
        return true;
    }
    return isProjectFileAdultRestricted({
      projectDir: dir,
      projectRoot: root,
      fullPath,
      resolvedPath,
      getAdultMaterialKeys,
      getAdultVisualKeys,
    });
  };
  const isBlobRestricted = async (normPath: string, text: string | null): Promise<boolean> => {
    if (text === null) return false;
    if (hasDocumentAdultFrontmatter(text)) return true;
    if (normPath === 'project.yaml')
      return isHistoricalProjectYamlBlobRestricted(
        text,
        await (adultCategoriesPromise ??= collectAdultCustomCategories(dir, root, oids)),
      );
    return false;
  };
  const sanitizeText = (text: string | null): string | null =>
    text === null
      ? null
      : hasAdultRestrictedTextContent(text)
        ? stripRestrictedTextBlocks(text, ADULT_STRIP_OPTS)
        : text;
  return { isPathRestricted, isBlobRestricted, sanitizeText };
}

async function getCommitDiffScoped(
  dir: string,
  oid: string,
  allowAdult: boolean,
): Promise<GitFileDiff[]> {
  if (allowAdult) return getCommitDiff(dir, oid);
  const root = await getGitRoot(dir);
  const fullOid = oid.length === 40 ? oid : await git.expandOid({ fs, dir: root, oid });
  const parentOid =
    (await git.readCommit({ fs, dir: root, oid: fullOid })).commit.parent[0] ?? null;
  const raw = await getCommitDiff(dir, fullOid);
  const guard = createGitHistoryTrackGuard(dir, root, [fullOid, parentOid]);
  const out: GitFileDiff[] = [];
  for (const item of raw) {
    if (await guard.isPathRestricted(item.filepath)) continue;
    const norm = normalizeRelPathPreserveCase(item.filepath).toLowerCase();
    const [cur, prev] = await Promise.all([
      readCommitBlobTextSafe(root, fullOid, item.filepath),
      readCommitBlobTextSafe(root, parentOid, item.filepath),
    ]);
    if (
      (await guard.isBlobRestricted(norm, cur.text)) ||
      (await guard.isBlobRestricted(norm, prev.text))
    )
      continue;
    if (
      !cur.binary &&
      !prev.binary &&
      guard.sanitizeText(cur.text) === guard.sanitizeText(prev.text)
    )
      continue;
    out.push(item);
  }
  return out;
}

async function getFileAtCommitScoped(
  dir: string,
  oid: string,
  filepath: string,
  allowAdult: boolean,
): Promise<string | null> {
  if (allowAdult) return getFileAtCommit(dir, oid, filepath);
  const root = await getGitRoot(dir);
  const cleanRel = normalizeRelPathPreserveCase(filepath);
  if (!cleanRel) return null;
  const fullOid = oid.length === 40 ? oid : await git.expandOid({ fs, dir: root, oid });
  const guard = createGitHistoryTrackGuard(dir, root, [fullOid]);
  if (await guard.isPathRestricted(cleanRel)) return null;
  const side = await readCommitBlobTextSafe(root, fullOid, cleanRel);
  if (side.text === null || (await guard.isBlobRestricted(cleanRel.toLowerCase(), side.text)))
    return null;
  return guard.sanitizeText(side.text);
}

async function getFileAtCommitWithDiffScoped(
  dir: string,
  oid: string,
  filepath: string,
  allowAdult: boolean,
  options?: { contextLines?: number; maxChars?: number },
): Promise<GitFileAtCommitDetail | null> {
  if (allowAdult) return getFileAtCommitWithDiff(dir, oid, filepath, options);
  const root = await getGitRoot(dir);
  const cleanRel = normalizeRelPathPreserveCase(filepath);
  if (!cleanRel) return null;
  const fullOid = oid.length === 40 ? oid : await git.expandOid({ fs, dir: root, oid });
  const parentOid =
    (await git.readCommit({ fs, dir: root, oid: fullOid })).commit.parent[0] ?? null;
  const guard = createGitHistoryTrackGuard(dir, root, [fullOid, parentOid]);
  if (await guard.isPathRestricted(cleanRel)) return null;
  const [cur, prev] = await Promise.all([
    readCommitBlobTextSafe(root, fullOid, cleanRel),
    readCommitBlobTextSafe(root, parentOid, cleanRel),
  ]);
  if (cur.text === null && prev.text === null) return null;
  const norm = cleanRel.toLowerCase();
  if (
    (await guard.isBlobRestricted(norm, cur.text)) ||
    (await guard.isBlobRestricted(norm, prev.text))
  )
    return null;
  const content = guard.sanitizeText(cur.text);
  const parentContent = guard.sanitizeText(prev.text);
  const status: GitFileAtCommitDetail['status'] =
    parentContent === null && content !== null
      ? 'added'
      : parentContent !== null && content === null
        ? 'deleted'
        : parentContent !== content
          ? 'modified'
          : 'unchanged';
  const { diff, truncated } = computeUnifiedDiff(parentContent, content, cleanRel, options);
  return {
    filepath: cleanRel,
    oid: fullOid,
    parentOid,
    status,
    content,
    parentContent,
    unifiedDiff: diff,
    truncated,
  };
}

export function registerGitIpc(
  captureRestoreAuthorization?: CaptureRestoreAuthorization,
  executeRestore?: ExecuteGitRestore,
  executeBranchSwitch?: ExecuteGitBranchSwitch,
) {
  const logger = getLogger();
  const registrar = createDomainActionRegistrar({ frame: 'main' });

  const gitRead = <TArgs extends unknown[], TResult>(cfg: {
    channel: string;
    fallback: TResult;
    dualTrack?: boolean;
    resolveDir: (...args: TArgs) => string;
    handler: (ctx: { allowAdult: boolean; dir: string }, ...args: TArgs) => Promise<TResult>;
  }) => {
    registrar.action<TArgs, TResult>({
      channel: cfg.channel,
      resolveProjectTarget: (...args) => ({
        projectDir: cfg.resolveDir(...args),
        projectPath: cfg.resolveDir(...args),
      }),
      dualTrack: cfg.dualTrack ? 'resolve' : false,
      handler: async ({ allowAdult }, ...args) => {
        const dir = cfg.resolveDir(...args);
        try {
          assertSafePath(dir);
          const effectiveAllowAdult = cfg.dualTrack
            ? canManageAuthorDualTrackProject(dir, allowAdult)
            : allowAdult;
          return await cfg.handler({ allowAdult: effectiveAllowAdult, dir }, ...args);
        } catch (err) {
          logger.warn({ dir, err }, `${cfg.channel} failed`);
          return cfg.fallback;
        }
      },
    });
  };

  const gitWrite = <TArgs extends [string, ...unknown[]], TResult>(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: TArgs) => Promise<TResult>,
  ) => {
    registrar.action<TArgs, TResult>({
      channel,
      sandboxWrite: 'write',
      pathScope: 'write',
      resolveProjectTarget: (...args) => ({ projectDir: args[0], projectPath: args[0] }),
      handler: async ({ event }, ...args) => {
        try {
          return await handler(event, ...args);
        } catch (err) {
          logger.warn({ dir: args[0], err }, `${channel} failed`);
          throw err;
        }
      },
    });
  };

  gitRead<[string], boolean>({
    channel: 'git:is-repo',
    fallback: false,
    resolveDir: (dir) => dir,
    handler: (_c, dir) => isGitRepo(dir),
  });
  gitWrite<[string], Awaited<ReturnType<typeof initRepo>>>('git:init', (_e, dir) => initRepo(dir));
  gitRead<[string, number?], Awaited<ReturnType<typeof listCommits>>>({
    channel: 'git:log',
    fallback: [],
    resolveDir: (dir) => dir,
    handler: (_c, dir, depth) => listCommits(dir, depth ?? 50),
  });
  gitRead<[string, string], Awaited<ReturnType<typeof getCommitDiffScoped>>>({
    channel: 'git:commit-diff',
    fallback: [],
    dualTrack: true,
    resolveDir: (dir) => dir,
    handler: ({ allowAdult }, dir, oid) => getCommitDiffScoped(dir, oid, allowAdult),
  });
  gitRead<
    [
      (
        | string
        | {
            projectPath: string;
            oid: string;
            filepath: string;
            includeDiff?: boolean;
            contextLines?: number;
            maxChars?: number;
          }
      ),
      string?,
      string?,
      { includeDiff?: boolean; contextLines?: number; maxChars?: number }?,
    ],
    string | GitFileAtCommitDetail | null
  >({
    channel: 'git:file-at-commit',
    fallback: null,
    dualTrack: true,
    resolveDir: (dirOrInput) =>
      dirOrInput && typeof dirOrInput === 'object' ? dirOrInput.projectPath : String(dirOrInput),
    handler: ({ allowAdult, dir }, dirOrInput, oidArg, filepathArg, optionsArg) => {
      if (dirOrInput && typeof dirOrInput === 'object') {
        return dirOrInput.includeDiff === false
          ? getFileAtCommitScoped(
              dirOrInput.projectPath,
              dirOrInput.oid,
              dirOrInput.filepath,
              allowAdult,
            )
          : getFileAtCommitWithDiffScoped(
              dirOrInput.projectPath,
              dirOrInput.oid,
              dirOrInput.filepath,
              allowAdult,
              { contextLines: dirOrInput.contextLines, maxChars: dirOrInput.maxChars },
            );
      }
      const oid = String(oidArg ?? ''),
        filepath = String(filepathArg ?? '');
      return optionsArg?.includeDiff
        ? getFileAtCommitWithDiffScoped(dir, oid, filepath, allowAdult, optionsArg)
        : getFileAtCommitScoped(dir, oid, filepath, allowAdult);
    },
  });
  gitRead<
    [
      {
        projectPath: string;
        oid: string;
        filepath: string;
        contextLines?: number;
        maxChars?: number;
      },
    ],
    GitFileAtCommitDetail | null
  >({
    channel: 'git:file-diff-at-commit',
    fallback: null,
    dualTrack: true,
    resolveDir: (input) => input?.projectPath,
    handler: ({ allowAdult }, input) =>
      getFileAtCommitWithDiffScoped(input.projectPath, input.oid, input.filepath, allowAdult, {
        contextLines: input.contextLines,
        maxChars: input.maxChars,
      }),
  });

  gitWrite<[string, string, string?], Awaited<ReturnType<typeof createNode>>>(
    'git:create-node',
    (_e, dir, message, tag) => createNode(dir, message, tag),
  );
  gitRead<[string], string[]>({
    channel: 'git:list-branches',
    fallback: [],
    resolveDir: (dir) => dir,
    handler: (_c, dir) => listBranches(dir),
  });
  gitRead<[string], GitBranchListResult>({
    channel: 'git:branch-list',
    fallback: { currentBranch: 'HEAD', branches: [] },
    resolveDir: (dir) => dir,
    handler: (_c, dir) => listBranchDetails(dir),
  });
  gitRead<[string], string>({
    channel: 'git:current-branch',
    fallback: 'HEAD',
    resolveDir: (dir) => dir,
    handler: (_c, dir) => currentBranch(dir),
  });
  gitWrite<[string, string, string?], void>('git:create-branch', (_e, dir, name, fromOid) =>
    createBranch(dir, normalizeIfBranchName(name, false), fromOid),
  );

  const failSwitch = (
    code: string,
    detailText: string,
    projectPath = '',
  ): GitBranchSwitchResult => ({
    ok: false,
    projectPath,
    previousBranch: 'HEAD',
    currentBranch: 'HEAD',
    createdBranch: false,
    reconciled: false,
    error: { code, detail: detailText.slice(0, 512) },
  });
  const runProtectedBranchSwitch = async (
    event: IpcMainInvokeEvent,
    raw: GitBranchSwitchInput,
    channel: 'git:checkout-branch' | 'git:branch-switch',
  ): Promise<GitBranchSwitchResult> => {
    if (
      !raw ||
      typeof raw !== 'object' ||
      typeof raw.projectPath !== 'string' ||
      typeof raw.branchName !== 'string'
    ) {
      return failSwitch('invalid-request', 'projectPath 与 branchName 必填');
    }
    assertNotShowcaseSandboxWrite({ projectPath: raw.projectPath, event });
    assertSenderBoundToProject(event, { projectDir: raw.projectPath, channel });
    try {
      assertWritableSafePath(raw.projectPath);
    } catch (err) {
      if (isShowcaseSandboxReadonlyError(err)) throw err;
      return failSwitch(
        'authorization',
        err instanceof Error ? err.message : String(err),
        raw.projectPath,
      );
    }
    if (captureRestoreAuthorization && executeBranchSwitch && restoreSourceReconciler) {
      let authorization: ReturnType<CaptureRestoreAuthorization>;
      try {
        authorization = captureRestoreAuthorization(event, raw.projectPath);
        authorization.assertCurrent();
      } catch (err) {
        return failSwitch(
          'authorization',
          err instanceof Error ? err.message : String(err),
          raw.projectPath,
        );
      }
      return executeBranchSwitch(raw, authorization, {
        getRoot: getGitRoot,
        normalizeBranchName: normalizeIfBranchName,
        currentBranch,
        listBranches,
        autoSaveDirtyWorktree: autoSaveDirtyWorktreeUnderLock,
        switchOrCreateBranch: switchOrCreateBranchUnderLock,
        assertNoActiveRun: assertNoActiveProjectRunForRestore,
        reconcile: restoreSourceReconciler,
      });
    }
    return executeGitBranchSwitchDirect(raw);
  };

  gitWrite<[string, string], void>('git:checkout-branch', async (event, dir, name) => {
    const result = await runProtectedBranchSwitch(
      event,
      { projectPath: dir, branchName: name, createIfMissing: false, ensureIfPrefix: false },
      'git:checkout-branch',
    );
    if (!result.ok) throw new Error(result.error?.detail ?? `切换分支失败：${name}`);
  });
  registrar.action<[GitBranchSwitchInput], GitBranchSwitchResult>({
    channel: 'git:branch-switch',
    auth: 'frame-only',
    sandboxWrite: 'write',
    handler: ({ event }, raw) => runProtectedBranchSwitch(event, raw, 'git:branch-switch'),
  });
  registrar.action<[unknown], GitRestoreResult>({
    channel: 'git:restore-version',
    auth: 'frame-only',
    sandboxWrite: 'write',
    handler: async ({ event }, raw): Promise<GitRestoreResult> => {
      const parsed = gitRestoreInputSchema.safeParse(raw);
      const refused = (
        code: 'invalid-request' | 'authorization' | 'assembly-unavailable',
        error: string,
      ): GitRestoreResult => ({
        version: 1,
        state: 'refused-before-checkout',
        phase: 'request',
        effect: 'none',
        projectPath: parsed.success ? parsed.data.projectPath : null,
        actionId: parsed.success ? parsed.data.actionId : null,
        selectedOid: parsed.success ? parsed.data.targetOid : null,
        work: null,
        invalidation: { state: 'not-started' },
        reconcile: { state: 'not-started' },
        error: { code, detail: error.slice(0, 512) },
      });
      if (!parsed.success)
        return refused(
          'invalid-request',
          'A restore requires projectPath, exact targetOid and an explicit actionId',
        );
      if (
        !captureRestoreAuthorization ||
        !executeRestore ||
        !restoreSourceReconciler ||
        !projectRunActiveChecker
      ) {
        return refused(
          'assembly-unavailable',
          'Restore coordinator/authorization/reconciliation is not assembled',
        );
      }
      let authorization: ReturnType<CaptureRestoreAuthorization>;
      try {
        assertWritableSafePath(parsed.data.projectPath);
        authorization = captureRestoreAuthorization(event, parsed.data.projectPath);
        authorization.assertCurrent();
      } catch (error) {
        if (isShowcaseSandboxReadonlyError(error)) throw error;
        return refused('authorization', error instanceof Error ? error.message : String(error));
      }
      return executeRestore(parsed.data, authorization, {
        getRoot: getGitRoot,
        createNode: createNodeUnlocked,
        createNodeUnlocked,
        restore: restoreVersion,
        assertNoActiveRun: assertNoActiveProjectRunForRestore,
        reconcile: restoreSourceReconciler,
      });
    },
  });
  gitRead<[string], number>({
    channel: 'git:status-count',
    fallback: 0,
    resolveDir: (dir) => dir,
    handler: async (_c, dir) => {
      const key = projectWriteKey(dir);
      const existing = inflightIpcStatusCounts.get(key);
      if (existing) return existing;
      const flight = statusCount(dir);
      inflightIpcStatusCounts.set(key, flight);
      try {
        return await flight;
      } finally {
        if (inflightIpcStatusCounts.get(key) === flight) inflightIpcStatusCounts.delete(key);
      }
    },
  });
}
