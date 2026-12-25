import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import * as yaml from 'yaml';
import {
  DEPICTION_FOLDABLE_CHARACTER_SLOTS,
  isAdultOnlyAssetCard,
  shouldExcludeChapterFromTrack,
  splitChapterFrontmatter,
  type AuthorObsessionItem,
  type ChapterTrackMetadata,
  type DepictionFoldableCharacterSlot,
  type RatingScopeTag,
} from '@closure/shared-contracts';
import {
  hasDocumentAdultFrontmatter,
  parseFrontmatterExplicitRatingScope,
  parseSettingMd,
  resolveSettingMdRatingScope,
} from '@closure/storage-engine/db/settingMd';
import type { EmbeddingRatingScope } from '@closure/storage-engine/db/sharedEmbeddingCache';
import {
  isRestrictedAdultRelativePath,
  isRestrictedJsonRecord,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  deriveChapterIdFromRelPath,
  normalizeProjectKey,
  type StagedDerivedFile,
} from './derivedIndexBusHelpers';
import {
  computeDepictionFacetId,
  deleteDepictionExposuresForChapter,
  extractChapterDepictionExposures,
  makeDepictionScannedSentinelRecord,
  markSpanningMacroReviewsStale,
  replaceChapterDepictionExposures,
  type DepictionEntityDescriptor,
  type DepictionIndulgenceDescriptor,
} from '@closure/storage-engine';
import { readCardSchemaOptionalSync } from '@closure/storage-engine/db/cardSchemaReader';
import { resolveAssetCardRatingScope } from '@closure/storage-engine/db/assetCardRepresentation';
import { loadProjectReadonly } from '@closure/storage-engine/sync/localProjectRepository';
import { assertStrictlyInside } from '@closure/shell-core/core/pathGuard';
import { isShowcaseSandboxPath } from '@closure/desktop-agent';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';

const isExposureSandbox = (projectDir: string, projectId?: string): boolean =>
  isShowcaseSandboxPath(projectDir) || isShowcaseSandboxTarget({ projectId, projectDir });

export function inferSourceFileRatingScope(
  relPath: string,
  content: string,
  chapterTrackMap: ReadonlyMap<string, ChapterTrackMetadata>,
): EmbeddingRatingScope | null {
  if (isRestrictedAdultRelativePath(relPath) || hasDocumentAdultFrontmatter(content))
    return 'adult_only';
  const chapterId = deriveChapterIdFromRelPath(relPath);
  if (chapterId) {
    const trackMeta = chapterTrackMap.get(chapterId);
    if (trackMeta && shouldExcludeChapterFromTrack(trackMeta, 'all_ages')) return 'adult_only';
    try {
      const fm = splitChapterFrontmatter(content).frontmatter;
      if (fm) {
        const parsed = yaml.parse(
          fm.replace(/^\uFEFF?\s*---[ \t]*\r?\n/, '').replace(/\r?\n---[ \t]*\r?\n?$/, ''),
        );
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
          return parseFrontmatterExplicitRatingScope(parsed as Record<string, unknown>);
      }
    } catch {
      /* malformed YAML adult signals already caught Fail-Closed above */
    }
    return null;
  }
  if (relPath.startsWith('settings/')) {
    const parsed = parseSettingMd(content);
    if (resolveSettingMdRatingScope(parsed.frontmatter, parsed.body, relPath) === 'adult_only')
      return 'adult_only';
    return parsed.frontmatter.rating_scope ?? null;
  }
  return null;
}

export const DEFAULT_EXPOSURE_BACKFILL_BATCH_SIZE = 20;
const AUTHOR_PRUNE = { stripAuthorOnly: true, stripAdultOnly: false } as const;
const ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const PHRASE_SPLIT_RE = /[，,、；;。！？!?\n/|：:（）()【】[\]]+/u;
const projectExposureQueues = new Map<string, Promise<void>>();

