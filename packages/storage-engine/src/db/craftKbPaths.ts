import {
  foldPathForDenyOrKey,
  isMacosSystemJunkName,
  type CraftKbRatingScope,
} from '@closure/shared-contracts';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import {
  deriveCraftId,
  extractCraftName,
  normalizeCraftRatingScope,
  parseCraftMd,
} from './craftMd';
import { getLogger } from '@closure/shell-core/logger';
import {
  CRAFT_SEARCHABLE_SKILL_IDS,
  SKILL_REF_DEFAULT_META,
  SKILL_REF_FILE_META,
  type CraftSearchableSkillId,
} from './skillRefMetadata';

export { CRAFT_SEARCHABLE_SKILL_IDS, type CraftSearchableSkillId };

/**
 * Craft KB & bundled skills file-system locations (Story 2.1 + Wave 10).
 *
 * Mirrors the Closure global-directory convention (`~/.orison/{data,logs,
 * model,user}/`): the writable craft KB lives at `~/.orison/craft-kb/`.
 * A bundled read-only seed directory (`process.resourcesPath/craft-kb/` in
 * packaged apps, or dev fallback `apps/desktop/client/shell/resources/craft-kb`)
 * holds the 34 curated seeds (32 general + 2 adult_only); user docs in
 * `~/.orison/craft-kb/` (including `overlays/`, `research/`, `decon/`) OVERRIDE
 * bundled docs of the same craft_id.
 */

const BUNDLED_LOCALES_DIR_NAME = 'locales';
const BUNDLED_LOCALES_EXCLUDE: ReadonlySet<string> = new Set([BUNDLED_LOCALES_DIR_NAME]);

export const CRAFT_KB_SUPPORTED_LOCALES = [
  'zh-CN',
  'zh-TW',
  'en-US',
  'ja-JP',
  'ko-KR',
  'es-ES',
  'fr-FR',
  'de-DE',
  'pt-BR',
  'ru-RU',
] as const;

export type CraftKbLocale = (typeof CRAFT_KB_SUPPORTED_LOCALES)[number];

const CRAFT_KB_LOCALE_SET = new Set<string>(CRAFT_KB_SUPPORTED_LOCALES);

let userDirOverride: string | null = null;
let bundledDirOverride: string | null | undefined = undefined;
let bundledSkillsDirOverride: string | null | undefined = undefined;
let activeCraftKbLocale: CraftKbLocale = 'zh-CN';

/**
 * Normalize a BCP-47 / app locale tag into one of the 10 Closure craft-kb locales.
 * Empty/unknown values default to `zh-CN` when unset or `en-US` for unrecognized non-Chinese tags.
 */
export function normalizeCraftKbLocale(rawLocale?: string | null): CraftKbLocale {
  if (!rawLocale || typeof rawLocale !== 'string') return 'zh-CN';
  const trimmed = rawLocale.trim();
  if (!trimmed || trimmed.toLowerCase() === 'system') return 'zh-CN';
  if (CRAFT_KB_LOCALE_SET.has(trimmed)) return trimmed as CraftKbLocale;

  const lower = trimmed.toLowerCase().replace(/_/g, '-');
  if (lower.startsWith('zh')) {
    if (
      lower.includes('hant') ||
      lower.includes('-tw') ||
      lower.includes('-hk') ||
      lower.includes('-mo')
    ) {
      return 'zh-TW';
    }
    return 'zh-CN';
  }
  const primary = lower.split('-')[0];
  switch (primary) {
    case 'en':
      return 'en-US';
    case 'ja':
      return 'ja-JP';
    case 'ko':
      return 'ko-KR';
    case 'es':
      return 'es-ES';
    case 'fr':
      return 'fr-FR';
    case 'de':
      return 'de-DE';
    case 'pt':
      return 'pt-BR';
    case 'ru':
      return 'ru-RU';
    default:
      return 'en-US';
  }
}

/** Set the active craft-kb locale used by on-demand bundled guide resolution. */
export function setActiveCraftKbLocale(locale: string | null): CraftKbLocale {
  activeCraftKbLocale = locale ? normalizeCraftKbLocale(locale) : 'zh-CN';
  return activeCraftKbLocale;
}

/** Return the currently active craft-kb locale. */
export function getActiveCraftKbLocale(): CraftKbLocale {
  return activeCraftKbLocale;
}

function normalizePathForCompare(p: string): string {
  return foldPathForDenyOrKey(path.resolve(p));
}

