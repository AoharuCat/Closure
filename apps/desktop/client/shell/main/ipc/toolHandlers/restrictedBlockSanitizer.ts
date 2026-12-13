/**
 * Shell-side Fail-Closed structured restricted-block, frontmatter & JSON sanitizer (BLOCKER-4 + Round 21).
 *
 * Mirrors `dualTrackCanonIsolation.ts:stripStructuredRestrictedBlocks` and extends it
 * to strip HTML comment spans (`<!-- ADULT_ONLY --> ... <!-- /ADULT_ONLY -->`), XML-style
 * `<adult_only>...</adult_only>` / `<author_only>...</author_only>` spans, paired bracket
 * spans (`[ADULT_ONLY]...[/ADULT_ONLY]`), Markdown headings/paragraphs/fences, whole-document
 * restricted YAML frontmatter (supporting optional UTF-8 BOM `\uFEFF`), and nested JSON records.
 * Also hosts pure/DI-friendly dual-track path & SQLite adult-material/visual-asset lookup helpers.
 */
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  foldPathForDenyOrKey,
  hasExplicitR18Tag,
  normalizeUnicodePath,
} from '@closure/shared-contracts';

const AUTHOR_ONLY_BLOCK_MARKER =
  /<!--\s*\/?\s*AUTHOR_ONLY\s*-->|<\s*\/?\s*author_only\b[^>]*>|\[\s*\/?\s*author_only\s*\]|"visibility"\s*:\s*"author_only"|visibility\s*[:=]\s*author_only/i;

