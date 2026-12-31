import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isCharacterDesignSchoolId,
  resolveEpisodeIdForChapter,
  stripChapterFrontmatter,
  type PreWriteValveInput,
} from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { getDb } from '@closure/storage-engine/db';
import {
  latestPublishedWorldGeneration,
  latestWorldGeneration,
  readChapterSummaryGeneration,
  type ChapterSummaryRecord,
} from '../db/worldStateRepository';
import { MENTION_SYNOPSIS_STALE_NOTE } from '@closure/storage-engine/db/mentionLedgerRepository';

type WorldGenRecord = NonNullable<ReturnType<typeof latestWorldGeneration>>;
type BasisSourceRef = NonNullable<NonNullable<WorldGenRecord['basis']>['sourceRefs']>[number];

const sha256Hex = (value: Buffer | string): string =>
  createHash('sha256').update(value).digest('hex');

async function readFileHashesWithinProject(
  projectPath: string,
  relPath: string,
): Promise<{ rawSha: string; bodySha: string } | undefined> {
  try {
    const absPath = path.resolve(projectPath, relPath);
    assertWithinProject(projectPath, absPath);
    const rawBuf = await readFile(absPath);
    return {
      rawSha: sha256Hex(rawBuf),
      bodySha: sha256Hex(stripChapterFrontmatter(rawBuf.toString('utf8'))),
    };
  } catch {
    return undefined;
  }
}

async function chapterFileRefMatchesDisk(
  projectPath: string,
  ref: BasisSourceRef,
  sectionContentFiles: ReadonlyArray<string>,
): Promise<boolean> {
  const locatorKey =
    ref.locator?.kind === 'chapter-file' && typeof ref.locator.key === 'string'
      ? ref.locator.key.trim()
      : '';
  const primaryRel = locatorKey || `chapters/${ref.sourceId}.md`;
  const primary = await readFileHashesWithinProject(projectPath, primaryRel);
  if (primary !== undefined) {
    return primary.rawSha === ref.revision || primary.bodySha === ref.revision;
  }
  if (!locatorKey) {
    for (const rel of sectionContentFiles) {
      const hashes = await readFileHashesWithinProject(projectPath, rel);
      if (hashes && (hashes.rawSha === ref.revision || hashes.bodySha === ref.revision)) {
        return true;
      }
    }
  }
  return false;
}

async function draftShaMatchesSectionFiles(
  projectPath: string,
  draftSha: unknown,
  sectionContentFiles: ReadonlyArray<string>,
): Promise<boolean> {
  if (typeof draftSha !== 'string' || draftSha.length !== 64) return false;
  for (const rel of sectionContentFiles) {
    const hashes = await readFileHashesWithinProject(projectPath, rel);
    if (hashes && (draftSha === hashes.rawSha || draftSha === hashes.bodySha)) return true;
  }
  return false;
}

async function isWorldGenerationProseFresh(
  projectPath: string,
  gen: WorldGenRecord,
  sectionContentFiles: ReadonlyArray<string>,
): Promise<boolean> {
  const refs = gen.basis?.sourceRefs ?? [];
  const chapterFileRefs = refs.filter(
    (ref) => ref.domain === 'chapter-file' && ref.clock === 'chapter-file-sha',
  );
  if (chapterFileRefs.length > 0) {
    for (const ref of chapterFileRefs) {
      if (!(await chapterFileRefMatchesDisk(projectPath, ref, sectionContentFiles))) return false;
    }
    return true;
  }
  return draftShaMatchesSectionFiles(projectPath, gen.basis?.draftSha256, sectionContentFiles);
}

function readSummaryFreshnessMeta(
  projectId: string | undefined,
  episodeId: string | undefined,
  updatedAt: string | undefined,
): { sourceRefs: BasisSourceRef[]; draftSha256?: string; materializedAtMs?: number } {
  let basisJson: string | null = null;
  let materializedAtMs: number | undefined;
  if (projectId && episodeId) {
    try {
      basisJson = readChapterSummaryGeneration(projectId, episodeId)?.basisJson ?? null;
    } catch {
      basisJson = null;
    }
    try {
      const tsRow = getDb()
        .prepare(
          'SELECT materialized_at_ms FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
        )
        .get(projectId, episodeId) as { materialized_at_ms: number | null } | undefined;
      if (
        typeof tsRow?.materialized_at_ms === 'number' &&
        Number.isFinite(tsRow.materialized_at_ms)
      ) {
        materializedAtMs = tsRow.materialized_at_ms;
      }
    } catch {
      /* DB unavailable in lightweight unit tests */
    }
  }
  if (materializedAtMs === undefined && typeof updatedAt === 'string' && updatedAt.trim()) {
    const normalized = updatedAt.includes('T') ? updatedAt : `${updatedAt.replace(' ', 'T')}Z`;
    const parsedMs = Date.parse(normalized);
    if (Number.isFinite(parsedMs)) materializedAtMs = parsedMs;
  }
  let sourceRefs: BasisSourceRef[] = [];
  let draftSha256: string | undefined;
  if (basisJson) {
    try {
      const parsed = JSON.parse(basisJson) as { sourceRefs?: unknown; draftSha256?: unknown };
      if (Array.isArray(parsed.sourceRefs)) sourceRefs = parsed.sourceRefs as BasisSourceRef[];
      if (typeof parsed.draftSha256 === 'string') draftSha256 = parsed.draftSha256;
    } catch {
      /* ignore malformed basis_json */
    }
  }
  return { sourceRefs, draftSha256, materializedAtMs };
}