function isWithinDir(baseDir: string, candidatePath: string): boolean {
  const baseNorm = normalizePathForCompare(baseDir);
  const candNorm = normalizePathForCompare(candidatePath);
  const prefix = baseNorm.endsWith('/') ? baseNorm : `${baseNorm}/`;
  return candNorm === baseNorm || candNorm.startsWith(prefix);
}

function statIsFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve a single bundled craft-kb guide by relative path (e.g. `character/wave7-sabc-character-tiers.md`)
 * for the requested `locale` (defaulting to the active craft-kb locale):
 * 1) `zh-CN` -> `<bundledDir>/<relPath>`
 * 2) Other locales -> `<bundledDir>/locales/<locale>/<relPath>`
 * 3) Fallback -> `<bundledDir>/locales/en-US/<relPath>`
 * 4) Final fallback -> `<bundledDir>/<relPath>` (root `zh-CN`)
 *
 * Only checks existence of the requested guide (lazy, zero full-tree scan of all 10 locales).
 */
export function resolveBundledCraftKbFile(relPath: string, locale?: string | null): string | null {
  const bundledDir = getCraftKbBundledDir();
  if (!bundledDir) return null;
  const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleanRel || cleanRel.includes('..')) return null;

  const targetLocale =
    typeof locale === 'string' && locale.trim().length > 0
      ? normalizeCraftKbLocale(locale)
      : activeCraftKbLocale;
  const rootCandidate = path.resolve(bundledDir, cleanRel);
  if (!isWithinDir(bundledDir, rootCandidate)) return null;

  if (targetLocale !== 'zh-CN') {
    const localizedCandidate = path.resolve(
      bundledDir,
      BUNDLED_LOCALES_DIR_NAME,
      targetLocale,
      cleanRel,
    );
    if (
      isWithinDir(bundledDir, localizedCandidate) &&
      existsSync(localizedCandidate) &&
      statIsFile(localizedCandidate)
    ) {
      return localizedCandidate;
    }

    if (targetLocale !== 'en-US') {
      const enFallback = path.resolve(bundledDir, BUNDLED_LOCALES_DIR_NAME, 'en-US', cleanRel);
      if (isWithinDir(bundledDir, enFallback) && existsSync(enFallback) && statIsFile(enFallback)) {
        return enFallback;
      }
    }
  }

  return existsSync(rootCandidate) && statIsFile(rootCandidate) ? rootCandidate : null;
}

/**
 * Enumerate only the 34 canonical bundled craft-kb `.md` files for a single `locale`
 * (skipping `locales/` during base scan and resolving each guide lazily via
 * `locales/<locale>/` -> `locales/en-US/` -> root `zh-CN`).
 */
export function listBundledCraftMdFiles(locale?: string | null): string[] {
  const bundledDir = getCraftKbBundledDir();
  if (!bundledDir) return [];
  const targetLocale =
    typeof locale === 'string' && locale.trim().length > 0
      ? normalizeCraftKbLocale(locale)
      : activeCraftKbLocale;
  const baseFiles = listMdFilesInInternal(bundledDir, new Set(), BUNDLED_LOCALES_EXCLUDE);
  if (targetLocale === 'zh-CN') {
    return baseFiles;
  }
  return baseFiles.map((baseFile) => {
    const relPath = path.relative(bundledDir, baseFile);
    return resolveBundledCraftKbFile(relPath, targetLocale) ?? baseFile;
  });
}

/** Test override for the writable craft KB dir (mirror of configIpc's modelDirOverride). */
export function _setCraftKbUserDirForTest(dir: string | null): void {
  userDirOverride = dir;
  craftMdParseCache.clear();
}

/**
 * Test override for the bundled craft KB seed dir:
 * - `undefined` (default): resolve packaged `process.resourcesPath/craft-kb` + dev workspace fallback;
 * - `null`: explicitly disable bundled seeds (for isolated user-only scan tests);
 * - `string`: use custom directory.
 */
export function _setCraftKbBundledDirForTest(dir: string | null | undefined): void {
  bundledDirOverride = dir;
  craftMdParseCache.clear();
}

/** Test override for the bundled skills dir (`undefined` = auto-resolve, `null` = disabled). */
export function _setBundledSkillsDirForTest(dir: string | null | undefined): void {
  bundledSkillsDirOverride = dir;
  bundledSkillRefDocCache.clear();
}

