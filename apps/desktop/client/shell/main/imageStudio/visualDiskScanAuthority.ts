/**
 * P0-5 & P0-6: Authoritative Main-Process Visual Disk Scan & Export Bindings Filter.
 *
 * Enforces two non-negotiable invariants using SQLite `closure_visual_assets` (including
 * `deleted_at IS NOT NULL` and `rating_scope`) as the single source of truth:
 * 1. Disk rescan NEVER resurrects soft-deleted files and NEVER downgrades/launders `adult_only`
 *    assets to `general`.
 * 2. Manuscript visual export (`exportVisualPreflight` / `exportVisualBundle`) filters every
 *    referenced visual asset against SQLite `closure_visual_assets` + `resolveAuthoritativeProjectAllowAdult`.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeUnicodePath,
  type VisualAssetRecord,
  type VisualContentRail,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import * as projectRepositoryMod from '@closure/storage-engine/db/projectRepository';
import type {
  ManuscriptBookDistributionProfile,
  ManuscriptExportScope,
} from '../fs/manuscriptExportSanitizer';
import type {
  BuildExportVisualPreflightInput,
  VisualExportBindingAssetInput,
  VisualExportProjectBindings,
} from '../fs/manuscriptExportVisuals';
import { assertStrictlyInside, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import * as showcasePolicyMod from '@closure/shell-core/core/showcaseExecutionPolicy';

export interface VisualAssetPathAuthorityState {
  readonly assetId: string;
  readonly relativePath: string;
  readonly deletedAt: string | null;
  readonly rail: VisualContentRail;
  readonly blurOverride?: VisualAssetRecord['blurOverride'];
}

function normalizeSafeVisualRelPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = normalizeUnicodePath(raw.trim());
  const unix = trimmed.replace(/\\/g, '/');
  if (
    !trimmed ||
    unix.includes('\0') ||
    path.isAbsolute(trimmed) ||
    /^[a-zA-Z]:/.test(trimmed) ||
    unix.startsWith('/')
  ) {
    return null;
  }
  const rawSegs = unix.split('/');
  if (rawSegs.some((s) => s === '..')) return null;
  const normSegs = rawSegs.filter((s) => s.length > 0 && s !== '.');
  return normSegs.length > 0 ? normSegs.join('/') : null;
}

function normalizePosixRelPath(raw: string): string {
  return (normalizeSafeVisualRelPath(raw) ?? '').toLowerCase();
}

function isUninitializedSqliteDbError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { code?: unknown; message?: unknown };
  const code = typeof rec.code === 'string' ? rec.code : '';
  const msg = typeof rec.message === 'string' ? rec.message.toLowerCase() : '';
  return code === 'ENOENT' || msg.includes('no such table');
}

/**
 * Loads ALL `closure_visual_assets` rows for `projectId` — INCLUDING soft-deleted rows
 * (`deleted_at IS NOT NULL`) and BOTH rating rails — keyed by normalized relative path and assetId.
 * P2 #11: Fail-Closed on real SQLite errors; returns empty ONLY when the DB/table is uninitialized.
 */
export function loadProjectVisualPathAuthorityMap(projectId: string): {
  byRelPath: Map<string, VisualAssetPathAuthorityState>;
  byAssetId: Map<string, VisualAssetPathAuthorityState>;
} {
  const byRelPath = new Map<string, VisualAssetPathAuthorityState>();
  const byAssetId = new Map<string, VisualAssetPathAuthorityState>();
  if (!projectId || !projectId.trim()) return { byRelPath, byAssetId };
  try {
    const db = getDb();
    const hasTable = db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'closure_visual_assets' LIMIT 1",
      )
      .get();
    if (!hasTable) return { byRelPath, byAssetId };
    const rows = db
      .prepare(
        `SELECT asset_id, relative_path, deleted_at, rating_scope, blur_override
         FROM closure_visual_assets
         WHERE project_id = ?
         ORDER BY CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END ASC, updated_at DESC`,
      )
      .all(projectId) as Array<{
      asset_id: string;
      relative_path: string;
      deleted_at: string | null;
      rating_scope: string | null;
      blur_override?: string | null;
    }>;
    for (const row of rows) {
      const blurOverride: VisualAssetRecord['blurOverride'] =
        row.blur_override === 'force_blur' || row.blur_override === 'force_clear'
          ? row.blur_override
          : 'auto';
      const state: VisualAssetPathAuthorityState = {
        assetId: String(row.asset_id),
        relativePath: String(row.relative_path),
        deletedAt: typeof row.deleted_at === 'string' ? row.deleted_at : null,
        rail: row.rating_scope === 'adult_only' ? 'adult_only' : 'general',
        blurOverride,
      };
      byAssetId.set(state.assetId, state);
      const normKey = normalizePosixRelPath(state.relativePath);
      const prev = byRelPath.get(normKey);
      // Fail-Closed merge: preserve stricter adult_only, soft-deleted, or force_blur across multi-row/case variants.
      if (!prev) {
        byRelPath.set(normKey, state);
      } else {
        byRelPath.set(normKey, {
          ...prev,
          rail:
            prev.rail === 'adult_only' || state.rail === 'adult_only' ? 'adult_only' : 'general',
          deletedAt: prev.deletedAt ?? state.deletedAt,
          blurOverride:
            prev.blurOverride === 'force_blur' || state.blurOverride === 'force_blur'
              ? 'force_blur'
              : (prev.blurOverride ?? state.blurOverride),
        });
      }
    }
  } catch (err) {
    if (isUninitializedSqliteDbError(err)) {
      return { byRelPath, byAssetId };
    }
    throw new Error(
      `VISUAL_AUTHORITY_DB_ERROR: 无法读取主进程视觉资产权威状态表，已按 Fail-Closed 拒绝放行（${err instanceof Error ? err.message : String(err)}）。`,
    );
  }
  return { byRelPath, byAssetId };
}