const ADULT_ONLY_BLOCK_MARKER =
  /<!--\s*\/?\s*ADULT_ONLY\s*-->|<\s*\/?\s*adult_only\b[^>]*>|\[\s*\/?\s*adult_only\s*\]|"adult_only"\s*:\s*true|adult_only\s*[:=]\s*true|"adultOnly"\s*:\s*true|adultOnly\s*[:=]\s*true|"explicitAdult"\s*:\s*true|explicitAdult\s*[:=]\s*true|"rating_scope"\s*:\s*"adult_only"|"ratingScope"\s*:\s*"adult_only"|rating_scope\s*[:=]\s*adult_only|ratingScope\s*[:=]\s*adult_only|"distribution_mode"\s*:\s*"internal_unlocked"|"distributionMode"\s*:\s*"internal_unlocked"|distribution_mode\s*[:=]\s*internal_unlocked|distributionMode\s*[:=]\s*internal_unlocked|"canon_memory_policy"\s*:\s*"(?:isolated_if_branch|facts_only_sanitized)"|"canonMemoryPolicy"\s*:\s*"(?:isolated_if_branch|facts_only_sanitized)"|content_rating\s*[:=]\s*["']?(?:r18|18\+|nsfw|adult_only|adult)["']?|尺度轨[:：]\s*R18/i;

const ADULT_HTML_SPAN_REGEX = /<!--\s*ADULT_ONLY\s*-->[\s\S]*?(?:<!--\s*\/\s*ADULT_ONLY\s*-->|$)/gi;
const AUTHOR_HTML_SPAN_REGEX =
  /<!--\s*AUTHOR_ONLY\s*-->[\s\S]*?(?:<!--\s*\/\s*AUTHOR_ONLY\s*-->|$)/gi;
const ADULT_XML_SPAN_REGEX = /<\s*adult_only\b[^>]*>[\s\S]*?(?:<\s*\/\s*adult_only\s*>|$)/gi;
const AUTHOR_XML_SPAN_REGEX = /<\s*author_only\b[^>]*>[\s\S]*?(?:<\s*\/\s*author_only\s*>|$)/gi;
const ADULT_BRACKET_SPAN_REGEX = /\[\s*ADULT_ONLY\s*\][\s\S]*?\[\s*\/\s*ADULT_ONLY\s*\]/gi;
const AUTHOR_BRACKET_SPAN_REGEX = /\[\s*AUTHOR_ONLY\s*\][\s\S]*?\[\s*\/\s*AUTHOR_ONLY\s*\]/gi;
const ADULT_UNCLOSED_BRACKET_BLOCK_REGEX = /^[ \t]*\[\s*ADULT_ONLY\s*\][ \t]*(?:\r?\n[\s\S]*|$)/gim;
const AUTHOR_UNCLOSED_BRACKET_BLOCK_REGEX =
  /^[ \t]*\[\s*AUTHOR_ONLY\s*\][ \t]*(?:\r?\n[\s\S]*|$)/gim;

const FRONTMATTER_BLOCK_REGEX =
  /^\uFEFF?(?:[ \t]*\r?\n)*---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/;
const FRONTMATTER_ADULT_FALLBACK_REGEX =
  /(?:^|\n)[ \t]*(?:rating_scope|ratingScope)\s*:\s*['"]?adult_only['"]?|(?:^|\n)[ \t]*(?:distribution_mode|distributionMode)\s*:\s*['"]?internal_unlocked['"]?|(?:^|\n)[ \t]*(?:canon_memory_policy|canonMemoryPolicy)\s*:\s*['"]?(?:isolated_if_branch|facts_only_sanitized)['"]?|(?:^|\n)[ \t]*(?:adult_only|adultOnly|explicitAdult|explicit_adult|r18)\s*:\s*true\b|(?:^|\n)[ \t]*(?:content_rating|contentRating|track|rating_track|ratingTrack)\s*:\s*['"]?(?:r18|18\+|nsfw|adult_only|adult|dual_adult|dual_track_adult|adult_native_r18|internal_unlocked)['"]?/i;
const FRONTMATTER_AUTHOR_FALLBACK_REGEX =
  /(?:^|\n)[ \t]*(?:visibility\s*:\s*['"]?author_only['"]?|(?:author_only|authorOnly)\s*:\s*true\b)/i;

const ADULT_TRACK_VALUES = new Set([
  'adult_only',
  'dual_adult',
  'dual_track_adult',
  'adult_native_r18',
  'r18',
  'adult',
  'nsfw',
  '18+',
  'internal_unlocked',
]);

export interface RestrictedSanitizeOptions {
  stripAuthorOnly: boolean;
  stripAdultOnly: boolean;
}

const DEFAULT_ADULT_FRONTMATTER_OPTS: RestrictedSanitizeOptions = {
  stripAuthorOnly: false,
  stripAdultOnly: true,
};

function isTruthyFlag(value: unknown): boolean {
  return value === true || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
}

function normLowerStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().toLowerCase()
    : undefined;
}

/**
 * Conservative whole-document frontmatter restriction detector (supports optional UTF-8 BOM `\uFEFF`).
 * Used by `fileHandlers`, `parseDocumentHandlers`, `gitHandlers`, and `stripRestrictedTextBlocks`
 * so adult/restricted documents are rejected or fully suppressed instead of stripping only the header.
 */
export function hasRestrictedFrontmatterDocument(
  text: string,
  opts: RestrictedSanitizeOptions = DEFAULT_ADULT_FRONTMATTER_OPTS,
): boolean {
  if (!text || (!opts.stripAuthorOnly && !opts.stripAdultOnly)) return false;
  const match = text.match(FRONTMATTER_BLOCK_REGEX);
  if (!match) return false;
  const rawYaml = match[1] ?? '';
  if (!rawYaml.trim()) return false;

  try {
    const parsed = yaml.parse(rawYaml) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return isRestrictedJsonRecord(parsed as Record<string, unknown>, opts);
    }
  } catch {
    // Malformed YAML frontmatter: fall back to conservative line regex below.
  }

  if (opts.stripAuthorOnly && FRONTMATTER_AUTHOR_FALLBACK_REGEX.test(rawYaml)) return true;
  if (opts.stripAdultOnly && FRONTMATTER_ADULT_FALLBACK_REGEX.test(rawYaml)) return true;
  return false;
}

const FRONTMATTER_HEAD_BYTES = 8192;

/**
 * Lightweight bounded head-read check for whole-document restricted frontmatter.
 * Reads at most 8 KiB so binary/large files are never loaded into memory during listing/filtering.
 */
export function hasRestrictedFrontmatterFileSync(
  filePath: string,
  opts: RestrictedSanitizeOptions = DEFAULT_ADULT_FRONTMATTER_OPTS,
): boolean {
  if (!opts.stripAuthorOnly && !opts.stripAdultOnly) return false;
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(FRONTMATTER_HEAD_BYTES);
    const bytesRead = readSync(fd, buf, 0, FRONTMATTER_HEAD_BYTES, 0);
    if (bytesRead <= 0) return false;
    const head = buf.subarray(0, bytesRead).toString('utf8');
    if (!/^\uFEFF?(?:[ \t]*\r?\n)*---/.test(head)) return false;
    return hasRestrictedFrontmatterDocument(head, opts);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

export function isRestrictedJsonRecord(
  rec: Record<string, unknown>,
  opts: RestrictedSanitizeOptions,
): boolean {
  if (opts.stripAuthorOnly) {
    if (normLowerStr(rec.visibility) === 'author_only') return true;
    if (isTruthyFlag(rec.author_only) || isTruthyFlag(rec.authorOnly)) return true;
  }
  if (opts.stripAdultOnly) {
    if (
      isTruthyFlag(rec.adult_only) ||
      isTruthyFlag(rec.adultOnly) ||
      isTruthyFlag(rec.explicitAdult) ||
      isTruthyFlag(rec.explicit_adult) ||
      isTruthyFlag(rec.r18)
    ) {
      return true;
    }
    if (
      normLowerStr(rec.rating_scope) === 'adult_only' ||
      normLowerStr(rec.ratingScope) === 'adult_only'
    ) {
      return true;
    }
    if (
      normLowerStr(rec.distribution_mode) === 'internal_unlocked' ||
      normLowerStr(rec.distributionMode) === 'internal_unlocked'
    ) {
      return true;
    }
    const canonSnake = normLowerStr(rec.canon_memory_policy);
    const canonCamel = normLowerStr(rec.canonMemoryPolicy);
    if (
      canonSnake === 'isolated_if_branch' ||
      canonSnake === 'facts_only_sanitized' ||
      canonCamel === 'isolated_if_branch' ||
      canonCamel === 'facts_only_sanitized'
    ) {
      return true;
    }
    for (const rawTrack of [rec.track, rec.rating_track, rec.ratingTrack]) {
      const track = normLowerStr(rawTrack);
      if (track && ADULT_TRACK_VALUES.has(track)) return true;
    }
    for (const crRaw of [rec.content_rating, rec.contentRating]) {
      if (typeof crRaw === 'string') {
        const crLower = crRaw.trim().toLowerCase();
        if (ADULT_TRACK_VALUES.has(crLower) || hasExplicitR18Tag(undefined, crRaw)) return true;
      } else if (crRaw && typeof crRaw === 'object' && !Array.isArray(crRaw)) {
        const crObj = crRaw as Record<string, unknown>;
        const sex = normLowerStr(crObj.sex);
        const rating = normLowerStr(crObj.rating);
        if (
          isTruthyFlag(crObj.r18) ||
          sex === 's3' ||
          sex === 's4' ||
          (rating !== undefined &&
            (ADULT_TRACK_VALUES.has(rating) || hasExplicitR18Tag(undefined, rating)))
        ) {
          return true;
        }
      }
    }
    if (Array.isArray(rec.tags)) {
      const strTags = rec.tags.filter((t): t is string => typeof t === 'string');
      if (
        hasExplicitR18Tag(strTags) ||
        strTags.some((t) => ADULT_TRACK_VALUES.has(t.trim().toLowerCase()))
      ) {
        return true;
      }
    }
  }
  return false;
}

export function pruneRestrictedJsonValue<T>(value: T, opts: RestrictedSanitizeOptions): T {
  if (!opts.stripAuthorOnly && !opts.stripAdultOnly) return value;
  const pruned = pruneInner(value, opts);
  return (pruned === undefined ? (Array.isArray(value) ? [] : {}) : pruned) as T;
}

function pruneInner(value: unknown, opts: RestrictedSanitizeOptions): unknown {
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        if (isRestrictedJsonRecord(item as Record<string, unknown>, opts)) continue;
      }
      const next = pruneInner(item, opts);
      if (next !== undefined) out.push(next);
    }
    return out;
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (isRestrictedJsonRecord(rec, opts)) return undefined;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      const pruned = pruneInner(v, opts);
      if (pruned !== undefined) next[k] = pruned;
    }
    return next;
  }
  if (typeof value === 'string') {
    return stripRestrictedTextBlocks(value, opts);
  }
  return value;
}

