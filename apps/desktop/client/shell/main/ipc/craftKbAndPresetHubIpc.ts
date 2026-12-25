/** Unified Craft-KB + Bundled Skills + Preset Hub IPC Registration (Fail-Closed dual-track). */

import { randomUUID } from 'node:crypto';
import { existsSync, promises as fsPromises, readdirSync, readFileSync, statSync } from 'node:fs';
import {
  atomicWriteFileAsync,
  ensureDirAsync,
  existsAsync,
  readBufferOrNullAsync,
  readDirEntriesAsync,
  readTextOrNullAsync,
  removeIfExistsAsync,
  statOrNullAsync,
} from '@closure/storage-engine/fs/asyncAtomicFs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import * as yaml from 'yaml';
import {
  getLegacyWritingPresetsCandidateDirs,
  getPresetHubPacksDir as getPresetHubPacksDirFromBridge,
  isAdultOnlyWritingPresetPayload,
  migrateLegacyWritingPresetsToPresetHub,
  setPresetHubDirOverride,
} from './writingPresetHubBridge';
import { hasLegacyAdultPresetFile, readPresetHubPackFile } from './writingPresetHubCodec';
import {
  CRAFT_CARD_TO_DOC_TYPE_MAP,
  detectConservativeRatingScope,
  findGenreValueOfTag,
  normalizeCraftDocType,
  resolveGenrePresetBundle,
  type CraftCardCategory,
  type CraftKbDocSource,
  type CraftKbDocSummary,
  type CraftKbListDocsResult,
  type CraftKbListSkillsResult,
  type CraftKbRatingScope,
  type CraftKbReadDocResult,
  type CraftKbReadSkillResult,
  type CraftKbResetOverlayResult,
  type CraftKbSaveOverlayResult,
  type CraftKbSkillSummary,
  type PresetHubDeletePackResult,
  type PresetHubListPacksResult,
  type PresetHubPackKind,
  type PresetHubPackRecord,
  type PresetHubReadGlobalMaterialPreviewResult,
  type PresetHubSavePackResult,
} from '@closure/shared-contracts';
import {
  craftKbListDocsInputSchema,
  craftKbListSkillsInputSchema,
  craftKbReadDocInputSchema,
  craftKbReadSkillInputSchema,
  craftKbResetOverlayInputSchema,
  craftKbSaveOverlayInputSchema,
  presetHubDeletePackInputSchema,
  presetHubListPacksInputSchema,
  presetHubPackRecordSchema,
  presetHubReadGlobalMaterialPreviewInputSchema,
  presetHubSavePackInputSchema,
} from '@closure/shared-contracts/server';
import {
  CRAFT_KB_IPC_CHANNELS,
  PRESET_HUB_IPC_CHANNELS,
} from '@closure/shared-contracts/contracts/channels';
import {
  getActiveCraftKbLocale,
  getBundledSkillsDir,
  getCraftKbBundledDir,
  getCraftKbOverlayDir,
  getCraftKbUserDir,
  listBundledCraftMdFiles,
  listMdFilesIn,
} from '@closure/storage-engine/db/craftKbPaths';
import {
  deriveCraftId,
  extractCraftName,
  normalizeCraftRatingScope,
  parseCraftMd,
  stripUtf8Bom,
} from '@closure/storage-engine/db/craftMd';
import { reindexCraftDelete, reindexCraftDoc } from '../db/closureCraftIndexer';
import {
  derivedRelPathForMaterial,
  getGlobalMaterialsRoot,
  getMaterialRow,
  relInMaterialsOfSourcePath,
} from '../db/materialIndexer';
import { getScopePrefs } from '@closure/media-research/imageStudio/communityDictionaryDownloader';
import { getLogger } from '@closure/shell-core/logger';
import { createDomainActionRegistrar } from '../security/domainAction';
import { assertSafePath, isSafePath } from '@closure/shell-core/core/pathGuard';
import { isAuthoritativeDualTrackHybridProject } from './toolHandlers/writingRulesAndBatchHandlers';
import {
  assertNotShowcaseSandboxWrite,
  resolveExecutionPolicy,
  resolveProjectEffectiveRatingTrack,
  resolveSenderWatchedProjectDirSafe,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

// ── Test & Path Helpers ──

/** Test seam: redirect `~/.closure/preset-hub` to an isolated temp directory. */
export function _setPresetHubDirForTest(dir: string | null): void {
  setPresetHubDirOverride(dir);
}

export function getPresetHubPacksDir(): string {
  return getPresetHubPacksDirFromBridge();
}

export { migrateLegacyWritingPresetsToPresetHub };

const SAFE_PACK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/;
const UNSAFE_PATH_CHARS_RE = /[<>:"|?*\0/\\]/;

const PACK_KIND_ALIASES: Readonly<Record<string, PresetHubPackKind>> = Object.freeze({
  style: 'writing_rules',
  guardrail: 'guardrails',
  decon_bundle: 'genre_bundle',
});

function normalizeRawPackKind(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed in PACK_KIND_ALIASES) {
    return PACK_KIND_ALIASES[trimmed];
  }
  return trimmed;
}

function coercePackInputKind(rawInput: unknown): unknown {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return rawInput;
  }
  const rec = rawInput as Record<string, unknown>;
  if (!('kind' in rec) || rec.kind === undefined) return rawInput;
  return { ...rec, kind: normalizeRawPackKind(rec.kind) };
}

function isSafeSingleSegmentId(id: string): boolean {
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (trimmed === '.' || trimmed === '..' || trimmed.includes('..')) return false;
  if (UNSAFE_PATH_CHARS_RE.test(trimmed)) return false;
  return true;
}

function toPosixRelative(rootDir: string, filePath: string): string {
  return path.relative(rootDir, filePath).split(path.sep).join('/');
}

function extractSourceUrl(
  sourceUrlFm: string | undefined,
  sourceFm: string | undefined,
): string | undefined {
  if (sourceUrlFm && sourceUrlFm.trim()) return sourceUrlFm.trim();
  if (!sourceFm) return undefined;
  const firstSegment = sourceFm.split('|')[0]?.trim();
  if (firstSegment && /^https?:\/\//i.test(firstSegment)) {
    return firstSegment;
  }
  return undefined;
}

function deriveGenreTags(
  explicitGenreTags: readonly string[] | undefined,
  tags: readonly string[] | undefined,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (val: string) => {
    const clean = val.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const g of explicitGenreTags ?? []) push(g);
  for (const t of tags ?? []) {
    const matched = findGenreValueOfTag(t);
    if (matched) push(matched.value);
  }
  return out;
}

// ── 1. Craft-KB Document Scanning & Operations ──

interface LoadedCraftDoc {
  filePath: string;
  rawMarkdown: string;
  body: string;
  summary: CraftKbDocSummary;
}

