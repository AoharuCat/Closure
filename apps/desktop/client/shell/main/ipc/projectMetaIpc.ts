import { showOpenDialogForEvent } from '../platform/macosDialog';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { sanitizeDiskName } from '@closure/shared-contracts/fs/naming';
import {
  assertNotInternalProjectMetadataPath,
  assertSafePath,
  assertWithinProject,
  assertWritableSafePath,
} from '../core/pathGuard';
import { createDomainActionRegistrar } from '../security/domainAction';
import {
  assertSenderBoundToProject,
  isShowcaseSandboxTarget,
  resolveSenderActiveProjectScope,
} from '../core/showcaseExecutionPolicy';
import { findProjectRootFor } from '../fs/localHistory';
import { withProjectLock } from '../fs/projectWriteLock';
import { getLogger } from '../logger';
import { notifyUI, notifyProjectQuarantined } from '../core/toolNotify';
import { readDirectoryRecursive } from './projectIpcHelpers';
import { commitProjectCreateNode } from './gitIpc';
import {
  isPlaceholderChapterTitle,
  readChapterH1TitleFromDisk,
  resolveEffectiveChapterTitle,
} from './chapterTitleSync';
import { expandLinuxCaseInsensitiveFilters } from './linuxDialogFilters';
import {
  clearDeferredChaptersMetaSync,
  flushDeferredChaptersMetaSync,
  isProjectMetaLeaderRunActive,
  scheduleDeferredChaptersMetaSync,
  setProjectMetaLeaderRunChecker,
} from './projectMetaRunGate';
import { syncChapterFrontmatterOrdersIfReordered } from './chapterFrontmatterOrderSync';
import {
  DUAL_TRACK_CHAPTER_FIELD_PAIRS,
  applyMetaToDocument,
  convertDocxToMarkdown,
  extractImportedChapterTitleAndWordCount,
  extractInitialProjectContentMode,
  projectMetaToLegacyShape,
  resolveProjectCoverImage,
  seedCreativeBrief,
  seedCreativePreferences,
  uniqueMarkdownPath,
  type SyncChaptersMetaEntry,
  type SyncChaptersMetaSection,
} from '../runtime/projectMetaDocHelpers';

export {
  clearDeferredChaptersMetaSync,
  convertDocxToMarkdown,
  flushDeferredChaptersMetaSync,
  projectMetaToLegacyShape,
  resolveProjectCoverImage,
  setProjectMetaLeaderRunChecker,
  type SyncChaptersMetaEntry,
  type SyncChaptersMetaSection,
};

