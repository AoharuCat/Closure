import { existsSync, lstatSync, readFileSync, realpathSync, type Stats } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as electronMod from 'electron';
import * as yaml from 'yaml';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { getDb, isDbOpen } from '@closure/storage-engine/db';
import { getEphemeralShowcaseProject } from '@closure/storage-engine/db/projectRepository';
import {
  assertSafePath,
  consumeTransientFileGrantForPath,
  getProjectsRoot,
} from '@closure/shell-core/core/pathGuard';
import {
  getActiveBoundProjectScopes,
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
  type SenderActiveProjectScope,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  isRestrictedAdultRelativePath,
  normalizeComparableRelPath,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

export const CLOSURE_FILE_CSP = "default-src 'none'; sandbox";

const FORBIDDEN_INTERNAL_SEGMENTS = new Set(['.git', '.closure', '.orison']);

const CLOSURE_IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};

const CLOSURE_FILE_MIME_TYPES: Readonly<Record<string, string>> = {
  ...CLOSURE_IMAGE_MIME_TYPES,
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

const ROOT_COVER_FILENAME_RE = /^cover\.(?:png|jpe?g|webp|gif|avif|bmp|ico)$/i;
const EXTERNAL_COVER_URL_RE = /^(?:data|blob|https?):/i;
const MAX_DISK_PROJECT_ANCESTOR_DEPTH = 8;

function closureFileSecurityHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': CLOSURE_FILE_CSP,
    ...extra,
  };
}

function hasForbiddenInternalSegment(targetPath: string): boolean {
  for (const segment of targetPath.split(/[\\/]+/)) {
    if (!segment) continue;
    const folded = segment
      .trim()
      .toLowerCase()
      .replace(/[. ]+$/u, '');
    if (FORBIDDEN_INTERNAL_SEGMENTS.has(folded)) {
      return true;
    }
  }
  return false;
}

export function getClosureFileContentType(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  return CLOSURE_FILE_MIME_TYPES[ext] ?? null;
}

export interface ResolveClosureFileOptions {
  readonly allowTransientCoverPreview?: boolean;
}