export function stripRestrictedTextBlocks(text: string, opts: RestrictedSanitizeOptions): string {
  if (!text || (!opts.stripAuthorOnly && !opts.stripAdultOnly)) return text;

  // Whole-document restricted frontmatter suppresses the entire document body (never strip only the header).
  if (hasRestrictedFrontmatterDocument(text, opts)) {
    return '';
  }

  const trimmed = text.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const pruned = pruneInner(parsed, opts);
      return pruned === undefined ? '{}' : JSON.stringify(pruned, null, 2);
    } catch {
      // Not valid JSON; continue with Markdown/text block scanner.
    }
  }

  // First remove explicit HTML comment, XML-style, paired bracket, and standalone-line unclosed bracket spans.
  let working = text;
  if (opts.stripAdultOnly) {
    working = working
      .replace(ADULT_HTML_SPAN_REGEX, '')
      .replace(ADULT_XML_SPAN_REGEX, '')
      .replace(ADULT_BRACKET_SPAN_REGEX, '')
      .replace(ADULT_UNCLOSED_BRACKET_BLOCK_REGEX, '');
  }
  if (opts.stripAuthorOnly) {
    working = working
      .replace(AUTHOR_HTML_SPAN_REGEX, '')
      .replace(AUTHOR_XML_SPAN_REGEX, '')
      .replace(AUTHOR_BRACKET_SPAN_REGEX, '')
      .replace(AUTHOR_UNCLOSED_BRACKET_BLOCK_REGEX, '');
  }

  const matchesMarker = (line: string): boolean =>
    (opts.stripAuthorOnly && AUTHOR_ONLY_BLOCK_MARKER.test(line)) ||
    (opts.stripAdultOnly && ADULT_ONLY_BLOCK_MARKER.test(line));

  const lines = working.split('\n');
  const kept: string[] = [];
  let skipHeadingLevel: number | null = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const headingMatch = line.match(/^(#{1,6})\s+/);

    if (skipHeadingLevel !== null) {
      if (headingMatch && headingMatch[1]!.length <= skipHeadingLevel) {
        skipHeadingLevel = null;
      } else {
        i += 1;
        continue;
      }
    }

    if (headingMatch && matchesMarker(line)) {
      skipHeadingLevel = headingMatch[1]!.length;
      i += 1;
      continue;
    }

    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const blockLines: string[] = [line];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        blockLines.push(cur);
        i += 1;
        if (cur.trim().startsWith(fence)) break;
      }
      if (!blockLines.some(matchesMarker)) {
        kept.push(...blockLines);
      }
      continue;
    }

    if (line.trim().length === 0) {
      kept.push(line);
      i += 1;
      continue;
    }

    // Collect contiguous non-blank paragraph / list item block.
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      if (next.trim().length === 0 || /^(#{1,6})\s+/.test(next) || /^\s*(`{3,}|~{3,})/.test(next)) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    if (!paraLines.some(matchesMarker)) {
      kept.push(...paraLines);
    }
  }

  return kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── Single-source dual-track path & SQLite adult-resource lookup helpers ──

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
 * Matches adult-only relative path conventions (aligned with `catalogRepository.ts`):
 * - Any segment equal to `r18` or starting with `r18.` (e.g. `settings/r18/secret.md`, `settings/lore/r18/x.md`, `materials/r18.md`)
 * - Any segment carrying explicit adult markers (`[adult_only]`, `adult_only`, `internal_unlocked`, `尺度轨r18`).
 * Always folds case for Fail-Closed dual-track isolation across all platforms (including Linux ext4).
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
  // Register derived `.md` sibling for non-markdown materials (e.g. `materials/foo.pdf` -> `materials/foo.md`).
  if (/\.[a-z0-9]+$/i.test(norm) && !/\.md$/i.test(norm)) {
    const derived = norm.replace(/\.[^/.]+$/, '.md');
    if (derived) keys.add(derived);
  }
  try {
    const abs = path.resolve(projectRoot, preserveCase);
    if (existsSync(abs)) {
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
 * Supports relative, normalized, derived `.md`, derived `.media/<materialId>/*`, and realpath/symlink aliases.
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
  const resolvedTarget = existsSync(fullPath)
    ? realpathSync.native(fullPath)
    : path.resolve(fullPath);
  const realRel = normalizeComparableRelPath(path.relative(projectRoot, resolvedTarget));
  return matchesRelOrDerivedMediaKey(realRel, keySet);
}

/**
 * Single-source non-chapter adult file detector shared by `fileHandlers`, `parseDocumentHandlers`, and `gitHandlers`.
 * Checks relative/realpath adult path patterns, SQLite `closure_material` (`rating_scope = 'adult_only'`),
 * optional visual-asset keys, and bounded frontmatter whole-document markers.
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
    existsSync(input.resolvedPath) &&
    hasRestrictedFrontmatterFileSync(input.resolvedPath, DEFAULT_ADULT_FRONTMATTER_OPTS)
  );
}

function recordContainsAdultSignal(
  value: unknown,
  adultCategories: ReadonlySet<string>,
  depth = 0,
): boolean {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    return ADULT_ONLY_BLOCK_MARKER.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => recordContainsAdultSignal(item, adultCategories, depth + 1));
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (isRestrictedJsonRecord(rec, DEFAULT_ADULT_FRONTMATTER_OPTS)) return true;
    const cat = normLowerStr(rec.customCategory) ?? normLowerStr(rec.custom_category);
    if (cat && adultCategories.has(cat)) return true;
    for (const v of Object.values(rec)) {
      if (recordContainsAdultSignal(v, adultCategories, depth + 1)) return true;
    }
  }
  return false;
}

const EMPTY_ADULT_CATEGORIES: ReadonlySet<string> = new Set();

/**
 * Checks whether raw text (Markdown, YAML, or JSON) carries restricted adult frontmatter,
 * inline adult block/tag markers, or structured adult JSON fields without false positives on
 * benign compact JSON formatting.
 */
export function hasAdultRestrictedTextContent(text: string): boolean {
  if (!text) return false;
  if (hasRestrictedFrontmatterDocument(text, DEFAULT_ADULT_FRONTMATTER_OPTS)) return true;
  if (ADULT_ONLY_BLOCK_MARKER.test(text)) return true;
  const trimmed = text.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (recordContainsAdultSignal(parsed, EMPTY_ADULT_CATEGORIES)) return true;
    } catch {
      // Not valid JSON; text marker check above already ran.
    }
  }
  return false;
}