const DISK_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const MAX_DISK_SCAN_FILES = 2000;

function inferMimeFromExt(ext: string): VisualAssetRecord['mimeType'] {
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  return 'image/png';
}

/**
 * P0-5: Authoritative main-process disk rescan for `<projectPath>/assets/images/`.
 * Strictly filters against ALL SQLite `closure_visual_assets` rows (including soft-deleted
 * and `adult_only` rows):
 * - Soft-deleted paths are NEVER resurrected.
 * - `adult_only` paths are NEVER downgraded to `general` (and hidden when `!allowAdult`).
 * - Only genuinely untracked active disk image files are returned.
 */
export function scanAuthoritativeUnregisteredDiskVisuals(input: {
  projectId: string;
  projectPath: string;
  allowAdult: boolean;
}): VisualAssetRecord[] {
  const { byRelPath } = loadProjectVisualPathAuthorityMap(input.projectId);
  const imagesRoot = path.resolve(input.projectPath, 'assets', 'images');
  try {
    assertWithinProject(input.projectPath, imagesRoot);
  } catch {
    return [];
  }
  if (!fs.existsSync(imagesRoot)) return [];

  const results: VisualAssetRecord[] = [];
  const stack: string[] = [imagesRoot];
  let visited = 0;

  while (stack.length > 0 && visited < MAX_DISK_SCAN_FILES) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (visited >= MAX_DISK_SCAN_FILES) break;
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!DISK_IMAGE_EXTS.has(ext)) continue;
      visited += 1;

      const relPosix = path.relative(input.projectPath, abs).replace(/\\/g, '/');
      const normKey = normalizePosixRelPath(relPosix);
      const authority = byRelPath.get(normKey);
      // If tracked in SQLite (active, soft-deleted, OR adult_only), NEVER emit as an untracked general disk asset!
      if (authority) {
        continue;
      }

      try {
        const stat = fs.statSync(abs);
        if (!stat.isFile() || stat.size <= 0 || stat.size > 32 * 1024 * 1024) continue;
        const bytes = fs.readFileSync(abs);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const iso = stat.mtime.toISOString();
        results.push({
          assetId: `disk-${sha256.slice(0, 16)}`,
          projectId: input.projectId,
          sha256,
          relativePath: relPosix,
          mimeType: inferMimeFromExt(ext),
          byteLength: stat.size,
          width: 1,
          height: 1,
          originKind: 'imported',
          parentAssetId: null,
          derivationKind: 'root',
          recipeId: null,
          stylePackId: null,
          sourceHash: null,
          promptFingerprint: null,
          rail: 'general',
          blurOverride: 'auto',
          metadataSource: 'none',
          seed: null,
          deletedAt: null,
          createdAt: iso,
          updatedAt: iso,
        });
      } catch {
        // Ignore unreadable transient disk file
      }
    }
  }
  return results;
}

export interface AuthoritativeManuscriptExportContext {
  readonly projectId: string | undefined;
  readonly bookDistributionProfile: ManuscriptBookDistributionProfile;
  readonly exportScope: ManuscriptExportScope | undefined;
  readonly allowAdult: boolean;
  readonly isShowcaseSandbox: boolean;
}

const SHOWCASE_SANDBOX_ID = '00000';

