/**
 * Shell-side Fail-Closed dual-track path & SQLite adult-resource lookup helpers.
 * Re-exports pure frontmatter/block/JSON sanitizers from `./restrictedJsonPruner`.
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { foldPathForDenyOrKey, normalizeUnicodePath } from '@closure/shared-contracts';
import {
  readProjectDocumentRecordSyncViaPort,
  readProjectDocumentSnapshotSyncViaPort,
} from './projectDocumentReaderPort';
import {
  ADULT_ONLY_BLOCK_MARKER,
  DEFAULT_ADULT_FRONTMATTER_OPTS,
  hasAdultRestrictedTextContent,
  hasRestrictedFrontmatterFileSync,
  normLowerStr,
  recordContainsAdultSignal,
} from './restrictedJsonPruner';

export {
  hasAdultRestrictedTextContent,
  hasRestrictedFrontmatterDocument,
  hasRestrictedFrontmatterFileSync,
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
  stripRestrictedTextBlocks,
  valueContainsAdultSignal,
  type RestrictedSanitizeOptions,
} from './restrictedJsonPruner';

export function normalizeRelPathPreserveCase(relPath: string): string {
  const replaced = normalizeUnicodePath(relPath.trim()).replaceAll('\\', '/').replace(/^\/+/, '');
  if (!replaced) return '';
  const normalized = path.posix.normalize(replaced).replace(/^\.\//, '').replace(/^\/+/, '');
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return '';
  return normalized;
}

export function normalizeComparableRelPath(relPath: string): string {
  const preserved = normalizeRelPathPreserveCase(relPath);
  return process.platform !== 'linux' ? preserved.toLowerCase() : preserved;
}

/**
 * Matches adult-only relative path conventions (aligned with `catalogRepository.ts`).
 * Always folds case for Fail-Closed dual-track isolation across all platforms.
 */
export function isRestrictedAdultRelativePath(relPath: string): boolean {
  const norm = normalizeRelPathPreserveCase(relPath).toLowerCase();
  if (!norm) return false;
  for (const seg of norm.split('/')) {
    if (!seg) continue;
    if (seg === 'r18' || seg.startsWith('r18.')) return true;
    if (
      seg.includes('[adult_only]') ||
      seg.includes('adult_only') ||
      seg.includes('internal_unlocked') ||
      seg.includes('尺度轨r18')
    ) {
      return true;
    }
  }
  return false;
}

export interface ProjectDbLookupDeps {
  getDb: () => { prepare: (sql: string) => { all: (param: string) => unknown[] } };
  getProject: (
    key: string,
  ) => { projectId?: string; path?: string; localFingerprint?: string } | undefined;
  listProjects?: () => Array<{ projectId?: string; path?: string; localFingerprint?: string }>;
  warn?: (meta: Record<string, unknown>, message: string) => void;
}

function normFsKey(p: string): string {
  // sync-fs-allow: moved-security-guard
  const target = existsSync(p) ? realpathSync.native(path.resolve(p)) : path.resolve(p);
  return foldPathForDenyOrKey(target);
}

function resolveProjectIdSafe(
  rawProjectDir: string,
  projectRoot: string,
  deps: ProjectDbLookupDeps,
): string | undefined {
  try {
    const direct =
      deps.getProject(rawProjectDir) ??
      deps.getProject(path.resolve(rawProjectDir)) ??
      deps.getProject(projectRoot) ??
      deps.getProject(path.resolve(projectRoot));
    if (direct?.projectId) return direct.projectId;
    if (typeof deps.listProjects === 'function') {
      const rootKey = normFsKey(projectRoot);
      const matched = deps.listProjects().find((item) => {
        const candidate = item.path ?? item.localFingerprint;
        return (
          typeof candidate === 'string' && candidate.length > 0 && normFsKey(candidate) === rootKey
        );
      });
      if (matched?.projectId) return matched.projectId;
    }
  } catch {
    // ignore project lookup errors; caller degrades safely
  }
  return undefined;
}

const DERIVED_MEDIA_ID_PREFIX = 'derived-media-id:';
const DERIVED_MEDIA_PATH_RE = /^materials\/\.derived\/\.media\/([^/]+)(?:\/|$)/i;

