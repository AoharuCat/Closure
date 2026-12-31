import { lstatSync, mkdirSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WORKSPACE_DIRECTORY_NAME, foldPathForDenyOrKey } from '@closure/shared-contracts';
import { resolveClosureUserDirs } from '@closure/shell-core/bootstrap/closureUserDirs';
import { normalizeScopePathForCompare } from '@closure/shell-core/platform/macosPath';
import {
  consumeTransientFileGrantForPath,
  getProjectsRoot,
  hasValidTransientFileGrantForPath,
  isExactByteSafePath,
  isStrictlyInside,
  isSystemSensitiveDirectoryPath,
  issueTransientFileGrant,
  realResolve,
} from '@closure/shell-core/core/pathGuard';
import { isInsideOrAtExistingProject } from '@closure/storage-engine/ipc/projectPathOwnership';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';

export const CREATE_PROJECT_PARENT_PURPOSE = 'create-project-parent';
export const CREATE_PROJECT_PARENT_TTL_MS = 5 * 60_000;
/** One successful creation consumes the grant; failed attempts do not. */
export const CREATE_PROJECT_PARENT_MAX_USES = 1;

export type ProjectParentCheckResult = { ok: true; dir: string } | { ok: false; reason: string };

function isAbsoluteLikePath(target: string): boolean {
  return (
    path.isAbsolute(target) ||
    /^[a-zA-Z]:[\\/]/.test(target) ||
    target.startsWith('\\\\') ||
    target.startsWith('//')
  );
}

function stripExtendedWindowsPrefix(value: string): string {
  if (/^\\\\\?\\UNC\\/i.test(value)) return `\\\\${value.slice(8)}`;
  if (/^\\\\[?.]\\/.test(value)) return value.slice(4);
  return value;
}

export function stripTrailingSeparator(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  const root = path.parse(resolved).root;
  if (resolved.length <= root.length) return resolved;
  return resolved.replace(/[\\/]+$/u, '');
}

function isFilesystemOrVolumeRootPath(target: string): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  if (/^\\\\[?.]\\(?:(?:[a-zA-Z]:|Volume\{[^}]+\}|[^\\/]+)[\\/]*)?$/i.test(trimmed)) return true;
  if (/^\\\\[?.]\\UNC\\[^\\/]+\\[^\\/]+[\\/]*$/i.test(trimmed)) return true;
  if (/^[a-zA-Z]:[\\/]*$/.test(trimmed)) return true;
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]*$/.test(trimmed)) return true;
  if (/^\/\/[^/]+\/[^/]+\/*$/.test(trimmed)) return true;
  if (/^\/+$/.test(trimmed)) return true;
  if (/^\/Volumes(?:\/[^/]+)?\/*$/i.test(trimmed.replace(/\\/g, '/'))) return true;
  try {
    const resolved = path.resolve(trimmed);
    const root = path.parse(resolved).root;
    const strip = (value: string) => value.replace(/[\\/]+$/u, '').toLowerCase();
    if (strip(resolved) === strip(root)) return true;
    if (process.platform !== 'win32') {
      const real = realpathSync.native(resolved);
      const parent = path.dirname(real);
      if (parent !== real) {
        const selfStat = statSync(real);
        const parentStat = statSync(parent);
        if (selfStat.dev !== parentStat.dev) return true;
      }
    }
  } catch {
    /* ignore */
  }
  return false;
}

function closureOwnedDirs(): string[] {
  const dirs: string[] = [];
  try {
    const resolved = resolveClosureUserDirs();
    dirs.push(
      resolved.configDir,
      resolved.dataDir,
      resolved.stateDir,
      resolved.cacheDir,
      resolved.logsDir,
    );
  } catch {
    /* ignore */
  }
  try {
    const home = os.homedir();
    if (home) {
      dirs.push(path.join(home, WORKSPACE_DIRECTORY_NAME));
      dirs.push(path.join(home, '.orison'));
    }
  } catch {
    /* ignore */
  }
  return dirs.filter((dir): dir is string => typeof dir === 'string' && dir.trim().length > 0);
}

function denyNorm(value: string): string {
  return foldPathForDenyOrKey(path.resolve(stripExtendedWindowsPrefix(value))).replace(
    /[\\/]+$/u,
    '',
  );
}

function denyNormVariants(value: string): string[] {
  const variants = new Set<string>();
  const stripped = stripExtendedWindowsPrefix(value);
  variants.add(denyNorm(stripped));
  try {
    variants.add(denyNorm(realpathSync.native(stripped)));
  } catch {
    try {
      variants.add(denyNorm(realResolve(stripped)));
    } catch {
      /* ignore */
    }
  }
  return [...variants];
}

function isSameOrInsideDeniedDir(candidate: string, deniedDir: string): boolean {
  const targets = denyNormVariants(candidate);
  const bases = denyNormVariants(deniedDir);
  for (const target of targets) {
    for (const base of bases) {
      if (target === base || target.startsWith(`${base}/`)) return true;
    }
  }
  return false;
}