function lookupRegisteredProjectDirSafe(projectId: string | undefined): string | undefined {
  if (!projectId) return undefined;
  try {
    const getById = (
      projectRepositoryMod as { getProjectById?: (id: string) => { path?: string } | undefined }
    ).getProjectById;
    const found = typeof getById === 'function' ? getById(projectId)?.path : undefined;
    return typeof found === 'string' && found.trim().length > 0 ? path.resolve(found) : undefined;
  } catch {
    return undefined;
  }
}

function lookupProjectIdByDirSafe(resolvedProjectPath: string): string | undefined {
  try {
    const getProj = (
      projectRepositoryMod as { getProject?: (dir: string) => { projectId?: string } | undefined }
    ).getProject;
    const id = typeof getProj === 'function' ? getProj(resolvedProjectPath)?.projectId : undefined;
    return typeof id === 'string' && id.trim().length > 0 ? id.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function resolveInlineVisualPathAuthorityByProject(
  projectPath: string,
  projectId?: string,
): {
  projectId: string | undefined;
  byRelPath: ReadonlyMap<string, VisualAssetPathAuthorityState>;
} {
  const pid =
    (typeof projectId === 'string' && projectId.trim() ? projectId.trim() : undefined) ??
    (projectPath?.trim() ? lookupProjectIdByDirSafe(path.resolve(projectPath)) : undefined);
  return {
    projectId: pid,
    byRelPath: pid ? loadProjectVisualPathAuthorityMap(pid).byRelPath : new Map(),
  };
}

function classifyDiskBookProfile(projectDir: string): ManuscriptBookDistributionProfile {
  const resolveExec = (
    showcasePolicyMod as {
      resolveExecutionPolicy?: (input: { projectDir: string }) => { mode: string };
    }
  ).resolveExecutionPolicy;
  if (typeof resolveExec === 'function' && resolveExec({ projectDir }).mode === 'showcase-readonly')
    return 'public_serialized';
  const resolveTrack = (
    showcasePolicyMod as { resolveProjectEffectiveRatingTrack?: (dir: string) => { track: string } }
  ).resolveProjectEffectiveRatingTrack;
  if (typeof resolveTrack !== 'function') return 'public_serialized';
  const decision = resolveTrack(projectDir);
  if (decision.track === 'adult_only') return 'adult_native_r18';
  if (decision.track === 'dual_track_public' || decision.track === 'dual_track_adult')
    return 'dual_track_hybrid';
  return 'public_serialized';
}

/**
 * Main-process single-source whole-book export authority (shared by `visual-export:*` & `manuscript-export:pdf`):
 * - `00000` sandbox & `public_serialized`: ALWAYS Fail-Closed `exportScope: 'public_only'`, `allowAdult: false`.
 * - `dual_track_hybrid`: defaults Fail-Closed `public_only`, allows whole-book `full_archive` ONLY when explicitly requested.
 * - `adult_native_r18`: supports full archive unless caller explicitly requests `public_only`.
 * - Fail-Closed intersection across sender's watched project, registered project dir, and target projectPath.
 */
export function resolveAuthoritativeManuscriptExportContext(input: {
  event?: Electron.IpcMainInvokeEvent;
  projectId?: string;
  projectPath: string;
  requestedExportScope?: ManuscriptExportScope;
}): AuthoritativeManuscriptExportContext {
  const resolvedProjectPath = path.resolve(input.projectPath);
  const projectId =
    (typeof input.projectId === 'string' && input.projectId.trim()
      ? input.projectId.trim()
      : undefined) ?? lookupProjectIdByDirSafe(resolvedProjectPath);

  const resolveExec = (
    showcasePolicyMod as {
      resolveExecutionPolicy?: (arg: {
        event?: Electron.IpcMainInvokeEvent;
        projectId?: string;
        projectPath?: string;
        projectDir?: string;
      }) => { mode: string };
    }
  ).resolveExecutionPolicy;
  if (
    projectId === SHOWCASE_SANDBOX_ID ||
    (typeof resolveExec === 'function' &&
      resolveExec({ event: input.event, projectId, projectPath: resolvedProjectPath }).mode ===
        'showcase-readonly')
  ) {
    return {
      projectId,
      bookDistributionProfile: 'public_serialized',
      exportScope: 'public_only',
      allowAdult: false,
      isShowcaseSandbox: true,
    };
  }

  const candidateDirs: string[] = [];
  const resolveWatched = (
    showcasePolicyMod as {
      resolveSenderWatchedProjectDirSafe?: (ev?: Electron.IpcMainInvokeEvent) => string | undefined;
    }
  ).resolveSenderWatchedProjectDirSafe;
  const watched = typeof resolveWatched === 'function' ? resolveWatched(input.event) : undefined;
  if (watched && watched.trim()) candidateDirs.push(path.resolve(watched));
  const registered = lookupRegisteredProjectDirSafe(projectId);
  if (registered && !candidateDirs.includes(registered)) candidateDirs.push(registered);
  if (!candidateDirs.includes(resolvedProjectPath)) candidateDirs.push(resolvedProjectPath);

  let effectiveProfile: ManuscriptBookDistributionProfile = 'adult_native_r18';
  for (const dir of candidateDirs) {
    if (
      typeof resolveExec === 'function' &&
      resolveExec({ projectDir: dir }).mode === 'showcase-readonly'
    ) {
      return {
        projectId,
        bookDistributionProfile: 'public_serialized',
        exportScope: 'public_only',
        allowAdult: false,
        isShowcaseSandbox: true,
      };
    }
    const dirProfile = classifyDiskBookProfile(dir);
    if (dirProfile === 'public_serialized') {
      effectiveProfile = 'public_serialized';
      break;
    }
    if (dirProfile === 'dual_track_hybrid') {
      effectiveProfile = 'dual_track_hybrid';
    }
  }

  if (effectiveProfile === 'public_serialized') {
    return {
      projectId,
      bookDistributionProfile: 'public_serialized',
      exportScope: 'public_only',
      allowAdult: false,
      isShowcaseSandbox: false,
    };
  }
  if (effectiveProfile === 'dual_track_hybrid') {
    const isFullArchive = input.requestedExportScope === 'full_archive';
    return {
      projectId,
      bookDistributionProfile: 'dual_track_hybrid',
      exportScope: isFullArchive ? 'full_archive' : 'public_only',
      allowAdult: isFullArchive,
      isShowcaseSandbox: false,
    };
  }
  const isExplicitPublic = input.requestedExportScope === 'public_only';
  return {
    projectId,
    bookDistributionProfile: 'adult_native_r18',
    exportScope: input.requestedExportScope,
    allowAdult: !isExplicitPublic,
    isShowcaseSandbox: false,
  };
}

/** Optional disk convention loader when caller does not supply explicit in-memory/DB visual bindings. */
export function readProjectVisualBindingsFromDisk(
  projectPath: string,
): VisualExportProjectBindings {
  for (const filePath of [
    path.join(projectPath, '.closure', 'visual-export-bindings.json'),
    path.join(projectPath, 'assets', 'visual-export-bindings.json'),
  ]) {
    try {
      assertWithinProject(projectPath, filePath);
      if (!fs.existsSync(filePath) || fs.lstatSync(filePath).isSymbolicLink()) continue;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
        return parsed as VisualExportProjectBindings;
    } catch {
      /* Malformed optional bindings file must never break plain-text export */
    }
  }
  return {};
}

/**
 * P0-6: Filters & annotates manuscript visual export bindings against SQLite `closure_visual_assets`
 * truth source + main-process authoritative `allowAdult` rating track.
 */
export function enforceAuthoritativeExportVisualBindings(input: {
  projectId: string | undefined;
  allowAdult: boolean;
  bookDistributionProfile?: ManuscriptBookDistributionProfile;
  exportInput: BuildExportVisualPreflightInput;
}): BuildExportVisualPreflightInput {
  const { byRelPath, byAssetId } = input.projectId
    ? loadProjectVisualPathAuthorityMap(input.projectId)
    : {
        byRelPath: new Map<string, VisualAssetPathAuthorityState>(),
        byAssetId: new Map<string, VisualAssetPathAuthorityState>(),
      };

  // Fail-Closed: when main process says !allowAdult, force publicOnlyRedaction=true and
  // exportScope='public_only' so adult_only & force_blur assets can NEVER leak in public exports.
  const prevVisOpts = input.exportInput.visualOptions;
  const enforcedVisualOptions = !input.allowAdult
    ? { ...(prevVisOpts ?? {}), publicOnlyRedaction: true }
    : input.exportInput.exportScope === 'full_archive' &&
        prevVisOpts?.publicOnlyRedaction === undefined
      ? { ...(prevVisOpts ?? {}), publicOnlyRedaction: false }
      : prevVisOpts;
  const enforcedPublicRedaction =
    !input.allowAdult ||
    input.exportInput.exportScope === 'public_only' ||
    (enforcedVisualOptions?.publicOnlyRedaction ??
      input.exportInput.exportScope !== 'full_archive');

  const sanitizeAsset = (
    asset: VisualExportBindingAssetInput | null | undefined,
  ): VisualExportBindingAssetInput | null => {
    if (!asset || typeof asset !== 'object' || Array.isArray(asset)) return null;
    const cleanRel = normalizeSafeVisualRelPath(asset.relativePath);
    if (!cleanRel) return null;
    const normRel = cleanRel.toLowerCase();
    const authByAsset =
      typeof asset.assetId === 'string' && asset.assetId ? byAssetId.get(asset.assetId) : undefined;
    const authByRel = byRelPath.get(normRel);
    if (authByAsset && normalizePosixRelPath(authByAsset.relativePath) !== normRel) return null;
    if (
      (authByAsset && authByAsset.deletedAt !== null) ||
      (authByRel && authByRel.deletedAt !== null)
    )
      return null;
    const isForceBlur =
      authByAsset?.blurOverride === 'force_blur' ||
      authByRel?.blurOverride === 'force_blur' ||
      asset.blurOverride === 'force_blur';
    if (enforcedPublicRedaction && isForceBlur) return null;
    const isAuthoritativelyAdult =
      authByAsset?.rail === 'adult_only' ||
      authByRel?.rail === 'adult_only' ||
      asset.adultOnly === true;
    return {
      ...asset,
      relativePath: cleanRel,
      ...(isAuthoritativelyAdult ? { adultOnly: true } : {}),
      ...(isForceBlur ? { blurOverride: 'force_blur' as const } : {}),
    };
  };
  const sanitizeList = <T extends { readonly asset: VisualExportBindingAssetInput }>(
    items?: readonly T[],
  ): T[] | undefined =>
    Array.isArray(items)
      ? items
          .map((item) => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
            const clean = sanitizeAsset(item.asset);
            return clean ? { ...item, asset: clean } : null;
          })
          .filter((item): item is T => item !== null)
      : undefined;

  const rawBindings =
    input.exportInput.bindings ??
    (input.exportInput.projectPath
      ? readProjectVisualBindingsFromDisk(input.exportInput.projectPath)
      : undefined);
  let nextBindings: VisualExportProjectBindings | undefined = rawBindings;
  if (rawBindings) {
    const nextVolumes = Array.isArray(rawBindings.volumes)
      ? rawBindings.volumes
          .filter((vol): vol is NonNullable<typeof vol> =>
            Boolean(vol && typeof vol === 'object' && !Array.isArray(vol)),
          )
          .map((vol) => ({
            ...vol,
            ...(vol.cover !== undefined ? { cover: sanitizeAsset(vol.cover) } : {}),
          }))
      : undefined;
    const nextChapterIllustrations = sanitizeList(rawBindings.chapterIllustrations);
    const nextCharacterGallery = sanitizeList(rawBindings.characterGallery);
    const nextAtlasInserts = sanitizeList(rawBindings.atlasInserts);
    nextBindings = {
      ...rawBindings,
      ...(rawBindings.cover !== undefined ? { cover: sanitizeAsset(rawBindings.cover) } : {}),
      ...(nextVolumes !== undefined ? { volumes: nextVolumes } : {}),
      ...(nextChapterIllustrations !== undefined
        ? { chapterIllustrations: nextChapterIllustrations }
        : {}),
      ...(nextCharacterGallery !== undefined ? { characterGallery: nextCharacterGallery } : {}),
      ...(nextAtlasInserts !== undefined ? { atlasInserts: nextAtlasInserts } : {}),
    };
  }

  return {
    ...input.exportInput,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    authoritativeAllowAdult: input.allowAdult,
    visualPathAuthority: byRelPath,
    ...(input.bookDistributionProfile
      ? { bookDistributionProfile: input.bookDistributionProfile }
      : {}),
    ...(nextBindings !== undefined ? { bindings: nextBindings } : {}),
    ...(enforcedVisualOptions !== undefined ? { visualOptions: enforcedVisualOptions } : {}),
    ...(!input.allowAdult ? { exportScope: 'public_only' as const } : {}),
  };
}

const FORBIDDEN_INTERNAL_ASSET_SEGMENTS = new Set(['.git', '.closure', '.orison']);

/**
 * Resolves symlinks (including dangling symlinks & deepest existing ancestor)
 * so non-existent target files cannot escape into `.git/`, `.closure/`, `.orison/`, `settings/`, or outside project root.
 */
export function resolveRealPathWithAncestors(targetPath: string, depth = 0): string {
  if (depth > 16) throw new Error(`符号链接层级过深，已拒绝访问：${path.resolve(targetPath)}`);
  const abs = path.resolve(targetPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    const suffix: string[] = [];
    let current = abs;
    for (;;) {
      try {
        if (fs.lstatSync(current).isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(current);
          const resolvedLink = path.isAbsolute(linkTarget)
            ? linkTarget
            : path.resolve(path.dirname(current), linkTarget);
          return resolveRealPathWithAncestors(
            suffix.length > 0 ? path.join(resolvedLink, ...suffix) : resolvedLink,
            depth + 1,
          );
        }
      } catch {
        /* non-existent */
      }
      const parent = path.dirname(current);
      if (parent === current) return abs;
      suffix.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(fs.realpathSync(current), ...suffix);
      } catch {
        /* walk up */
      }
    }
  }
}

