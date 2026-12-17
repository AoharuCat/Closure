import { lstatSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WORKSPACE_DIRECTORY_NAME, foldPathForDenyOrKey } from '@closure/shared-contracts';
import { resolveClosureUserDirs } from '../bootstrap/closureUserDirs';
import { isMacosSystemRootSymlinkAlias } from '../platform/macosPath';
import {
  consumeTransientFileGrantForPath,
  getProjectsRoot,
  hasValidTransientFileGrantForPath,
  isSafePath,
  isSystemSensitiveDirectoryPath,
  issueTransientFileGrant,
} from './pathGuard';
import { isInsideOrAtExistingProject } from './projectPathOwnership';
import { isShowcaseSandboxTarget } from './showcaseExecutionPolicy';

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

function isFilesystemOrVolumeRootPath(target: string): boolean {
  const trimmed = target.trim();
  if (!trimmed) return false;
  if (/^[a-zA-Z]:[\\/]*$/.test(trimmed)) return true;
  if (/^\\\\[^\\/]+\\[^\\/]+[\\/]*$/.test(trimmed)) return true;
  if (/^\/\/[^/]+\/[^/]+\/*$/.test(trimmed)) return true;
  if (/^\/+$/.test(trimmed)) return true;
  try {
    const resolved = path.resolve(trimmed);
    const root = path.parse(resolved).root;
    const strip = (value: string) => value.replace(/[\\/]+$/u, '').toLowerCase();
    if (strip(resolved) === strip(root)) return true;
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
  return foldPathForDenyOrKey(path.resolve(value)).replace(/[\\/]+$/u, '');
}

function isSameOrInsideDeniedDir(candidate: string, deniedDir: string): boolean {
  const target = denyNorm(candidate);
  const base = denyNorm(deniedDir);
  return target === base || target.startsWith(`${base}/`);
}

function hasShowcase00000Segment(target: string): boolean {
  return target.split(/[\\/]+/u).some((segment) => segment.trim().toLowerCase() === '00000');
}

/**
 * Reject any symlink/junction in the parent path without confusing Windows 8.3 short
 * names (e.g. `CHILLI~1`) with link traversal. Only macOS's three system aliases are exempt.
 */
function findSymlinkComponent(targetPath: string): string | null {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  const segments = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      if (!lstatSync(current).isSymbolicLink()) continue;
      if (process.platform === 'darwin') {
        try {
          const real = realpathSync.native(current);
          if (isMacosSystemRootSymlinkAlias(current, real)) continue;
        } catch {
          /* fall through and reject */
        }
      }
      return current;
    } catch {
      return current;
    }
  }
  return null;
}

function baseLocationRejection(target: string): string | null {
  if (isFilesystemOrVolumeRootPath(target)) {
    return `Chosen location cannot be a drive, volume, or UNC share root: ${target}`;
  }
  if (isSystemSensitiveDirectoryPath(target)) {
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
  let lexical = path.resolve(trimmed);
  let realPath = lexical;
  try {
    realPath = realpathSync.native(trimmed);
  } catch {
    /* keep lexical; base location checks below stay pure */
  }
  const variants = [trimmed, lexical, realPath];
  for (const variant of variants) {
    const rejection = baseLocationRejection(variant);
    if (rejection) return { ok: false, reason: rejection };
    if (options.rejectShowcase) {
      if (hasShowcase00000Segment(variant) || isShowcaseSandboxTarget(variant)) {
        return {
          ok: false,
          reason: `Chosen location targets the read-only 00000 showcase book: ${variant}`,
        };
      }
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
  lexical = path.resolve(trimmed);
  return { ok: true, dir: lexical };
}

/** Full validation for a new-project parent: existing, non-link, safe, not a project/00000. */
export function validateNewProjectParent(target: string): ProjectParentCheckResult {
  const invalid = invalidLocation(target);
  if (invalid) return invalid;
  const trimmed = target.trim();
  const lexical = path.resolve(trimmed);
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
  const linkedComponent = findSymlinkComponent(lexical);
  if (linkedComponent) {
    return {
      ok: false,
      reason: `Chosen location cannot traverse a symbolic link or junction: ${linkedComponent}`,
    };
  }
  for (const variant of [trimmed, lexical, realPath]) {
    const rejection = baseLocationRejection(variant);
    if (rejection) return { ok: false, reason: rejection };
    if (hasShowcase00000Segment(variant) || isShowcaseSandboxTarget(variant)) {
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
  if (isSafePath(root, trimmed)) return { ok: true, dir: path.resolve(trimmed) };
  if (hasParentGrant?.(trimmed)) return { ok: true, dir: path.resolve(trimmed) };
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