function classifyUserDocSource(
  userDir: string,
  filePath: string,
  overridesBundled: boolean,
): CraftKbDocSource {
  const rel = toPosixRelative(userDir, filePath).toLowerCase();
  if (rel.startsWith('research/')) return overridesBundled ? 'user_overlay' : 'user_research';
  if (rel.startsWith('decon/')) return overridesBundled ? 'user_overlay' : 'decon';
  return 'user_overlay';
}

function loadCraftDocFromFile(
  rootDir: string,
  filePath: string,
  source: CraftKbDocSource,
  hasUserOverlay: boolean,
  relativePathOverride?: string,
): LoadedCraftDoc | null {
  try {
    const raw = stripUtf8Bom(readFileSync(filePath, 'utf-8'));
    const { frontmatter, body } = parseCraftMd(raw);
    const id = deriveCraftId(path.basename(filePath), frontmatter);
    if (!id) return null;
    const title = frontmatter.title ?? extractCraftName(body) ?? id;
    const craftType = normalizeCraftDocType(frontmatter.craft_type);
    const ratingScope: CraftKbRatingScope = normalizeCraftRatingScope(frontmatter.rating_scope);
    const tags = frontmatter.tags ?? [];
    const genreTags = deriveGenreTags(frontmatter.genre_tags, tags);
    const sourceUrl = extractSourceUrl(frontmatter.source_url, frontmatter.source);
    let updatedAt: string | undefined;
    try {
      updatedAt = statSync(filePath).mtime.toISOString();
    } catch {
      updatedAt = undefined;
    }
    const summary: CraftKbDocSummary = {
      id,
      title,
      craftType,
      ratingScope,
      source,
      hasUserOverlay,
      ...(frontmatter.summary ? { summary: frontmatter.summary } : {}),
      tags,
      genreTags,
      ...(sourceUrl ? { sourceUrl } : {}),
      relativePath: relativePathOverride ?? toPosixRelative(rootDir, filePath),
      ...(updatedAt ? { updatedAt } : {}),
    };
    return { filePath, rawMarkdown: raw, body, summary };
  } catch (err) {
    getLogger().warn(
      { filePath, err: err instanceof Error ? err.message : String(err) },
      '[craft-kb] failed to read craft doc - skipping',
    );
    return null;
  }
}

function canonicalBundledRelativePath(bundledDir: string, filePath: string): string {
  const rel = toPosixRelative(bundledDir, filePath);
  return rel.replace(/^locales\/[^/]+\//i, '');
}

function extractExplicitCraftLocale(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined;
  const loc = (rawInput as Record<string, unknown>).locale;
  return typeof loc === 'string' && loc.trim().length > 0 ? loc.trim() : undefined;
}

function extractAllowAdultFlag(rawInput: unknown): boolean {
  return Boolean(
    rawInput &&
      typeof rawInput === 'object' &&
      !Array.isArray(rawInput) &&
      (rawInput as Record<string, unknown>).allowAdult === true,
  );
}

function collectCraftKbDocs(locale?: string | null): {
  bundledById: Map<string, LoadedCraftDoc>;
  baseUserById: Map<string, LoadedCraftDoc>;
  userById: Map<string, LoadedCraftDoc>;
  mergedById: Map<string, LoadedCraftDoc>;
} {
  const bundledById = new Map<string, LoadedCraftDoc>();
  const baseUserById = new Map<string, LoadedCraftDoc>();
  const userById = new Map<string, LoadedCraftDoc>();
  const mergedById = new Map<string, LoadedCraftDoc>();

  const bundledDir = getCraftKbBundledDir();
  if (bundledDir) {
    const effectiveLocale =
      typeof locale === 'string' && locale.trim().length > 0 ? locale : getActiveCraftKbLocale();
    for (const filePath of listBundledCraftMdFiles(effectiveLocale)) {
      const relOverride = canonicalBundledRelativePath(bundledDir, filePath);
      const loaded = loadCraftDocFromFile(bundledDir, filePath, 'bundled', false, relOverride);
      if (!loaded) continue;
      bundledById.set(loaded.summary.id, loaded);
      mergedById.set(loaded.summary.id, loaded);
    }
  }

  const userDir = getCraftKbUserDir();
  const overlayPrefix = path.resolve(getCraftKbOverlayDir()) + path.sep;
  const userFiles = listMdFilesIn(userDir);
  const nonOverlayFiles: string[] = [];
  const overlayFiles: string[] = [];
  for (const filePath of userFiles) {
    if (path.resolve(filePath).startsWith(overlayPrefix)) {
      overlayFiles.push(filePath);
    } else {
      nonOverlayFiles.push(filePath);
    }
  }

  // Non-overlay user docs first (research/, decon/, top-level)
  for (const filePath of nonOverlayFiles) {
    const provisional = loadCraftDocFromFile(userDir, filePath, 'user_overlay', true);
    if (!provisional) continue;
    const bundledOrig = bundledById.get(provisional.summary.id);
    const overridesBundled = bundledOrig !== undefined;
    const source = classifyUserDocSource(userDir, filePath, overridesBundled);
    const hasUserOverlay = overridesBundled || source === 'user_overlay';
    const effectiveRatingScope: CraftKbRatingScope =
      bundledOrig?.summary.ratingScope === 'adult_only'
        ? 'adult_only'
        : provisional.summary.ratingScope;
    const loaded: LoadedCraftDoc = {
      ...provisional,
      summary: {
        ...provisional.summary,
        ratingScope: effectiveRatingScope,
        source,
        hasUserOverlay,
      },
    };
    baseUserById.set(loaded.summary.id, loaded);
    userById.set(loaded.summary.id, loaded);
    mergedById.set(loaded.summary.id, loaded);
  }

  // Explicit overlays/ last so overlays deterministically override bundled AND research/decon docs
  for (const filePath of overlayFiles) {
    const rawLoaded = loadCraftDocFromFile(userDir, filePath, 'user_overlay', true);
    if (!rawLoaded) continue;
    const bundledOrig = bundledById.get(rawLoaded.summary.id);
    const loaded: LoadedCraftDoc =
      bundledOrig?.summary.ratingScope === 'adult_only' &&
      rawLoaded.summary.ratingScope !== 'adult_only'
        ? { ...rawLoaded, summary: { ...rawLoaded.summary, ratingScope: 'adult_only' } }
        : rawLoaded;
    userById.set(loaded.summary.id, loaded);
    mergedById.set(loaded.summary.id, loaded);
  }

  return { bundledById, baseUserById, userById, mergedById };
}

function matchesCraftTypeFilter(docCraftType: string, requestedCraftType: string): boolean {
  const trimmed = requestedCraftType.trim();
  if (!trimmed) return true;
  const normalizedRequested = normalizeCraftDocType(trimmed);
  if (docCraftType === trimmed || docCraftType === normalizedRequested) return true;
  const lower = trimmed.toLowerCase();
  if (lower in CRAFT_CARD_TO_DOC_TYPE_MAP) {
    const mappedDocTypes = CRAFT_CARD_TO_DOC_TYPE_MAP[lower as CraftCardCategory];
    return (mappedDocTypes as readonly string[]).includes(docCraftType);
  }
  return false;
}

export function listCraftKbDocs(rawInput?: unknown): CraftKbListDocsResult {
  const parsed = craftKbListDocsInputSchema.parse(rawInput ?? {});
  const allowAdult = parsed.allowAdult === true;
  const { bundledById, mergedById } = collectCraftKbDocs(extractExplicitCraftLocale(rawInput));

  const normalizedQuery = parsed.query?.trim().toLowerCase() ?? '';
  const requestedGenres = (parsed.genreTags ?? []).map((g) => g.trim()).filter(Boolean);
  const canonicalRequestedGenres = new Set<string>(
    requestedGenres.flatMap((g) => {
      const hit = findGenreValueOfTag(g);
      return hit ? [hit.value.toLowerCase(), g.toLowerCase()] : [g.toLowerCase()];
    }),
  );
  const recommendedPlaybookIds =
    requestedGenres.length > 0
      ? new Set(resolveGenrePresetBundle(requestedGenres, allowAdult).playbookIds)
      : null;

  const docs: CraftKbDocSummary[] = [];
  for (const item of mergedById.values()) {
    // Fail-closed dual-track isolation: never leak adult_only when allowAdult is false.
    const bundledOrig = bundledById.get(item.summary.id);
    if (
      !allowAdult &&
      (item.summary.ratingScope !== 'general' ||
        (bundledOrig !== undefined && bundledOrig.summary.ratingScope !== 'general'))
    ) {
      continue;
    }
    if (parsed.source && item.summary.source !== parsed.source) {
      continue;
    }
    if (parsed.craftType && !matchesCraftTypeFilter(item.summary.craftType, parsed.craftType)) {
      continue;
    }
    if (requestedGenres.length > 0) {
      const docGenreMatch =
        item.summary.genreTags.some((g) => canonicalRequestedGenres.has(g.toLowerCase())) ||
        item.summary.tags.some((t) => {
          const hit = findGenreValueOfTag(t);
          return (
            canonicalRequestedGenres.has(t.toLowerCase()) ||
            (hit !== undefined && canonicalRequestedGenres.has(hit.value.toLowerCase()))
          );
        }) ||
        (recommendedPlaybookIds !== null && recommendedPlaybookIds.has(item.summary.id));
      if (!docGenreMatch) continue;
    }
    if (normalizedQuery) {
      const haystack = [
        item.summary.id,
        item.summary.title,
        item.summary.craftType,
        item.summary.summary ?? '',
        item.summary.tags.join(' '),
        item.summary.genreTags.join(' '),
        item.body,
      ]
        .join('\n')
        .toLowerCase();
      if (!haystack.includes(normalizedQuery)) continue;
    }
    docs.push(item.summary);
  }

  docs.sort((a, b) => a.craftType.localeCompare(b.craftType) || a.id.localeCompare(b.id));
  const overlayCount = docs.filter((d) => d.hasUserOverlay).length;
  return {
    docs,
    totalCount: docs.length,
    overlayCount,
  };
}

export function readCraftKbDoc(rawInput: unknown): CraftKbReadDocResult {
  const parsed = craftKbReadDocInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return { found: false, error: parsed.error.issues.map((i) => i.message).join('; ') };
  }
  const { id, preferBundled, allowAdult } = parsed.data;
  const { bundledById, userById } = collectCraftKbDocs(extractExplicitCraftLocale(rawInput));
  const bundled = bundledById.get(id);
  const user = userById.get(id);
  if (!bundled && !user) {
    return { found: false, error: 'not-found' };
  }

  const active = preferBundled && bundled ? bundled : (user ?? bundled!);
  if (
    !allowAdult &&
    (active.summary.ratingScope !== 'general' ||
      (bundled !== undefined && bundled.summary.ratingScope !== 'general'))
  ) {
    return { found: false, error: 'adult-restricted' };
  }

  const canExposeBundled =
    bundled !== undefined && (allowAdult || bundled.summary.ratingScope === 'general');
  return {
    found: true,
    doc: active.summary,
    markdown: active.rawMarkdown,
    ...(canExposeBundled ? { bundledMarkdown: bundled.rawMarkdown } : {}),
  };
}