/** True when a test has explicitly overridden the bundled craft-kb directory. */
export function isCraftKbBundledDirOverriddenForTest(): boolean {
  return bundledDirOverride !== undefined;
}

/** True when a test has explicitly overridden the bundled skills directory. */
export function isBundledSkillsDirOverriddenForTest(): boolean {
  return bundledSkillsDirOverride !== undefined;
}

/** Writable user craft KB dir: `<dataDir>/craft-kb/` (`~/.closure/craft-kb/` on Win/Mac, `$XDG_DATA_HOME/closure/craft-kb/` on Linux). */
export function getCraftKbUserDir(): string {
  return userDirOverride ?? path.join(resolveClosureDataDir(), 'craft-kb');
}

/** Writable user overlay dir for overriding bundled craft KB docs: `~/.orison/craft-kb/overlays/`. */
export function getCraftKbOverlayDir(): string {
  return path.join(getCraftKbUserDir(), 'overlays');
}

function statIsDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function resolveCurrentModuleDir(): string | null {
  try {
    if (typeof __dirname === 'string' && __dirname.length > 0) {
      return __dirname;
    }
  } catch {
    // ESM runtime without __dirname
  }
  try {
    if (typeof import.meta?.url === 'string' && import.meta.url.startsWith('file:')) {
      return path.dirname(fileURLToPath(import.meta.url));
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Resolve a bundled resource subdirectory (`craft-kb`, `skills`, etc.) across:
 * 1) Packaged Electron runtime (`${process.resourcesPath}/${subDir}`), and
 * 2) Development / Vitest / built-dist workspace (`apps/desktop/client/shell/resources/${subDir}`),
 * mirroring `visualDictionaryService.ts:resolveBuiltinVisualDictionaryPath`.
 */
function resolveBundledResourceSubdir(subDir: string): string | null {
  const candidates: string[] = [];

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath && resourcesPath.trim().length > 0) {
    candidates.push(path.join(resourcesPath, subDir));
  }

  const currentDir = resolveCurrentModuleDir();
  if (currentDir) {
    candidates.push(
      path.resolve(currentDir, '..', '..', 'resources', subDir),
      path.resolve(currentDir, '..', '..', '..', 'resources', subDir),
      path.resolve(currentDir, '..', '..', '..', '..', 'client', 'shell', 'resources', subDir),
    );
  }

  candidates.push(
    path.resolve(process.cwd(), 'resources', subDir),
    path.resolve(process.cwd(), 'apps', 'desktop', 'client', 'shell', 'resources', subDir),
  );

  for (const candidate of candidates) {
    if (existsSync(candidate) && statIsDirectory(candidate)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Bundled read-only seed dir. Resolves `process.resourcesPath/craft-kb` in a
 * packaged Electron app, and falls back to `apps/desktop/client/shell/resources/craft-kb`
 * in development & Vitest runtimes so all 34 built-in docs are indexed automatically.
 */
export function getCraftKbBundledDir(): string | null {
  if (bundledDirOverride !== undefined) {
    if (!bundledDirOverride) return null;
    return existsSync(bundledDirOverride) && statIsDirectory(bundledDirOverride)
      ? bundledDirOverride
      : null;
  }
  return resolveBundledResourceSubdir('craft-kb');
}

/**
 * Bundled read-only skills dir (`resources/skills`). Resolves packaged
 * `process.resourcesPath/skills` and falls back to dev `apps/desktop/client/shell/resources/skills`.
 */
export function getBundledSkillsDir(): string | null {
  if (bundledSkillsDirOverride !== undefined) {
    if (!bundledSkillsDirOverride) return null;
    return existsSync(bundledSkillsDirOverride) && statIsDirectory(bundledSkillsDirOverride)
      ? bundledSkillsDirOverride
      : null;
  }
  return resolveBundledResourceSubdir('skills');
}

/** True iff `filePath` falls under the bundled read-only seed dir. */
export function isBundledCraftPath(filePath: string): boolean {
  const bundled = getCraftKbBundledDir();
  if (!bundled) return false;
  return isWithinDir(bundled, filePath);
}

export type CraftMdFile = {
  filePath: string;
  craftId: string;
  sourceKind: 'bundled' | 'user';
};

/**
 * Resolve the canonical `rating_scope` of bundled craft KB docs keyed by `craft_id`.
 * Keeps the first seen bundled doc per `craft_id` (mirroring `listCraftMdFiles`).
 * Used to prevent user overlays/docs from downgrading bundled `adult_only` docs
 * to `general` in SQLite retrieval.
 */
export function getBundledCraftRatingScopes(): ReadonlyMap<string, CraftKbRatingScope> {
  const scopes = new Map<string, CraftKbRatingScope>();
  const bundledDir = getCraftKbBundledDir();
  if (!bundledDir) return scopes;
  for (const f of listMdFilesInInternal(bundledDir, new Set(), BUNDLED_LOCALES_EXCLUDE)) {
    const parsed = safeReadAndParse(f);
    if (!parsed) continue;
    if (!scopes.has(parsed.craftId)) {
      scopes.set(parsed.craftId, parsed.ratingScope);
    }
  }
  return scopes;
}

/**
 * Enumerate craft md docs across both dirs. User docs OVERRIDE bundled docs of
 * the same craft_id (user priority merge - mirror skill resource loading). A
 * `.md` file with no frontmatter `id` derives its craft_id from the filename.
 * Files that cannot be read/parsed are logged + skipped (never throw - one bad
 * doc must not brick the scan).
 *
 * When `locale` is provided (or active craft-kb locale is non-zh-CN), bundled
 * docs are lazily resolved via `locales/<locale>/` -> `locales/en-US/` -> root
 * `zh-CN` without scanning all 10 locale trees.
 */
export function listCraftMdFiles(locale?: string | null): CraftMdFile[] {
  const byCraftId = new Map<string, CraftMdFile>();

  // Bundled first (lower priority - user overrides below).
  for (const f of listBundledCraftMdFiles(locale)) {
    const parsed = safeReadAndParse(f);
    if (!parsed) continue;
    const prev = byCraftId.get(parsed.craftId);
    if (prev) {
      getLogger().warn(
        { craftId: parsed.craftId, kept: prev.filePath, dropped: f },
        'craft KB: duplicate craft_id in bundled seeds - dropping later file',
      );
      continue;
    }
    byCraftId.set(parsed.craftId, { filePath: f, craftId: parsed.craftId, sourceKind: 'bundled' });
  }

  // User dir (higher priority - overrides bundled on craft_id collision).
  // Partition overlays/ after research/decon/root so explicit user overlays
  // deterministically override both bundled docs and AI-curated research docs.
  const userDir = getCraftKbUserDir();
  const overlayDir = getCraftKbOverlayDir();
  const userFiles = listMdFilesIn(userDir);
  const nonOverlayFiles: string[] = [];
  const overlayFiles: string[] = [];
  for (const f of userFiles) {
    if (isWithinDir(overlayDir, f)) {
      overlayFiles.push(f);
    } else {
      nonOverlayFiles.push(f);
    }
  }
  for (const f of nonOverlayFiles) {
    const parsed = safeReadAndParse(f);
    if (!parsed) continue;
    const prev = byCraftId.get(parsed.craftId);
    if (prev && prev.sourceKind === 'user') {
      getLogger().warn(
        { craftId: parsed.craftId, kept: prev.filePath, dropped: f },
        'craft KB: duplicate craft_id among user docs - dropping later file',
      );
      continue;
    }
    byCraftId.set(parsed.craftId, { filePath: f, craftId: parsed.craftId, sourceKind: 'user' });
  }
  const seenOverlayIds = new Set<string>();
  for (const f of overlayFiles) {
    const parsed = safeReadAndParse(f);
    if (!parsed) continue;
    if (seenOverlayIds.has(parsed.craftId)) {
      const prev = byCraftId.get(parsed.craftId);
      getLogger().warn(
        { craftId: parsed.craftId, kept: prev?.filePath, dropped: f },
        'craft KB: duplicate craft_id among overlay docs - dropping later file',
      );
      continue;
    }
    seenOverlayIds.add(parsed.craftId);
    byCraftId.set(parsed.craftId, { filePath: f, craftId: parsed.craftId, sourceKind: 'user' });
  }

  return [...byCraftId.values()];
}

/**
 * Recursively enumerate `.md` files under `dir` (CR-craft-kb-003). Subdirectories
 * are descended into so craft docs organized in folders are indexed. Tracks
 * visited canonical directory paths via `realpathSync` to prevent symlink cycles.
 * Returns [] when the dir is absent / unreadable (never throw - one bad dir
 * must not brick the scan).
 *
 * When invoked directly on the bundled craft-kb root directory, automatically
 * skips the `locales/` subtree and resolves guides lazily for the active locale
 * so callers never scan 340+ localized files across all 10 locales.
 */
export function listMdFilesIn(
  dir: string,
  visitedDirs: Set<string> = new Set(),
  options?: { excludeDirNames?: ReadonlySet<string> },
): string[] {
  if (visitedDirs.size === 0 && options?.excludeDirNames === undefined) {
    const bundledDir = getCraftKbBundledDir();
    if (bundledDir && normalizePathForCompare(dir) === normalizePathForCompare(bundledDir)) {
      return listBundledCraftMdFiles();
    }
  }
  return listMdFilesInInternal(dir, visitedDirs, options?.excludeDirNames);
}

function listMdFilesInInternal(
  dir: string,
  visitedDirs: Set<string>,
  excludeTopLevelDirNames?: ReadonlySet<string>,
): string[] {
  if (!existsSync(dir)) return [];
  let canonicalDir: string;
  try {
    canonicalDir = realpathSync(dir);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), dir },
      'craft KB: cannot resolve realpath for directory - skipping',
    );
    return [];
  }
  if (visitedDirs.has(canonicalDir)) {
    getLogger().warn(
      { dir, canonicalDir },
      'craft KB: symlink cycle or already-visited directory detected - skipping',
    );
    return [];
  }
  visitedDirs.add(canonicalDir);

  let entries: string[];
  try {
    entries = readdirSync(dir).sort((a, b) => a.localeCompare(b));
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), dir },
      'craft KB: cannot read directory - skipping',
    );
    return [];
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (isMacosSystemJunkName(entry)) continue;
    const full = path.join(dir, entry);
    let isDir = false;
    let isFile = false;
    try {
      const st = statSync(full);
      isDir = st.isDirectory();
      isFile = st.isFile();
    } catch {
      continue;
    }
    if (isDir) {
      if (excludeTopLevelDirNames?.has(entry)) {
        continue;
      }
      out.push(...listMdFilesInInternal(full, visitedDirs));
    } else if (isFile && entry.toLowerCase().endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

interface CraftMdParseCacheEntry {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly parsed: { craftId: string; ratingScope: CraftKbRatingScope };
}

const craftMdParseCache = new Map<string, CraftMdParseCacheEntry>();
const CRAFT_MD_PARSE_CACHE_MAX = 512;
/** Covers Windows NTFS ~15.6ms file clock ticks so hot/newly-touched files always bypass cache. */
const CRAFT_MD_RACY_WRITE_GUARD_MS = 100;

function safeReadAndParse(
  filePath: string,
): { craftId: string; ratingScope: CraftKbRatingScope } | null {
  try {
    const cacheKey = normalizePathForCompare(filePath);
    let statBefore: ReturnType<typeof lstatSync> | null = null;
    try {
      const st = lstatSync(filePath, { bigint: true });
      if (st.isFile() && !st.isSymbolicLink() && st.ino !== 0n && st.nlink === 1n) {
        statBefore = st;
        const cached = craftMdParseCache.get(cacheKey);
        if (
          cached !== undefined &&
          cached.dev === st.dev &&
          cached.ino === st.ino &&
          cached.size === st.size &&
          cached.mtimeNs === st.mtimeNs &&
          cached.ctimeNs === st.ctimeNs &&
          Date.now() - Number(st.mtimeNs / 1_000_000n) > CRAFT_MD_RACY_WRITE_GUARD_MS
        ) {
          craftMdParseCache.delete(cacheKey);
          craftMdParseCache.set(cacheKey, cached);
          return cached.parsed;
        }
      }
    } catch {
      // Fall through to direct readFileSync error handling.
    }

    const content = readFileSync(filePath, 'utf-8');
    const { frontmatter } = parseCraftMd(content);
    const craftId = deriveCraftId(path.basename(filePath), frontmatter);
    if (!craftId) {
      craftMdParseCache.delete(cacheKey);
      getLogger().warn(
        { filePath },
        'craft KB: doc derives to an empty craft_id (filename + frontmatter id both empty) - skipping',
      );
      return null;
    }
    const parsed = { craftId, ratingScope: normalizeCraftRatingScope(frontmatter.rating_scope) };
    if (
      statBefore !== null &&
      Date.now() - Number(statBefore.mtimeNs / 1_000_000n) > CRAFT_MD_RACY_WRITE_GUARD_MS
    ) {
      try {
        const statAfter = lstatSync(filePath, { bigint: true });
        if (
          statAfter.isFile() &&
          !statAfter.isSymbolicLink() &&
          statAfter.dev === statBefore.dev &&
          statAfter.ino === statBefore.ino &&
          statAfter.size === statBefore.size &&
          statAfter.mtimeNs === statBefore.mtimeNs &&
          statAfter.ctimeNs === statBefore.ctimeNs
        ) {
          craftMdParseCache.delete(cacheKey);
          if (craftMdParseCache.size >= CRAFT_MD_PARSE_CACHE_MAX) {
            const oldest = craftMdParseCache.keys().next().value;
            if (oldest !== undefined) craftMdParseCache.delete(oldest);
          }
          craftMdParseCache.set(cacheKey, {
            dev: statAfter.dev,
            ino: statAfter.ino,
            size: statAfter.size,
            mtimeNs: statAfter.mtimeNs,
            ctimeNs: statAfter.ctimeNs,
            parsed,
          });
        }
      } catch {
        // Best-effort cache population; never affect parse result.
      }
    }
    return parsed;
  } catch (err) {
    craftMdParseCache.delete(normalizePathForCompare(filePath));
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), filePath },
      'craft KB: cannot parse file - skipping',
    );
    return null;
  }
}