function resolveClosureFilePathInternal(
  url: string,
  options?: ResolveClosureFileOptions,
): { filePath: string; grantedByTransientCover: boolean } {
  const parsed = new URL(url);
  // Old persisted resource URLs retain the original path guard and allowed roots.
  if (
    !['closure-file:', 'orison-file:'].includes(parsed.protocol) ||
    parsed.host ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error('closure file URL refused');
  }
  const filePath = decodeURIComponent(parsed.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  if (!filePath || filePath.includes('\0')) throw new Error('closure file URL refused');
  const resolved = path.resolve(filePath);
  if (hasForbiddenInternalSegment(filePath) || hasForbiddenInternalSegment(resolved)) {
    throw new Error('closure file internal path refused');
  }
  try {
    assertSafePath(resolved);
    return { filePath: resolved, grantedByTransientCover: false };
  } catch (scopeError) {
    if (
      options?.allowTransientCoverPreview &&
      consumeTransientFileGrantForPath(resolved, { purpose: 'cover-image' })
    ) {
      return { filePath: resolved, grantedByTransientCover: true };
    }
    throw scopeError;
  }
}

export function resolveClosureFilePath(url: string, options?: ResolveClosureFileOptions): string {
  return resolveClosureFilePathInternal(url, options).filePath;
}

function makeErrorResponse(
  status: 403 | 404 | 405,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(null, {
    status,
    headers: closureFileSecurityHeaders(extraHeaders),
  });
}

function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function safeRealpathWithAncestors(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const suffix: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return suffix.length > 0 ? path.join(real, ...suffix) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

function foldFsPath(targetPath: string): string {
  return foldPathForDenyOrKey(path.resolve(targetPath));
}

function foldRealFsPath(targetPath: string): string {
  return foldPathForDenyOrKey(safeRealpath(targetPath));
}

export function relativeIfInside(baseDir: string, targetPath: string): string | null {
  const foldedBase = foldPathForDenyOrKey(path.resolve(baseDir));
  const foldedTarget = foldPathForDenyOrKey(path.resolve(targetPath));
  const prefix = foldedBase.endsWith('/') ? foldedBase : `${foldedBase}/`;
  if (!foldedTarget.startsWith(prefix)) {
    return null;
  }
  const rel = foldedTarget.slice(prefix.length);
  const norm = normalizeComparableRelPath(rel);
  return norm || null;
}

function collectLiveElectronSenderIds(): number[] {
  const ids = new Set<number>();
  try {
    const wcApi = (
      electronMod as {
        webContents?: {
          getAllWebContents?: () => Array<{ id?: number; isDestroyed?: () => boolean }>;
        };
      }
    ).webContents;
    if (typeof wcApi?.getAllWebContents === 'function') {
      for (const wc of wcApi.getAllWebContents()) {
        if (
          wc &&
          typeof wc.id === 'number' &&
          Number.isSafeInteger(wc.id) &&
          wc.isDestroyed?.() !== true
        ) {
          ids.add(wc.id);
        }
      }
    }
  } catch {
    // Ignore in partial-mock unit tests
  }
  try {
    const bwApi = (
      electronMod as {
        BrowserWindow?: {
          getAllWindows?: () => Array<{
            isDestroyed?: () => boolean;
            webContents?: { id?: number; isDestroyed?: () => boolean };
          }>;
        };
      }
    ).BrowserWindow;
    if (typeof bwApi?.getAllWindows === 'function') {
      for (const win of bwApi.getAllWindows()) {
        if (
          win &&
          win.isDestroyed?.() !== true &&
          win.webContents &&
          win.webContents.isDestroyed?.() !== true
        ) {
          const id = win.webContents.id;
          if (typeof id === 'number' && Number.isSafeInteger(id)) ids.add(id);
        }
      }
    }
  } catch {
    // Ignore in partial-mock unit tests
  }
  return [...ids];
}

function isDbOpenSafe(): boolean {
  try {
    return typeof isDbOpen === 'function' && isDbOpen();
  } catch {
    return false;
  }
}

interface ProjectCandidate {
  readonly projectDir: string;
  readonly realProjectDir: string;
  readonly projectId: string | null;
  readonly deletedAt: string | null;
  readonly coverImage: string | null;
  readonly isShowcase: boolean;
}

interface MatchedProjectInfo extends ProjectCandidate {
  readonly lexicalRel: string | null;
  readonly realRel: string | null;
}

function collectKnownProjects(activeScopes: readonly SenderActiveProjectScope[]): {
  candidates: ProjectCandidate[];
  dbError: boolean;
} {
  const byRealKey = new Map<string, ProjectCandidate>();
  const registerCandidate = (cand: ProjectCandidate, allowOverwriteDeleted: boolean): void => {
    const key = foldFsPath(cand.realProjectDir);
    const prev = byRealKey.get(key);
    if (!prev) {
      byRealKey.set(key, cand);
      return;
    }
    // Only a real active DB row may override a historical tombstoned/soft-deleted row for the same directory.
    if (allowOverwriteDeleted && prev.deletedAt !== null && cand.deletedAt === null) {
      byRealKey.set(key, cand);
      return;
    }
    if (prev.deletedAt !== null) {
      return;
    }
    if (cand.deletedAt !== null) {
      return;
    }
    byRealKey.set(key, {
      ...prev,
      projectId: prev.projectId ?? cand.projectId,
      coverImage: prev.coverImage ?? cand.coverImage,
      isShowcase: prev.isShowcase || cand.isShowcase,
    });
  };

  let dbError = false;
  if (isDbOpenSafe()) {
    try {
      const db = getDb();
      const hasProjectsTable = db
        .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'projects' LIMIT 1")
        .get();
      if (hasProjectsTable) {
        const rows = db
          .prepare(
            'SELECT project_id, local_fingerprint, project_path, cover_image, deleted_at FROM projects',
          )
          .all() as Array<{
          project_id?: string | null;
          local_fingerprint?: string | null;
          project_path?: string | null;
          cover_image?: string | null;
          deleted_at?: string | null;
        }>;
        for (const row of rows) {
          const projectId =
            typeof row.project_id === 'string' && row.project_id.trim()
              ? row.project_id.trim()
              : null;
          const deletedAt =
            typeof row.deleted_at === 'string' && row.deleted_at.trim()
              ? row.deleted_at.trim()
              : null;
          const coverImage =
            typeof row.cover_image === 'string' && row.cover_image.trim()
              ? row.cover_image.trim()
              : null;
          const rawPaths = [row.project_path, row.local_fingerprint];
          const seenRaw = new Set<string>();
          for (const raw of rawPaths) {
            if (typeof raw !== 'string') continue;
            const trimmed = raw.trim();
            if (!trimmed || trimmed.startsWith('__archived__:')) continue;
            const resolvedDir = path.resolve(trimmed);
            const rawKey = foldFsPath(resolvedDir);
            if (seenRaw.has(rawKey)) continue;
            seenRaw.add(rawKey);
            registerCandidate(
              {
                projectDir: resolvedDir,
                realProjectDir: safeRealpath(resolvedDir),
                projectId,
                deletedAt,
                coverImage,
                isShowcase: isShowcaseSandboxTarget({
                  projectId: projectId ?? undefined,
                  projectDir: resolvedDir,
                }),
              },
              deletedAt === null,
            );
          }
        }
      }
    } catch {
      dbError = true;
    }
  }

  try {
    const ephemeral = getEphemeralShowcaseProject();
    const ephemeralPath = ephemeral?.path ?? ephemeral?.localFingerprint;
    if (ephemeral && typeof ephemeralPath === 'string' && ephemeralPath.trim()) {
      const resolvedDir = path.resolve(ephemeralPath);
      registerCandidate(
        {
          projectDir: resolvedDir,
          realProjectDir: safeRealpath(resolvedDir),
          projectId: ephemeral.projectId,
          deletedAt: null,
          coverImage: ephemeral.coverImage ?? null,
          isShowcase: true,
        },
        false,
      );
    }
  } catch {
    // Ignore partial mock failures
  }

  for (const scope of activeScopes) {
    const resolvedDir = path.resolve(scope.watchedDir);
    registerCandidate(
      {
        projectDir: resolvedDir,
        realProjectDir: safeRealpath(resolvedDir),
        projectId: scope.projectId,
        deletedAt: null,
        coverImage: null,
        isShowcase: scope.isShowcase,
      },
      false,
    );
  }

  return { candidates: [...byRealKey.values()], dbError };
}

function findDiskProjectAncestor(targetPath: string): ProjectCandidate | null {
  const realProjectsRoot = foldRealFsPath(getProjectsRoot());
  let current = path.dirname(path.resolve(targetPath));
  for (let depth = 0; depth < MAX_DISK_PROJECT_ANCESTOR_DEPTH; depth++) {
    const foldedCurrent = foldRealFsPath(current);
    if (foldedCurrent === realProjectsRoot) break;
    if (existsSync(path.join(current, 'project.yaml'))) {
      const resolvedDir = path.resolve(current);
      return {
        projectDir: resolvedDir,
        realProjectDir: safeRealpath(resolvedDir),
        projectId: null,
        deletedAt: null,
        coverImage: null,
        isShowcase: isShowcaseSandboxTarget(resolvedDir),
      };
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

interface ProjectPathMatch {
  readonly candidate: ProjectCandidate;
  readonly rel: string;
}

function findBestCandidateForPath(
  candidates: readonly ProjectCandidate[],
  targetPath: string,
  mode: 'real' | 'lexical',
): ProjectPathMatch | null {
  let best: ProjectPathMatch | null = null;
  let bestRootLen = -1;
  for (const cand of candidates) {
    const rel =
      mode === 'real'
        ? relativeIfInside(cand.realProjectDir, targetPath)
        : (relativeIfInside(cand.projectDir, targetPath) ??
          relativeIfInside(cand.realProjectDir, targetPath));
    if (rel === null) continue;
    const rootLen =
      mode === 'real'
        ? cand.realProjectDir.length
        : Math.max(cand.projectDir.length, cand.realProjectDir.length);
    if (!best || rootLen > bestRootLen) {
      best = { candidate: cand, rel };
      bestRootLen = rootLen;
    }
  }
  if (best) return best;

  const diskCand = findDiskProjectAncestor(targetPath);
  if (!diskCand) return null;
  const diskRel =
    mode === 'real'
      ? relativeIfInside(diskCand.realProjectDir, targetPath)
      : (relativeIfInside(diskCand.projectDir, targetPath) ??
        relativeIfInside(diskCand.realProjectDir, targetPath));
  return diskRel !== null ? { candidate: diskCand, rel: diskRel } : null;
}

function matchOwningProject(
  filePath: string,
  realPath: string,
  activeScopes: readonly SenderActiveProjectScope[],
): { matched: MatchedProjectInfo | null; mismatch: boolean; dbError: boolean } {
  const { candidates, dbError } = collectKnownProjects(activeScopes);
  const bestReal = findBestCandidateForPath(candidates, realPath, 'real');
  const bestLexical = findBestCandidateForPath(candidates, filePath, 'lexical');

  // Fail-Closed if lexical path lives inside a project while realPath escapes outside all projects
  // or resolves into a DIFFERENT project (e.g. directory symlink / Windows NTFS junction bypass).
  if (bestLexical && !bestReal) {
    return { matched: null, mismatch: true, dbError };
  }
  if (
    bestLexical &&
    bestReal &&
    foldFsPath(bestLexical.candidate.realProjectDir) !==
      foldFsPath(bestReal.candidate.realProjectDir)
  ) {
    return { matched: null, mismatch: true, dbError };
  }

  if (!bestReal) {
    return { matched: null, mismatch: false, dbError };
  }

  const lexicalRel =
    bestLexical?.rel ??
    relativeIfInside(bestReal.candidate.projectDir, filePath) ??
    relativeIfInside(bestReal.candidate.realProjectDir, filePath);

  return {
    matched: {
      ...bestReal.candidate,
      lexicalRel,
      realRel: bestReal.rel,
    },
    mismatch: false,
    dbError,
  };
}

interface VisualAssetAccessState {
  readonly hasDeleted: boolean;
  readonly isAdultOnly: boolean;
  readonly isForceBlur: boolean;
  readonly dbError: boolean;
}

function queryVisualAssetAccessState(
  projectId: string | null,
  lexicalRel: string | null,
  realRel: string | null,
): VisualAssetAccessState {
  if (!projectId || !isDbOpenSafe()) {
    return { hasDeleted: false, isAdultOnly: false, isForceBlur: false, dbError: false };
  }
  const relSet = new Set<string>();
  if (lexicalRel) relSet.add(lexicalRel);
  if (realRel) relSet.add(realRel);
  if (relSet.size === 0) {
    return { hasDeleted: false, isAdultOnly: false, isForceBlur: false, dbError: false };
  }

  try {
    const db = getDb();
    const hasTable = db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'closure_visual_assets' LIMIT 1",
      )
      .get();
    if (!hasTable) {
      return { hasDeleted: false, isAdultOnly: false, isForceBlur: false, dbError: false };
    }
    const variants: string[] = [];
    for (const rel of relSet) {
      variants.push(rel, `/${rel}`, `./${rel}`);
    }
    const placeholders = variants.map(() => '?').join(', ');
    const foldCaseInSql = process.platform !== 'linux';
    const sql = foldCaseInSql
      ? `SELECT relative_path, deleted_at, rating_scope, blur_override
         FROM closure_visual_assets
         WHERE project_id = ?
           AND (
             LOWER(REPLACE(relative_path, '\\', '/')) IN (${placeholders})
             OR LOWER(relative_path) IN (${placeholders})
           )`
      : `SELECT relative_path, deleted_at, rating_scope, blur_override
         FROM closure_visual_assets
         WHERE project_id = ?
           AND (
             REPLACE(relative_path, '\\', '/') IN (${placeholders})
             OR relative_path IN (${placeholders})
           )`;
    const rows = db.prepare(sql).all(projectId, ...variants, ...variants) as Array<{
      relative_path?: string | null;
      deleted_at?: string | null;
      rating_scope?: string | null;
      blur_override?: string | null;
    }>;

    let hasDeleted = false;
    let isAdultOnly = false;
    let isForceBlur = false;
    for (const row of rows) {
      const rowNorm =
        typeof row.relative_path === 'string' ? normalizeComparableRelPath(row.relative_path) : '';
      if (!rowNorm || !relSet.has(rowNorm)) continue;
      if (
        typeof row.deleted_at === 'string'
          ? row.deleted_at.trim().length > 0
          : row.deleted_at != null
      ) {
        hasDeleted = true;
      }
      if (row.rating_scope === 'adult_only') {
        isAdultOnly = true;
      }
      if (row.blur_override === 'force_blur') {
        isForceBlur = true;
      }
    }
    return { hasDeleted, isAdultOnly, isForceBlur, dbError: false };
  } catch {
    return { hasDeleted: false, isAdultOnly: false, isForceBlur: false, dbError: true };
  }
}

function readDeclaredCoverStringsFromProjectYaml(projectDir: string): string[] {
  const yamlPath = path.join(projectDir, 'project.yaml');
  if (!existsSync(yamlPath)) return [];
  try {
    const raw = readFileSync(yamlPath, 'utf-8').replace(/^\uFEFF/, '');
    const parsed = yaml.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const meta =
      parsed.meta && typeof parsed.meta === 'object' && !Array.isArray(parsed.meta)
        ? (parsed.meta as Record<string, unknown>)
        : undefined;
    const rawVals = [meta?.cover_image, meta?.coverImage, parsed.cover_image, parsed.coverImage];
    return rawVals
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim());
  } catch {
    return [];
  }
}

function resolveDeclaredCoverPathWithinProject(
  projectDir: string,
  rawCover: string,
): string | null {
  const trimmed = rawCover.trim();
  if (!trimmed || EXTERNAL_COVER_URL_RE.test(trimmed)) return null;
  let candidate = trimmed;
  if (/^(?:closure|orison)-file:/i.test(candidate)) {
    try {
      const parsed = new URL(candidate);
      if (parsed.host || parsed.username || parsed.password) return null;
      candidate = decodeURIComponent(parsed.pathname).replace(/^\/([A-Za-z]:)/, '$1');
    } catch {
      return null;
    }
  }
  if (!candidate || candidate.includes('\0')) return null;
  const isAbs = path.isAbsolute(candidate) || /^[A-Za-z]:[\\/]/.test(candidate);
  const resolved = isAbs ? path.resolve(candidate) : path.resolve(projectDir, candidate);
  if (
    relativeIfInside(projectDir, resolved) === null &&
    relativeIfInside(safeRealpath(projectDir), safeRealpath(resolved)) === null
  ) {
    return null;
  }
  return resolved;
}

function isDeclaredPublicProjectCover(
  project: MatchedProjectInfo,
  filePath: string,
  realPath: string,
): boolean {
  const ext = path.extname(realPath).toLowerCase();
  if (!(ext in CLOSURE_IMAGE_MIME_TYPES)) return false;

  if (
    (project.lexicalRel !== null && ROOT_COVER_FILENAME_RE.test(project.lexicalRel)) ||
    (project.realRel !== null && ROOT_COVER_FILENAME_RE.test(project.realRel))
  ) {
    return true;
  }

  const declaredRaws = [
    ...(project.coverImage ? [project.coverImage] : []),
    ...readDeclaredCoverStringsFromProjectYaml(project.projectDir),
  ];
  const targetLexKey = foldFsPath(filePath);
  const targetRealKey = foldRealFsPath(realPath);

  for (const raw of declaredRaws) {
    const resolvedCover = resolveDeclaredCoverPathWithinProject(project.projectDir, raw);
    if (!resolvedCover) continue;
    if (
      foldFsPath(resolvedCover) === targetLexKey ||
      foldRealFsPath(resolvedCover) === targetRealKey
    ) {
      return true;
    }
  }
  return false;
}

function isProjectInActiveScopes(
  project: MatchedProjectInfo,
  activeScopes: readonly SenderActiveProjectScope[],
): boolean {
  const targetLex = foldFsPath(project.projectDir);
  const targetReal = foldRealFsPath(project.realProjectDir);
  for (const scope of activeScopes) {
    if (
      foldFsPath(scope.watchedDir) === targetLex ||
      foldRealFsPath(scope.watchedDir) === targetReal
    ) {
      return true;
    }
    if (project.projectId && scope.projectId && project.projectId === scope.projectId) {
      return true;
    }
  }
  return false;
}

function checkProjectMediaAccess(
  filePath: string,
  realPath: string,
  grantedByTransientCover: boolean,
): 403 | 404 | null {
  const activeScopes = getActiveBoundProjectScopes(collectLiveElectronSenderIds());
  const { matched, mismatch, dbError } = matchOwningProject(filePath, realPath, activeScopes);
  if (dbError || mismatch) return 403;
  if (!matched) return null;

  // (a) Soft-deleted project -> 404
  if (matched.deletedAt !== null) return 404;

  // (b) Soft-deleted visual asset in `closure_visual_assets` -> 404
  const visualState = queryVisualAssetAccessState(
    matched.projectId,
    matched.lexicalRel,
    matched.realRel,
  );
  if (visualState.dbError) return 403;
  if (visualState.hasDeleted) return 404;

  // (c) Authoritative dual-track rating & 00000 showcase sandbox restriction -> 403
  const isTargetShowcase =
    matched.isShowcase ||
    isShowcaseSandboxTarget({
      projectId: matched.projectId ?? undefined,
      projectDir: matched.projectDir,
    });
  const allActiveWindowsShowcase =
    activeScopes.length > 0 && activeScopes.every((scope) => scope.isShowcase);
  const trackDecision = isTargetShowcase
    ? { allowAdult: false }
    : resolveProjectEffectiveRatingTrack(matched.projectDir);
  const allowAdult = !isTargetShowcase && trackDecision.allowAdult && !allActiveWindowsShowcase;
  const isRestrictedPath =
    (matched.lexicalRel !== null && isRestrictedAdultRelativePath(matched.lexicalRel)) ||
    (matched.realRel !== null && isRestrictedAdultRelativePath(matched.realRel));
  const isAdultAsset = visualState.isAdultOnly || isRestrictedPath;

  if (!allowAdult && isAdultAsset) {
    return 403;
  }

  // (d) Cross-project isolation when at least one active project window is bound
  if (activeScopes.length > 0 && !isProjectInActiveScopes(matched, activeScopes)) {
    const hasTransientGrant =
      grantedByTransientCover ||
      consumeTransientFileGrantForPath(realPath, { purpose: 'cover-image' }) ||
      consumeTransientFileGrantForPath(filePath, { purpose: 'cover-image' });
    if (!hasTransientGrant) {
      if (isAdultAsset || visualState.isForceBlur) {
        return 403;
      }
      if (!isDeclaredPublicProjectCover(matched, filePath, realPath)) {
        return 403;
      }
    }
  }

  return null;
}

export async function fetchClosureFile(
  urlOrRequest: string | Pick<Request, 'url' | 'method'>,
  methodOverride?: string,
): Promise<Response> {
  const rawMethod =
    methodOverride ??
    (typeof urlOrRequest === 'object' && urlOrRequest !== null ? urlOrRequest.method : undefined) ??
    'GET';
  const method = String(rawMethod).toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return makeErrorResponse(405, { Allow: 'GET, HEAD' });
  }

  const url =
    typeof urlOrRequest === 'string'
      ? urlOrRequest
      : typeof urlOrRequest?.url === 'string'
        ? urlOrRequest.url
        : '';

  let filePath: string;
  let grantedByTransientCover: boolean;
  try {
    const resolved = resolveClosureFilePathInternal(url, { allowTransientCoverPreview: true });
    filePath = resolved.filePath;
    grantedByTransientCover = resolved.grantedByTransientCover;
  } catch {
    return makeErrorResponse(403);
  }

  const contentType = getClosureFileContentType(filePath);
  if (!contentType) {
    return makeErrorResponse(403);
  }

  let stat: Stats;
  try {
    stat = lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      const ancestorRealPath = safeRealpathWithAncestors(filePath);
      const deniedStatus = checkProjectMediaAccess(
        filePath,
        ancestorRealPath,
        grantedByTransientCover,
      );
      return makeErrorResponse(deniedStatus ?? 404);
    }
    return makeErrorResponse(403);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return makeErrorResponse(403);
  }

  let realPath: string;
  try {
    realPath = realpathSync.native(filePath);
    if (hasForbiddenInternalSegment(realPath)) {
      return makeErrorResponse(403);
    }
    const realContentType = getClosureFileContentType(realPath);
    if (!realContentType) {
      return makeErrorResponse(403);
    }
    const realStat = lstatSync(realPath);
    if (realStat.isSymbolicLink() || !realStat.isFile()) {
      return makeErrorResponse(403);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return makeErrorResponse(code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 403);
  }

  const accessDeniedStatus = checkProjectMediaAccess(filePath, realPath, grantedByTransientCover);
  if (accessDeniedStatus !== null) {
    return makeErrorResponse(accessDeniedStatus);
  }

  if (method === 'HEAD') {
    return new Response(null, {
      status: 200,
      headers: closureFileSecurityHeaders({
        'Content-Type': contentType,
        'Content-Length': String(stat.size),
      }),
    });
  }

  try {
    const upstream = await electronMod.net.fetch(pathToFileURL(realPath).toString());
    if (!upstream.ok) {
      await upstream.body?.cancel().catch(() => undefined);
      return makeErrorResponse(upstream.status === 404 ? 404 : 403);
    }
    const headers = closureFileSecurityHeaders({
      'Content-Type': contentType,
      'Content-Length': String(stat.size),
    });
    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  } catch {
    return makeErrorResponse(404);
  }
}