function findOverlayFilesById(overlayDir: string, targetId: string): string[] {
  const matched: string[] = [];
  for (const filePath of listMdFilesIn(overlayDir)) {
    try {
      const raw = stripUtf8Bom(readFileSync(filePath, 'utf-8'));
      const { frontmatter } = parseCraftMd(raw);
      if (deriveCraftId(path.basename(filePath), frontmatter) === targetId) {
        matched.push(filePath);
      }
    } catch {
      // ignore unreadable file
    }
  }
  return matched;
}

export async function saveCraftKbOverlay(rawInput: unknown): Promise<CraftKbSaveOverlayResult> {
  const allowAdult = extractAllowAdultFlag(rawInput);
  const parsed = craftKbSaveOverlayInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') };
  }
  const input = parsed.data;
  const cleanId = input.id.trim();
  if (!isSafeSingleSegmentId(cleanId)) {
    return { ok: false, error: 'invalid-doc-id' };
  }

  const overlayDir = getCraftKbOverlayDir();
  const targetPath = path.join(overlayDir, `${cleanId}.md`);
  if (!isSafePath(overlayDir, targetPath)) {
    return { ok: false, error: 'path-outside-overlay-dir' };
  }

  const { bundledById, baseUserById, userById } = collectCraftKbDocs(
    extractExplicitCraftLocale(rawInput),
  );
  const bundled = bundledById.get(cleanId);
  const existingIsAdult =
    bundled?.summary.ratingScope === 'adult_only' ||
    userById.get(cleanId)?.summary.ratingScope === 'adult_only' ||
    baseUserById.get(cleanId)?.summary.ratingScope === 'adult_only';

  const { frontmatter: parsedFm, body } = parseCraftMd(input.markdown);
  const title =
    input.title?.trim() ||
    parsedFm.title ||
    extractCraftName(body) ||
    bundled?.summary.title ||
    cleanId;
  const craftType = normalizeCraftDocType(
    input.craftType ?? parsedFm.craft_type ?? bundled?.summary.craftType ?? 'uncategorized',
  );
  // Dual-track isolation lock: enforce fail-closed pre-check before any disk write, and never allow
  // an overlay over a bundled/existing `adult_only` doc to downgrade `rating_scope` to `general`.
  const requestedIsAdult =
    normalizeCraftRatingScope(input.ratingScope) === 'adult_only' ||
    normalizeCraftRatingScope(parsedFm.rating_scope) === 'adult_only';
  if (!allowAdult && (existingIsAdult || requestedIsAdult)) {
    return { ok: false, error: 'adult-restricted' };
  }
  const requestedRatingScope: CraftKbRatingScope =
    input.ratingScope ?? parsedFm.rating_scope ?? bundled?.summary.ratingScope ?? 'general';
  const ratingScope: CraftKbRatingScope = existingIsAdult ? 'adult_only' : requestedRatingScope;
  const summaryText =
    input.summary !== undefined
      ? input.summary.trim() || undefined
      : (parsedFm.summary ?? bundled?.summary.summary);
  const tags =
    input.tags !== undefined
      ? input.tags.map((t) => t.trim()).filter(Boolean)
      : (parsedFm.tags ?? (bundled?.summary.tags.length ? [...bundled.summary.tags] : undefined));

  const fmPayload: Record<string, unknown> = {
    id: cleanId,
    title,
    craft_type: craftType,
    rating_scope: ratingScope,
    ...(summaryText ? { summary: summaryText } : {}),
    ...(tags && tags.length > 0 ? { tags } : {}),
    ...(parsedFm.genre_tags && parsedFm.genre_tags.length > 0
      ? { genre_tags: parsedFm.genre_tags }
      : {}),
    source: parsedFm.source ?? 'user-overlay',
    ...(parsedFm.source_url ? { source_url: parsedFm.source_url } : {}),
  };
  const rendered = `---\n${yaml.stringify(fmPayload, { lineWidth: 0 }).trimEnd()}\n---\n${body}`;

  try {
    await ensureDirAsync(overlayDir);
    for (const stalePath of findOverlayFilesById(overlayDir, cleanId)) {
      if (
        path.resolve(stalePath) !== path.resolve(targetPath) &&
        isSafePath(overlayDir, stalePath)
      ) {
        await removeIfExistsAsync(stalePath);
      }
    }
    await atomicWriteFileAsync(targetPath, rendered, 'utf-8');
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  try {
    await reindexCraftDoc(targetPath, 'user', { force: true });
  } catch (err) {
    getLogger().warn(
      { craftId: cleanId, err: err instanceof Error ? err.message : String(err) },
      '[craft-kb:save-overlay] direct reindex degraded (overlay file persisted)',
    );
  }

  const loaded = loadCraftDocFromFile(getCraftKbUserDir(), targetPath, 'user_overlay', true);
  return { ok: true, ...(loaded ? { doc: loaded.summary } : {}) };
}