async function applySyncChaptersMetaUnderLock(
  projectDir: string,
  chapters: SyncChaptersMetaEntry[],
  baseChapterIds?: string[],
  options?: { allowDefer?: boolean; preserveExistingDeferred?: boolean },
): Promise<{ ok: boolean; error?: string; mergedChapterIds?: string[] }> {
  try {
    const { loadProjectWithQuarantine, saveProject } = await import('../sync');
    const result = loadProjectWithQuarantine(projectDir);
    reportQuarantine(projectDir, result.quarantined);
    const doc = result.document;
    if (!doc) return { ok: false, error: 'project document not found' };
    const next = structuredClone(doc) as Record<string, any>;
    if (!next.novel) next.novel = { chapters: [] };
    // R5 外部写守卫：UI 待存快照可能基于工具写盘前的旧 project.yaml——原样全量
    // 胜出会把「快照之后由工具新增、UI 从未见过」的章从索引抹掉（.md 沦孤儿，
    // 数据不可再自动发现）。baseChapterIds = 渲染端见过的盘上章 id；只合回「盘上有、
    // payload 没有、且从未见过」的章——用户已知章的删除/重排是编辑意图，不复活。
    // 合并判定在项目锁内，读盘-合并-写盘对其他写者原子。缺省不传 → 守卫关闭（全量胜出）。
    const guardActive = Array.isArray(baseChapterIds);
    const payloadIds = new Set(chapters.map((ch) => ch.id));
    const seenIds = new Set(baseChapterIds ?? []);
    const diskChapters: Array<Record<string, any>> = Array.isArray(next.novel.chapters)
      ? next.novel.chapters
      : [];
    const externallyAdded = guardActive
      ? diskChapters.filter((ch) => ch?.id != null && !seenIds.has(ch.id) && !payloadIds.has(ch.id))
      : [];
    const mergedChapterIds = externallyAdded.map((ch) => ch.id as string);
    const input = externallyAdded.length > 0 ? [...chapters, ...externallyAdded] : chapters;
    next.novel.chapters = input.map((ch) => {
      const chRec = ch as Record<string, any>;
      const existing = (next.novel.chapters ?? []).find((e: any) => e.id === chRec.id);
      const merged: Record<string, any> = existing ? { ...existing } : {};

      // Copy defined non-camel base fields without letting `undefined` erase persisted properties
      const camelAliasSet = new Set([
        ...DUAL_TRACK_CHAPTER_FIELD_PAIRS.map(([, camel]) => camel),
        'episode_refs',
        'scene_span_bindings',
      ]);
      for (const [k, v] of Object.entries(chRec)) {
        if (camelAliasSet.has(k) || k === 'sections') continue;
        if (v === undefined) continue;
        if (v === null) {
          delete merged[k];
        } else {
          merged[k] = v;
        }
      }
      if (chRec.episodeRefs === undefined && chRec.episode_refs !== undefined) {
        if (chRec.episode_refs === null) delete merged.episodeRefs;
        else merged.episodeRefs = chRec.episode_refs;
      }
      if (chRec.sceneSpanBindings === undefined && chRec.scene_span_bindings !== undefined) {
        if (chRec.scene_span_bindings === null) delete merged.sceneSpanBindings;
        else merged.sceneSpanBindings = chRec.scene_span_bindings;
      }
      delete merged.episode_refs;
      delete merged.scene_span_bindings;

      // Normalize and preserve all 8 dual-track optional fields (snake_case canonical + camelCase fallback)
      for (const [snakeKey, camelKey] of DUAL_TRACK_CHAPTER_FIELD_PAIRS) {
        const hasSnake =
          Object.prototype.hasOwnProperty.call(chRec, snakeKey) && chRec[snakeKey] !== undefined;
        const hasCamel =
          Object.prototype.hasOwnProperty.call(chRec, camelKey) && chRec[camelKey] !== undefined;
        if (!hasSnake && !hasCamel) continue;
        const resolvedVal = hasSnake ? chRec[snakeKey] : chRec[camelKey];
        if (resolvedVal === null) {
          delete merged[snakeKey];
        } else if (snakeKey === 'chapter_kind' && resolvedVal === 'interlude') {
          merged[snakeKey] = 'interlude_bonus';
        } else {
          merged[snakeKey] = resolvedVal;
        }
      }

      merged.sections = chRec.sections ?? existing?.sections ?? [];

      // P2-1: Never allow a placeholder title (`未命名章节` / empty) from a stale UI echo
      // to overwrite an already-synced real title or a real on-disk `# H1` chapter heading.
      if (isPlaceholderChapterTitle(merged.title)) {
        const primaryContentFile =
          (Array.isArray(merged.sections) &&
            typeof merged.sections[0]?.content_file === 'string' &&
            merged.sections[0].content_file) ||
          `chapters/${String(chRec.id)}.md`;
        const diskH1 = !isPlaceholderChapterTitle(existing?.title)
          ? undefined
          : readChapterH1TitleFromDisk(projectDir, primaryContentFile);
        const preferred = resolveEffectiveChapterTitle(
          existing?.title,
          diskH1,
          String(merged.title || chRec.id),
        );
        if (!isPlaceholderChapterTitle(preferred)) {
          merged.title = preferred;
        }
      }

      return merged;
    });
    // An absent novel block and an empty chapter list are equivalent here.
    // Keep the guard under the project lock so another writer cannot race it.
    if (JSON.stringify(next.novel.chapters) === JSON.stringify(doc.novel?.chapters ?? [])) {
      if (mergedChapterIds.length > 0) {
        // The disk already contains the external chapter, so saveProject
        // would be a no-op and emit no echo. The renderer still needs a
        // read-side convergence event after its pending flush settles.
        notifyUI({ type: 'outline:changed', projectPath: projectDir });
        return { ok: true, mergedChapterIds };
      }
      return { ok: true };
    }
    if (options?.allowDefer === true && isProjectMetaLeaderRunActive(projectDir)) {
      const deferredChapters = structuredClone(chapters);
      const deferredBaseIds = baseChapterIds !== undefined ? [...baseChapterIds] : undefined;
      scheduleDeferredChaptersMetaSync(
        projectDir,
        async (dir) => {
          try {
            await withProjectLock(dir, () =>
              applySyncChaptersMetaUnderLock(dir, deferredChapters, deferredBaseIds, {
                allowDefer: true,
                preserveExistingDeferred: true,
              }),
            );
          } catch (err) {
            getLogger().warn(
              { projectDir: dir, err: err instanceof Error ? err.message : String(err) },
              'flushDeferredChaptersMetaSync failed',
            );
          }
        },
        { onlyIfEmpty: options.preserveExistingDeferred === true },
      );
      return mergedChapterIds.length > 0 ? { ok: true, mergedChapterIds } : { ok: true };
    }
    next.meta.version = (next.meta.version ?? 0) + 1;
    next.meta.updated_at = new Date().toISOString();
    saveProject(projectDir, next as any);
    syncChapterFrontmatterOrdersIfReordered(
      projectDir,
      doc.novel?.chapters ?? [],
      next.novel.chapters,
    );
    return mergedChapterIds.length > 0 ? { ok: true, mergedChapterIds } : { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    getLogger().warn({ err: message, projectDir }, 'project:sync-chapters-meta failed');
    return { ok: false, error: message };
  }
}

/**
 * quarantine-notify（2026-08-27）：迁移/加载结果携带判腐隔离事实时推 renderer 通知中心。
 * renderer 按工程去重（useToolEvents），多加载点各自上报不会刷屏。
 */
function reportQuarantine(
  projectDir: string,
  quarantined: { backupPath: string | null; reason: string; recovered: boolean } | null,
): void {
  if (quarantined) notifyProjectQuarantined(projectDir, quarantined);
}

/**
 * migrate → load 双段加载（save-meta / ensure-document / sync-meta 既有语义：migrate 返回
 * null 时再裸 load 一次），两段的判腐隔离事实都上报。project.yaml 均不可得时返回 null。
 */
async function loadExistingDocument(projectDir: string): Promise<{ document: unknown | null }> {
  const { migrateLegacyProjectJsonWithQuarantine, loadProjectWithQuarantine } = await import(
    '../sync'
  );
  const migrated = migrateLegacyProjectJsonWithQuarantine(projectDir);
  reportQuarantine(projectDir, migrated.quarantined);
  if (migrated.document) return { document: migrated.document };
  const reloaded = loadProjectWithQuarantine(projectDir);
  reportQuarantine(projectDir, reloaded.quarantined);
  return { document: reloaded.document };
}

/**
 * task2 source lifecycle（S3）：managed-save intake（save-meta / ensure-document /
 * sync-meta 三面共用）。lazy import 沿用本文件 local-bff 的同款 idiom——sourceObserver
 * 引入 db 层静态依赖会无谓拓宽本文件的窄模块图（本文件单测对 gitIpc 部分mock，收集期
 * 会崩在 backupScheduler 模块初始化）；加载/观察失败按 intake best-effort 哲学只 warn，
 * 永不把已成功的 yaml 落盘翻成 {ok:false}。
 */
async function reportProjectDocumentSavedBestEffort(projectDir: string): Promise<void> {
  try {
    const { reportProjectDocumentSaved } = await import('../fs/sourceObserver');
    reportProjectDocumentSaved(projectDir);
  } catch (err) {
    getLogger().warn(
      { err: err instanceof Error ? err.message : String(err), projectDir },
      'project document source observation intake skipped',
    );
  }
}

async function clearInitialBackupWindowBestEffort(projectDir: string): Promise<void> {
  try {
    const { noteSemanticCheckpointCommitted } = await import('./backupScheduler');
    noteSemanticCheckpointCommitted(projectDir);
  } catch {
    // Best-effort: isolated tests or partial mocks must not fail project creation.
  }
}

export async function markImportedChapterStaleNoLlm(
  projectDir: string,
  chapterId: string,
): Promise<void> {
  try {
    const { degradeMentionLedgerForChapterFile } = await import('../db/mentionLedgerDegrade');
    await degradeMentionLedgerForChapterFile(projectDir, chapterId);
  } catch (err) {
    getLogger().warn(
      { projectDir, chapterId, err: err instanceof Error ? err.message : String(err) },
      'imported chapter mention degrade skipped (best-effort)',
    );
  }

  // 若已有 summary 行但缺乏 synopsis 字段导致 degradeEpisodeMentions 早退，补标 degradedNote 为 stale（不触碰任何 LLM）。
  // 若尚无 closure_chapter_summary 与 closure_mention 行且正文非空（排除 00000 示范书），持久化写入 ch.derivationStale = true。
  let hasSummaryRow = false;
  let hasMentionRow = false;
  try {
    const { resolveEpisodeIdForChapter } = await import('@closure/shared-contracts');
    const { loadProject } = await import('../sync');
    const { getProject } = await import('../db/projectRepository');
    const { getDb } = await import('../db/index');
    const { MENTION_SYNOPSIS_STALE_NOTE } = await import('../db/mentionLedgerRepository');
    const projectId = getProject(path.resolve(projectDir))?.projectId;
    const doc = projectId ? (loadProject(projectDir) as Record<string, any> | null) : null;
    if (
      projectId &&
      doc &&
      Array.isArray(doc.episode_outlines) &&
      Array.isArray(doc.novel?.chapters)
    ) {
      const episodeId = resolveEpisodeIdForChapter(
        doc.episode_outlines,
        doc.novel.chapters,
        chapterId,
      );
      if (episodeId) {
        const db = getDb();
        const row = db
          .prepare(
            'SELECT summary FROM closure_chapter_summary WHERE project_id = ? AND episode_id = ?',
          )
          .get(projectId, episodeId) as { summary?: string | null } | undefined;
        if (row?.summary) {
          hasSummaryRow = true;
          const parsed = JSON.parse(row.summary) as Record<string, unknown>;
          const note = typeof parsed.degradedNote === 'string' ? parsed.degradedNote : '';
          if (!note.includes(MENTION_SYNOPSIS_STALE_NOTE)) {
            parsed.degradedNote = note
              ? `${note}；${MENTION_SYNOPSIS_STALE_NOTE}`
              : MENTION_SYNOPSIS_STALE_NOTE;
            db.prepare(
              'UPDATE closure_chapter_summary SET summary = ? WHERE project_id = ? AND episode_id = ?',
            ).run(JSON.stringify(parsed), projectId, episodeId);
          }
        }
        const mentionRow = db
          .prepare(
            'SELECT 1 AS hit FROM closure_mention WHERE project_id = ? AND episode_id = ? LIMIT 1',
          )
          .get(projectId, episodeId) as { hit?: number } | undefined;
        if (mentionRow?.hit) {
          hasMentionRow = true;
        }
      }
    }
  } catch {
    // Isolated tests without SQLite / project registration safely skip.
  }

  // 3A-3: Persist `derivationStale = true` in `project.sqlite:chapter_derivation_state`
  // (never dirtying Git-tracked `project.yaml`) for non-empty unextracted chapters, excluding `00000`.
  if (!hasSummaryRow && !hasMentionRow && !isShowcaseSandboxTarget(projectDir)) {
    try {
      const { loadProject } = await import('../sync');
      const doc = loadProject(projectDir) as Record<string, any> | null;
      const chapters = Array.isArray(doc?.novel?.chapters)
        ? (doc!.novel.chapters as Array<Record<string, any>>)
        : null;
      const targetChapter = chapters?.find((ch) => ch && ch.id === chapterId);
      if (targetChapter) {
        const sections = Array.isArray(targetChapter.sections)
          ? (targetChapter.sections as Array<{ content_file?: unknown }>)
          : [];
        const relFile =
          typeof sections[0]?.content_file === 'string' &&
          sections[0].content_file.trim().length > 0
            ? sections[0].content_file.trim()
            : `chapters/${chapterId}.md`;
        const absFile = path.resolve(projectDir, relFile);
        assertWithinProject(projectDir, absFile);
        if (existsSync(absFile)) {
          const raw = readFileSync(absFile, 'utf-8');
          const body = raw
            .replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '')
            .trim();
          if (body.length > 0) {
            const { markChapterDerivationStale } = await import('../db/chapterDerivationState');
            markChapterDerivationStale(projectDir, chapterId, { reason: 'manual-edit' });
          }
        }
      }
    } catch (err) {
      getLogger().warn(
        { projectDir, chapterId, err: err instanceof Error ? err.message : String(err) },
        'imported chapter sqlite derivationStale mark skipped',
      );
    }
  }

  try {
    const { observeSourceLive, resolveProjectWorkIdentity, sourceObserverPort } = await import(
      '../fs/sourceObserver'
    );
    const resolved = resolveProjectWorkIdentity(projectDir);
    if (resolved.ok) {
      const observed = observeSourceLive(projectDir, {
        work: resolved.identity,
        domain: 'chapter-file',
        sourceId: chapterId,
      });
      if (observed.ok) {
        await sourceObserverPort.reportSourceObservation({
          ...observed.observation,
          channel: 'managed-save',
        });
      }
    }
  } catch (err) {
    getLogger().warn(
      { projectDir, chapterId, err: err instanceof Error ? err.message : String(err) },
      'imported chapter source observation intake skipped',
    );
  }
}

