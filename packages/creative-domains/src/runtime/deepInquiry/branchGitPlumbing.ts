import git, { type TreeEntry } from 'isomorphic-git';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BRANCH_JOURNAL_FILENAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  WORKSPACE_DIRECTORY_NAME,
  hasMacosSystemJunkSegment,
  isMacosSystemJunkName,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  DEFAULT_PROJECT_GITIGNORE,
  ensureExistingWorkspaceGitIgnores,
} from '@closure/storage-engine/fs/localHistory';
import { registerL5SelfWrite as registerSelfWrite } from '@closure/shell-core/core/l5CreativePorts';
import {
  isProjectLockHeld,
  runWithinProjectLock,
  withProjectLock,
} from '@closure/storage-engine/fs/projectWriteLock';
import {
  getGitRoot,
  isGitRepo,
  isProtectedGitRuntimePath,
} from '@closure/storage-engine/fs/gitOperations';
import {
  assertNotDangerousExecutableFile,
  assertStrictlyInside,
} from '@closure/shell-core/core/pathGuard';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';

const GIT_AUTHOR_NAME = 'Closure';
const GIT_AUTHOR_EMAIL = 'user@closure.local';
const DEFAULT_BASELINE_MESSAGE = '[DeepInquiry] 分支基线快照';
const PRE_MERGE_SNAPSHOT_MESSAGE = '[DeepInquiry] 合并前主线自动快照';
const ALWAYS_PRESERVED_SHADOW_TOP_DIRS = ['materials'] as const;

const EXCLUDED_DIR_SEGMENTS = new Set([
  '.git',
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  'node_modules',
]);
const EXCLUDED_EXACT_FILENAMES = new Set(['thumbs.db', 'desktop.ini']);
const EXCLUDED_SUFFIX_PATTERNS = [
  /\.tmp$/i,
  /\.bak$/i,
  /~$/,
  /\.corrupt-[^/]+$/i,
  /\.pre-nwm-[^/]+$/i,
];
const INIT_MANAGED_ROOT_ENTRIES = new Set([
  '.git',
  WORKSPACE_DIRECTORY_NAME,
  LEGACY_WORKSPACE_DIRECTORY_NAME,
  '.gitignore',
]);

interface BlobEntryMeta {
  readonly oid: string;
  readonly mode: string;
}
interface NestedTreeNode {
  readonly blobs: Map<string, BlobEntryMeta>;
  readonly dirs: Map<string, NestedTreeNode>;
  readonly preservedEntries: Map<string, TreeEntry>;
}

const foldSegment = (segment: string): string => segment.toLowerCase().replace(/[. ]+$/u, '');

function makeCommitActor() {
  const now = new Date();
  return {
    name: GIT_AUTHOR_NAME,
    email: GIT_AUTHOR_EMAIL,
    timestamp: Math.floor(now.getTime() / 1000),
    timezoneOffset: now.getTimezoneOffset(),
  };
}

/** Computes exact SHA-1 Git blob OID (`blob <len>\0<bytes>`) in memory without writing `.git/objects`. */
export function computeGitBlobOid(data: Uint8Array): string {
  const hash = createHash('sha1');
  hash.update(`blob ${data.byteLength}\0`);
  hash.update(data);
  return hash.digest('hex');
}

/** Validates and normalizes a project-relative POSIX path; rejects absolute paths, leading separators, traversal, NUL, and drive prefixes. */
export function normalizeRelPosixPath(rawRelPath: string): string {
  if (typeof rawRelPath !== 'string' || rawRelPath.length === 0 || rawRelPath.includes('\0')) {
    throw new Error(`Invalid relative branch path: ${String(rawRelPath)}`);
  }
  if (rawRelPath.startsWith('/') || rawRelPath.startsWith('\\')) {
    throw new Error(`Relative branch path must not start with a path separator: ${rawRelPath}`);
  }
  const normalized = rawRelPath.replaceAll('\\', '/');
  if (!normalized || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Relative branch path must not be empty or drive-prefixed: ${rawRelPath}`);
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Relative branch path contains unsafe segment: ${rawRelPath}`);
    }
  }
  return segments.join('/');
}