export async function resetCraftKbOverlay(rawInput: unknown): Promise<CraftKbResetOverlayResult> {
  const parsed = craftKbResetOverlayInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      removedOverlay: false,
      error: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const allowAdult = parsed.data.allowAdult === true;
  const cleanId = parsed.data.id.trim();
  if (!isSafeSingleSegmentId(cleanId)) {
    return { ok: false, removedOverlay: false, error: 'invalid-doc-id' };
  }

  const explicitLocale = extractExplicitCraftLocale(rawInput);
  const before = collectCraftKbDocs(explicitLocale);
  const overlayDir = getCraftKbOverlayDir();
  const candidates = new Set<string>(findOverlayFilesById(overlayDir, cleanId));
  const directPath = path.join(overlayDir, `${cleanId}.md`);
  if (await existsAsync(directPath)) candidates.add(directPath);

  // Dual-track pre-check MUST happen BEFORE any disk deletion (never delete-before-auth).
  const userDir = getCraftKbUserDir();
  const candidateIsAdult = [...candidates].some((filePath) => {
    if (!isSafePath(overlayDir, filePath)) return false;
    const loaded = loadCraftDocFromFile(userDir, filePath, 'user_overlay', true);
    return loaded !== null && loaded.summary.ratingScope !== 'general';
  });
  const targetIsAdult =
    candidateIsAdult ||
    before.bundledById.get(cleanId)?.summary.ratingScope === 'adult_only' ||
    before.baseUserById.get(cleanId)?.summary.ratingScope === 'adult_only' ||
    before.userById.get(cleanId)?.summary.ratingScope === 'adult_only';
  if (!allowAdult && targetIsAdult) {
    return { ok: false, removedOverlay: false, error: 'adult-restricted' };
  }

  let removedOverlay = false;
  for (const filePath of candidates) {
    if (!isSafePath(overlayDir, filePath)) continue;
    try {
      await removeIfExistsAsync(filePath);
      removedOverlay = true;
    } catch (err) {
      return { ok: false, removedOverlay, error: err instanceof Error ? err.message : String(err) };
    }
  }

  const bundled = before.bundledById.get(cleanId);
  const baseUser = before.baseUserById.get(cleanId);
  if (baseUser) {
    if (removedOverlay) {
      try {
        await reindexCraftDoc(baseUser.filePath, 'user', { force: true });
      } catch (err) {
        getLogger().warn(
          { craftId: cleanId, err: err instanceof Error ? err.message : String(err) },
          '[craft-kb:reset-overlay] base user doc reindex degraded',
        );
      }
    }
    const canExposeBaseUser =
      allowAdult ||
      (baseUser.summary.ratingScope === 'general' &&
        (bundled === undefined || bundled.summary.ratingScope === 'general'));
    return { ok: true, removedOverlay, ...(canExposeBaseUser ? { doc: baseUser.summary } : {}) };
  }

  if (bundled) {
    if (removedOverlay) {
      try {
        await reindexCraftDoc(bundled.filePath, 'bundled', { force: true });
      } catch (err) {
        getLogger().warn(
          { craftId: cleanId, err: err instanceof Error ? err.message : String(err) },
          '[craft-kb:reset-overlay] bundled reindex degraded',
        );
      }
    }
    const canExposeBundled = allowAdult || bundled.summary.ratingScope === 'general';
    return { ok: true, removedOverlay, ...(canExposeBundled ? { doc: bundled.summary } : {}) };
  }

  if (removedOverlay) {
    try {
      reindexCraftDelete(cleanId);
    } catch (err) {
      getLogger().warn(
        { craftId: cleanId, err: err instanceof Error ? err.message : String(err) },
        '[craft-kb:reset-overlay] index delete degraded',
      );
    }
  }
  return { ok: true, removedOverlay };
}

// ── 2. Bundled Skills Listing & Reading ──

interface LoadedSkill {
  summary: CraftKbSkillSummary;
  skillDir: string;
  rawMarkdown: string;
  body: string;
}

function parseAppliesToList(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim());
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw
      .split(/[/／,，、]/)
      .map((v) => v.trim())
      .filter(Boolean);
  }
  return [];
}