// ── Read-only `search_craft` index for bundled skill references ──
//
// Deliberately kept SEPARATE from `listBundledCraftMdFiles()` / `listCraftMdFiles()` so:
// 1) The 39-guide 10-locale `craft-kb` catalog & UI (`craftKbAndPresetHubIpc`) remain unpolluted;
// 2) `scripts/check-i18n-parity.mjs --require-all-10` continues validating only `resources/craft-kb`;
// 3) Subagents without the `skill` tool (`director`, `multi-review`, `council`, `Deep Inquiry`,
//    `Card Board`, `researcher`, etc.) can still retrieve & read all 26 reference guides across
//    6 bundled skills via `search_craft` (`all` / `craft` / `catalog` / `read`).

export const BUNDLED_SKILL_REF_CRAFT_ID_PREFIX = 'skillref:';

export interface BundledSkillReferenceDoc {
  readonly craftId: string;
  readonly slug: string;
  readonly skillId: CraftSearchableSkillId;
  readonly fileName: string;
  readonly filePath: string;
  readonly skillsRoot: string;
  readonly title: string;
  readonly craftType: string;
  readonly ratingScope: 'general';
  readonly tags: readonly string[];
  readonly summary: string;
  readonly body: string;
  readonly digest: string;
}

let extraBundledSkillRoots: string[] = [];