function registerPathAndRealpathKeys(keys: Set<string>, projectRoot: string, rawRel: string): void {
  const preserveCase = normalizeRelPathPreserveCase(rawRel);
  const norm = normalizeComparableRelPath(preserveCase);
  if (!norm) return;
  keys.add(norm);
  if (/\.[a-z0-9]+$/i.test(norm) && !/\.md$/i.test(norm)) {
    const derived = norm.replace(/\.[^/.]+$/, '.md');
    if (derived) keys.add(derived);
  }
  try {
    const abs = path.resolve(projectRoot, preserveCase);
    // sync-fs-allow: moved-security-guard
    if (existsSync(abs)) {
      // sync-fs-allow: moved-security-guard
      const realAbs = realpathSync.native(abs);
      const realRel = normalizeComparableRelPath(path.relative(projectRoot, realAbs));
      if (realRel) keys.add(realRel);
    }
  } catch {
    // ignore realpath failures for absent/dangling entries
  }
}

/**
 * Queries SQLite `closure_material` for `rating_scope = 'adult_only'` paths & IDs in this project.
 */
export function collectProjectAdultMaterialRelKeys(
  rawProjectDir: string,
  projectRoot: string,
  deps: ProjectDbLookupDeps,
): Set<string> {
  const keys = new Set<string>();
  const projectId = resolveProjectIdSafe(rawProjectDir, projectRoot, deps);
  if (!projectId) return keys;
  try {
    const db = deps.getDb();
    const rows = db
      .prepare(
        "SELECT material_id, source_path, provenance_json FROM closure_material WHERE scope = 'project' AND project_id = ? AND rating_scope = 'adult_only'",
      )
      .all(projectId) as Array<{
      material_id?: string | null;
      source_path?: string | null;
      provenance_json?: string | null;
    }>;
    for (const row of rows) {
      if (typeof row?.material_id === 'string' && row.material_id.trim()) {
        keys.add(`${DERIVED_MEDIA_ID_PREFIX}${row.material_id.trim().toLowerCase()}`);
      }
      if (typeof row?.source_path === 'string' && row.source_path.trim()) {
        const sp = row.source_path.trim();
        registerPathAndRealpathKeys(keys, projectRoot, sp);
        if (!normalizeComparableRelPath(sp).startsWith('materials/')) {
          registerPathAndRealpathKeys(keys, projectRoot, `materials/${sp}`);
        }
      }
      if (typeof row?.provenance_json === 'string' && row.provenance_json.trim()) {
        try {
          const prov = JSON.parse(row.provenance_json) as Record<string, unknown>;
          if (typeof prov.sourcePath === 'string')
            registerPathAndRealpathKeys(keys, projectRoot, prov.sourcePath);
          if (typeof prov.derivedPath === 'string')
            registerPathAndRealpathKeys(keys, projectRoot, prov.derivedPath);
        } catch {
          // ignore malformed provenance JSON
        }
      }
    }
  } catch (err) {
    deps.warn?.(
      { err: err instanceof Error ? err.message : String(err), projectId },
      'dual-track: closure_material adult_only lookup failed; degrading to path/frontmatter guard',
    );
  }
  return keys;
}

/**
 * Queries SQLite `closure_visual_assets` for `rating_scope = 'adult_only'` relative paths in this project.
 */
export function collectProjectAdultVisualAssetRelKeys(
  rawProjectDir: string,
  projectRoot: string,
  deps: ProjectDbLookupDeps,
): Set<string> {
  const keys = new Set<string>();
  const projectId = resolveProjectIdSafe(rawProjectDir, projectRoot, deps);
  if (!projectId) return keys;
  try {
    const db = deps.getDb();
    const rows = db
      .prepare(
        "SELECT relative_path FROM closure_visual_assets WHERE project_id = ? AND rating_scope = 'adult_only'",
      )
      .all(projectId) as Array<{ relative_path?: string | null }>;
    for (const row of rows) {
      if (typeof row?.relative_path === 'string' && row.relative_path.trim()) {
        registerPathAndRealpathKeys(keys, projectRoot, row.relative_path.trim());
      }
    }
  } catch (err) {
    deps.warn?.(
      { err: err instanceof Error ? err.message : String(err), projectId },
      'dual-track: closure_visual_assets adult_only lookup failed; degrading to path guard',
    );
  }
  return keys;
}