async function loadSkillFromDirAsync(
  skillsRoot: string,
  skillId: string,
): Promise<LoadedSkill | null> {
  const skillDir = path.join(skillsRoot, skillId);
  if (!isSafePath(skillsRoot, skillDir)) return null;
  const skillMdPath = path.join(skillDir, 'SKILL.md');
  try {
    const rawRead = await readTextOrNullAsync(skillMdPath);
    if (rawRead === null) return null;
    const rawMarkdown = stripUtf8Bom(rawRead);
    const fenceMatch = rawMarkdown.match(/^\s*---\r?\n([\s\S]*?)\r?\n---(?:\r?\n([\s\S]*)|$)/);
    let fm: Record<string, unknown> = {};
    let body = rawMarkdown;
    if (fenceMatch) {
      body = fenceMatch[2] ?? '';
      try {
        const loadedYaml = yaml.parse(fenceMatch[1]!);
        if (loadedYaml && typeof loadedYaml === 'object' && !Array.isArray(loadedYaml)) {
          fm = loadedYaml as Record<string, unknown>;
        }
      } catch {
        // tolerate malformed frontmatter
      }
    }

    const refsDir = path.join(skillDir, 'references');
    const referenceFiles: string[] = [];
    for (const entry of await readDirEntriesAsync(refsDir)) {
      if (!entry.name.toLowerCase().endsWith('.md')) continue;
      if (entry.isFile()) {
        referenceFiles.push(entry.name);
      } else {
        const st = await statOrNullAsync(path.join(refsDir, entry.name)).catch(() => null);
        if (st?.isFile()) referenceFiles.push(entry.name);
      }
    }
    referenceFiles.sort((a, b) => a.localeCompare(b));

    const str = (v: unknown): string | undefined =>
      typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;

    const summary: CraftKbSkillSummary = {
      skillId,
      name: str(fm.name) ?? skillId,
      ...(str(fm.description) ? { description: str(fm.description) } : {}),
      ...(str(fm.kind) ? { kind: str(fm.kind) } : {}),
      ...(str(fm.produces) ? { produces: str(fm.produces) } : {}),
      appliesTo: parseAppliesToList(fm.appliesTo ?? fm.applies_to),
      referenceFiles,
      relativePath: `${skillId}/SKILL.md`,
    };
    return { summary, skillDir, rawMarkdown, body };
  } catch (err) {
    getLogger().warn(
      { skillId, err: err instanceof Error ? err.message : String(err) },
      '[craft-kb:skills] failed to load skill - skipping',
    );
    return null;
  }
}

export async function listCraftKbSkills(rawInput?: unknown): Promise<CraftKbListSkillsResult> {
  const parsed = craftKbListSkillsInputSchema.parse(rawInput ?? {});
  const skillsRoot = getBundledSkillsDir();
  if (!skillsRoot) return { skills: [] };

  let entries: string[];
  try {
    entries = await fsPromises.readdir(skillsRoot);
  } catch {
    return { skills: [] };
  }

  const normalizedQuery = parsed.query?.trim().toLowerCase() ?? '';
  const normalizedKind = parsed.kind?.trim().toLowerCase() ?? '';
  const skills: CraftKbSkillSummary[] = [];

  for (const entry of entries) {
    const st = await statOrNullAsync(path.join(skillsRoot, entry)).catch(() => null);
    if (!st?.isDirectory()) continue;
    const loaded = await loadSkillFromDirAsync(skillsRoot, entry);
    if (!loaded) continue;
    if (normalizedKind && (loaded.summary.kind ?? '').toLowerCase() !== normalizedKind) {
      continue;
    }
    if (normalizedQuery) {
      const hay = [
        loaded.summary.skillId,
        loaded.summary.name,
        loaded.summary.description ?? '',
        loaded.summary.kind ?? '',
        loaded.summary.produces ?? '',
        loaded.summary.appliesTo.join(' '),
        loaded.summary.referenceFiles.join(' '),
        loaded.body,
      ]
        .join('\n')
        .toLowerCase();
      if (!hay.includes(normalizedQuery)) continue;
    }
    skills.push(loaded.summary);
  }

  skills.sort((a, b) => a.skillId.localeCompare(b.skillId));
  return { skills };
}

export async function readCraftKbSkill(rawInput: unknown): Promise<CraftKbReadSkillResult> {
  const parsed = craftKbReadSkillInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return { found: false, error: parsed.error.issues.map((i) => i.message).join('; ') };
  }
  const { skillId, referenceFile } = parsed.data;
  if (!isSafeSingleSegmentId(skillId) || path.basename(skillId) !== skillId) {
    return { found: false, error: 'invalid-skill-id' };
  }

  const skillsRoot = getBundledSkillsDir();
  if (!skillsRoot) {
    return { found: false, error: 'skills-dir-unavailable' };
  }

  const loaded = await loadSkillFromDirAsync(skillsRoot, skillId);
  if (!loaded) {
    return { found: false, error: 'skill-not-found' };
  }

  if (referenceFile !== undefined) {
    if (!isSafeSingleSegmentId(referenceFile) || path.basename(referenceFile) !== referenceFile) {
      return { found: false, error: 'invalid-reference-path' };
    }
    const refsDir = path.join(loaded.skillDir, 'references');
    const refPath = path.join(refsDir, referenceFile);
    if (!isSafePath(refsDir, refPath)) {
      return { found: false, error: 'invalid-reference-path' };
    }
    try {
      const refRead = await readTextOrNullAsync(refPath);
      if (refRead === null) {
        return {
          found: false,
          skill: loaded.summary,
          markdown: loaded.rawMarkdown,
          error: 'reference-not-found',
        };
      }
      return {
        found: true,
        skill: loaded.summary,
        markdown: loaded.rawMarkdown,
        referenceMarkdown: stripUtf8Bom(refRead),
      };
    } catch (err) {
      return {
        found: false,
        skill: loaded.summary,
        markdown: loaded.rawMarkdown,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    found: true,
    skill: loaded.summary,
    markdown: loaded.rawMarkdown,
  };
}

// ── 3. Cross-Book Personal Preset Hub (Packs Persistence) ──

export async function listPresetHubPacks(rawInput?: unknown): Promise<PresetHubListPacksResult> {
  const parsed = presetHubListPacksInputSchema.parse(coercePackInputKind(rawInput ?? {}));
  if (!parsed.kind || parsed.kind === 'writing_rules') migrateLegacyWritingPresetsToPresetHub();
  const allowAdult = parsed.allowAdult === true;
  const packsDir = getPresetHubPacksDir();
  const entries = await readDirEntriesAsync(packsDir).catch(() => []);
  if (entries.length === 0) return { packs: [] };
  const normalizedQuery = parsed.query?.trim().toLowerCase() ?? '';
  const packs: PresetHubPackRecord[] = [];
  for (const dirent of entries) {
    const entry = dirent.name;
    if (!entry.toLowerCase().endsWith('.json')) continue;
    const filePath = path.join(packsDir, entry);
    if (!isSafePath(packsDir, filePath)) continue;
    try {
      if (!dirent.isFile()) {
        const st = await statOrNullAsync(filePath);
        if (!st?.isFile()) continue;
      }
      const rawText = await readTextOrNullAsync(filePath);
      if (rawText === null) continue;
      const validated = presetHubPackRecordSchema.safeParse(JSON.parse(stripUtf8Bom(rawText)));
      if (!validated.success) continue;
      const pack = validated.data;
      if (
        !allowAdult &&
        (pack.ratingScope !== 'general' || isAdultOnlyWritingPresetPayload(pack.payload))
      )
        continue;
      if (parsed.kind && pack.kind !== parsed.kind) continue;
      if (normalizedQuery) {
        const hay = [
          pack.packId,
          pack.kind,
          pack.name,
          pack.description ?? '',
          pack.genreTags.join(' '),
          pack.sourceProjectName ?? '',
        ]
          .join('\n')
          .toLowerCase();
        if (!hay.includes(normalizedQuery)) continue;
      }
      packs.push(pack);
    } catch (err) {
      getLogger().warn(
        { filePath, err: err instanceof Error ? err.message : String(err) },
        '[preset-hub:list-packs] skipping unreadable pack json',
      );
    }
  }

  packs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.packId.localeCompare(b.packId));
  return { packs };
}