/** Validates a local branch name (`di/<runId>` or `refs/heads/di/<runId>`) and returns its short name. */
export function normalizeLocalBranchName(rawBranchName: string): string {
  const trimmed = String(rawBranchName ?? '')
    .trim()
    .replaceAll('\\', '/');
  const stripped = trimmed.startsWith('refs/heads/')
    ? trimmed.slice('refs/heads/'.length)
    : trimmed.replace(/^\/+|\/+$/g, '');
  if (
    !stripped ||
    stripped.startsWith('-') ||
    stripped.includes('..') ||
    stripped.includes('@{') ||
    stripped.endsWith('.lock') ||
    stripped.endsWith('.') ||
    /[~^:?*[\]\s\u0000-\u001f\u007f]/.test(stripped) ||
    stripped.split('/').some((seg) => !seg || seg === '.' || seg === '..' || seg.endsWith('.lock'))
  ) {
    throw new Error(`Invalid Git branch name: ${rawBranchName}`);
  }
  return stripped;
}

/**
 * Returns true if `relPosix` is tracked for branch snapshots. Explicitly includes top-level
 * `.closure-branch-journal.json` when `allowBranchJournal` is true, while always excluding
 * `.git`, `.closure`, `.orison`, `node_modules`, `materials/.derived`, `*.tmp`, `*.bak`, `.env*`, and OS junk.
 */
export function isTrackedBranchFilePath(
  relPosix: string,
  options?: { allowBranchJournal?: boolean },
): boolean {
  let clean: string;
  try {
    clean = normalizeRelPosixPath(relPosix);
  } catch {
    return false;
  }
  if (clean === BRANCH_JOURNAL_FILENAME) return options?.allowBranchJournal === true;
  if (isProtectedGitRuntimePath(clean) || hasMacosSystemJunkSegment(clean)) return false;

  const segments = clean.split('/');
  if (
    foldSegment(segments[0]!) === 'materials' &&
    segments.length >= 2 &&
    foldSegment(segments[1]!) === '.derived'
  ) {
    return false;
  }
  for (const seg of segments) {
    const folded = foldSegment(seg);
    if (
      !folded ||
      EXCLUDED_DIR_SEGMENTS.has(folded) ||
      folded === '.env' ||
      folded.startsWith('.env.') ||
      EXCLUDED_EXACT_FILENAMES.has(folded)
    ) {
      return false;
    }
  }
  const baseName = segments[segments.length - 1]!;
  return !EXCLUDED_SUFFIX_PATTERNS.some((re) => re.test(baseName));
}

function normalizeExcludedTopDirs(dirs?: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const dir of dirs ?? []) {
    const clean = dir
      .trim()
      .replaceAll('\\', '/')
      .replace(/^\/+|\/+$/g, '');
    if (clean) out.add(clean);
  }
  return out;
}

function hasExcludedTopDir(excludedTopDirs: ReadonlySet<string>, dirName: string): boolean {
  if (excludedTopDirs.size === 0) return false;
  if (excludedTopDirs.has(dirName)) return true;
  if (process.platform !== 'linux') {
    const lower = dirName.toLowerCase();
    for (const candidate of excludedTopDirs) if (candidate.toLowerCase() === lower) return true;
  }
  return false;
}