async function isEpisodeSummaryFresh(params: {
  projectPath: string;
  projectId: string | undefined;
  episodeId: string | undefined;
  sectionContentFiles: ReadonlyArray<string>;
  summaryRow: ChapterSummaryRecord | undefined;
}): Promise<boolean> {
  const { projectPath, projectId, episodeId, sectionContentFiles, summaryRow } = params;
  if (!summaryRow) return false;
  const degradedNote =
    typeof summaryRow.summary.degradedNote === 'string'
      ? summaryRow.summary.degradedNote.trim()
      : '';
  if (
    degradedNote.includes(MENTION_SYNOPSIS_STALE_NOTE) ||
    (degradedNote.length > 0 && /stale|修改|过期|降档|失败/i.test(degradedNote))
  ) {
    return false;
  }
  const meta = readSummaryFreshnessMeta(projectId, episodeId, summaryRow.updatedAt);
  const chapterFileRefs = meta.sourceRefs.filter(
    (ref) => ref.domain === 'chapter-file' && ref.clock === 'chapter-file-sha',
  );
  for (const ref of chapterFileRefs) {
    if (!(await chapterFileRefMatchesDisk(projectPath, ref, sectionContentFiles))) return false;
  }
  if (
    meta.draftSha256 !== undefined &&
    !(await draftShaMatchesSectionFiles(projectPath, meta.draftSha256, sectionContentFiles))
  ) {
    return false;
  }
  if (projectId && episodeId) {
    let latestPublished: WorldGenRecord | undefined;
    try {
      latestPublished = latestPublishedWorldGeneration(projectId, episodeId);
    } catch {
      latestPublished = undefined;
    }
    if (latestPublished) {
      if (
        chapterFileRefs.length === 0 &&
        meta.draftSha256 === undefined &&
        !(await isWorldGenerationProseFresh(projectPath, latestPublished, sectionContentFiles))
      ) {
        return false;
      }
      const sameEpWorldGenRefs = meta.sourceRefs.filter(
        (ref) => ref.domain === 'world-generation' && ref.sourceId === episodeId,
      );
      if (sameEpWorldGenRefs.length > 0) {
        const expectedRevision = `${latestPublished.generation}:published`;
        if (!sameEpWorldGenRefs.every((ref) => ref.revision === expectedRevision)) return false;
      } else if (
        meta.materializedAtMs !== undefined &&
        latestPublished.createdAtMs > meta.materializedAtMs
      ) {
        return false;
      }
    }
  }
  return true;
}

export async function isEpisodeWorldExtractionFresh(params: {
  projectPath: string;
  projectId: string | undefined;
  episodeId: string | undefined;
  sectionContentFiles: ReadonlyArray<string>;
}): Promise<boolean> {
  const { projectPath, projectId, episodeId, sectionContentFiles } = params;
  if (!projectId || !episodeId) return false;
  let latest: ReturnType<typeof latestWorldGeneration>;
  try {
    latest = latestWorldGeneration(projectId, episodeId);
  } catch {
    return false;
  }
  if (!latest || latest.status !== 'published') return false;
  return isWorldGenerationProseFresh(projectPath, latest, sectionContentFiles);
}

export async function collectPriorDraftedChapters(params: {
  projectPath: string;
  projectId: string | undefined;
  rawChapters: ReadonlyArray<Record<string, unknown>>;
  rawEpisodes: ReadonlyArray<Record<string, unknown>>;
  summaryByEpisode: ReadonlyMap<string, ChapterSummaryRecord>;
}): Promise<
  Array<{
    chapterNumber: number;
    episodeId?: string;
    hasProse: boolean;
    hasFreshSummary: boolean;
    hasFreshWorldExtraction: boolean;
  }>