/** Optional seam for wiring additional bundled skill root directories (e.g. from host bootstrap). */
export function setExtraBundledSkillRoots(roots: readonly string[]): void {
  extraBundledSkillRoots = roots
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => path.resolve(r));
  bundledSkillRefDocCache.clear();
}

/**
 * Resolve all existing bundled skill roots for read-only `search_craft` reference indexing.
 * Respects `_setBundledSkillsDirForTest` (including `null` to disable), extra wired roots,
 * packaged `process.resourcesPath/skills`, and dev/built-dist `resources/skills`.
 */
export function resolveBundledSkillRoots(): string[] {
  if (bundledSkillsDirOverride !== undefined) {
    if (!bundledSkillsDirOverride) return [];
    return existsSync(bundledSkillsDirOverride) && statIsDirectory(bundledSkillsDirOverride)
      ? [path.resolve(bundledSkillsDirOverride)]
      : [];
  }

  const out: string[] = [];
  const seen = new Set<string>();
  const pushIfDir = (candidate: string | null | undefined): void => {
    if (!candidate || !candidate.trim()) return;
    const resolved = path.resolve(candidate);
    const key = normalizePathForCompare(resolved);
    if (seen.has(key)) return;
    if (existsSync(resolved) && statIsDirectory(resolved)) {
      seen.add(key);
      out.push(resolved);
    }
  };

  for (const extra of extraBundledSkillRoots) {
    pushIfDir(extra);
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath && resourcesPath.trim().length > 0) {
    pushIfDir(path.join(resourcesPath, 'skills'));
  }
  pushIfDir(getBundledSkillsDir());
  return out;
}