function assertNoSymlinkEscapeInProject(root: string, relPosix: string): string {
  const segments = relPosix.split('/');
  let cursor = path.resolve(root);
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    try {
      if (fs.lstatSync(cursor).isSymbolicLink()) {
        throw new Error(`Refused to access symbolic link inside project: ${relPosix}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') break;
      throw err;
    }
  }
  const absPath = path.join(path.resolve(root), ...segments);
  assertStrictlyInside(root, absPath);
  return absPath;
}

async function resolveAttachedBranchOrThrow(root: string): Promise<string> {
  const branch = await git.currentBranch({ fs, dir: root });
  if (typeof branch !== 'string' || !branch.trim()) {
    throw new Error(
      'Refused to mutate Git repository with detached HEAD; checkout a local branch first',
    );
  }
  return branch.trim();
}

function walkTrackedWorkingTreeFiles(
  rootDir: string,
  options?: { excludeTopLevelDirs?: ReadonlySet<string>; allowBranchJournal?: boolean },
): Array<{ relPosix: string; absPath: string }> {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot)) return [];
  const excludedTopDirs = options?.excludeTopLevelDirs ?? new Set<string>();
  const allowBranchJournal = options?.allowBranchJournal === true;
  const results: Array<{ relPosix: string; absPath: string }> = [];

  const visit = (absDir: string, relPrefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || isMacosSystemJunkName(entry.name)) continue;
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const absPath = path.join(absDir, entry.name);
      const folded = foldSegment(entry.name);
      if (entry.isDirectory()) {
        if (!relPrefix && hasExcludedTopDir(excludedTopDirs, entry.name)) continue;
        if (!folded || EXCLUDED_DIR_SEGMENTS.has(folded)) continue;
        if (relPrefix.toLowerCase() === 'materials' && folded === '.derived') continue;
        visit(absPath, relPosix);
        continue;
      }
      if (entry.isFile() && isTrackedBranchFilePath(relPosix, { allowBranchJournal })) {
        results.push({ relPosix, absPath });
      }
    }
  };

  visit(resolvedRoot, '');
  results.sort((a, b) => (a.relPosix < b.relPosix ? -1 : a.relPosix > b.relPosix ? 1 : 0));
  return results;
}

/** Reads all tracked files in `dirPath` into a POSIX-keyed `Map<string, Uint8Array>` (skips symlinks & runtime noise). */
export async function readWorkingTreeTrackedFileMap(
  dirPath: string,
  options?: { excludeTopLevelDirs?: readonly string[]; allowBranchJournal?: boolean },
): Promise<Map<string, Uint8Array>> {
  const files = walkTrackedWorkingTreeFiles(dirPath, {
    excludeTopLevelDirs: normalizeExcludedTopDirs(options?.excludeTopLevelDirs),
    allowBranchJournal: options?.allowBranchJournal === true,
  });
  const out = new Map<string, Uint8Array>();
  for (const file of files) {
    const buf = await fs.promises.readFile(file.absPath);
    out.set(file.relPosix, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  }
  return out;
}

async function readCommitTreeRoot(
  gitdir: string,
  commitOid: string,
): Promise<{ treeOid: string; entries: TreeEntry[] }> {
  const { commit } = await git.readCommit({ fs, gitdir, oid: commitOid });
  const { tree } = await git.readTree({ fs, gitdir, oid: commit.tree });
  return { treeOid: commit.tree, entries: tree };
}

async function collectTreeBlobOids(
  gitdir: string,
  treeOid: string,
  prefix = '',
  excludeTopLevelDirs?: ReadonlySet<string>,
): Promise<Map<string, BlobEntryMeta>> {
  const out = new Map<string, BlobEntryMeta>();
  const { tree } = await git.readTree({ fs, gitdir, oid: treeOid });
  for (const entry of tree) {
    if (
      !entry.path ||
      entry.path === '.' ||
      entry.path === '..' ||
      entry.path.includes('/') ||
      entry.path.includes('\\')
    )
      continue;
    if (!prefix && excludeTopLevelDirs && hasExcludedTopDir(excludeTopLevelDirs, entry.path))
      continue;
    const relPosix = prefix ? `${prefix}/${entry.path}` : entry.path;
    if (entry.type === 'tree') {
      for (const [k, v] of await collectTreeBlobOids(gitdir, entry.oid, relPosix)) out.set(k, v);
    } else if (entry.type === 'blob') {
      out.set(relPosix, { oid: entry.oid, mode: entry.mode || '100644' });
    }
  }
  return out;
}

const createNestedTreeNode = (): NestedTreeNode => ({
  blobs: new Map(),
  dirs: new Map(),
  preservedEntries: new Map(),
});

async function writeNestedTree(gitdir: string, node: NestedTreeNode): Promise<string> {
  const entries: TreeEntry[] = [];
  for (const [name, meta] of node.blobs)
    entries.push({ mode: meta.mode || '100644', path: name, oid: meta.oid, type: 'blob' });
  for (const [dirName, child] of node.dirs) {
    if (node.preservedEntries.has(dirName)) continue;
    entries.push({
      mode: '040000',
      path: dirName,
      oid: await writeNestedTree(gitdir, child),
      type: 'tree',
    });
  }
  for (const preserved of node.preservedEntries.values()) entries.push(preserved);
  return await git.writeTree({ fs, gitdir, tree: entries });
}

async function buildTreeFromBlobOidMap(
  gitdir: string,
  blobMap: ReadonlyMap<string, BlobEntryMeta>,
  preservedRootEntries?: ReadonlyMap<string, TreeEntry>,
): Promise<string> {
  const root = createNestedTreeNode();
  if (preservedRootEntries) {
    for (const [name, entry] of preservedRootEntries) root.preservedEntries.set(name, entry);
  }
  for (const [relPosix, meta] of blobMap) {
    const segments = normalizeRelPosixPath(relPosix).split('/');
    if (root.preservedEntries.has(segments[0]!)) continue;
    let cursor = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      let next = cursor.dirs.get(seg);
      if (!next) {
        next = createNestedTreeNode();
        cursor.dirs.set(seg, next);
      }
      cursor = next;
    }
    cursor.blobs.set(segments[segments.length - 1]!, meta);
  }
  return await writeNestedTree(gitdir, root);
}

function diffBlobOidMaps(
  beforeMap: ReadonlyMap<string, BlobEntryMeta>,
  afterMap: ReadonlyMap<string, BlobEntryMeta>,
): string[] {
  const changed: string[] = [];
  for (const [relPosix, afterMeta] of afterMap) {
    if (beforeMap.get(relPosix)?.oid !== afterMeta.oid) changed.push(relPosix);
  }
  for (const relPosix of beforeMap.keys()) {
    if (!afterMap.has(relPosix)) changed.push(relPosix);
  }
  return changed.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function writeCommitAndUpdateRef(params: {
  gitdir: string;
  ref: string;
  treeOid: string;
  parents: string[];
  message: string;
}): Promise<string> {
  const actor = makeCommitActor();
  const commitOid = await git.writeCommit({
    fs,
    gitdir: params.gitdir,
    commit: {
      message: params.message,
      tree: params.treeOid,
      parent: params.parents,
      author: actor,
      committer: actor,
    },
  });
  await git.writeRef({ fs, gitdir: params.gitdir, ref: params.ref, value: commitOid, force: true });
  return commitOid;
}

async function scanWorkingTreeToBlobOids(params: {
  rootDir: string;
  gitdir: string;
  baselineBlobMap: ReadonlyMap<string, BlobEntryMeta>;
  excludeTopLevelDirs?: ReadonlySet<string>;
  allowBranchJournal: boolean;
  writeMissingBlobs: boolean;
}): Promise<{ blobMap: Map<string, BlobEntryMeta>; changedPaths: string[] }> {
  const walked = walkTrackedWorkingTreeFiles(params.rootDir, {
    excludeTopLevelDirs: params.excludeTopLevelDirs,
    allowBranchJournal: params.allowBranchJournal,
  });
  const nextMap = new Map<string, BlobEntryMeta>();
  for (const file of walked) {
    const buf = await fs.promises.readFile(file.absPath);
    const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    const oid = computeGitBlobOid(bytes);
    const prev = params.baselineBlobMap.get(file.relPosix);
    const mode = prev?.mode === '100755' ? '100755' : '100644';
    if (params.writeMissingBlobs && (!prev || prev.oid !== oid)) {
      await git.writeBlob({ fs, gitdir: params.gitdir, blob: bytes });
    }
    nextMap.set(file.relPosix, { oid, mode });
  }
  return { blobMap: nextMap, changedPaths: diffBlobOidMaps(params.baselineBlobMap, nextMap) };
}

async function syncMainIndexToBlobMap(
  root: string,
  expectedBlobMap: ReadonlyMap<string, BlobEntryMeta>,
  hintPaths?: Iterable<string>,
): Promise<void> {
  const indexed = new Set(await git.listFiles({ fs, dir: root }));
  for (const fp of indexed) {
    if (!expectedBlobMap.has(fp)) await git.remove({ fs, dir: root, filepath: fp });
  }
  const toAdd = new Set<string>();
  for (const fp of hintPaths ?? []) if (expectedBlobMap.has(fp)) toAdd.add(fp);
  for (const fp of expectedBlobMap.keys()) if (!indexed.has(fp)) toAdd.add(fp);
  for (const fp of toAdd) {
    if (fs.existsSync(path.join(root, ...fp.split('/')))) {
      await git.add({ fs, dir: root, filepath: fp, force: true });
    }
  }
  for (const [filepath, head, workdir, stage] of await git.statusMatrix({ fs, dir: root })) {
    if (!expectedBlobMap.has(filepath)) {
      if (head !== 0 || stage !== 0) await git.remove({ fs, dir: root, filepath });
      continue;
    }
    if (head !== 1 || workdir !== 1 || stage !== 1) {
      if (workdir === 0) await git.remove({ fs, dir: root, filepath });
      else await git.add({ fs, dir: root, filepath, force: true });
    }
  }
}

function hasNonManagedEntriesForInit(dir: string): boolean {
  try {
    return fs
      .readdirSync(dir)
      .some(
        (name) => !isMacosSystemJunkName(name) && !INIT_MANAGED_ROOT_ENTRIES.has(foldSegment(name)),
      );
  } catch {
    return false;
  }
}

function ensureRootProjectGitignoreIfMissing(dir: string): void {
  try {
    const p = path.join(dir, '.gitignore');
    if (!fs.existsSync(p)) {
      registerSelfWrite(p);
      atomicWriteFileSync(p, DEFAULT_PROJECT_GITIGNORE, 'utf-8');
    }
  } catch {
    /* best-effort */
  }
}

function pruneEmptyParentDirs(fileAbsPath: string, stopAtRoot: string): void {
  const normalizedRoot = path.resolve(stopAtRoot);
  let cursor = path.dirname(path.resolve(fileAbsPath));
  while (cursor !== normalizedRoot && cursor.startsWith(`${normalizedRoot}${path.sep}`)) {
    if (EXCLUDED_DIR_SEGMENTS.has(foldSegment(path.basename(cursor)))) break;
    try {
      if (fs.readdirSync(cursor).length > 0) break;
      fs.rmdirSync(cursor);
    } catch {
      break;
    }
    cursor = path.dirname(cursor);
  }
}

async function ensureBaselineUnlocked(
  mainProjectPath: string,
  message?: string,
): Promise<{ mainBranch: string; headOid: string }> {
  const resolved = path.resolve(mainProjectPath);
  if (!fs.existsSync(resolved)) throw new Error(`Project directory does not exist: ${resolved}`);
  if (!(await isGitRepo(resolved))) {
    ensureExistingWorkspaceGitIgnores(resolved);
    const hasUserContent = hasNonManagedEntriesForInit(resolved);
    await git.init({ fs, dir: resolved, defaultBranch: 'main' });
    if (process.platform === 'linux') {
      try {
        await git.setConfig({ fs, dir: resolved, path: 'core.fileMode', value: false });
      } catch {
        /* best-effort */
      }
    }
    if (hasUserContent) ensureRootProjectGitignoreIfMissing(resolved);
  }

  const root = await getGitRoot(resolved);
  const gitdir = path.join(root, '.git');
  ensureExistingWorkspaceGitIgnores(root);
  const mainBranch = await resolveAttachedBranchOrThrow(root);
  let headOid: string | null = null;
  try {
    headOid = await git.resolveRef({ fs, dir: root, ref: 'HEAD' });
  } catch {
    headOid = null;
  }

  if (!headOid) {
    const { blobMap } = await scanWorkingTreeToBlobOids({
      rootDir: root,
      gitdir,
      baselineBlobMap: new Map(),
      allowBranchJournal: false,
      writeMissingBlobs: true,
    });
    const initialOid = await writeCommitAndUpdateRef({
      gitdir,
      ref: `refs/heads/${mainBranch}`,
      treeOid: await buildTreeFromBlobOidMap(gitdir, blobMap),
      parents: [],
      message: message?.trim() || DEFAULT_BASELINE_MESSAGE,
    });
    await syncMainIndexToBlobMap(root, blobMap, blobMap.keys());
    return { mainBranch, headOid: initialOid };
  }

  const headBlobMap = await collectTreeBlobOids(
    gitdir,
    (await readCommitTreeRoot(gitdir, headOid)).treeOid,
  );
  const { blobMap, changedPaths } = await scanWorkingTreeToBlobOids({
    rootDir: root,
    gitdir,
    baselineBlobMap: headBlobMap,
    allowBranchJournal: false,
    writeMissingBlobs: true,
  });
  if (changedPaths.length === 0) return { mainBranch, headOid };

  const nextOid = await writeCommitAndUpdateRef({
    gitdir,
    ref: `refs/heads/${mainBranch}`,
    treeOid: await buildTreeFromBlobOidMap(gitdir, blobMap),
    parents: [headOid],
    message: message?.trim() || DEFAULT_BASELINE_MESSAGE,
  });
  await syncMainIndexToBlobMap(root, blobMap, changedPaths);
  return { mainBranch, headOid: nextOid };
}

/** Ensures `mainProjectPath` is a Git repo with an up-to-date baseline commit on its active branch. */
export async function ensureProjectGitBaselineCommit(
  mainProjectPath: string,
  message?: string,
): Promise<{ mainBranch: string; headOid: string }> {
  assertNotShowcaseSandboxWrite(mainProjectPath);
  return await runWithinProjectLock(mainProjectPath, () =>
    ensureBaselineUnlocked(mainProjectPath, message),
  );
}

/** Materializes a commit tree into `targetDir` via pure-JS plumbing without touching main `HEAD` or `.git/index`. */
export async function materializeCommitTreeToDir(params: {
  mainProjectPath: string;
  commitOid: string;
  targetDir: string;
  excludeTopLevelDirs?: readonly string[];
}): Promise<{ fileCount: number }> {
  const root = await getGitRoot(params.mainProjectPath);
  const gitdir = path.join(root, '.git');
  const excludedTopDirs = normalizeExcludedTopDirs(params.excludeTopLevelDirs);
  const blobMap = await collectTreeBlobOids(
    gitdir,
    (await readCommitTreeRoot(gitdir, params.commitOid)).treeOid,
    '',
    excludedTopDirs,
  );

  const resolvedTarget = path.resolve(params.targetDir);
  fs.mkdirSync(resolvedTarget, { recursive: true });
  let fileCount = 0;
  for (const [relPosix, meta] of blobMap) {
    const cleanRel = normalizeRelPosixPath(relPosix);
    if (isProtectedGitRuntimePath(cleanRel)) continue;
    const destPath = assertNoSymlinkEscapeInProject(resolvedTarget, cleanRel);
    const { blob } = await git.readBlob({ fs, gitdir, oid: meta.oid });
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    await fs.promises.writeFile(destPath, blob);
    fileCount += 1;
  }
  return { fileCount };
}

/** Reads every blob in `commitOid` into a POSIX-keyed `Map<string, Uint8Array>` without touching main `HEAD` or index. */
export async function readCommitFileMap(params: {
  mainProjectPath: string;
  commitOid: string;
}): Promise<Map<string, Uint8Array>> {
  const root = await getGitRoot(params.mainProjectPath);
  const gitdir = path.join(root, '.git');
  const blobMap = await collectTreeBlobOids(
    gitdir,
    (await readCommitTreeRoot(gitdir, params.commitOid)).treeOid,
  );
  const out = new Map<string, Uint8Array>();
  for (const [relPosix, meta] of blobMap) {
    out.set(relPosix, (await git.readBlob({ fs, gitdir, oid: meta.oid })).blob);
  }
  return out;
}

/** Commits `shadowWorkspacePath` onto `refs/heads/<branchName>` under `runWithinProjectLock` (preserving `materials`). */
export async function commitShadowTreeToProjectBranch(params: {
  mainProjectPath: string;
  shadowWorkspacePath: string;
  branchName: string;
  baseCommitOid: string;
  parentCommitOid: string;
  message: string;
  preservedTopLevelDirs?: readonly string[];
}): Promise<{ commitOid: string; changedPaths: string[] }> {
  assertNotShowcaseSandboxWrite(params.mainProjectPath);
  return await runWithinProjectLock(params.mainProjectPath, async () => {
    const root = await getGitRoot(params.mainProjectPath);
    const gitdir = path.join(root, '.git');
    const branchName = normalizeLocalBranchName(params.branchName);
    const activeMainBranch = await git.currentBranch({ fs, dir: root });
    if (activeMainBranch && branchName === activeMainBranch) {
      throw new Error(
        `Refused to write shadow commit directly onto active main branch: ${branchName}`,
      );
    }

    const preservedSet = normalizeExcludedTopDirs([
      ...ALWAYS_PRESERVED_SHADOW_TOP_DIRS,
      ...(params.preservedTopLevelDirs ?? []),
    ]);
    const baseRoot = await readCommitTreeRoot(gitdir, params.baseCommitOid);
    const preservedRootEntries = new Map<string, TreeEntry>();
    for (const entry of baseRoot.entries) {
      if (hasExcludedTopDir(preservedSet, entry.path)) preservedRootEntries.set(entry.path, entry);
    }

    const parentRoot = await readCommitTreeRoot(gitdir, params.parentCommitOid);
    const parentBlobMap = await collectTreeBlobOids(gitdir, parentRoot.treeOid, '', preservedSet);
    const { blobMap: shadowBlobMap, changedPaths } = await scanWorkingTreeToBlobOids({
      rootDir: params.shadowWorkspacePath,
      gitdir,
      baselineBlobMap: parentBlobMap,
      excludeTopLevelDirs: preservedSet,
      allowBranchJournal: true,
      writeMissingBlobs: true,
    });

    const commitOid = await writeCommitAndUpdateRef({
      gitdir,
      ref: `refs/heads/${branchName}`,
      treeOid: await buildTreeFromBlobOidMap(gitdir, shadowBlobMap, preservedRootEntries),
      parents: [params.parentCommitOid],
      message: params.message,
    });
    return { commitOid, changedPaths };
  });
}

/**
 * Applies `mergedFiles` atomically to `mainProjectPath`, pre-validates every entry before mutating refs or disk,
 * snapshots any dirty main changes first, writes a true 2-parent merge commit (`[preMergeSnapshotOid, branchHeadOid]`),
 * syncs `.git/index`, and optionally deletes `refs/heads/<branchName>`.
 */
export async function createMainMergeCommitFromFiles(params: {
  mainProjectPath: string;
  branchName: string;
  branchHeadOid: string;
  mergedFiles: Map<string, Uint8Array | null>;
  commitMessage: string;
  deleteBranchAfter?: boolean;
  alreadyLocked?: boolean;
}): Promise<{
  preMergeSnapshotOid: string;
  mergeCommitOid: string;
  mainBranch: string;
  writtenPaths: string[];
  deletedPaths: string[];
}> {
  assertNotShowcaseSandboxWrite(params.mainProjectPath);

  const runUnlocked = async () => {
    const root = await getGitRoot(params.mainProjectPath);
    const gitdir = path.join(root, '.git');
    const mainBranch = await resolveAttachedBranchOrThrow(root);
    const branchName = normalizeLocalBranchName(params.branchName);
    await git.readCommit({ fs, gitdir, oid: params.branchHeadOid });

    // Pre-validate ALL mergedFiles entries BEFORE snapshotting or touching main disk/refs.
    const sortedEntries = [...params.mergedFiles.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const validatedEntries: Array<{
      relPosix: string;
      absPath: string;
      content: Uint8Array | null;
    }> = [];
    for (const [rawRelPath, content] of sortedEntries) {
      const relPosix = normalizeRelPosixPath(rawRelPath);
      if (relPosix === BRANCH_JOURNAL_FILENAME) continue;
      if (!isTrackedBranchFilePath(relPosix, { allowBranchJournal: false })) {
        throw new Error(`Refused to merge excluded or untracked path into main: ${relPosix}`);
      }
      if (foldSegment(relPosix.split('/')[0]!) === 'materials') {
        throw new Error(`Refused to mutate read-only materials path via branch merge: ${relPosix}`);
      }
      assertNotDangerousExecutableFile(relPosix);
      const absPath = assertNoSymlinkEscapeInProject(root, relPosix);
      validatedEntries.push({ relPosix, absPath, content });
    }

    let mainHeadOid: string | null = null;
    try {
      mainHeadOid = await git.resolveRef({ fs, dir: root, ref: 'HEAD' });
    } catch {
      mainHeadOid = null;
    }

    let preMergeSnapshotOid: string;
    let preMergeBlobMap: Map<string, BlobEntryMeta>;
    let preMergeChangedPaths: string[] = [];

    if (!mainHeadOid) {
      const baseline = await ensureBaselineUnlocked(root, PRE_MERGE_SNAPSHOT_MESSAGE);
      preMergeSnapshotOid = baseline.headOid;
      preMergeBlobMap = await collectTreeBlobOids(
        gitdir,
        (await readCommitTreeRoot(gitdir, preMergeSnapshotOid)).treeOid,
      );
    } else {
      const headBlobMap = await collectTreeBlobOids(
        gitdir,
        (await readCommitTreeRoot(gitdir, mainHeadOid)).treeOid,
      );
      const scanned = await scanWorkingTreeToBlobOids({
        rootDir: root,
        gitdir,
        baselineBlobMap: headBlobMap,
        allowBranchJournal: false,
        writeMissingBlobs: true,
      });
      preMergeBlobMap = scanned.blobMap;
      preMergeChangedPaths = scanned.changedPaths;
      preMergeSnapshotOid =
        preMergeChangedPaths.length > 0
          ? await writeCommitAndUpdateRef({
              gitdir,
              ref: `refs/heads/${mainBranch}`,
              treeOid: await buildTreeFromBlobOidMap(gitdir, preMergeBlobMap),
              parents: [mainHeadOid],
              message: PRE_MERGE_SNAPSHOT_MESSAGE,
            })
          : mainHeadOid;
    }

    const finalBlobMap = new Map<string, BlobEntryMeta>(preMergeBlobMap);
    finalBlobMap.delete(BRANCH_JOURNAL_FILENAME);
    const mainJournalAbs = path.join(root, BRANCH_JOURNAL_FILENAME);
    if (fs.existsSync(mainJournalAbs)) {
      registerSelfWrite(mainJournalAbs);
      fs.unlinkSync(mainJournalAbs);
    }

    const writtenPaths: string[] = [];
    const deletedPaths: string[] = [];

    for (const { relPosix, absPath, content } of validatedEntries) {
      if (content === null) {
        const existedInTree = finalBlobMap.delete(relPosix);
        let existedOnDisk = false;
        if (fs.existsSync(absPath)) {
          existedOnDisk = true;
          registerSelfWrite(absPath);
          fs.unlinkSync(absPath);
          pruneEmptyParentDirs(absPath, root);
        }
        if (existedOnDisk || existedInTree) deletedPaths.push(relPosix);
        continue;
      }

      const buf = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      const newOid = computeGitBlobOid(bytes);
      const prevMeta = preMergeBlobMap.get(relPosix);
      let needsDiskWrite = true;
      if (prevMeta?.oid === newOid && fs.existsSync(absPath)) {
        try {
          if (fs.readFileSync(absPath).equals(buf)) needsDiskWrite = false;
        } catch {
          needsDiskWrite = true;
        }
      }
      if (needsDiskWrite) {
        fs.mkdirSync(path.dirname(absPath), { recursive: true });
        registerSelfWrite(absPath);
        atomicWriteFileSync(absPath, buf);
        writtenPaths.push(relPosix);
      }
      if (!prevMeta || prevMeta.oid !== newOid) await git.writeBlob({ fs, gitdir, blob: bytes });
      finalBlobMap.set(relPosix, {
        oid: newOid,
        mode: prevMeta?.mode === '100755' ? '100755' : '100644',
      });
    }

    const mergeCommitOid = await writeCommitAndUpdateRef({
      gitdir,
      ref: `refs/heads/${mainBranch}`,
      treeOid: await buildTreeFromBlobOidMap(gitdir, finalBlobMap),
      parents: [preMergeSnapshotOid, params.branchHeadOid],
      message: params.commitMessage,
    });
    await syncMainIndexToBlobMap(root, finalBlobMap, [
      ...preMergeChangedPaths,
      ...writtenPaths,
      ...deletedPaths,
    ]);

    if (params.deleteBranchAfter !== false && branchName !== mainBranch) {
      await discardProjectBranchRef({ mainProjectPath: root, branchName });
    }
    return { preMergeSnapshotOid, mergeCommitOid, mainBranch, writtenPaths, deletedPaths };
  };

  if (params.alreadyLocked || isProjectLockHeld(params.mainProjectPath)) return await runUnlocked();
  return await withProjectLock(params.mainProjectPath, runUnlocked);
}

/** Deletes a temporary local branch ref (`refs/heads/<branchName>`) without touching main `HEAD`, index, or files. */
export async function discardProjectBranchRef(params: {
  mainProjectPath: string;
  branchName: string;
}): Promise<{ deleted: boolean }> {
  assertNotShowcaseSandboxWrite(params.mainProjectPath);
  const root = await getGitRoot(params.mainProjectPath);
  const gitdir = path.join(root, '.git');
  const branchName = normalizeLocalBranchName(params.branchName);
  const activeMainBranch = await git.currentBranch({ fs, dir: root });
  if (
    branchName === 'main' ||
    branchName === 'master' ||
    (activeMainBranch && branchName === activeMainBranch)
  ) {
    throw new Error(`Refused to discard protected or active branch: ${branchName}`);
  }
  const fullRef = `refs/heads/${branchName}`;
  try {
    await git.resolveRef({ fs, gitdir, ref: fullRef });
  } catch {
    return { deleted: false };
  }
  await git.deleteRef({ fs, gitdir, ref: fullRef });
  return { deleted: true };
}