/**
 * 将导入的 `.docx`/`.md` 章节文件注册到 `project.yaml`（`novel.chapters` 与对应 `episode_outlines`），
 * 并在不触发任何高成本 LLM 调用的前提下标记 mention/world-slice 为待重提取/stale。
 * 调用方需已在 `withProjectLock` 内写完 `destFilePath`。
 */
export async function registerImportedChapterUnderLock(
  projectDir: string,
  destFilePath: string,
  markdownText: string,
  fallbackTitle: string,
): Promise<{ chapterId: string; registered: boolean }> {
  const fileName = path.basename(destFilePath);
  const chapterId = path.basename(destFilePath, path.extname(destFilePath));
  const { title, wordCount } = extractImportedChapterTitleAndWordCount(markdownText, fallbackTitle);

  let registered = false;
  let regError: unknown = null;
  try {
    const { loadProject, saveProject } = await import('../sync');
    const doc = loadProject(projectDir) as Record<string, any> | null;
    if (doc && typeof doc === 'object') {
      const novel = (
        doc.novel && typeof doc.novel === 'object' ? doc.novel : { chapters: [] }
      ) as Record<string, any>;
      const chapters = Array.isArray(novel.chapters) ? [...novel.chapters] : [];
      const existingChapter = chapters.find((ch: any) => ch && ch.id === chapterId);

      let sortOrder = 0;
      if (existingChapter) {
        sortOrder = typeof existingChapter.sort_order === 'number' ? existingChapter.sort_order : 0;
        existingChapter.word_count = wordCount;
        if (!Array.isArray(existingChapter.sections) || existingChapter.sections.length === 0) {
          existingChapter.sections = [
            {
              id: `${chapterId}_s1`,
              title: existingChapter.title || title,
              sort_order: 0,
              content_file: `chapters/${fileName}`,
              word_count: wordCount,
            },
          ];
        }
      } else {
        const maxSortOrder = chapters.reduce(
          (max: number, ch: any) =>
            typeof ch?.sort_order === 'number' && ch.sort_order > max ? ch.sort_order : max,
          -1,
        );
        sortOrder = maxSortOrder + 1;
        chapters.push({
          id: chapterId,
          title,
          sort_order: sortOrder,
          status: 'draft',
          word_count: wordCount,
          sections: [
            {
              id: `${chapterId}_s1`,
              title,
              sort_order: 0,
              content_file: `chapters/${fileName}`,
              word_count: wordCount,
            },
          ],
        });
      }

      const episodes = Array.isArray(doc.episode_outlines) ? [...doc.episode_outlines] : [];
      const orderedEpisodes = episodes
        .filter((ep: any) => ep && typeof ep.id === 'string' && typeof ep.index === 'number')
        .sort((a: any, b: any) => a.index - b.index);
      let boundEpisodeId: string | undefined;
      if (orderedEpisodes.length <= sortOrder) {
        const usedIds = new Set(
          episodes
            .map((ep: any) => ep?.id)
            .filter((id: unknown): id is string => typeof id === 'string'),
        );
        let epId = `ep_${chapterId}`;
        let suffix = 2;
        while (usedIds.has(epId)) {
          epId = `ep_${chapterId}_${suffix}`;
          suffix += 1;
        }
        const maxEpIndex = orderedEpisodes.reduce(
          (max: number, ep: any) =>
            typeof ep.index === 'number' && ep.index > max ? ep.index : max,
          -1,
        );
        episodes.push({
          id: epId,
          index: Math.max(sortOrder, maxEpIndex + 1),
          title,
          summary: '',
          character_progressions: [],
          emotional_beats: [],
          pacing_beats: [],
          foreshadowing: [],
          payoffs: [],
        });
        boundEpisodeId = epId;
      } else {
        boundEpisodeId = (
          orderedEpisodes.find((ep: any) => ep.index === sortOrder) ?? orderedEpisodes[sortOrder]
        )?.id;
      }
      const targetChapter = existingChapter ?? chapters[chapters.length - 1];
      if (
        boundEpisodeId &&
        targetChapter &&
        (!Array.isArray(targetChapter.episodeRefs) || targetChapter.episodeRefs.length === 0)
      ) {
        targetChapter.episodeRefs = [boundEpisodeId];
      }

      doc.novel = { ...novel, chapters };
      doc.episode_outlines = episodes;
      const meta = (
        doc.meta && typeof doc.meta === 'object' && !Array.isArray(doc.meta)
          ? doc.meta
          : (doc.meta = {})
      ) as Record<string, unknown>;
      meta.version =
        (typeof meta.version === 'number' && Number.isFinite(meta.version) ? meta.version : 0) + 1;
      meta.updated_at = new Date().toISOString();
      saveProject(projectDir, doc as never);
      registered = true;
    }
  } catch (err) {
    regError = err;
    getLogger().warn(
      { projectDir, chapterId, err: err instanceof Error ? err.message : String(err) },
      'registerImportedChapterUnderLock: project.yaml registration failed',
    );
  }

  if (!registered) {
    try {
      if (existsSync(destFilePath)) rmSync(destFilePath, { force: true });
    } catch {
      // Best-effort cleanup of orphan imported markdown file.
    }
    throw regError instanceof Error
      ? regError
      : new Error(
          `registerImportedChapterUnderLock: failed to register chapter "${chapterId}" in project.yaml`,
        );
  }

  await reportProjectDocumentSavedBestEffort(projectDir);
  await markImportedChapterStaleNoLlm(projectDir, chapterId);
  return { chapterId, registered };
}

