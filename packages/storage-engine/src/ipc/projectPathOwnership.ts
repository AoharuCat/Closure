import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { isDbOpen } from '../db';
import { listProjects } from '../db/projectRepository';
import { getProjectsRoot, isStrictlyInside } from '@closure/shell-core/core/pathGuard';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';

export function normalizeComparePath(rawPath: string): string {
  const resolved = path.resolve(rawPath.trim());
  const folded = foldPathForDenyOrKey(resolved);
  return /^[a-z]:/i.test(folded) ? folded.toLowerCase() : folded;
}

export function collectPathVariants(targetPath: string): string[] {
  const resolved = path.resolve(targetPath);
  const out = [resolved];
  try {
    const real = realpathSync.native(resolved);
    if (normalizeComparePath(real) !== normalizeComparePath(resolved)) out.push(real);
  } catch {
    try {
      const parentReal = realpathSync.native(path.dirname(resolved));
      const joined = path.join(parentReal, path.basename(resolved));
      if (normalizeComparePath(joined) !== normalizeComparePath(resolved)) out.push(joined);
    } catch {
      /* ignore */
    }
  }
  return out;
}

function isSameOrDescendantPath(candidateNorm: string, dirNorm: string): boolean {
  return candidateNorm === dirNorm || candidateNorm.startsWith(`${dirNorm}/`);
}

export function hasOtherProjectMarkersOnDisk(dir: string, projectsRoot: string): boolean {
  if (existsSync(path.join(dir, 'project.yaml')) || existsSync(path.join(dir, 'project.json')))
    return true;
  if (
    existsSync(path.join(dir, '.closure', 'project.sqlite')) ||
    existsSync(path.join(dir, '.orison', 'project.sqlite'))
  )
    return true;
  try {
    if (
      isStrictlyInside(projectsRoot, dir) &&
      (existsSync(path.join(dir, '.closure')) || existsSync(path.join(dir, '.orison')))
    ) {
      return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

/**
 * Detects whether `targetPath` (lexical or realpath) belongs to another project (registered
 * sibling via `listProjects()`, sibling project directory on disk with `project.yaml`/`.closure`,
 * `PROJECTS_ROOT` itself, or the `00000` showcase sandbox) rather than `allowedProjectDir`.
 */
export function isInsideOtherProject(targetPath: string, allowedProjectDir: string): boolean {
  if (!targetPath || typeof targetPath !== 'string' || !targetPath.trim()) return false;
  const rawVariants = collectPathVariants(targetPath);
  const targetNorms = rawVariants.map(normalizeComparePath);
  const allowedNorms = new Set(collectPathVariants(allowedProjectDir).map(normalizeComparePath));

  if (!isShowcaseSandboxTarget(allowedProjectDir)) {
    for (const variant of rawVariants) {
      if (isShowcaseSandboxTarget(variant)) return true;
    }
  }

  const projectsRoot = getProjectsRoot();
  const projectsRootNorms = collectPathVariants(projectsRoot).map(normalizeComparePath);
  for (const t of targetNorms) {
    if (projectsRootNorms.includes(t)) return true;
  }

  if (typeof isDbOpen === 'function' && isDbOpen()) {
    try {
      for (const proj of listProjects()) {
        if (!proj.path) continue;
        const projNorms = collectPathVariants(proj.path).map(normalizeComparePath);
        if (projNorms.some((p) => allowedNorms.has(p))) continue;
        for (const t of targetNorms) {
          if (projNorms.some((p) => isSameOrDescendantPath(t, p))) return true;
        }
      }
    } catch {
      /* fall through to filesystem marker checks */
    }
  }

  for (const variant of rawVariants) {
    let dir = variant;
    for (let hops = 0; hops < 40; hops++) {
      const dirNorm = normalizeComparePath(dir);
      if (allowedNorms.has(dirNorm)) break;
      if (hasOtherProjectMarkersOnDisk(dir, projectsRoot)) return true;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return false;
}

/**
 * Parent-folder guard for new projects: the target must not be (or live inside) any
 * registered project or a directory carrying Closure project markers on disk.
 */
export function isInsideOrAtExistingProject(targetPath: string): boolean {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  const variants = collectPathVariants(targetPath);
  const targetNorms = variants.map(normalizeComparePath);
  const projectsRoot = getProjectsRoot();
  if (typeof isDbOpen === 'function' && isDbOpen()) {
    try {
      for (const proj of listProjects()) {
        if (!proj.path) continue;
        const projNorms = collectPathVariants(proj.path).map(normalizeComparePath);
        if (targetNorms.some((t) => projNorms.some((p) => isSameOrDescendantPath(t, p)))) {
          return true;
        }
      }
    } catch {
      /* fall through to filesystem marker checks */
    }
  }
  for (const variant of variants) {
    let dir = variant;
    for (let hops = 0; hops < 40; hops++) {
      if (hasOtherProjectMarkersOnDisk(dir, projectsRoot)) return true;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return false;
}