function inspectPackFileAdultScope(targetPath: string): { createdAt?: string; isAdult: boolean } {
  const meta = readPresetHubPackFile(targetPath);
  return { createdAt: meta.createdAt, isAdult: meta.isAdult };
}

export async function savePresetHubPack(rawInput: unknown): Promise<PresetHubSavePackResult> {
  const allowAdult = extractAllowAdultFlag(rawInput);
  const parsed = presetHubSavePackInputSchema.safeParse(coercePackInputKind(rawInput));
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') };
  }
  const input = parsed.data;
  const packId =
    input.packId?.trim() || `pack-${input.kind.replace(/_/g, '-')}-${randomUUID().slice(0, 12)}`;
  if (!SAFE_PACK_ID_RE.test(packId)) {
    return { ok: false, error: 'invalid-pack-id' };
  }

  const packsDir = getPresetHubPacksDir();
  if (input.kind === 'writing_rules') migrateLegacyWritingPresetsToPresetHub();
  const targetPath = path.join(packsDir, `${packId}.json`);
  if (!isSafePath(packsDir, targetPath)) {
    return { ok: false, error: 'path-outside-preset-hub' };
  }

  const nowIso = new Date().toISOString();
  const existing = (await existsAsync(targetPath))
    ? inspectPackFileAdultScope(targetPath)
    : { isAdult: false };
  const legacyAdult = hasLegacyAdultPresetFile(getLegacyWritingPresetsCandidateDirs(), packId);
  const payloadAdult = isAdultOnlyWritingPresetPayload(input.payload);
  const targetRatingScope: CraftKbRatingScope = payloadAdult
    ? 'adult_only'
    : normalizeCraftRatingScope(input.ratingScope);
  if (!allowAdult && (existing.isAdult || legacyAdult || targetRatingScope !== 'general')) {
    return { ok: false, error: 'adult-restricted' };
  }

  const record: PresetHubPackRecord = presetHubPackRecordSchema.parse({
    packId,
    kind: input.kind,
    name: input.name.trim(),
    ...(input.description !== undefined ? { description: input.description } : {}),
    genreTags: input.genreTags,
    ratingScope: targetRatingScope,
    ...(input.sourceProjectName !== undefined
      ? { sourceProjectName: input.sourceProjectName }
      : {}),
    schemaVersion: 1,
    payload: input.payload,
    createdAt: existing.createdAt ?? nowIso,
    updatedAt: nowIso,
  });

  try {
    await ensureDirAsync(packsDir);
    await atomicWriteFileAsync(targetPath, `${JSON.stringify(record, null, 2)}\n`, 'utf-8');
    return { ok: true, pack: record };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function deletePresetHubPack(rawInput: unknown): Promise<PresetHubDeletePackResult> {
  const allowAdult = extractAllowAdultFlag(rawInput);
  const parsed = presetHubDeletePackInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      deleted: false,
      packId: '',
      error: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const packId = parsed.data.packId.trim();
  if (!SAFE_PACK_ID_RE.test(packId)) {
    return { ok: false, deleted: false, packId, error: 'invalid-pack-id' };
  }

  const packsDir = getPresetHubPacksDir();
  migrateLegacyWritingPresetsToPresetHub();
  const targetPath = path.join(packsDir, `${packId}.json`);
  if (!isSafePath(packsDir, targetPath)) {
    return { ok: false, deleted: false, packId, error: 'path-outside-preset-hub' };
  }

  const legacyAdult = hasLegacyAdultPresetFile(getLegacyWritingPresetsCandidateDirs(), packId);
  if (!allowAdult && legacyAdult) {
    return { ok: false, deleted: false, packId, error: 'adult-restricted' };
  }
  if (!(await existsAsync(targetPath))) {
    return { ok: true, deleted: false, packId };
  }
  if (!allowAdult && inspectPackFileAdultScope(targetPath).isAdult) {
    return { ok: false, deleted: false, packId, error: 'adult-restricted' };
  }
  try {
    await removeIfExistsAsync(targetPath);
    return { ok: true, deleted: true, packId };
  } catch (err) {
    return {
      ok: false,
      deleted: false,
      packId,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ── 4. In-App Read-Only Global Material Preview (Strict Path Containment) ──

function hasTraversalOrAbsolutePattern(rawId: string): boolean {
  if (rawId.includes('\0')) return true;
  if (path.isAbsolute(rawId)) return true;
  if (/^[a-zA-Z]:/.test(rawId)) return true;
  const segments = rawId.split(/[/\\]/);
  return segments.some((seg) => seg === '..');
}

const MAX_GLOBAL_MATERIAL_PREVIEW_BYTES = 2 * 1024 * 1024;

type BoundedTextPreviewRead =
  | { ok: true; content: string; fullText: string; totalChars: number; truncated: boolean }
  | { ok: false; error: string };

async function readBoundedTextMaterialPreviewAsync(
  filePath: string,
  offsetChars: number,
  maxChars: number,
): Promise<BoundedTextPreviewRead> {
  try {
    const st = await statOrNullAsync(filePath);
    if (!st || !st.isFile()) return { ok: false, error: 'not-a-file' };
    if (st.size > MAX_GLOBAL_MATERIAL_PREVIEW_BYTES) return { ok: false, error: 'file-too-large' };
    const rawBytes = await readBufferOrNullAsync(filePath);
    if (!rawBytes) return { ok: false, error: 'not-a-file' };
    if (rawBytes.includes(0)) return { ok: false, error: 'binary-file-unsupported' };
    const fullText = stripUtf8Bom(rawBytes.toString('utf-8'));
    const content = fullText.slice(offsetChars, offsetChars + maxChars);
    return {
      ok: true,
      content,
      fullText,
      totalChars: fullText.length,
      truncated: offsetChars + content.length < fullText.length,
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function isAdultGlobalMaterial(meta: {
  explicitScope?: string | null;
  name?: string | null;
  filePath?: string | null;
  fullText?: string | null;
}): boolean {
  if (normalizeCraftRatingScope(meta.explicitScope) === 'adult_only') return true;
  let fmExplicit: string | undefined;
  let fmTags: string[] | undefined;
  let fmContentRating: string | undefined;
  let fmTitle: string | undefined;
  if (typeof meta.fullText === 'string' && meta.fullText.startsWith('---')) {
    const match = meta.fullText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (match) {
      try {
        const parsedFm = yaml.parse(match[1] ?? '');
        if (parsedFm && typeof parsedFm === 'object' && !Array.isArray(parsedFm)) {
          const fm = parsedFm as Record<string, unknown>;
          if (fm.allow_adult === true || fm.allowAdult === true) return true;
          const rawScope = fm.rating_scope ?? fm.ratingScope;
          if (typeof rawScope === 'string') fmExplicit = rawScope;
          if (Array.isArray(fm.tags))
            fmTags = fm.tags.filter((t): t is string => typeof t === 'string');
          const rawCr = fm.content_rating ?? fm.contentRating;
          if (typeof rawCr === 'string') fmContentRating = rawCr;
          else if (
            rawCr &&
            typeof rawCr === 'object' &&
            (rawCr as Record<string, unknown>).r18 === true
          )
            return true;
          if (typeof fm.title === 'string') fmTitle = fm.title;
        }
      } catch {
        /* fallback to regex/text conservative detection */
      }
    }
  }
  return (
    detectConservativeRatingScope({
      explicitScope: fmExplicit ?? meta.explicitScope,
      title: fmTitle,
      name: meta.name,
      filePath: meta.filePath,
      tags: fmTags,
      contentRating: fmContentRating,
      text: meta.fullText,
    }) === 'adult_only'
  );
}

export async function readGlobalMaterialPreview(
  rawInput: unknown,
  options?: { allowAdult?: boolean },
): Promise<PresetHubReadGlobalMaterialPreviewResult> {
  const allowAdult = options?.allowAdult === true;
  const parsed = presetHubReadGlobalMaterialPreviewInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      found: false,
      materialId: '',
      truncated: false,
      error: parsed.error.issues.map((i) => i.message).join('; '),
    };
  }
  const { materialId, maxChars, offsetChars } = parsed.data;
  const cleanId = materialId.trim();
  const fail = (error: string): PresetHubReadGlobalMaterialPreviewResult => ({
    found: false,
    materialId: cleanId,
    truncated: false,
    error,
  });
  if (!cleanId || hasTraversalOrAbsolutePattern(cleanId))
    return fail('path-outside-global-materials');

  const globalRoot = path.resolve(getGlobalMaterialsRoot());
  let registeredMaterial: ReturnType<typeof getMaterialRow> = null;
  try {
    registeredMaterial = getMaterialRow(cleanId);
  } catch {
    registeredMaterial = null;
  }

  if (registeredMaterial !== null) {
    if (registeredMaterial.scope !== 'global' || registeredMaterial.projectId !== null)
      return fail('material-not-global');
    if (
      !allowAdult &&
      isAdultGlobalMaterial({
        explicitScope: registeredMaterial.ratingScope,
        name: registeredMaterial.name,
        filePath: relInMaterialsOfSourcePath(registeredMaterial),
      })
    ) {
      return fail('adult-restricted');
    }
    const candidateRels: string[] = [];
    const derivedRel = derivedRelPathForMaterial(registeredMaterial);
    if (derivedRel) candidateRels.push(derivedRel);
    const sourceRel = relInMaterialsOfSourcePath(registeredMaterial);
    if (sourceRel) candidateRels.push(sourceRel);

    let lastCandidateError: string | undefined;
    for (const rel of candidateRels) {
      if (hasTraversalOrAbsolutePattern(rel)) return fail('path-outside-global-materials');
      const targetPath = path.resolve(globalRoot, rel);
      if (!isSafePath(globalRoot, targetPath)) return fail('path-outside-global-materials');
      if (!(await existsAsync(targetPath))) continue;
      const preview = await readBoundedTextMaterialPreviewAsync(targetPath, offsetChars, maxChars);
      if (preview.ok) {
        if (
          !allowAdult &&
          isAdultGlobalMaterial({
            explicitScope: registeredMaterial.ratingScope,
            name: registeredMaterial.name,
            filePath: targetPath,
            fullText: preview.fullText,
          })
        ) {
          return fail('adult-restricted');
        }
        return {
          found: true,
          materialId: cleanId,
          name: registeredMaterial.name,
          format: targetPath.toLowerCase().endsWith('.md') ? 'md' : registeredMaterial.format,
          content: preview.content,
          totalChars: preview.totalChars,
          truncated: preview.truncated,
        };
      }
      if (preview.error !== 'not-a-file') lastCandidateError = preview.error;
    }
    return fail(lastCandidateError ?? 'material-file-not-found');
  }

  // 2. Fallback path: direct relative file inside global materials root (still strictly contained!)
  const directPath = path.resolve(globalRoot, cleanId);
  if (!isSafePath(globalRoot, directPath)) return fail('path-outside-global-materials');
  if (!(await existsAsync(directPath))) return fail('not-found');
  const preview = await readBoundedTextMaterialPreviewAsync(directPath, offsetChars, maxChars);
  if (!preview.ok) return fail(preview.error);
  if (
    !allowAdult &&
    isAdultGlobalMaterial({
      name: path.basename(directPath),
      filePath: directPath,
      fullText: preview.fullText,
    })
  ) {
    return fail('adult-restricted');
  }
  const ext = path.extname(directPath).slice(1).toLowerCase() || 'md';
  return {
    found: true,
    materialId: cleanId,
    name: path.basename(directPath),
    format: ext,
    content: preview.content,
    totalChars: preview.totalChars,
    truncated: preview.truncated,
  };
}

// ── 5. IPC Registration ──

function readGlobalExplicitAllowAdultFromMainConfig(): boolean {
  try {
    return getScopePrefs().includeLocalAdultRail === true;
  } catch {
    return false;
  }
}

function resolveAuthoritativeRatingForEvent(
  event: unknown,
  input: unknown,
  allowDualTrackHybridSettings = false,
): { rec: Record<string, unknown>; inProject: boolean; allowAdult: boolean } {
  const rec =
    input !== null && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const explicitProjectDir =
    typeof rec.projectPath === 'string' && rec.projectPath.trim()
      ? rec.projectPath.trim()
      : typeof rec.projectDir === 'string' && rec.projectDir.trim()
        ? rec.projectDir.trim()
        : undefined;
  const watchedProjectDir = resolveSenderWatchedProjectDirSafe(
    event as { sender?: { id?: number } } | null | undefined,
  );
  let activeProjectDir: string | undefined;
  if (watchedProjectDir) {
    activeProjectDir = path.resolve(watchedProjectDir);
  } else if (explicitProjectDir) {
    const resolvedExplicit = path.resolve(explicitProjectDir);
    try {
      assertSafePath(resolvedExplicit);
      activeProjectDir = resolvedExplicit;
    } catch {
      return { rec, inProject: true, allowAdult: false };
    }
  }
  if (!activeProjectDir) {
    const decision = resolveProjectEffectiveRatingTrack(undefined, {
      globalExplicitAllowAdult: readGlobalExplicitAllowAdultFromMainConfig(),
    });
    return { rec, inProject: false, allowAdult: decision.allowAdult };
  }
  if (
    resolveExecutionPolicy({
      event: event as { sender?: { id?: number } } | null | undefined,
      projectId: rec.projectId,
      projectDir: activeProjectDir,
      projectPath: explicitProjectDir,
    }).mode === 'showcase-readonly'
  ) {
    return { rec, inProject: true, allowAdult: false };
  }
  const targetChapterId =
    typeof rec.chapterId === 'string' && rec.chapterId.trim() ? rec.chapterId.trim() : undefined;
  const targetEpisodeId =
    typeof rec.episodeId === 'string' && rec.episodeId.trim() ? rec.episodeId.trim() : undefined;
  const decision = resolveProjectEffectiveRatingTrack(activeProjectDir, {
    targetChapterId,
    targetEpisodeId,
  });
  const allowAdult =
    decision.allowAdult ||
    (allowDualTrackHybridSettings &&
      !targetChapterId &&
      !targetEpisodeId &&
      isAuthoritativeDualTrackHybridProject(activeProjectDir));
  return { rec, inProject: true, allowAdult };
}

/** 路径 D（主进程单源权限权威）：项目态按工程轨道权威覆盖 `allowAdult`；无项目态读全局成人许可（Fail-Closed）。 */
function applyAuthoritativeProjectRatingToInput(
  event: unknown,
  input: unknown,
  allowDualTrackHybridSettings = false,
): unknown {
  const resolved = resolveAuthoritativeRatingForEvent(event, input, allowDualTrackHybridSettings);
  return {
    ...resolved.rec,
    allowAdult: resolved.inProject
      ? resolved.allowAdult
      : resolved.allowAdult && resolved.rec.allowAdult === true,
  };
}

function applyAuthoritativeWriteRatingToInput(
  event: unknown,
  input: unknown,
  allowDualTrackHybridSettings = false,
): unknown {
  const resolved = resolveAuthoritativeRatingForEvent(event, input, allowDualTrackHybridSettings);
  return {
    ...resolved.rec,
    allowAdult: resolved.inProject
      ? resolved.allowAdult
      : resolved.allowAdult &&
        (resolved.rec.allowAdult === undefined || resolved.rec.allowAdult === true),
  };
}

function assertNotCraftShowcaseWrite(event: unknown, input: unknown): void {
  const rec =
    input !== null && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const watchedProjectDir = resolveSenderWatchedProjectDirSafe(
    event as { sender?: { id?: number } } | null | undefined,
  );
  assertNotShowcaseSandboxWrite({
    event: event as { sender?: { id?: number } } | null | undefined,
    projectId: rec.projectId,
    projectPath: watchedProjectDir ?? rec.projectPath,
    projectDir: watchedProjectDir ?? rec.projectDir,
  });
  if (rec.projectPath || rec.projectDir) {
    assertNotShowcaseSandboxWrite({
      projectId: rec.projectId,
      projectPath: rec.projectPath,
      projectDir: rec.projectDir,
    });
  }
}

export function registerCraftKbAndPresetHubIpc(): () => void {
  const disposers: Array<() => void> = [];
  const reg = createDomainActionRegistrar({
    auth: 'optional-project-bound',
    syncPrecheck: true,
    sandboxEnforcer: assertNotShowcaseSandboxWrite,
  });
  const handle = (ch: string, fn: (e: IpcMainInvokeEvent, i?: unknown) => unknown, w = false) =>
    disposers.push(
      reg.action<[unknown?], unknown>({
        channel: ch,
        sandboxWrite: w ? 'write' : 'allow',
        handler: ({ event }, input) => fn(event, input),
      }),
    );

  handle(CRAFT_KB_IPC_CHANNELS.listDocs, (event, input) =>
    listCraftKbDocs(applyAuthoritativeProjectRatingToInput(event, input)),
  );
  handle(CRAFT_KB_IPC_CHANNELS.readDoc, (event, input) =>
    readCraftKbDoc(applyAuthoritativeProjectRatingToInput(event, input)),
  );
  const handleW = (ch: string, fn: (e: IpcMainInvokeEvent, i?: unknown) => unknown) =>
    handle(ch, (e, i) => (assertNotCraftShowcaseWrite(e, i), fn(e, i)), true);
  handleW(CRAFT_KB_IPC_CHANNELS.saveOverlay, (e, i) =>
    saveCraftKbOverlay(applyAuthoritativeWriteRatingToInput(e, i)),
  );
  handleW(CRAFT_KB_IPC_CHANNELS.resetOverlay, (e, i) =>
    resetCraftKbOverlay(applyAuthoritativeProjectRatingToInput(e, i)),
  );
  handle(CRAFT_KB_IPC_CHANNELS.listSkills, (_event, input) => listCraftKbSkills(input));
  handle(CRAFT_KB_IPC_CHANNELS.readSkill, (_event, input) => readCraftKbSkill(input));
  handle(PRESET_HUB_IPC_CHANNELS.listPacks, (event, input) =>
    listPresetHubPacks(applyAuthoritativeProjectRatingToInput(event, input, true)),
  );
  handleW(PRESET_HUB_IPC_CHANNELS.savePack, (e, i) =>
    savePresetHubPack(applyAuthoritativeWriteRatingToInput(e, i, true)),
  );
  handleW(PRESET_HUB_IPC_CHANNELS.deletePack, (e, i) =>
    deletePresetHubPack(applyAuthoritativeWriteRatingToInput(e, i, true)),
  );
  handle(PRESET_HUB_IPC_CHANNELS.readGlobalMaterialPreview, (event, input) => {
    const authoritative = resolveAuthoritativeRatingForEvent(event, input);
    return readGlobalMaterialPreview(input, { allowAdult: authoritative.allowAdult });
  });

  return () => {
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // ignore in mocked environments
      }
    }
    disposers.length = 0;
  };
}