function assertSenderBoundToPath(
  event: unknown,
  targetPath: string,
  channel: string,
): string | null {
  const projectRoot = findProjectRootFor(targetPath);
  if (projectRoot) {
    assertSenderBoundToProject(event as Parameters<typeof assertSenderBoundToProject>[0], {
      projectDir: projectRoot,
      channel,
    });
    return projectRoot;
  }
  const active = resolveSenderActiveProjectScope(
    event as Parameters<typeof resolveSenderActiveProjectScope>[0],
  );
  if (active) {
    try {
      assertWithinProject(active.watchedDir, targetPath);
    } catch {
      assertSenderBoundToProject(event as Parameters<typeof assertSenderBoundToProject>[0], {
        projectDir: targetPath,
        channel,
      });
    }
  }
  return active?.watchedDir ?? null;
}

export function registerProjectMetaIpc(): void {
  const registrar = createDomainActionRegistrar({ frame: 'main' });
  const pathArgTarget = (p: string) => ({ projectDir: p, projectPath: p });
  const metaTarget = (projectDir: string, meta?: Record<string, unknown>) => ({
    projectDir,
    projectPath: projectDir,
    ...(typeof meta?.project_id === 'string' ? { projectId: meta.project_id } : {}),
  });
  /* ── docx import / conversion ── */

  registrar.action<[string], string | null>({
    channel: 'project:import-docx',
    sandboxWrite: 'write',
    pathScope: 'write',
    resolveProjectTarget: pathArgTarget,
    handler: async ({ event }, projectDir) => {
      const result = await showOpenDialogForEvent(event, {
        properties: ['openFile'],
        filters: expandLinuxCaseInsensitiveFilters([{ name: 'Word', extensions: ['docx'] }]),
      });
      if (result.canceled || !result.filePaths[0]) return null;
      const src = result.filePaths[0];
      const markdown = await convertDocxToMarkdown(src);
      const rawBaseName = path.basename(src, path.extname(src));
      const safeStem = sanitizeDiskName(rawBaseName) || 'imported-chapter';
      const chaptersDir = path.join(projectDir, 'chapters');
      assertWithinProject(projectDir, chaptersDir);

      const imported = await withProjectLock(projectDir, async () => {
        if (!existsSync(chaptersDir)) mkdirSync(chaptersDir, { recursive: true });
        const targetPath = uniqueMarkdownPath(chaptersDir, safeStem);
        assertWithinProject(projectDir, targetPath);
        try {
          (await import('../fs/projectWatcher')).registerSelfWrite(targetPath);
        } catch {
          /* headless tests */
        }
        atomicWriteFileSync(targetPath, markdown, 'utf-8');
        const reg = await registerImportedChapterUnderLock(
          projectDir,
          targetPath,
          markdown,
          rawBaseName,
        );
        return { dest: targetPath, chapterId: reg.chapterId };
      });

      const rel = '/' + path.relative(projectDir, imported.dest).split(path.sep).join('/');
      notifyUI({ type: 'file:changed', projectPath: projectDir, path: rel });
      notifyUI({ type: 'chapter:changed', projectPath: projectDir, chapterId: imported.chapterId });
      void import('./projectFileIpc')
        .then((m) => m.publishDerivedSourceFileBestEffort(projectDir, imported.dest, markdown))
        .catch(() => undefined);
      void import('../graphRag/applicationProduction')
        .then((m) =>
          m.scheduleBestEffortSdkNwmPostWriteRefresh?.({
            projectPath: projectDir,
            reason: `import_docx:${imported.chapterId}`,
          }),
        )
        .catch(() => undefined);
      return rel;
    },
  });

  registrar.action<[string], string | null>({
    channel: 'project:docx-to-html',
    auth: 'frame-only',
    pathScope: 'read',
    resolveProjectTarget: pathArgTarget,
    handler: async ({ event }, fullPath) => {
      const boundRoot = assertSenderBoundToPath(event, fullPath, 'project:docx-to-html');
      assertNotInternalProjectMetadataPath(fullPath, boundRoot ?? undefined);
      if (!existsSync(fullPath) || path.extname(fullPath).toLowerCase() !== '.docx') return null;
      try {
        const mammothMod = await import('mammoth');
        const mammoth = (mammothMod as { default?: unknown }).default ?? mammothMod;
        const { value } = await (
          mammoth as { convertToHtml: (i: { buffer: Buffer }) => Promise<{ value: string }> }
        ).convertToHtml({ buffer: readFileSync(fullPath) });
        return value;
      } catch {
        return null;
      }
    },
  });

  registrar.action<[string, string], string | null>({
    channel: 'project:docx-to-markdown',
    sandboxWrite: 'write',
    resolveProjectTarget: (_fullPath, projectDir) => ({ projectDir, projectPath: projectDir }),
    pathScope: (_e, _fullPath, projectDir) => ({ mode: 'write', paths: [projectDir] }),
    handler: async (_ctx, fullPath, projectDir) => {
      assertSafePath(fullPath);
      assertWithinProject(projectDir, fullPath);
      assertNotInternalProjectMetadataPath(fullPath, projectDir);
      if (!existsSync(fullPath) || path.extname(fullPath).toLowerCase() !== '.docx') return null;
      const markdown = await convertDocxToMarkdown(fullPath);
      const dir = path.dirname(fullPath),
        baseName = path.basename(fullPath, path.extname(fullPath));
      const dest = await withProjectLock(projectDir, () => {
        const target = uniqueMarkdownPath(dir, baseName);
        assertWithinProject(projectDir, target);
        assertNotInternalProjectMetadataPath(target, projectDir);
        assertWritableSafePath(target);
        atomicWriteFileSync(target, markdown, 'utf-8');
        return target;
      });
      notifyUI({ type: 'file:changed', projectPath: projectDir, path: dest });
      await import('./projectFileIpc')
        .then((m) => m.publishDerivedSourceFileBestEffort(projectDir, dest, markdown))
        .catch(() => undefined);
      return dest;
    },
  });

  /* ── Meta save/load/sync ── */

  registrar.action<[string, Record<string, unknown>], { ok: boolean; error?: string }>({
    channel: 'project:save-meta',
    sandboxWrite: 'write',
    pathScope: 'write',
    projectLock: true,
    resolveProjectTarget: metaTarget,
    handler: async (_ctx, projectDir, meta) => {
      try {
        const { saveProject, createEmptyProjectDocument } = await import('../sync');
        const { document: existingDoc } = await loadExistingDocument(projectDir);
        const doc = (existingDoc ??
          createEmptyProjectDocument(
            typeof meta.name === 'string' && meta.name.trim()
              ? meta.name
              : path.basename(projectDir),
            meta.type === 'script' ? 'script' : 'novel',
          )) as Record<string, any>;
        const next = structuredClone(doc) as Record<string, any>;
        applyMetaToDocument(next, meta);
        seedCreativeBrief(next, meta);
        seedCreativePreferences(next, meta);
        const extractedMode = extractInitialProjectContentMode(meta);
        const effectiveInitMode = !existingDoc
          ? (extractedMode ?? 'all_ages')
          : next.meta?.content_rating === undefined && extractedMode
            ? extractedMode
            : undefined;
        let rulesInitMod: typeof import('./toolHandlers/writingRulesAndBatchHandlers') | undefined;
        if (effectiveInitMode) {
          rulesInitMod = await import('./toolHandlers/writingRulesAndBatchHandlers');
          rulesInitMod.applyInitialProjectContentModeToDoc(next, effectiveInitMode);
          rulesInitMod.ensureRecommendedWorldGuardrailsOnDoc(next, effectiveInitMode);
        }
        if (existingDoc && JSON.stringify(next) === JSON.stringify(doc)) return { ok: true };
        next.meta.updated_at = new Date().toISOString();
        next.meta.version = (next.meta.version ?? 0) + 1;
        saveProject(projectDir, next as any);
        if (effectiveInitMode && rulesInitMod)
          rulesInitMod.initializeProjectContentModeUnlocked(projectDir, effectiveInitMode);
        await reportProjectDocumentSavedBestEffort(projectDir);
        if (!existingDoc) {
          try {
            const firstNode = await commitProjectCreateNode(projectDir);
            if (firstNode?.committed) await clearInitialBackupWindowBestEffort(projectDir);
          } catch {
            /* best effort — yaml already saved */
          }
        }
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        getLogger().warn({ err: message, projectDir }, 'project:save-meta failed');
        return { ok: false, error: message };
      }
    },
  });

  registrar.action<[string, Record<string, unknown>], { ok: boolean; error?: string }>({
    channel: 'project:ensure-document',
    sandboxWrite: 'write',
    pathScope: 'write',
    projectLock: true,
    resolveProjectTarget: metaTarget,
    handler: async (_ctx, projectDir, meta) => {
      try {
        const { saveProject, createEmptyProjectDocument } = await import('../sync');
        const { document: existing } = await loadExistingDocument(projectDir);
        if (existing) return { ok: true };
        const doc = createEmptyProjectDocument(
          typeof meta.name === 'string' && meta.name.trim() ? meta.name : path.basename(projectDir),
          meta.type === 'script' ? 'script' : 'novel',
        );
        const next = structuredClone(doc) as Record<string, any>;
        applyMetaToDocument(next, meta);
        seedCreativeBrief(next, meta);
        seedCreativePreferences(next, meta);
        const effectiveInitMode = extractInitialProjectContentMode(meta) ?? 'all_ages';
        const rulesInitMod = await import('./toolHandlers/writingRulesAndBatchHandlers');
        rulesInitMod.applyInitialProjectContentModeToDoc(next, effectiveInitMode);
        rulesInitMod.ensureRecommendedWorldGuardrailsOnDoc(next, effectiveInitMode);
        saveProject(projectDir, next as any);
        rulesInitMod.initializeProjectContentModeUnlocked(projectDir, effectiveInitMode);
        await reportProjectDocumentSavedBestEffort(projectDir);
        try {
          const firstNode = await commitProjectCreateNode(projectDir);
          if (firstNode?.committed) await clearInitialBackupWindowBestEffort(projectDir);
        } catch {
          /* best effort — yaml already saved */
        }
        return { ok: true };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        getLogger().warn({ err: message, projectDir }, 'project:ensure-document failed');
        return { ok: false, error: message };
      }
    },
  });

  registrar.action<[string], unknown>({
    channel: 'project:load-meta',
    pathScope: 'read',
    resolveProjectTarget: pathArgTarget,
    handler: async (_ctx, projectDir) => {
      try {
        const { readProjectDocumentReadOnly, bootstrapProjectFromMeta } = await import('../sync');
        const readResult = readProjectDocumentReadOnly(projectDir);
        if (!readResult.ok) return null;
        const legacyPath = path.join(projectDir, 'project.json');
        let hasValidLegacy = false;
        if (existsSync(legacyPath)) {
          try {
            const raw = JSON.parse(readFileSync(legacyPath, 'utf-8'));
            hasValidLegacy = Boolean(raw && typeof raw === 'object' && !Array.isArray(raw));
          } catch {
            /* ignore */
          }
        }
        if (!readResult.document)
          return hasValidLegacy
            ? projectMetaToLegacyShape(bootstrapProjectFromMeta(projectDir).meta, projectDir)
            : null;
        const meta = structuredClone(readResult.document.meta) as Record<string, any>;
        if (hasValidLegacy) {
          const legacyMeta = bootstrapProjectFromMeta(projectDir).meta as Record<string, unknown>;
          for (const k of [
            'name',
            'logline',
            'synopsis',
            'genre',
            'theme',
            'writing_style',
            'tone',
            'cover_image',
            'project_id',
          ]) {
            if (!meta[k] && typeof legacyMeta[k] === 'string' && legacyMeta[k])
              meta[k] = legacyMeta[k];
          }
        }
        return projectMetaToLegacyShape(meta, projectDir);
      } catch {
        return null;
      }
    },
  });

  registrar.action<[string], unknown>({
    channel: 'project:load-document',
    pathScope: 'read',
    resolveProjectTarget: pathArgTarget,
    handler: async (_ctx, projectDir) => {
      try {
        const { loadProject } = await import('../sync');
        return loadProject(projectDir) ?? null;
      } catch {
        return null;
      }
    },
  });

  registrar.action<
    [string, SyncChaptersMetaEntry[], string[]?],
    { ok: boolean; error?: string; mergedChapterIds?: string[] }
  >({
    channel: 'project:sync-chapters-meta',
    sandboxWrite: 'write',
    pathScope: 'write',
    projectLock: true,
    resolveProjectTarget: pathArgTarget,
    handler: (_ctx, projectDir, chapters, baseChapterIds) =>
      applySyncChaptersMetaUnderLock(projectDir, chapters, baseChapterIds, { allowDefer: true }),
  });

  registrar.action<[string, number?], ReturnType<typeof readDirectoryRecursive>>({
    channel: 'project:read-directory',
    auth: 'frame-only',
    pathScope: 'read',
    resolveProjectTarget: pathArgTarget,
    handler: ({ event }, projectDir, maxDepth = 5) => {
      assertSenderBoundToPath(event, projectDir, 'project:read-directory');
      if (!existsSync(projectDir)) return [];
      return readDirectoryRecursive(projectDir, projectDir, Math.min(Math.max(maxDepth, 1), 8));
    },
  });
}