function matchesRelOrDerivedMediaKey(rel: string, keySet: ReadonlySet<string>): boolean {
  if (!rel) return false;
  if (keySet.has(rel)) return true;
  const mediaMatch = rel.match(DERIVED_MEDIA_PATH_RE);
  return Boolean(
    mediaMatch?.[1] && keySet.has(`${DERIVED_MEDIA_ID_PREFIX}${mediaMatch[1].toLowerCase()}`),
  );
}

export function isTargetPathInAdultKeySet(
  rawProjectDir: string,
  projectRoot: string,
  fullPath: string,
  keySet: ReadonlySet<string>,
): boolean {
  if (keySet.size === 0) return false;
  const lexicalRel = normalizeComparableRelPath(
    path.relative(path.resolve(rawProjectDir), path.resolve(fullPath)),
  );
  if (matchesRelOrDerivedMediaKey(lexicalRel, keySet)) return true;
  // sync-fs-allow: moved-security-guard
  const resolvedTarget = existsSync(fullPath)
    ? // sync-fs-allow: moved-security-guard
      realpathSync.native(fullPath)
    : path.resolve(fullPath);
  const realRel = normalizeComparableRelPath(path.relative(projectRoot, resolvedTarget));
  return matchesRelOrDerivedMediaKey(realRel, keySet);
}

/**
 * Single-source non-chapter adult file detector.
 */
export function isProjectFileAdultRestricted(input: {
  projectDir: string;
  projectRoot: string;
  fullPath: string;
  resolvedPath: string;
  getAdultMaterialKeys: () => ReadonlySet<string>;
  getAdultVisualKeys?: () => ReadonlySet<string>;
  shouldCheckDb?: boolean;
}): boolean {
  const lexicalRel = normalizeComparableRelPath(
    path.relative(path.resolve(input.projectDir), path.resolve(input.fullPath)),
  );
  const realRel = normalizeComparableRelPath(path.relative(input.projectRoot, input.resolvedPath));
  if (isRestrictedAdultRelativePath(lexicalRel) || isRestrictedAdultRelativePath(realRel))
    return true;
  const checkDb =
    input.shouldCheckDb ??
    (/^(?:materials|research|references|inbox|assets|images|visual|studio)\//i.test(lexicalRel) ||
      /^(?:materials|research|references|inbox|assets|images|visual|studio)\//i.test(realRel) ||
      // sync-fs-allow: moved-security-guard
      existsSync(path.join(input.projectRoot, 'project.yaml')));
  if (
    checkDb &&
    isTargetPathInAdultKeySet(
      input.projectDir,
      input.projectRoot,
      input.fullPath,
      input.getAdultMaterialKeys(),
    )
  ) {
    return true;
  }
  if (
    checkDb &&
    input.getAdultVisualKeys &&
    isTargetPathInAdultKeySet(
      input.projectDir,
      input.projectRoot,
      input.fullPath,
      input.getAdultVisualKeys(),
    )
  ) {
    return true;
  }
  return (
    // sync-fs-allow: moved-security-guard
    existsSync(input.resolvedPath) &&
    hasRestrictedFrontmatterFileSync(input.resolvedPath, DEFAULT_ADULT_FRONTMATTER_OPTS)
  );
}

export function resolveRealPathWithAncestors(targetPath: string): string {
  const abs = path.resolve(targetPath);
  // sync-fs-allow: moved-security-guard
  if (existsSync(abs)) {
    try {
      // sync-fs-allow: moved-security-guard
      return realpathSync.native(abs);
    } catch {
      return abs;
    }
  }
  const suffix: string[] = [];
  let current = abs;
  while (true) {
    const parent = path.dirname(current);
    if (parent === current) return abs;
    suffix.unshift(path.basename(current));
    current = parent;
    // sync-fs-allow: moved-security-guard
    if (existsSync(current)) {
      try {
        // sync-fs-allow: moved-security-guard
        return path.join(realpathSync.native(current), ...suffix);
      } catch {
        return abs;
      }
    }
  }
}