> {
  const { projectPath, projectId, rawChapters, rawEpisodes, summaryByEpisode } = params;
  const result: Array<{
    chapterNumber: number;
    episodeId?: string;
    hasProse: boolean;
    hasFreshSummary: boolean;
    hasFreshWorldExtraction: boolean;
  }> = [];
  for (let i = 0; i < rawChapters.length; i++) {
    const ch = rawChapters[i];
    const chId = typeof ch.id === 'string' ? ch.id : '';
    const chapterNumber = typeof ch.sort_order === 'number' ? ch.sort_order + 1 : i + 1;
    const epId = chId
      ? resolveEpisodeIdForChapter(rawEpisodes as never, rawChapters as never, chId)
      : undefined;
    const sections = Array.isArray(ch.sections)
      ? (ch.sections as Array<{ content_file?: unknown }>)
      : [];
    const sectionContentFiles = sections
      .map((sec) => (typeof sec?.content_file === 'string' ? sec.content_file.trim() : ''))
      .filter(Boolean);
    let hasProse = false;
    for (const rel of sectionContentFiles) {
      try {
        if ((await readFile(path.resolve(projectPath, rel), 'utf-8')).trim().length > 0) {
          hasProse = true;
          break;
        }
      } catch {
        /* missing or unreadable section */
      }
    }
    const summaryRow = epId ? summaryByEpisode.get(epId) : undefined;
    const hasFreshWorldExtraction = await isEpisodeWorldExtractionFresh({
      projectPath,
      projectId,
      episodeId: epId,
      sectionContentFiles,
    });
    const hasFreshSummary = await isEpisodeSummaryFresh({
      projectPath,
      projectId,
      episodeId: epId,
      sectionContentFiles,
      summaryRow,
    });
    result.push({
      chapterNumber,
      ...(epId ? { episodeId: epId } : {}),
      hasProse,
      hasFreshSummary,
      hasFreshWorldExtraction,
    });
  }
  return result;
}

export function resolveShellPreWriteMetaFlags(params: {
  rawDoc: Record<string, unknown>;
  optionOutlineDepth?: PreWriteValveInput['outlineDepth'];
  priorDraftedChapters: ReadonlyArray<{ hasProse: boolean }>;
}): {
  outlineMirrorStale: boolean;
  creativeBrief: PreWriteValveInput['creativeBrief'] | undefined;
  outlineDepth: PreWriteValveInput['outlineDepth'] | undefined;
  hasExistingChapters: boolean;
  characterDesignSchoolEstablished: boolean;
} {
  const { rawDoc, optionOutlineDepth, priorDraftedChapters } = params;
  const fieldMeta = (
    rawDoc.field_metadata && typeof rawDoc.field_metadata === 'object'
      ? rawDoc.field_metadata
      : undefined
  ) as Record<string, { stale?: boolean } | undefined> | undefined;
  const outlineMirrorStale = Boolean(fieldMeta?.outline_v2?.stale || fieldMeta?.outline?.stale);
  const creativeBrief = rawDoc.creative_brief as PreWriteValveInput['creativeBrief'] | undefined;
  const outlineDepth =
    optionOutlineDepth ??
    (rawDoc.outline_depth as PreWriteValveInput['outlineDepth']) ??
    ((creativeBrief as Record<string, unknown> | undefined)
      ?.outline_depth as PreWriteValveInput['outlineDepth']);
  const hasExistingChapters = priorDraftedChapters.some((c) => c.hasProse);
  const configuredSchools = creativeBrief?.creative_philosophy?.characterDesignSchools;
  const characterDesignSchoolEstablished =
    hasExistingChapters ||
    (Array.isArray(configuredSchools) &&
      configuredSchools.filter(isCharacterDesignSchoolId).length > 0);
  return {
    outlineMirrorStale,
    creativeBrief,
    outlineDepth,
    hasExistingChapters,
    characterDesignSchoolEstablished,
  };
}

export function extractDocEpisodesAndChapters(doc: Record<string, unknown> | null): {
  rawEpisodes: Array<{ id: string; index: number }>;
  rawChapters: Array<{ id: string; sort_order?: number; sections?: unknown }>;
} {
  const rawEpisodes = Array.isArray(doc?.episode_outlines)
    ? (doc.episode_outlines as Array<{ id?: unknown; index?: unknown }>).filter(
        (ep): ep is { id: string; index: number } =>
          typeof ep.id === 'string' && typeof ep.index === 'number',
      )
    : [];
  const rawChapters = Array.isArray((doc?.novel as { chapters?: unknown } | undefined)?.chapters)
    ? (
        doc!.novel as {
          chapters: Array<{ id?: unknown; sort_order?: unknown; sections?: unknown }>;
        }
      ).chapters.filter(
        (ch): ch is { id: string; sort_order?: number; sections?: unknown } =>
          typeof ch.id === 'string',
      )
    : [];
  return { rawEpisodes, rawChapters };
}

export function extractChapterSectionFiles(
  matchedChapter: { sections?: unknown } | undefined,
  chapterId: string,
): { sectionFiles: string[]; relFile: string } {
  const sectionFiles = (
    Array.isArray(matchedChapter?.sections)
      ? (matchedChapter.sections as Array<{ content_file?: unknown }>)
      : []
  )
    .map((s) => (typeof s?.content_file === 'string' ? s.content_file.trim() : ''))
    .filter(Boolean);
  return { sectionFiles, relFile: sectionFiles[0] || `chapters/${chapterId}.md` };
}