/**
 * Validates `visual-studio:asset-import` `relativePath`: rejects absolute paths, drive letters,
 * `..`, NUL bytes, `.git`/`.closure`/`.orison` internal segments, and out-of-project symlinks.
 */
export function assertValidProjectAssetRelativePath(
  rawRelPath: string,
  projectDir?: string,
): string {
  const trimmed = normalizeUnicodePath(rawRelPath.trim());
  const unix = trimmed.replace(/\\/g, '/');
  if (
    !trimmed ||
    unix.includes('\0') ||
    path.isAbsolute(trimmed) ||
    /^[a-zA-Z]:/.test(trimmed) ||
    unix.startsWith('/')
  ) {
    throw new Error(
      `VISUAL_ASSET_INVALID_PATH: 视觉资产路径必须为项目内合法相对路径（${rawRelPath}）。`,
    );
  }
  const rawSegments = unix.split('/');
  if (rawSegments.some((seg) => seg === '..')) {
    throw new Error(
      `VISUAL_ASSET_INVALID_PATH: 视觉资产路径禁止包含上级目录穿越段（${rawRelPath}）。`,
    );
  }
  const normSegments = rawSegments.filter((seg) => seg.length > 0 && seg !== '.');
  if (normSegments.length === 0) {
    throw new Error(`VISUAL_ASSET_INVALID_PATH: 视觉资产相对路径为空（${rawRelPath}）。`);
  }
  for (const seg of normSegments) {
    if (FORBIDDEN_INTERNAL_ASSET_SEGMENTS.has(seg.toLowerCase())) {
      throw new Error(
        `VISUAL_ASSET_FORBIDDEN_PATH: 视觉资产路径禁止指向受保护内部目录（${seg}）。`,
      );
    }
  }
  const normalizedRel = normSegments.join('/');
  if (projectDir && projectDir.trim()) {
    const resolvedProject = path.resolve(projectDir);
    const absTarget = path.resolve(resolvedProject, normalizedRel);
    assertStrictlyInside(resolvedProject, absTarget);
    if (fs.existsSync(absTarget) && fs.lstatSync(absTarget).isSymbolicLink()) {
      throw new Error(
        `VISUAL_ASSET_SYMLINK_FORBIDDEN: 视觉资产禁止为符号链接（${normalizedRel}）。`,
      );
    }
    const realProject = resolveRealPathWithAncestors(resolvedProject);
    const realTarget = resolveRealPathWithAncestors(absTarget);
    const realRel = path.relative(realProject, realTarget);
    if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new Error(
        `VISUAL_ASSET_SYMLINK_ESCAPE: 视觉资产真实路径越出项目根目录（${normalizedRel}）。`,
      );
    }
    for (const seg of realRel.replace(/\\/g, '/').split('/')) {
      if (FORBIDDEN_INTERNAL_ASSET_SEGMENTS.has(seg.toLowerCase())) {
        throw new Error(
          `VISUAL_ASSET_FORBIDDEN_PATH: 视觉资产真实路径落入受保护内部目录（${seg}）。`,
        );
      }
    }
  }
  return normalizedRel;
}

