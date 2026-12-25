/**
 * Pure filesystem-level Git operations extracted from `ipc/gitIpc.ts` (blueprint §2.2 G3 #19)
 * so `runtime/deepInquiry/*` and `runtime/piDurable/workbenchCheckpoints.ts` have zero upward
 * imports on `ipc/`.
 */
import { BrowserWindow } from 'electron';
import git from 'isomorphic-git';
import fs from 'node:fs';
import path from 'node:path';
import {
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
  hasMacosSystemJunkSegment,
  isMacosSystemJunkName,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { DEFAULT_PROJECT_GITIGNORE, ensureExistingWorkspaceGitIgnores } from './localHistory';
import { isProjectLockHeld, withProjectLock } from './projectWriteLock';

export const GIT_AUTHOR = { name: 'Closure', email: 'user@closure.local' };
export const VERSIONING_INIT_COMMIT_MESSAGE = '开启版本管理';

const winFoldSegment = (segment: string): string => segment.toLowerCase().replace(/[. ]+$/u, '');

const PROTECTED_GIT_SEGMENTS = new Set([
  '.git',
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  'node_modules',
]);

const INIT_MANAGED_ROOT_ENTRIES = new Set([
  '.git',
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  '.gitignore',
]);

/**
 * Returns true if `filepath` lies under `.closure/`, `.orison/`, `.git/`, or `node_modules/`.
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

export async function getGitRoot(dir: string): Promise<string> {
  const projectRoot = await fs.promises.realpath(dir);
  const root = await git.findRoot({ fs, filepath: projectRoot });
  if ((await fs.promises.realpath(root)) !== projectRoot) {
    throw new Error('版本管理仓库必须位于当前项目目录，不能使用上级目录的仓库。');
  }
  return projectRoot;
}

export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    await getGitRoot(dir);
    return true;
  } catch {
    return false;
  }
}

export function notifyGitChanged(projectPath: string): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.())
      continue;
    try {
      win.webContents.send('tool:event', { type: 'git:changed', projectPath });
    } catch {
      /* best-effort */
    }
  }
}

function hasNonManagedEntriesForInit(dir: string): boolean {
  try {
    // sync-fs-allow: moved-security-guard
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
    // sync-fs-allow: moved-security-guard
    if (!fs.existsSync(p)) atomicWriteFileSync(p, DEFAULT_PROJECT_GITIGNORE, 'utf-8');
  } catch {
    /* best-effort */
  }
}

/**
 * Full-tree staging (`createNode` / `initRepo` / project create node). Uses `git.remove` for
 * deleted or protected files and unconditionally re-stages surviving regular files to avoid
 * isomorphic-git racy-git stat false negatives.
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
        // sync-fs-allow: moved-security-guard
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

/** Stages non-runtime working tree changes and compares the resulting Git index against `HEAD`. */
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

export async function currentBranch(dir: string): Promise<string> {
  const root = await getGitRoot(dir);
  const branch = await git.currentBranch({ fs, dir: root });
  return branch ?? 'HEAD';
}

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
  if (isProjectLockHeld(dir)) return await readStatusCount(dir);
  return await withProjectLock(dir, () => readStatusCount(dir));
}