/** Reject only actual Closure 00000 showcase locations, never unrelated user folders named 00000. */
function isShowcase00000Path(target: string): boolean {
  if (isShowcaseSandboxTarget(target)) return true;
  const projectsRootShowcase = path.join(getProjectsRoot(), '00000');
  return isSameOrInsideDeniedDir(target, projectsRootShowcase);
}

function baseLocationRejection(target: string): string | null {
  if (isFilesystemOrVolumeRootPath(target)) {
    return `Chosen location cannot be a drive, volume, or UNC share root: ${target}`;
  }
  const stripped = stripExtendedWindowsPrefix(target);
  if (isSystemSensitiveDirectoryPath(target) || isSystemSensitiveDirectoryPath(stripped)) {
    return `Chosen location targets a protected system directory: ${target}`;
  }
  for (const dir of closureOwnedDirs()) {
    if (isSameOrInsideDeniedDir(target, dir)) {
      return `Chosen location is inside Closure application data: ${target}`;
    }
  }
  return null;
}

export interface ExistingProjectPickOptions {
  /** Also reject the read-only 00000 showcase book (new-project parent picker only). */
  rejectShowcase?: boolean;
  /** Also reject existing project roots / interiors (new-project parent picker only). */
  rejectExistingProject?: boolean;
}

function invalidLocation(target: unknown): ProjectParentCheckResult | null {
  if (
    typeof target !== 'string' ||
    target.trim().length === 0 ||
    target.includes('\0') ||
    !isAbsoluteLikePath(target.trim())
  ) {
    return {
      ok: false,
      reason: 'Chosen location must be an absolute folder path.',
    };
  }
  return null;
}

/**
 * Shared pick-time validation. The legacy `project:pick-directory` path only rejects
 * root/system/Closure-data directories; the new-project parent picker opts into the
 * showcase + existing-project checks too, and repeats all of them at create time.
 */
export function validateProjectParentDirectory(
  target: string,
  options: ExistingProjectPickOptions = {},
): ProjectParentCheckResult {
  const invalid = invalidLocation(target);
  if (invalid) return invalid;
  const trimmed = target.trim();
  const lexical = stripTrailingSeparator(trimmed);
  let realPath: string;
  try {
    realPath = realpathSync.native(trimmed);
  } catch {
    try {
      if (lstatSync(trimmed).isSymbolicLink()) {
        return {
          ok: false,
          reason: `Chosen location is a broken symbolic link: ${trimmed}`,
        };
      }
    } catch {
      /* path does not exist yet; resolve existing ancestors + symlinks below */
    }
    try {
      realPath = realResolve(trimmed);
    } catch {
      return {
        ok: false,
        reason: `Chosen location cannot be resolved: ${trimmed}`,
      };
    }
  }
  const variants = [trimmed, lexical, realPath];
  for (const variant of variants) {
    const rejection = baseLocationRejection(variant);
    if (rejection) return { ok: false, reason: rejection };
    if (options.rejectShowcase && isShowcase00000Path(variant)) {
      return {
        ok: false,
        reason: `Chosen location targets the read-only 00000 showcase book: ${variant}`,
      };
    }
  }
  if (options.rejectExistingProject) {
    for (const variant of variants) {
      if (isInsideOrAtExistingProject(variant)) {
        return {
          ok: false,
          reason: `Chosen location is inside or is an existing Closure project: ${variant}`,
        };
      }
    }
  }
  return { ok: true, dir: lexical };
}

/** Full validation for a new-project parent: existing, non-link dir, safe, not a project/00000. */
export function validateNewProjectParent(target: string): ProjectParentCheckResult {
  const invalid = invalidLocation(target);
  if (invalid) return invalid;
  const trimmed = target.trim();
  const lexical = stripTrailingSeparator(trimmed);
  if (isFilesystemOrVolumeRootPath(trimmed)) {
    return {
      ok: false,
      reason: `Chosen location cannot be a drive, volume, or UNC share root: ${trimmed}`,
    };
  }
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(trimmed);
  } catch {
    return { ok: false, reason: `Chosen location is not an existing folder: ${trimmed}` };
  }
  if (stat.isSymbolicLink()) {
    return {
      ok: false,
      reason: `Chosen location cannot be a symbolic link or junction: ${trimmed}`,
    };
  }
  if (!stat.isDirectory()) {
    return { ok: false, reason: `Chosen location is not a folder: ${trimmed}` };
  }
  let realPath: string;
  try {
    realPath = realpathSync.native(trimmed);
  } catch {
    return { ok: false, reason: `Chosen location cannot be resolved: ${trimmed}` };
  }
  for (const variant of [trimmed, lexical, realPath]) {
    const rejection = baseLocationRejection(variant);
    if (rejection) return { ok: false, reason: rejection };
    if (isShowcase00000Path(variant)) {
      return {
        ok: false,
        reason: `Chosen location targets the read-only 00000 showcase book: ${variant}`,
      };
    }
    if (isInsideOrAtExistingProject(variant)) {
      return {
        ok: false,
        reason: `Chosen location is inside or is an existing Closure project: ${variant}`,
      };
    }
  }
  return { ok: true, dir: lexical };
}