export interface SanitizedPosterRenderSlot {
  readonly subjectId: string;
  readonly label: string;
  readonly relativePath: string | null;
  readonly avatarMode: 'authored' | 'history_stage' | 'belief_disguise' | 'text_only';
}

/**
 * BLOCKER #1 & P1 #5: Validates any renderer-supplied poster avatar `relativePath` / `assetId`
 * against project boundary (`assertWithinProject`), SQLite `closure_visual_assets` soft-delete
 * status, and main-process authoritative `allowAdult` rating track.
 * Returns normalized relative path if authorized, or `null` (Fail-Closed).
 */
export function authorizePosterAvatarPath(input: {
  projectPath?: string;
  allowAdult: boolean;
  publicOnlyRedaction?: boolean;
  authority: {
    byRelPath: Map<string, VisualAssetPathAuthorityState>;
    byAssetId: Map<string, VisualAssetPathAuthorityState>;
  };
  relativePath?: string | null;
  assetId?: string | null;
}): string | null {
  const rawRel = typeof input.relativePath === 'string' ? input.relativePath.trim() : '';
  const rawAssetId = typeof input.assetId === 'string' ? input.assetId.trim() : '';
  const authByAsset = rawAssetId ? input.authority.byAssetId.get(rawAssetId) : undefined;
  const candidateRel = rawRel || authByAsset?.relativePath || '';
  if (!candidateRel) return null;

  const unixRel = candidateRel.replace(/\\/g, '/');
  if (
    unixRel.includes('\0') ||
    path.isAbsolute(candidateRel) ||
    /^[a-zA-Z]:/.test(candidateRel) ||
    unixRel.startsWith('/') ||
    unixRel.split('/').some((seg) => seg === '..')
  ) {
    return null;
  }

  if (input.projectPath) {
    try {
      assertWithinProject(input.projectPath, path.resolve(input.projectPath, candidateRel));
    } catch {
      return null;
    }
  }

  const normCandidate = normalizePosixRelPath(candidateRel);
  if (
    authByAsset &&
    rawRel &&
    normalizePosixRelPath(authByAsset.relativePath) !== normalizePosixRelPath(rawRel)
  )
    return null;
  const authByRel = input.authority.byRelPath.get(normCandidate);
  if (
    (authByAsset && authByAsset.deletedAt !== null) ||
    (authByRel && authByRel.deletedAt !== null)
  )
    return null;
  if ((authByAsset?.rail === 'adult_only' || authByRel?.rail === 'adult_only') && !input.allowAdult)
    return null;
  if (
    (input.publicOnlyRedaction !== false || !input.allowAdult) &&
    (authByAsset?.blurOverride === 'force_blur' || authByRel?.blurOverride === 'force_blur')
  ) {
    return null;
  }
  return unixRel;
}