export const hasSqliteTableSafe = (db: Database.Database, name: string): boolean => {
  try {
    return Boolean(
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name=? LIMIT 1")
        .get(name),
    );
  } catch {
    return false;
  }
};
export const stripTornRetrySuffix = (revision: string): string =>
  revision.replace(/:torn-retry(?:-\d+)?$/u, '');
export const computeDirtyRatio = (dirtyUnits: number, totalUnits: number): number =>
  dirtyUnits <= 0 ? 0 : totalUnits > 0 ? dirtyUnits / totalUnits : 1;

export const isCanonCardsRelPath = (rel: string): boolean =>
  /(?:^|\/)canon\/cards\.yaml$/i.test(rel.replace(/\\/g, '/'));
export const isNonMarkdownCanonYamlPath = (rel: string): boolean =>
  /^canon\/.+\.ya?ml$/i.test(rel.replace(/\\/g, '/').replace(/^\/+/, ''));

export async function withProjectExposureQueue<T>(
  dir: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const key = normalizeProjectKey(dir);
  const prev = projectExposureQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const tail = prev.then(
    () =>
      new Promise<void>((r) => {
        release = r;
      }),
  );
  projectExposureQueues.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (projectExposureQueues.get(key) === tail) projectExposureQueues.delete(key);
  }
}

function readProjectRawSafe(dir: string): Record<string, unknown> | null {
  try {
    let raw: Record<string, unknown> | null = null;
    const doc = loadProjectReadonly(dir, (r) => {
      raw = r;
    });
    return raw ?? (doc as Record<string, unknown> | null);
  } catch {
    return null;
  }
}

export function buildNarrativeOrderMapFromProject(dir: string): Record<string, number> {
  const map: Record<string, number> = {};
  let next = 1;
  const add = (id: unknown) => {
    const clean = typeof id === 'string' ? id.trim().replace(/\.md$/i, '') : '';
    if (clean && map[clean] === undefined) map[clean] = next++;
  };
  const parsed = readProjectRawSafe(dir);
  if (!parsed) return map;
  const novel = (parsed.novel && typeof parsed.novel === 'object' ? parsed.novel : null) as Record<
    string,
    unknown
  > | null;
  const chapters = (
    Array.isArray(parsed.chapters)
      ? parsed.chapters
      : Array.isArray(novel?.chapters)
        ? novel.chapters
        : []
  ).filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'));
  const ord = (c: Record<string, unknown>) =>
    typeof c.sort_order === 'number'
      ? c.sort_order
      : typeof c.sortOrder === 'number'
        ? c.sortOrder
        : Number.MAX_SAFE_INTEGER;
  for (const ch of [...chapters].sort((a, b) => ord(a) - ord(b))) add(ch.id);
  const vols = Array.isArray(parsed.volumes)
    ? parsed.volumes
    : Array.isArray(novel?.volumes)
      ? novel.volumes
      : [];
  for (const vol of vols) {
    const vchs =
      vol && typeof vol === 'object' && Array.isArray((vol as Record<string, unknown>).chapters)
        ? ((vol as Record<string, unknown>).chapters as unknown[])
        : [];
    for (const ch of vchs)
      add(typeof ch === 'string' ? ch : (ch as Record<string, unknown> | null)?.id);
  }
  return map;
}

