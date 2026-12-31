import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveEpisodeIdForChapter, stripChapterFrontmatter } from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { MENTION_SYNOPSIS_STALE_NOTE } from '@closure/storage-engine/db/mentionLedgerRepository';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { isStaleSummaryDegradedNote } from '../runtime/sourceUpdates/mentionReconcileState';
import {
  extractChapterSectionFiles,
  extractDocEpisodesAndChapters,
} from './closurePrewriteMetaHelper';

export async function hasNonEmptyChapterProse(
  projectPath: string,
  sectionFiles: readonly string[],
  options?: { readonly throwOnIoError?: boolean },
): Promise<boolean> {
  for (const rel of sectionFiles) {
    try {
      const abs = path.resolve(projectPath, rel);
      assertWithinProject(projectPath, abs);
      if (stripChapterFrontmatter(await readFile(abs, 'utf-8')).trim().length > 0) return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      if (options?.throwOnIoError) throw err;
    }
  }
  return false;
}

export async function inspectAndCleanChapterSummaryForClear(
  projectPath: string,
  chapterId: string,
): Promise<{
  blockReason?: 'summary-missing' | 'summary-degraded';
  checkFailed: boolean;
}> {
  if (isShowcaseSandboxTarget(projectPath)) {
    return { checkFailed: false };
  }
  try {
    const { loadProject } = await import('../sync');
    const { rawEpisodes: episodes, rawChapters: chapters } = extractDocEpisodesAndChapters(
      loadProject(projectPath) as Record<string, unknown> | null,
    );
    const matched = chapters.find((ch) => ch.id === chapterId);
    const { sectionFiles, relFile } = extractChapterSectionFiles(matched, chapterId);
    const hasProse = await hasNonEmptyChapterProse(
      projectPath,
      sectionFiles.length > 0 ? sectionFiles : [relFile],
      { throwOnIoError: true },
    );
    const episodeId = resolveEpisodeIdForChapter(episodes, chapters, chapterId);
    if (!episodeId) return { checkFailed: false };
    const projectId = getProject(path.resolve(projectPath))?.projectId;
    if (projectId && isShowcaseSandboxTarget({ projectPath, projectId })) {
      return { checkFailed: false };
    }
    if (!projectId) {
      return hasProse
        ? { blockReason: 'summary-missing', checkFailed: false }
        : { checkFailed: false };
    }
    const { getDb } = await import('@closure/storage-engine/db');
    const db = getDb();
    const row = db
      .prepare(
        'SELECT summary FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
      )
      .get(projectId, episodeId) as { summary?: string | null } | undefined;
    let summaryObj: Record<string, unknown> | undefined;
    if (row?.summary) {
      try {
        const parsed: unknown = JSON.parse(row.summary);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          summaryObj = parsed as Record<string, unknown>;
        }
      } catch {
        summaryObj = undefined;
      }
    }
    if (!summaryObj) {
      return hasProse
        ? { blockReason: 'summary-missing', checkFailed: false }
        : { checkFailed: false };
    }
    if (
      typeof summaryObj.degradedNote === 'string' &&
      summaryObj.degradedNote.includes(MENTION_SYNOPSIS_STALE_NOTE)
    ) {
      const cleaned = summaryObj.degradedNote
        .split('；')
        .filter((part) => part.trim().length > 0 && !part.includes(MENTION_SYNOPSIS_STALE_NOTE))
        .join('；');
      if (cleaned.length > 0) summaryObj.degradedNote = cleaned;
      else delete summaryObj.degradedNote;
      if (!isShowcaseSandboxTarget({ projectPath, projectId })) {
        db.prepare(
          'UPDATE closure_chapter_summary SET summary = ? WHERE project_id = ? AND episode_id = ?',
        ).run(JSON.stringify(summaryObj), projectId, episodeId);
      }
    }
    if (
      hasProse &&
      typeof summaryObj.degradedNote === 'string' &&
      isStaleSummaryDegradedNote(summaryObj.degradedNote)
    ) {
      return { blockReason: 'summary-degraded', checkFailed: false };
    }
    return { checkFailed: false };
  } catch {
    return { checkFailed: true };
  }
}
