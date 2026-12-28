import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isCharacterDesignSchoolId,
  resolveEpisodeIdForChapter,
  stripChapterFrontmatter,
  type PreWriteValveInput,
} from '@closure/shared-contracts';
import { latestWorldGeneration, type ChapterSummaryRecord } from '../db/worldStateRepository';
import { qualifyDerived, resolveProjectWorkIdentity } from '../fs/sourceObserver';
import { MENTION_SYNOPSIS_STALE_NOTE } from '@closure/storage-engine/db/mentionLedgerRepository';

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
  const refs = latest.basis?.sourceRefs;
  if (refs && refs.length > 0) {
    try {
      const identity = resolveProjectWorkIdentity(projectPath);
      if (!identity.ok) return false;
      const qualification = await qualifyDerived({
        projectPath,
        product: { work: identity.identity, domain: 'world-generation', sourceId: episodeId },
      });
      return qualification.status === 'current';
    } catch {
      return false;
    }
  }
  const draftSha = latest.basis?.draftSha256;
  if (typeof draftSha === 'string' && draftSha.length === 64) {
    for (const rel of sectionContentFiles) {
      try {
        const raw = await readFile(path.resolve(projectPath, rel), 'utf-8');
        const wholeSha = createHash('sha256').update(raw, 'utf8').digest('hex');
        const bodySha = createHash('sha256')
          .update(stripChapterFrontmatter(raw), 'utf8')
          .digest('hex');
        if (draftSha === wholeSha || draftSha === bodySha) return true;
      } catch {
        /* missing or unreadable section */
      }
    }
  }
  return false;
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
    const isStale = Boolean(
      typeof summaryRow?.summary.degradedNote === 'string' &&
        summaryRow.summary.degradedNote.includes(MENTION_SYNOPSIS_STALE_NOTE),
    );
    const hasFreshWorldExtraction = await isEpisodeWorldExtractionFresh({
      projectPath,
      projectId,
      episodeId: epId,
      sectionContentFiles,
    });
    result.push({
      chapterNumber,
      ...(epId ? { episodeId: epId } : {}),
      hasProse,
      hasFreshSummary: Boolean(summaryRow) && !isStale,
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
