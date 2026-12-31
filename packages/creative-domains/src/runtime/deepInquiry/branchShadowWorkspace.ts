import { resolveHostPathsPort } from '@closure/shell-core/core/hostPathsPort';
import { cancelAndDrainL5DerivedIndexProject } from '@closure/shell-core/core/l5CreativePorts';
import git from 'isomorphic-git';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BRANCH_JOURNAL_FILENAME,
  DEEP_INQUIRY_BRANCH_PREFIX,
  MAX_ACTIVE_BRANCH_WORKSPACES_PER_PROJECT,
  WORKSPACE_DIRECTORY_NAME,
  branchJournalFileSchema,
  branchJournalOpSchema,
  foldPathForDenyOrKey,
  type BranchJournalFile,
  type BranchJournalOp,
  type EffectiveRatingTrack,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { openManagedSqliteDatabase, registerManagedDbCloser } from '@closure/storage-engine/db';
import {
  PROJECT_SQLITE_FILENAME,
  closeProjectSqliteDatabase,
  isProjectSqliteDatabaseOpen,
  openProjectSqliteDatabase,
  resolveAuthoritativeProjectId,
} from '@closure/storage-engine/db/projectDatabase';
import { getGitRoot } from '@closure/storage-engine/fs/gitOperations';
import {
  allowWritableProjectRoot,
  assertStrictlyInside,
  getProjectsRoot,
  isProtectedRootPath,
  isSafePath,
  revokeReadableStaticRoot,
  revokeRevealableRoot,
  revokeWritableProjectRoot,
} from '@closure/shell-core/core/pathGuard';
import { assertNotShowcaseSandboxWrite } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getLogger } from '@closure/shell-core/logger';
import { HINDSIGHT_PROJECT_DB_FILENAME } from '@closure/storage-engine/runtime/hindsight/schema';
import {
  closeProjectHindsightDb,
  isProjectHindsightDbOpen,
  openProjectHindsightDb,
} from '@closure/storage-engine/runtime/hindsight/store';
import {
  ensureProjectGitBaselineCommit,
  materializeCommitTreeToDir,
  normalizeLocalBranchName,
} from './branchGitPlumbing';

const INQUIRY_WORKSPACES_DIRNAME = 'inquiry-workspaces';
const WINDOWS_RM_RETRY_DELAYS_MS = [20, 50, 120, 250] as const;
const WINDOWS_TRANSIENT_RM_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

export interface ShadowWorkspaceRegistration {
  shadowWorkspacePath: string;
  mainProjectPath: string;
  parentProjectId: string;
  runId: string;
  branchName: string;
  effectiveRatingTrack: EffectiveRatingTrack;
  baseCommitOid: string;
  headCommitOid: string;
  materialsSourcePath: string | null;
  createdAt: string;
}

interface PendingShadowReservation {
  readonly mainKey: string;
  readonly runId: string;
  readonly shadowKey: string;
  readonly branchName: string;
}

const activeShadowRegistry = new Map<string, ShadowWorkspaceRegistration>();
const pendingShadowReservations = new Map<string, PendingShadowReservation>();
const journalWriteChains = new Map<string, Promise<unknown>>();
let shadowShutdownCloserRegistered = false;