export function isWriteTargetAdultRestricted(input: {
  projectDir: string;
  projectRoot: string;
  filePath: string;
  fullPath: string;
  resolvedPath: string;
  relPosix: string;
  content: string;
  dbDeps: ProjectDbLookupDeps;
}): boolean {
  if (
    isRestrictedAdultRelativePath(input.filePath) ||
    isRestrictedAdultRelativePath(input.relPosix) ||
    hasAdultRestrictedTextContent(input.content)
  ) {
    return true;
  }
  let matKeys: Set<string> | undefined;
  let visKeys: Set<string> | undefined;
  return isProjectFileAdultRestricted({
    projectDir: input.projectDir,
    projectRoot: input.projectRoot,
    fullPath: input.fullPath,
    resolvedPath: input.resolvedPath,
    getAdultMaterialKeys: () =>
      (matKeys ??= collectProjectAdultMaterialRelKeys(
        input.projectDir,
        input.projectRoot,
        input.dbDeps,
      )),
    getAdultVisualKeys: () =>
      (visKeys ??= collectProjectAdultVisualAssetRelKeys(
        input.projectDir,
        input.projectRoot,
        input.dbDeps,
      )),
  });
}

/**
 * Checks whether `project.yaml` contains adult-only chapters, cards, or markers when `!allowAdult`.
 */
export function isProjectYamlAdultRestricted(projectDir: string): boolean {
  const resolvedDir = path.resolve(projectDir);
  try {
    const snapshot = readProjectDocumentSnapshotSyncViaPort(resolvedDir, {
      includeRawTexts: true,
      throwOnError: true,
    });
    if (!snapshot) return false;
    const adultCategories = new Set<string>();
    const schemaPath = path.resolve(resolvedDir, 'settings', 'card-schema.yaml');
    // sync-fs-allow: moved-security-guard
    if (existsSync(schemaPath)) {
      try {
        const schemaDoc = yaml.parse(
          // sync-fs-allow: moved-security-guard
          readFileSync(schemaPath, 'utf8').replace(/^\uFEFF/, ''),
        ) as Record<string, unknown> | null;
        const cats = Array.isArray(schemaDoc?.customCategories) ? schemaDoc.customCategories : [];
        for (const cat of cats) {
          if (
            cat &&
            typeof cat === 'object' &&
            (cat as Record<string, unknown>).adultOnly === true
          ) {
            const id = normLowerStr((cat as Record<string, unknown>).id);
            if (id) adultCategories.add(id);
          }
        }
      } catch {
        // ignore schema parse error
      }
    }
    if (ADULT_ONLY_BLOCK_MARKER.test(snapshot.rawRootText)) return true;
    if (
      snapshot.rawShardTexts &&
      Object.values(snapshot.rawShardTexts).some(
        (raw) => typeof raw === 'string' && ADULT_ONLY_BLOCK_MARKER.test(raw),
      )
    ) {
      return true;
    }
    return recordContainsAdultSignal(snapshot.doc, adultCategories);
  } catch {
    return true; // Fail-Closed on unreadable project.yaml or canon shards
  }
}

/**
 * Extracts lowercased titles for restricted chapter/episode IDs from `project.yaml`.
 */
export function collectRestrictedTitlesFromProjectYaml(
  projectDir: string,
  restrictedIds: ReadonlySet<string>,
): string[] {
  if (restrictedIds.size === 0) return [];
  const out: string[] = [];
  try {
    const doc = readProjectDocumentRecordSyncViaPort(path.resolve(projectDir));
    if (!doc) return [];
    const novel =
      doc.novel && typeof doc.novel === 'object'
        ? (doc.novel as Record<string, unknown>)
        : undefined;
    const items = [
      ...(Array.isArray(novel?.chapters) ? novel.chapters : []),
      ...(Array.isArray(doc.episode_outlines) ? doc.episode_outlines : []),
    ];
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id = normLowerStr(rec.id);
      const title = normLowerStr(rec.title);
      if (id && restrictedIds.has(id) && title && title.length >= 2) out.push(title);
    }
  } catch {
    // ignore parse errors
  }
  return out;
}