/**
 * BLOCKER #1 & P1 #5: Builds a sanitized lookup of subject/node -> authorized `relativePath`
 * from renderer-supplied `slots` / `nodes`, and sanitizes `nodes` / `slots` before poster
 * metadata assembly and image rendering.
 */
export function sanitizePosterExportInputs(input: {
  projectId: string;
  projectPath?: string;
  allowAdult: boolean;
  publicOnlyRedaction?: boolean;
  rawNodes?: unknown;
  rawSlots?: unknown;
}): {
  sanitizedNodes: Array<Record<string, unknown>>;
  sanitizedSlots: Array<{
    subjectId: string;
    label: string;
    assetId: string | null;
    relativePath: string | null;
    sha256: string | null;
    avatarMode: 'authored' | 'history_stage' | 'belief_disguise' | 'text_only';
    stageId?: string;
    personaId?: string;
    maskedForPov?: boolean;
    isAuthorOnlySecret?: boolean;
  }>;
  authorizedPathByKey: Map<string, string>;
} {
  const authority = loadProjectVisualPathAuthorityMap(input.projectId);
  const authorizedPathByKey = new Map<string, string>();
  const registerKey = (key: unknown, authorizedPath: string | null) => {
    if (!authorizedPath || typeof key !== 'string' || !key.trim()) return;
    authorizedPathByKey.set(key.trim(), authorizedPath);
  };

  const rawNodesArr = Array.isArray(input.rawNodes) ? input.rawNodes : [];
  const sanitizedNodes: Array<Record<string, unknown>> = rawNodesArr.map((item, idx) => {
    const rec =
      item && typeof item === 'object' && !Array.isArray(item)
        ? { ...(item as Record<string, unknown>) }
        : {};
    const avatarObj =
      rec.avatar && typeof rec.avatar === 'object' && !Array.isArray(rec.avatar)
        ? ({ ...(rec.avatar as Record<string, unknown>) } as Record<string, unknown>)
        : null;
    const rawRel =
      typeof avatarObj?.relativePath === 'string'
        ? avatarObj.relativePath
        : typeof rec.relativePath === 'string'
          ? rec.relativePath
          : null;
    const rawAssetId =
      typeof avatarObj?.assetId === 'string'
        ? avatarObj.assetId
        : typeof rec.assetId === 'string'
          ? rec.assetId
          : null;
    const safeRel = authorizePosterAvatarPath({
      projectPath: input.projectPath,
      allowAdult: input.allowAdult,
      publicOnlyRedaction: input.publicOnlyRedaction,
      authority,
      relativePath: rawRel,
      assetId: rawAssetId,
    });
    const nodeId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `node-${idx + 1}`;
    const cardId =
      typeof rec.assetCardId === 'string' && rec.assetCardId.trim()
        ? rec.assetCardId.trim()
        : typeof rec.characterId === 'string' && rec.characterId.trim()
          ? rec.characterId.trim()
          : nodeId;
    registerKey(nodeId, safeRel);
    registerKey(cardId, safeRel);
    registerKey(rawAssetId, safeRel);

    rec.id = nodeId;
    rec.assetCardId = cardId;
    rec.label = String(rec.label ?? rec.name ?? rec.displayName ?? `Character ${idx + 1}`);
    if (safeRel) {
      rec.relativePath = safeRel;
      if (avatarObj) {
        rec.avatar = { ...avatarObj, relativePath: safeRel };
      } else if (typeof rec.sha256 === 'string' && typeof rec.assetId === 'string') {
        rec.avatar = {
          assetId: rec.assetId,
          version: 1,
          useRevision: 1,
          relativePath: safeRel,
          sha256: rec.sha256,
        };
      }
    } else {
      rec.relativePath = null;
      rec.avatar = undefined;
    }
    return rec;
  });

  const rawSlotsArr = Array.isArray(input.rawSlots) ? input.rawSlots : [];
  const sourceForSlots = rawSlotsArr.length > 0 ? rawSlotsArr : sanitizedNodes;
  const sanitizedSlots = sourceForSlots.map((item, idx) => {
    const rec =
      item && typeof item === 'object' && !Array.isArray(item)
        ? (item as Record<string, unknown>)
        : {};
    const subjectId = String(
      rec.subjectId ?? rec.assetCardId ?? rec.id ?? rec.characterId ?? `node-${idx + 1}`,
    );
    const label = String(rec.label ?? rec.name ?? rec.displayName ?? `Character ${idx + 1}`);
    const rawAssetId = typeof rec.assetId === 'string' ? rec.assetId : null;
    const rawRel = typeof rec.relativePath === 'string' ? rec.relativePath : null;
    const safeRel = authorizePosterAvatarPath({
      projectPath: input.projectPath,
      allowAdult: input.allowAdult,
      publicOnlyRedaction: input.publicOnlyRedaction,
      authority,
      relativePath: rawRel,
      assetId: rawAssetId,
    });
    registerKey(subjectId, safeRel);
    registerKey(rawAssetId, safeRel);
    const rawMode = rec.avatarMode;
    const validMode: SanitizedPosterRenderSlot['avatarMode'] =
      rawMode === 'authored' ||
      rawMode === 'history_stage' ||
      rawMode === 'belief_disguise' ||
      rawMode === 'text_only'
        ? rawMode
        : 'authored';
    return {
      subjectId,
      label,
      assetId: safeRel ? rawAssetId : null,
      relativePath: safeRel,
      sha256: safeRel && typeof rec.sha256 === 'string' ? rec.sha256 : null,
      avatarMode: safeRel ? validMode : ('text_only' as const),
      ...(typeof rec.stageId === 'string' ? { stageId: rec.stageId } : {}),
      ...(typeof rec.personaId === 'string' ? { personaId: rec.personaId } : {}),
      ...(typeof rec.maskedForPov === 'boolean' ? { maskedForPov: rec.maskedForPov } : {}),
      ...(typeof rec.isAuthorOnlySecret === 'boolean'
        ? { isAuthorOnlySecret: rec.isAuthorOnlySecret }
        : {}),
    };
  });

  return { sanitizedNodes, sanitizedSlots, authorizedPathByKey };
}