interface CachedSkillRefDocEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly doc: BundledSkillReferenceDoc;
}

const bundledSkillRefDocCache = new Map<string, CachedSkillRefDocEntry>();

function extractSkillRefSummary(body: string): string {
  const lines = body.split(/\r?\n/);
  let inSummary = false;
  const bullets: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^##\s+速查摘要/.test(trimmed)) {
      inSummary = true;
      continue;
    }
    if (inSummary) {
      if (/^---+$/.test(trimmed) || /^##\s+/.test(trimmed)) break;
      if (/^[-*•]\s+/.test(trimmed)) {
        bullets.push(trimmed.replace(/^[-*•]\s+/, '').replace(/\*\*/g, ''));
        if (bullets.length >= 2) break;
      }
    }
  }
  const joined = bullets.join(' ');
  if (joined.length > 0) {
    return joined.length > 320 ? `${joined.slice(0, 319)}…` : joined;
  }
  const fallback = body
    .replace(/^#+\s+.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return fallback.length > 240 ? `${fallback.slice(0, 239)}…` : fallback;
}

/**
 * Enumerate the curated read-only reference guides under `resources/skills/<skillId>/references/*.md`
 * for `search_craft` retrieval (all 26 files across the 6 searchable bundled skills).
 *
 * Strictly read-only, symlink-safe, and never modifies or pollutes `listBundledCraftMdFiles()` /
 * `listCraftMdFiles()`.
 */