export function loadProjectEntitiesAndIndulgencesForExposure(dir: string, allowAdult: boolean) {
  const parsed = readProjectRawSafe(dir);
  const entities: DepictionEntityDescriptor[] = [];
  const indulgences: DepictionIndulgenceDescriptor[] = [];
  const minorEntityIds: string[] = [];
  const expectedFacetsByEntity: Record<string, Array<{ facetId: string; facetKind: string }>> = {};
  if (!parsed) return { entities, indulgences, minorEntityIds, expectedFacetsByEntity };

  let schema = null;
  try {
    schema = readCardSchemaOptionalSync(dir);
  } catch {
    schema = null;
  }
  for (const raw of Array.isArray(parsed.asset_cards) ? parsed.asset_cards : []) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;
    if (isRestrictedJsonRecord(rec, AUTHOR_PRUNE)) continue;
    const isAdult =
      isAdultOnlyAssetCard(rec, schema) ||
      resolveAssetCardRatingScope(rec, schema) === 'adult_only' ||
      isRestrictedJsonRecord(rec, ADULT_PRUNE);
    if (isAdult && !allowAdult) continue;
    const entityId = typeof rec.id === 'string' ? rec.id.trim() : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!entityId || !name) continue;
    const basics =
      rec.basics && typeof rec.basics === 'object' && !Array.isArray(rec.basics)
        ? (rec.basics as Record<string, unknown>)
        : null;
    const rawAliases = Array.isArray(basics?.aliases)
      ? basics.aliases
      : Array.isArray(rec.aliases)
        ? rec.aliases
        : [];
    const aliases = rawAliases.filter(
      (a): a is string => typeof a === 'string' && a.trim().length > 0,
    );
    const app = (
      rec.appearance && typeof rec.appearance === 'object' ? rec.appearance : {}
    ) as Record<string, unknown>;
    const rawTier =
      typeof rec.characterTier === 'string'
        ? rec.characterTier
        : typeof rec.tier === 'string'
          ? rec.tier
          : '';
    const tier = rawTier.toLowerCase();
    if (tier === 'minor' || tier === 'background' || tier === 'cameo' || tier === 'c')
      minorEntityIds.push(entityId);
    const slots: Partial<Record<DepictionFoldableCharacterSlot, string | readonly string[]>> = {};
    const expected: Array<{ facetId: string; facetKind: string }> = [];
    for (const slot of DEPICTION_FOLDABLE_CHARACTER_SLOTS) {
      const rawVal =
        slot === 'idleActions' && app.idleActions && typeof app.idleActions === 'object'
          ? Object.values(app.idleActions as Record<string, unknown>)
          : app[slot];
      const list = (Array.isArray(rawVal) ? rawVal : [rawVal]).filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0,
      );
      if (list.length === 0) continue;
      slots[slot] = list.length === 1 ? list[0]! : list;
      for (const item of list) {
        for (const p of item.split(PHRASE_SPLIT_RE)) {
          if (p.trim().length >= 2)
            expected.push({
              facetId: computeDepictionFacetId(entityId, slot, p.trim()),
              facetKind: slot,
            });
        }
      }
    }
    const type = typeof rec.type === 'string' ? rec.type.toLowerCase() : '';
    let propAppearance: string | readonly string[] | undefined;
    if (['prop', 'item', 'artifact'].includes(type)) {
      if (typeof rec.appearance === 'string' && rec.appearance.trim()) {
        propAppearance = rec.appearance.trim();
      } else if (Array.isArray(rec.appearance)) {
        const vals = rec.appearance.filter(
          (v): v is string => typeof v === 'string' && v.trim().length > 0,
        );
        if (vals.length > 0) propAppearance = vals;
      } else if (rec.appearance && typeof rec.appearance === 'object') {
        const vals = Object.values(rec.appearance as Record<string, unknown>).flatMap((v) =>
          typeof v === 'string' && v.trim()
            ? [v.trim()]
            : Array.isArray(v)
              ? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              : [],
        );
        if (vals.length > 0) propAppearance = vals;
      }
    }
    if (expected.length > 0) expectedFacetsByEntity[entityId] = expected;
    entities.push({
      entityId,
      name,
      aliases,
      slots,
      ...(propAppearance ? { propAppearance } : {}),
    });
  }
  const obsList = (parsed.creative_brief as Record<string, unknown> | undefined)
    ?.author_taste_profile as { obsessions?: AuthorObsessionItem[] } | undefined;
  for (const obs of Array.isArray(obsList?.obsessions) ? obsList.obsessions : []) {
    if (!obs?.id || (obs.ratingScope === 'adult_only' && !allowAdult)) continue;
    indulgences.push({
      id: obs.id,
      title: obs.title,
      anchorKeywords: obs.anchorKeywords,
      ratingScope: obs.ratingScope === 'adult_only' ? 'adult_only' : 'general',
    });
  }
  return { entities, indulgences, minorEntityIds, expectedFacetsByEntity };
}