/** Reject creating a new project dir that collides with 00000 showcase, Closure data, or system dirs. */
export function assertNotDeniedNewProjectChild(projectDir: string): void {
  const lexical = stripTrailingSeparator(projectDir);
  let resolved = lexical;
  try {
    resolved = realResolve(lexical);
  } catch {
    throw new Error(`Project folder cannot be resolved: ${projectDir}`);
  }
  for (const variant of [projectDir, lexical, resolved]) {
    const rejection = baseLocationRejection(variant);
    if (rejection) throw new Error(rejection);
    if (isShowcase00000Path(variant)) {
      throw new Error(`Chosen location targets the read-only 00000 showcase book: ${variant}`);
    }
  }
}

/** Ensure the default PROJECTS_ROOT exists on disk before creating a child project dir. */
export function ensureDefaultProjectsRootExists(parentDir: string): void {
  try {
    lstatSync(parentDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      mkdirSync(parentDir, { recursive: true });
    }
  }
}

/** Verify the just-created dir remained a direct strict child of pre-mkdir realParent; remove on escape. */
export function verifyCreatedProjectDirOrCleanup(
  normalizedParent: string,
  expectedRealParent: string,
  projectDir: string,
): void {
  try {
    const currentRealParent = realpathSync.native(normalizedParent);
    const createdReal = realpathSync.native(projectDir);
    const sameParent =
      normalizeScopePathForCompare(currentRealParent) ===
      normalizeScopePathForCompare(expectedRealParent);
    const directChild =
      normalizeScopePathForCompare(path.dirname(createdReal)) ===
      normalizeScopePathForCompare(expectedRealParent);
    if (!sameParent || !isStrictlyInside(expectedRealParent, createdReal) || !directChild) {
      throw new Error('Created project folder escaped the chosen parent folder');
    }
  } catch (err) {
    try {
      if (lstatSync(projectDir).isDirectory()) rmdirSync(projectDir);
    } catch {
      /* best-effort cleanup of the just-created empty folder */
    }
    throw err;
  }
}

/**
 * Resolve which parent folder a `project:create-directory` call may use.
 * Absent pick -> projects root; inside root -> allowed; outside root -> requires an
 * exact, sender-bound transient parent grant. Never silently swaps an invalid pick.
 */
export function resolveCreateParent(
  parentDir: string | undefined,
  hasParentGrant?: (dir: string) => boolean,
): ProjectParentCheckResult {
  const root = getProjectsRoot();
  if (!parentDir) return { ok: true, dir: root };
  if (
    typeof parentDir !== 'string' ||
    parentDir.trim().length === 0 ||
    parentDir.includes('\0') ||
    !isAbsoluteLikePath(parentDir.trim())
  ) {
    return {
      ok: false,
      reason: `Chosen location is outside the projects root (${root}) or is not an absolute folder path. Please select the folder again.`,
    };
  }
  const trimmed = parentDir.trim();
  if (isExactByteSafePath(root, trimmed)) {
    return { ok: true, dir: stripTrailingSeparator(trimmed) };
  }
  if (hasParentGrant?.(trimmed)) return { ok: true, dir: stripTrailingSeparator(trimmed) };
  return {
    ok: false,
    reason: `Chosen location is outside the projects root (${root}) or its parent-folder authorization expired. Please select the folder again.`,
  };
}

export function issueCreateProjectParentGrant(
  senderId: number | undefined,
  parentDir: string,
): void {
  if (typeof senderId !== 'number' || !Number.isSafeInteger(senderId)) {
    throw new Error('Unable to identify the requesting window for folder authorization.');
  }
  issueTransientFileGrant(parentDir, {
    senderId,
    purpose: CREATE_PROJECT_PARENT_PURPOSE,
    ttlMs: CREATE_PROJECT_PARENT_TTL_MS,
    maxUses: CREATE_PROJECT_PARENT_MAX_USES,
  });
}

export function hasCreateProjectParentGrant(
  senderId: number | undefined,
  parentDir: string,
): boolean {
  if (typeof senderId !== 'number' || !Number.isSafeInteger(senderId)) return false;
  return hasValidTransientFileGrantForPath(parentDir, {
    senderId,
    purpose: CREATE_PROJECT_PARENT_PURPOSE,
  });
}

export function consumeCreateProjectParentGrant(
  senderId: number | undefined,
  parentDir: string,
): boolean {
  if (typeof senderId !== 'number' || !Number.isSafeInteger(senderId)) return false;
  return consumeTransientFileGrantForPath(parentDir, {
    senderId,
    purpose: CREATE_PROJECT_PARENT_PURPOSE,
  });
}