function canonicalPathKey(targetPath: string): string {
  let current = path.resolve(targetPath);
  const tail: string[] = [];
  for (;;) {
    try {
      const real =
        typeof fs.realpathSync.native === 'function'
          ? fs.realpathSync.native(current)
          : fs.realpathSync(current);
      return foldPathForDenyOrKey(tail.length > 0 ? path.join(real, ...tail.reverse()) : real);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return foldPathForDenyOrKey(path.resolve(targetPath));
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function sanitizePathSegment(raw: string, fallbackPrefix: string): string {
  const trimmed = String(raw ?? '').trim();
  const cleaned = trimmed.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[._]+|[._]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    const digest = createHash('sha256')
      .update(trimmed || fallbackPrefix)
      .digest('hex')
      .slice(0, 12);
    return `${fallbackPrefix}_${digest}`;
  }
  if (cleaned === trimmed && cleaned.length <= 72) return cleaned;
  const suffix = createHash('sha256').update(trimmed).digest('hex').slice(0, 8);
  return `${cleaned.slice(0, 63)}_${suffix}`;
}

function resolveUserDataRoot(explicitUserDataDir?: string): string {
  if (typeof explicitUserDataDir === 'string' && explicitUserDataDir.trim().length > 0)
    return path.resolve(explicitUserDataDir.trim());
  try {
    const hostUserData = resolveHostPathsPort().getUserDataDir();
    if (typeof hostUserData === 'string' && hostUserData.trim().length > 0)
      return path.resolve(hostUserData.trim());
  } catch {}
  return resolveClosureDataDir();
}

function resolveShadowProjectRootDir(
  mainProjectPath: string,
  parentProjectId?: string,
  userDataDir?: string,
) {
  const resolvedId = parentProjectId?.trim() || resolveAuthoritativeProjectId(mainProjectPath);
  const sanitizedProjectId = sanitizePathSegment(resolvedId, 'project');
  const projectWorkspacesDir = path.join(
    resolveUserDataRoot(userDataDir),
    INQUIRY_WORKSPACES_DIRNAME,
    sanitizedProjectId,
  );
  return { parentProjectId: resolvedId, projectWorkspacesDir };
}

function ensureShadowShutdownCloserRegistered(): void {
  if (shadowShutdownCloserRegistered) return;
  shadowShutdownCloserRegistered = true;
  registerManagedDbCloser(() => {
    for (const reg of activeShadowRegistry.values()) {
      try {
        closeProjectSqliteDatabase(reg.shadowWorkspacePath);
      } catch {}
      try {
        closeProjectHindsightDb(reg.shadowWorkspacePath);
      } catch {}
    }
  });
}

const sleepMs = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
function hasValidShadowAncestryStructure(dirPath: string): boolean {
  const segments = dirPath.replaceAll('\\', '/').split('/').filter(Boolean);
  const idx = segments.lastIndexOf(INQUIRY_WORKSPACES_DIRNAME);
  if (idx < 0) return false;
  const tail = segments.slice(idx + 1);
  return tail.length === 2 && tail.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

function assertSafeShadowCleanupTarget(
  targetDir: string,
  mainProjectPath: string,
  options?: { isRegisteredShadow?: boolean; expectedParentDir?: string },
): void {
  if (
    typeof targetDir !== 'string' ||
    !targetDir.trim() ||
    targetDir.includes('\0') ||
    !path.isAbsolute(targetDir)
  )
    throw new Error(`Refused to clean up invalid shadow workspace path: ${String(targetDir)}`);
  const resolvedTarget = path.resolve(targetDir);
  const resolvedMain = path.resolve(mainProjectPath);
  assertNotShowcaseSandboxWrite({
    projectId: resolveAuthoritativeProjectId(resolvedMain),
    projectPath: resolvedMain,
    targetPath: resolvedTarget,
  });
  const targetKey = canonicalPathKey(resolvedTarget);
  const fsRootKey = foldPathForDenyOrKey(path.parse(resolvedTarget).root);
  const projectsRootKey = canonicalPathKey(getProjectsRoot());
  if (
    targetKey === fsRootKey ||
    targetKey === projectsRootKey ||
    isSafePath(resolvedTarget, getProjectsRoot())
  )
    throw new Error(`Refused to clean up protected filesystem or projects root: ${resolvedTarget}`);
  if (!options?.isRegisteredShadow && isProtectedRootPath(resolvedTarget))
    throw new Error(`Refused to clean up protected root path: ${resolvedTarget}`);
  const mainKey = canonicalPathKey(resolvedMain);
  const mainPrefix = mainKey.endsWith('/') ? mainKey : `${mainKey}/`;
  const targetPrefix = targetKey.endsWith('/') ? targetKey : `${targetKey}/`;
  if (targetKey === mainKey || targetKey.startsWith(mainPrefix) || mainKey.startsWith(targetPrefix))
    throw new Error(
      `Refused to clean up path overlapping main project directory: ${resolvedTarget}`,
    );
  if (
    !hasValidShadowAncestryStructure(resolvedTarget) ||
    !hasValidShadowAncestryStructure(targetKey)
  )
    throw new Error(
      `Refused to clean up path outside inquiry-workspaces/<projectId>/<runId>: ${resolvedTarget}`,
    );
  if (options?.expectedParentDir) assertStrictlyInside(options.expectedParentDir, resolvedTarget);
}

async function copySqliteFileSafely(params: {
  sourceDbPath: string;
  destDbPath: string;
  getAlreadyOpenDb: () => { backup: (dest: string) => Promise<unknown> } | null;
}): Promise<void> {
  if (!fs.existsSync(params.sourceDbPath)) return;
  fs.mkdirSync(path.dirname(params.destDbPath), { recursive: true });

  const openDb = params.getAlreadyOpenDb();
  if (openDb) {
    try {
      await openDb.backup(params.destDbPath);
      return;
    } catch (err) {
      try {
        getLogger().warn(
          { sourceDbPath: params.sourceDbPath, err },
          'shadow sqlite live backup failed; falling back',
        );
      } catch {}
    }
  }

  const walPath = `${params.sourceDbPath}-wal`;
  let hasNonEmptyWal = false;
  try {
    hasNonEmptyWal = fs.existsSync(walPath) && fs.statSync(walPath).size > 0;
  } catch {
    hasNonEmptyWal = false;
  }
  if (!hasNonEmptyWal) {
    fs.copyFileSync(params.sourceDbPath, params.destDbPath);
    return;
  }

  const destWalPath = `${params.destDbPath}-wal`;
  const destShmPath = `${params.destDbPath}-shm`;
  fs.copyFileSync(params.sourceDbPath, params.destDbPath);
  fs.copyFileSync(walPath, destWalPath);

  let shadowConn: ReturnType<typeof openManagedSqliteDatabase> | null = null;
  try {
    shadowConn = openManagedSqliteDatabase(params.destDbPath, {
      journalMode: 'WAL',
      enforceForeignKeys: false,
      trackForShutdown: false,
    });
    shadowConn.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
  } finally {
    try {
      if (shadowConn?.open) shadowConn.close();
    } catch {}
    for (const sidecar of [destWalPath, destShmPath]) {
      try {
        if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
      } catch {}
    }
  }
}

async function copyMainShadowSqliteDbs(
  mainProjectPath: string,
  shadowWorkspacePath: string,
): Promise<void> {
  const mainClosureDir = path.join(mainProjectPath, WORKSPACE_DIRECTORY_NAME);
  if (!fs.existsSync(mainClosureDir)) return;
  const shadowClosureDir = path.join(shadowWorkspacePath, WORKSPACE_DIRECTORY_NAME);

  const mainProjectSqlite = path.join(mainClosureDir, PROJECT_SQLITE_FILENAME);
  if (fs.existsSync(mainProjectSqlite))
    await copySqliteFileSafely({
      sourceDbPath: mainProjectSqlite,
      destDbPath: path.join(shadowClosureDir, PROJECT_SQLITE_FILENAME),
      getAlreadyOpenDb: () =>
        isProjectSqliteDatabaseOpen(mainProjectPath)
          ? openProjectSqliteDatabase(mainProjectPath)
          : null,
    });
  const mainHindsightSqlite = path.join(mainClosureDir, HINDSIGHT_PROJECT_DB_FILENAME);
  if (fs.existsSync(mainHindsightSqlite)) {
    await copySqliteFileSafely({
      sourceDbPath: mainHindsightSqlite,
      destDbPath: path.join(shadowClosureDir, HINDSIGHT_PROJECT_DB_FILENAME),
      getAlreadyOpenDb: () =>
        isProjectHindsightDbOpen(mainProjectPath) ? openProjectHindsightDb(mainProjectPath) : null,
    });
  }
}

function lstatOrNull(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
    throw err;
  }
}

/** Strictly detaches a symlink/junction with Windows retries and verifies ENOENT. */
async function detachSymlinkOrJunctionStrict(targetPath: string): Promise<void> {
  const initial = lstatOrNull(targetPath);
  if (!initial || !initial.isSymbolicLink()) return;

  let lastErr: unknown;
  for (let attempt = 0; attempt <= WINDOWS_RM_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      fs.unlinkSync(targetPath);
    } catch (unlinkErr) {
      lastErr = unlinkErr;
      try {
        fs.rmdirSync(targetPath);
      } catch (rmdirErr) {
        lastErr = rmdirErr;
      }
    }
    if (lstatOrNull(targetPath) === null) return;
    if (attempt < WINDOWS_RM_RETRY_DELAYS_MS.length)
      await sleepMs(WINDOWS_RM_RETRY_DELAYS_MS[attempt]!);
  }
  if (lstatOrNull(targetPath) !== null)
    throw new Error(
      `Refused to remove shadow workspace because materials link could not be detached (${targetPath}): ${lastErr instanceof Error ? lastErr.message : String(lastErr ?? 'unknown')}`,
    );
}

async function linkMaterialsReadOnly(
  mainProjectPath: string,
  shadowWorkspacePath: string,
): Promise<string | null> {
  const mainMaterialsPath = path.join(mainProjectPath, 'materials');
  try {
    if (!fs.existsSync(mainMaterialsPath) || !fs.statSync(mainMaterialsPath).isDirectory())
      return null;
  } catch {
    return null;
  }

  const shadowMaterialsPath = path.join(shadowWorkspacePath, 'materials');
  try {
    if (lstatOrNull(shadowMaterialsPath)?.isSymbolicLink())
      await detachSymlinkOrJunctionStrict(shadowMaterialsPath);
    fs.symlinkSync(
      mainMaterialsPath,
      shadowMaterialsPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  } catch (err) {
    try {
      getLogger().warn(
        { mainMaterialsPath, shadowMaterialsPath, err },
        'Failed to link materials into shadow workspace; recording fallback',
      );
    } catch {}
  }
  return mainMaterialsPath;
}

async function removeDirectorySafelyWithRetries(dirPath: string): Promise<void> {
  if (!fs.existsSync(dirPath)) return;
  await detachSymlinkOrJunctionStrict(path.join(dirPath, 'materials'));
  let lastErr: unknown;
  for (let attempt = 0; attempt <= WINDOWS_RM_RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? '';
      if (!WINDOWS_TRANSIENT_RM_CODES.has(code) || attempt === WINDOWS_RM_RETRY_DELAYS_MS.length)
        break;
      await sleepMs(WINDOWS_RM_RETRY_DELAYS_MS[attempt]!);
    }
  }
  if (fs.existsSync(dirPath))
    throw lastErr instanceof Error
      ? lastErr
      : new Error(`Failed to remove shadow directory: ${dirPath}`);
}

async function closeShadowWorkspaceHandles(shadowWorkspacePath: string): Promise<void> {
  try {
    await cancelAndDrainL5DerivedIndexProject(shadowWorkspacePath);
  } catch {}
  try {
    closeProjectSqliteDatabase(shadowWorkspacePath);
  } catch {}
  try {
    closeProjectHindsightDb(shadowWorkspacePath);
  } catch {}
}

function revokeShadowPathPermissions(shadowWorkspacePath: string): void {
  revokeWritableProjectRoot(shadowWorkspacePath);
  revokeReadableStaticRoot(shadowWorkspacePath);
  revokeRevealableRoot(shadowWorkspacePath);
}

export function resolveShadowWorkspaceContext(dirPath: string): ShadowWorkspaceRegistration | null {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return null;
  const key = canonicalPathKey(dirPath);
  const exact = activeShadowRegistry.get(key);
  if (exact) return exact;
  for (const [entryKey, registration] of activeShadowRegistry.entries()) {
    const prefix = entryKey.endsWith('/') ? entryKey : `${entryKey}/`;
    if (key.startsWith(prefix)) return registration;
  }
  return null;
}

export function listActiveShadowWorkspacesForProject(
  mainProjectPath: string,
): ShadowWorkspaceRegistration[] {
  if (typeof mainProjectPath !== 'string' || !mainProjectPath.trim()) return [];
  const mainKey = canonicalPathKey(mainProjectPath);
  const out: ShadowWorkspaceRegistration[] = [];
  for (const reg of activeShadowRegistry.values()) {
    if (canonicalPathKey(reg.mainProjectPath) === mainKey) out.push(reg);
  }
  return out;
}

export function getProjectShadowSlotUsage(mainProjectPath: string): {
  activeCount: number;
  maxConcurrent: number;
  activeRunIds: string[];
} {
  if (typeof mainProjectPath !== 'string' || !mainProjectPath.trim()) {
    return {
      activeCount: 0,
      maxConcurrent: MAX_ACTIVE_BRANCH_WORKSPACES_PER_PROJECT,
      activeRunIds: [],
    };
  }
  const mainKey = canonicalPathKey(mainProjectPath);
  const runIds = new Set<string>(
    listActiveShadowWorkspacesForProject(mainProjectPath).map((r) => r.runId),
  );
  for (const p of pendingShadowReservations.values())
    if (p.mainKey === mainKey) runIds.add(p.runId);
  return {
    activeCount: runIds.size,
    maxConcurrent: MAX_ACTIVE_BRANCH_WORKSPACES_PER_PROJECT,
    activeRunIds: [...runIds],
  };
}

export function rehydrateShadowWorkspaceRegistration(
  reg: ShadowWorkspaceRegistration,
  options?: { userDataDir?: string },
): ShadowWorkspaceRegistration | null {
  if (!reg.shadowWorkspacePath?.trim() || !reg.mainProjectPath?.trim() || !reg.runId?.trim())
    return null;
  if (!fs.existsSync(reg.shadowWorkspacePath)) return null;
  const resolvedShadow = path.resolve(reg.shadowWorkspacePath);
  const resolvedMain = path.resolve(reg.mainProjectPath);
  try {
    const { parentProjectId, projectWorkspacesDir } = resolveShadowProjectRootDir(
      resolvedMain,
      reg.parentProjectId,
      options?.userDataDir,
    );
    assertNotShowcaseSandboxWrite({
      projectId: parentProjectId,
      projectPath: resolvedMain,
      targetPath: resolvedShadow,
    });
    assertSafeShadowCleanupTarget(resolvedShadow, resolvedMain, {
      expectedParentDir: projectWorkspacesDir,
    });
    const parentDir = path.dirname(resolvedShadow);
    const shadowStat = fs.lstatSync(resolvedShadow);
    if (
      shadowStat.isSymbolicLink() ||
      !shadowStat.isDirectory() ||
      fs.lstatSync(parentDir).isSymbolicLink() ||
      fs.lstatSync(path.dirname(parentDir)).isSymbolicLink()
    )
      return null;
    const expectedParentKey = canonicalPathKey(projectWorkspacesDir);
    const shadowKey = canonicalPathKey(resolvedShadow);
    const expectedPrefix = expectedParentKey.endsWith('/')
      ? expectedParentKey
      : `${expectedParentKey}/`;
    if (!shadowKey.startsWith(expectedPrefix) || canonicalPathKey(parentDir) !== expectedParentKey)
      return null;
    const existing = activeShadowRegistry.get(shadowKey);
    if (existing) return existing;
    const hydrated: ShadowWorkspaceRegistration = {
      ...reg,
      shadowWorkspacePath: resolvedShadow,
      mainProjectPath: resolvedMain,
      parentProjectId,
    };
    allowWritableProjectRoot(resolvedShadow);
    activeShadowRegistry.set(shadowKey, hydrated);
    ensureShadowShutdownCloserRegistered();
    return hydrated;
  } catch {
    return null;
  }
}

export function updateShadowWorkspaceHeadCommit(
  shadowWorkspacePath: string,
  headCommitOid: string,
): ShadowWorkspaceRegistration | null {
  const existing = resolveShadowWorkspaceContext(shadowWorkspacePath);
  if (!existing) return null;
  const updated: ShadowWorkspaceRegistration = { ...existing, headCommitOid };
  activeShadowRegistry.set(canonicalPathKey(existing.shadowWorkspacePath), updated);
  return updated;
}

export async function createShadowBranchWorkspace(params: {
  mainProjectPath: string;
  parentProjectId?: string;
  runId: string;
  effectiveRatingTrack: EffectiveRatingTrack;
  userDataDir?: string;
}): Promise<ShadowWorkspaceRegistration> {
  const rawRunId = typeof params.runId === 'string' ? params.runId.trim() : '';
  if (!rawRunId) throw new Error('createShadowBranchWorkspace: runId must be a non-empty string');

  assertNotShowcaseSandboxWrite({
    projectId: params.parentProjectId,
    projectPath: params.mainProjectPath,
  });
  const resolvedMainPath = path.resolve(params.mainProjectPath);
  const { parentProjectId, projectWorkspacesDir } = resolveShadowProjectRootDir(
    resolvedMainPath,
    params.parentProjectId,
    params.userDataDir,
  );
  assertNotShowcaseSandboxWrite({ projectId: parentProjectId, projectPath: resolvedMainPath });

  const sanitizedRunId = sanitizePathSegment(rawRunId, 'run');
  const branchName = normalizeLocalBranchName(`${DEEP_INQUIRY_BRANCH_PREFIX}${sanitizedRunId}`);
  const shadowWorkspacePath = path.join(projectWorkspacesDir, sanitizedRunId);
  const mainKey = canonicalPathKey(resolvedMainPath);
  const shadowKey = canonicalPathKey(shadowWorkspacePath);

  // Synchronous slot & uniqueness reservation BEFORE any await (eliminates TOCTOU race).
  const activeForProject = listActiveShadowWorkspacesForProject(resolvedMainPath);
  const pendingForProject = [...pendingShadowReservations.values()].filter(
    (p) => p.mainKey === mainKey,
  );
  if (
    activeForProject.some((r) => r.runId === rawRunId) ||
    pendingForProject.some((p) => p.runId === rawRunId)
  )
    throw new Error(`Shadow branch workspace already active for runId: ${rawRunId}`);
  if (
    activeShadowRegistry.has(shadowKey) ||
    pendingShadowReservations.has(shadowKey) ||
    activeForProject.some((r) => r.branchName === branchName) ||
    pendingForProject.some((p) => p.branchName === branchName)
  )
    throw new Error(`Shadow branch workspace path or branch collision for runId: ${rawRunId}`);
  if (
    activeForProject.length + pendingForProject.length >=
    MAX_ACTIVE_BRANCH_WORKSPACES_PER_PROJECT
  )
    throw new Error(
      `Maximum active shadow branch workspaces per project reached (${MAX_ACTIVE_BRANCH_WORKSPACES_PER_PROJECT})`,
    );

  pendingShadowReservations.set(shadowKey, { mainKey, runId: rawRunId, shadowKey, branchName });

  let branchRefCreated = false;
  let dirCreated = false;
  let rootAllowed = false;
  let gitdir = '';
  const branchFullRef = `refs/heads/${branchName}`;

  try {
    const baseline = await ensureProjectGitBaselineCommit(resolvedMainPath);
    const mainGitRoot = await getGitRoot(resolvedMainPath);
    gitdir = path.join(mainGitRoot, '.git');

    await git.writeRef({ fs, gitdir, ref: branchFullRef, value: baseline.headOid, force: true });
    branchRefCreated = true;

    if (fs.existsSync(shadowWorkspacePath))
      await removeDirectorySafelyWithRetries(shadowWorkspacePath);
    fs.mkdirSync(shadowWorkspacePath, { recursive: true });
    dirCreated = true;

    await materializeCommitTreeToDir({
      mainProjectPath: mainGitRoot,
      commitOid: baseline.headOid,
      targetDir: shadowWorkspacePath,
      excludeTopLevelDirs: ['materials'],
    });
    const materialsSourcePath = await linkMaterialsReadOnly(mainGitRoot, shadowWorkspacePath);
    await copyMainShadowSqliteDbs(mainGitRoot, shadowWorkspacePath);

    allowWritableProjectRoot(shadowWorkspacePath);
    rootAllowed = true;

    const registration: ShadowWorkspaceRegistration = {
      shadowWorkspacePath,
      mainProjectPath: mainGitRoot,
      parentProjectId,
      runId: rawRunId,
      branchName,
      effectiveRatingTrack: params.effectiveRatingTrack,
      baseCommitOid: baseline.headOid,
      headCommitOid: baseline.headOid,
      materialsSourcePath,
      createdAt: new Date().toISOString(),
    };
    activeShadowRegistry.set(canonicalPathKey(shadowWorkspacePath), registration);
    ensureShadowShutdownCloserRegistered();
    return registration;
  } catch (err) {
    if (rootAllowed) revokeShadowPathPermissions(shadowWorkspacePath);
    if (dirCreated) {
      try {
        await closeShadowWorkspaceHandles(shadowWorkspacePath);
        await removeDirectorySafelyWithRetries(shadowWorkspacePath);
      } catch {}
    }
    if (branchRefCreated && gitdir) {
      try {
        await git.deleteRef({ fs, gitdir, ref: branchFullRef });
      } catch {}
    }
    throw err;
  } finally {
    pendingShadowReservations.delete(shadowKey);
  }
}

/** Tears down a shadow branch workspace after Fail-Closed containment checks. */
export async function cleanupShadowBranchWorkspace(params: {
  mainProjectPath: string;
  runId: string;
  shadowWorkspacePath?: string;
}): Promise<void> {
  const mainKey = canonicalPathKey(params.mainProjectPath);
  let matchedKey: string | null = null;
  let matchedReg: ShadowWorkspaceRegistration | null = null;

  if (params.shadowWorkspacePath) {
    const k = canonicalPathKey(params.shadowWorkspacePath);
    const byPath = activeShadowRegistry.get(k);
    if (byPath) {
      matchedKey = k;
      matchedReg = byPath;
    }
  }
  if (!matchedReg) {
    for (const [k, reg] of activeShadowRegistry.entries()) {
      if (canonicalPathKey(reg.mainProjectPath) === mainKey && reg.runId === params.runId) {
        matchedKey = k;
        matchedReg = reg;
        break;
      }
    }
  }

  const targetDir =
    matchedReg?.shadowWorkspacePath ??
    (params.shadowWorkspacePath ? path.resolve(params.shadowWorkspacePath) : null);
  if (!targetDir) {
    if (matchedKey) activeShadowRegistry.delete(matchedKey);
    return;
  }

  const expectedParentDir = matchedReg ? path.dirname(matchedReg.shadowWorkspacePath) : undefined;
  assertSafeShadowCleanupTarget(targetDir, params.mainProjectPath, {
    isRegisteredShadow: Boolean(matchedReg),
    expectedParentDir,
  });

  if (matchedKey) activeShadowRegistry.delete(matchedKey);
  journalWriteChains.delete(canonicalPathKey(targetDir));
  await closeShadowWorkspaceHandles(targetDir);
  revokeShadowPathPermissions(targetDir);
  await removeDirectorySafelyWithRetries(targetDir);
}

/** Scans `<userData>/inquiry-workspaces/<sanitizedProjectId>/` for directories not tracked in active registry. */
export async function scanOrphanShadowWorkspaces(params: {
  mainProjectPath: string;
  parentProjectId?: string;
  userDataDir?: string;
}): Promise<string[]> {
  const { projectWorkspacesDir } = resolveShadowProjectRootDir(
    path.resolve(params.mainProjectPath),
    params.parentProjectId,
    params.userDataDir,
  );
  if (!fs.existsSync(projectWorkspacesDir)) return [];

  const entries = await fs.promises.readdir(projectWorkspacesDir, { withFileTypes: true });
  const orphans: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const candidate = path.join(projectWorkspacesDir, entry.name);
    const key = canonicalPathKey(candidate);
    if (!activeShadowRegistry.has(key) && !pendingShadowReservations.has(key))
      orphans.push(candidate);
  }
  return orphans.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Reads and validates `<shadowWorkspacePath>/.closure-branch-journal.json`, or `null` if absent. */
export async function readBranchJournal(
  shadowWorkspacePath: string,
): Promise<BranchJournalFile | null> {
  const journalPath = path.join(path.resolve(shadowWorkspacePath), BRANCH_JOURNAL_FILENAME);
  let raw: string;
  try {
    raw = await fs.promises.readFile(journalPath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
    throw err;
  }
  return branchJournalFileSchema.parse(JSON.parse(raw));
}

/** Appends a validated `BranchJournalOp` atomically (Fail-Closed on `00000`, deduped by `opId`, serialized per shadow dir). */
export async function appendBranchJournalOp(
  shadowWorkspacePath: string,
  op: BranchJournalOp,
): Promise<BranchJournalFile> {
  const validatedOp = branchJournalOpSchema.parse(op);
  const resolvedShadow = path.resolve(shadowWorkspacePath);
  const ctx = resolveShadowWorkspaceContext(resolvedShadow);

  assertNotShowcaseSandboxWrite({
    projectId: ctx?.parentProjectId ?? resolveAuthoritativeProjectId(resolvedShadow),
    projectPath: ctx?.mainProjectPath ?? resolvedShadow,
    targetPath: resolvedShadow,
  });

  const chainKey = canonicalPathKey(resolvedShadow);
  const prev = journalWriteChains.get(chainKey) ?? Promise.resolve();
  const nextPromise = prev.then(async (): Promise<BranchJournalFile> => {
    const existing = await readBranchJournal(resolvedShadow);
    let journal: BranchJournalFile;
    if (existing) {
      journal = existing.ops.some((entry) => entry.opId === validatedOp.opId)
        ? existing
        : { ...existing, ops: [...existing.ops, validatedOp] };
    } else {
      const latestCtx = resolveShadowWorkspaceContext(resolvedShadow);
      const fallbackRunId = path.basename(resolvedShadow) || 'shadow-run';
      journal = {
        version: 1,
        runId: latestCtx?.runId ?? fallbackRunId,
        branchName:
          latestCtx?.branchName ??
          `${DEEP_INQUIRY_BRANCH_PREFIX}${sanitizePathSegment(fallbackRunId, 'run')}`,
        baseCommitOid: latestCtx?.baseCommitOid ?? 'unknown',
        ops: [validatedOp],
      };
    }

    const journalPath = path.join(resolvedShadow, BRANCH_JOURNAL_FILENAME);
    fs.mkdirSync(resolvedShadow, { recursive: true });
    atomicWriteFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`, 'utf-8');
    return journal;
  });

  const clearChain = () => {
    if (journalWriteChains.get(chainKey) === tail) journalWriteChains.delete(chainKey);
  };
  const tail = nextPromise.then(clearChain, clearChain);
  journalWriteChains.set(chainKey, tail);
  return await nextPromise;
}