/** P1 #5: Maps CharacterGraphPosterAvatarEntry[] to render slots with authorized `relativePath` backfill. */
export function buildCharacterGraphPosterRenderSlots(
  entries: readonly {
    readonly nodeId: string;
    readonly assetCardId: string;
    readonly label: string;
    readonly sourceKind: string;
    readonly avatar: { readonly relativePath?: string } | null;
  }[],
  authorizedPathByKey: ReadonlyMap<string, string>,
  includeAvatars = true,
): SanitizedPosterRenderSlot[] {
  return entries.map((entry) => {
    const suppressed =
      !includeAvatars ||
      entry.sourceKind === 'text_only' ||
      entry.sourceKind === 'suppressed_spoiler';
    const resolvedRel = suppressed
      ? null
      : (entry.avatar?.relativePath ??
        authorizedPathByKey.get(entry.assetCardId) ??
        authorizedPathByKey.get(entry.nodeId) ??
        null);
    return {
      subjectId: entry.assetCardId,
      label: entry.label,
      relativePath: resolvedRel,
      avatarMode:
        suppressed || !resolvedRel
          ? 'text_only'
          : entry.sourceKind === 'history_stage'
            ? 'history_stage'
            : entry.sourceKind === 'belief_disguise'
              ? 'belief_disguise'
              : 'authored',
    };
  });
}