function parseExposureMeta(raw: string) {
  let isFlashback = false,
    povTrack = 'main',
    inStoryTimeAnchor = '';
  try {
    const fm = splitChapterFrontmatter(raw).frontmatter;
    if (fm) {
      const parsed = yaml.parse(
        fm.replace(/^\uFEFF?\s*---[ \t]*\r?\n/, '').replace(/\r?\n---[ \t]*\r?\n?$/, ''),
      ) as Record<string, unknown> | null;
      if (parsed && typeof parsed === 'object') {
        isFlashback = parsed.is_flashback === true || parsed.isFlashback === true;
        if (typeof parsed.pov_track === 'string' && parsed.pov_track.trim())
          povTrack = parsed.pov_track.trim();
        if (typeof parsed.in_story_time_anchor === 'string' && parsed.in_story_time_anchor.trim())
          inStoryTimeAnchor = parsed.in_story_time_anchor.trim();
      }
    }
  } catch {
    /* ignore malformed frontmatter */
  }
  return { isFlashback, povTrack, inStoryTimeAnchor };
}

export function refreshSingleChapterExposureInDb(input: {
  db: Database.Database;
  projectDir: string;
  projectId: string;
  chapterId: string;
  content: string;
  ratingScope: RatingScopeTag;
  isFlashback?: boolean;
  povTrack?: string;
  inStoryTimeAnchor?: string;
  nowMs?: number;
}): number {
  if (isExposureSandbox(input.projectDir, input.projectId)) return 0;
  if (
    !input.db.open ||
    input.db.readonly ||
    !hasSqliteTableSafe(input.db, 'project_depiction_exposure')
  )
    return 0;
  const fm = parseExposureMeta(input.content);
  const loaded = loadProjectEntitiesAndIndulgencesForExposure(
    input.projectDir,
    input.ratingScope === 'adult_only',
  );
  const extracted = extractChapterDepictionExposures({
    projectId: input.projectId,
    chapterId: input.chapterId,
    chapterText: input.content,
    ratingScope: input.ratingScope,
    povTrack: input.povTrack ?? fm.povTrack,
    inStoryTimeAnchor: input.inStoryTimeAnchor ?? fm.inStoryTimeAnchor,
    isFlashback: input.isFlashback ?? fm.isFlashback,
    entities: loaded.entities,
    indulgences: loaded.indulgences,
    nowMs: input.nowMs,
  });
  if (extracted.length === 0) {
    const sourceContentHash = createHash('sha256').update(input.content, 'utf8').digest('hex');
    replaceChapterDepictionExposures(input.db, input.projectId, input.chapterId, [
      makeDepictionScannedSentinelRecord({
        projectId: input.projectId,
        chapterId: input.chapterId,
        sourceContentHash,
        ratingScope: input.ratingScope,
        nowMs: input.nowMs,
      }),
    ]);
    return 0;
  }
  return replaceChapterDepictionExposures(input.db, input.projectId, input.chapterId, extracted);
}

/** Delete chapter exposures & mark spanning macro reviews stale without erasing user highlights. */
export function cleanChapterExposureAndMacroStale(
  db: Database.Database,
  chapterId: string,
  chapterOrderMap: ReadonlyMap<string, number>,
): number {
  let changes = 0;
  if (hasSqliteTableSafe(db, 'project_depiction_exposure')) {
    const pids = db
      .prepare('SELECT DISTINCT project_id FROM project_depiction_exposure WHERE chapter_id = ?')
      .all(chapterId) as Array<{ project_id: string }>;
    for (const row of pids)
      changes += deleteDepictionExposuresForChapter(db, row.project_id, chapterId);
  }
  if (hasSqliteTableSafe(db, 'project_macro_reviews')) {
    const ord = chapterOrderMap.get(chapterId);
    if (ord !== undefined) {
      const pids = db
        .prepare('SELECT DISTINCT project_id FROM project_macro_reviews')
        .all() as Array<{ project_id: string }>;
      for (const row of pids)
        changes += markSpanningMacroReviewsStale(db, row.project_id, ord, 'chapter_deleted');
    }
  }
  return changes;
}