export function resolveRealPathWithAncestors(targetPath: string): string {
  const abs = path.resolve(targetPath);
  if (existsSync(abs)) {
    try {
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
    if (existsSync(current)) {
      try {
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
  const yamlPath = path.resolve(projectDir, 'project.yaml');
  if (!existsSync(yamlPath)) return false;
  try {
    const adultCategories = new Set<string>();
    const schemaPath = path.resolve(projectDir, 'settings', 'card-schema.yaml');
    if (existsSync(schemaPath)) {
      try {
        const schemaDoc = yaml.parse(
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
    const raw = readFileSync(yamlPath, 'utf8').replace(/^\uFEFF/, '');
    if (ADULT_ONLY_BLOCK_MARKER.test(raw)) return true;
    const parsed = yaml.parse(raw) as unknown;
    return recordContainsAdultSignal(parsed, adultCategories);
  } catch {
    return true; // Fail-Closed on unreadable project.yaml
  }
}

/**
 * Extracts lowercased titles for restricted chapter/episode IDs from `project.yaml` (used by `git_log` redaction).
 */
export function collectRestrictedTitlesFromProjectYaml(
  projectDir: string,
  restrictedIds: ReadonlySet<string>,
): string[] {
  if (restrictedIds.size === 0) return [];
  const yamlPath = path.resolve(projectDir, 'project.yaml');
  if (!existsSync(yamlPath)) return [];
  const out: string[] = [];
  try {
    const doc = yaml.parse(readFileSync(yamlPath, 'utf8').replace(/^\uFEFF/, '')) as Record<
      string,
      unknown
    > | null;
    if (!doc || typeof doc !== 'object') return [];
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