export function listBundledSkillReferenceDocs(): BundledSkillReferenceDoc[] {
  const roots = resolveBundledSkillRoots();
  if (roots.length === 0) return [];

  const byCraftId = new Map<string, BundledSkillReferenceDoc>();

  for (const skillsRoot of roots) {
    let realRoot: string;
    try {
      realRoot = realpathSync(skillsRoot);
    } catch {
      continue;
    }
    for (const skillId of CRAFT_SEARCHABLE_SKILL_IDS) {
      const refsDir = path.join(skillsRoot, skillId, 'references');
      if (!existsSync(refsDir) || !statIsDirectory(refsDir)) continue;

      let entries: string[];
      try {
        entries = readdirSync(refsDir)
          .filter((entry) => !isMacosSystemJunkName(entry) && entry.toLowerCase().endsWith('.md'))
          .sort((a, b) => a.localeCompare(b));
      } catch {
        continue;
      }

      for (const fileName of entries) {
        const stem = fileName.replace(/\.md$/i, '');
        const craftId = `${BUNDLED_SKILL_REF_CRAFT_ID_PREFIX}${skillId}/${stem}`;
        if (byCraftId.has(craftId)) continue;

        const filePath = path.join(refsDir, fileName);
        let st: ReturnType<typeof lstatSync>;
        try {
          st = lstatSync(filePath);
          if (!st.isFile() || st.isSymbolicLink()) continue;
          const realFile = realpathSync(filePath);
          if (!isWithinDir(realRoot, realFile)) continue;
        } catch {
          continue;
        }

        const cacheKey = normalizePathForCompare(filePath);
        const cached = bundledSkillRefDocCache.get(cacheKey);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          byCraftId.set(craftId, cached.doc);
          continue;
        }

        try {
          const raw = readFileSync(filePath, 'utf-8');
          const { frontmatter, body } = parseCraftMd(raw);
          const metaKey = `${skillId}/${fileName}`;
          const meta = SKILL_REF_FILE_META[metaKey] ?? SKILL_REF_DEFAULT_META[skillId];
          const title = frontmatter.title ?? extractCraftName(body) ?? stem;
          const mergedTags = [...new Set([...meta.tags, ...(frontmatter.tags ?? [])])];
          const doc: BundledSkillReferenceDoc = {
            craftId,
            slug: `skillref/${skillId}/${stem}`,
            skillId,
            fileName,
            filePath,
            skillsRoot,
            title,
            craftType: frontmatter.craft_type ?? meta.craftType,
            ratingScope: 'general',
            tags: mergedTags,
            summary: frontmatter.summary ?? extractSkillRefSummary(body),
            body,
            digest: createHash('sha256').update(raw).digest('hex'),
          };
          bundledSkillRefDocCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, doc });
          byCraftId.set(craftId, doc);
        } catch (err) {
          getLogger().warn(
            { err: err instanceof Error ? err.message : String(err), filePath },
            'craft KB: cannot read bundled skill reference doc - skipping',
          );
        }
      }
    }
  }

  return [...byCraftId.values()];
}