/** Post-commit 0-LLM exposure refresh, stale macro-review flagging & Stage 2B lazy backfill. */
export async function runPostCommitExposureAndBackfill(input: {
  db: Database.Database;
  projectDir: string;
  projectId: string;
  stagedFiles: readonly StagedDerivedFile[];
  dirtyChapterIds: ReadonlySet<string>;
  removedChapterIds: ReadonlySet<string>;
  refreshAllChapters: boolean;
  chapterTrackMap: ReadonlyMap<string, ChapterTrackMetadata>;
  nowMs: number;
  maxBackfillBatch?: number;
  signal?: AbortSignal;
  onRemainingBackfill?: () => void;
}): Promise<{ remainingBackfill: number }> {
  if (isExposureSandbox(input.projectDir, input.projectId)) return { remainingBackfill: 0 };
  if (
    !input.db.open ||
    input.db.readonly ||
    !hasSqliteTableSafe(input.db, 'project_depiction_exposure')
  )
    return { remainingBackfill: 0 };
  return withProjectExposureQueue(input.projectDir, async () => {
    const orderMap = buildNarrativeOrderMapFromProject(input.projectDir);
    for (const chId of input.removedChapterIds)
      deleteDepictionExposuresForChapter(input.db, input.projectId, chId);
    const indexed = new Set(
      (
        input.db
          .prepare(
            'SELECT DISTINCT chapter_id FROM project_depiction_exposure WHERE project_id = ?',
          )
          .all(input.projectId) as Array<{ chapter_id: string }>
      ).map((r) => r.chapter_id),
    );
    const maxBackfill = input.maxBackfillBatch ?? DEFAULT_EXPOSURE_BACKFILL_BATCH_SIZE;
    let backfilled = 0,
      remainingBackfill = 0;
    for (const file of input.stagedFiles) {
      if (!file.chapterId || input.signal?.aborted) continue;
      const isDirty = input.refreshAllChapters || input.dirtyChapterIds.has(file.chapterId);
      const isMissing = !indexed.has(file.chapterId);
      if (!isDirty && !isMissing) continue;
      if (!isDirty && backfilled >= maxBackfill) {
        remainingBackfill += 1;
        continue;
      }
      try {
        const abs = path.resolve(input.projectDir, ...file.fileRelPath.split('/'));
        assertStrictlyInside(input.projectDir, abs);
        const content = await readFile(abs, 'utf8');
        const trackMeta = input.chapterTrackMap.get(file.chapterId);
        const scope: RatingScopeTag =
          file.ratingScope === 'adult_only' ||
          (trackMeta && shouldExcludeChapterFromTrack(trackMeta, 'all_ages'))
            ? 'adult_only'
            : 'general';
        refreshSingleChapterExposureInDb({
          db: input.db,
          projectDir: input.projectDir,
          projectId: input.projectId,
          chapterId: file.chapterId,
          content,
          ratingScope: scope,
          nowMs: input.nowMs,
        });
        indexed.add(file.chapterId);
        if (!isDirty) backfilled += 1;
      } catch {
        /* skip unreadable or missing file */
      }
    }
    if (hasSqliteTableSafe(input.db, 'project_macro_reviews')) {
      const reason = input.refreshAllChapters ? 'canon_cards_updated' : 'chapter_content_changed';
      for (const chId of new Set([...input.dirtyChapterIds, ...input.removedChapterIds])) {
        if (typeof orderMap[chId] === 'number')
          markSpanningMacroReviewsStale(input.db, input.projectId, orderMap[chId]!, reason);
      }
    }
    if (remainingBackfill > 0) input.onRemainingBackfill?.();
    return { remainingBackfill };
  });
}
