import {
  extractProjectPostWriteDepth,
  type EpisodeOutline,
  type PostWriteModePreference,
  type PreWriteReadinessIpcResult,
} from '@closure/shared-contracts';
import {
  createEntry,
  deleteProjectFile,
  readDirectory,
  writeFile,
} from '../../shared/api/filesystem';
import { useAppStore } from '../../shared/store/appStore';
import { useChapterReviewStore } from '../../shared/store/chapterReviewStore';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import { useToastStore } from '../../shared/store/toastStore';
import { normalizePath } from '../../shared/utils/paths';
import { openWriting } from '../editor/openWriting';
import { openWritingRunView } from '../writing/writingRunNavigation';
import { isSandboxShowcaseMeta, notifySandboxReadonly } from '../tour/sandboxGuard';
import { usePreWriteReadinessStore } from './preWriteReadinessStore';
import { callDesktop, hasDesktopMethod } from '../../shared/api/callDesktop';

export type EpisodeWritingActionKind = 'open' | 'create' | 'ai_draft';

export type EpisodeWritingTarget = Pick<EpisodeOutline, 'id' | 'index' | 'title'> & {
  purpose?: string;
  summary?: string;
  core_event?: string;
  hook?: string;
};

type TranslatorFn = (key: string, params?: Record<string, string | number>) => string;

function normalizeChapterTitle(raw: string | undefined): string {
  return (raw ?? '').trim().toLowerCase();
}

export function findChapterForEpisode(
  chapters: readonly NovelChapterMeta[],
  episode: Pick<EpisodeWritingTarget, 'id' | 'index' | 'title'>,
): NovelChapterMeta | undefined {
  if (episode.id) {
    const byEpisodeId = chapters.find((ch) => {
      const rec = ch as NovelChapterMeta & {
        episodeId?: unknown;
        episode_id?: unknown;
        episodeRefs?: unknown;
      };
      if (rec.episodeId === episode.id || rec.episode_id === episode.id) return true;
      return Array.isArray(rec.episodeRefs) && rec.episodeRefs.includes(episode.id);
    });
    if (byEpisodeId) return byEpisodeId;
  }
  if (typeof episode.index === 'number' && Number.isFinite(episode.index)) {
    const byOrder = chapters.find(
      (ch) =>
        ch.chapterKind !== 'interlude_bonus' &&
        ch.chapterKind !== 'side_story' &&
        ch.sortOrder === episode.index,
    );
    if (byOrder) return byOrder;
  }
  const normTitle = normalizeChapterTitle(episode.title);
  if (normTitle) {
    const byTitle = chapters.find(
      (ch) =>
        ch.chapterKind !== 'interlude_bonus' &&
        ch.chapterKind !== 'side_story' &&
        normalizeChapterTitle(ch.title) === normTitle,
    );
    if (byTitle) return byTitle;
  }
  return undefined;
}

function buildUniqueChapterStem(
  chapters: readonly NovelChapterMeta[],
  episodeIndex: number,
  episodeTitle: string,
  diskRelPaths: ReadonlySet<string> = new Set(),
): { chapterId: string; title: string; relPath: string } {
  const numStr = String(Math.max(1, episodeIndex + 1)).padStart(2, '0');
  const displayTitle = episodeTitle.trim() || `第${numStr}章`;
  const usedIds = new Set(chapters.map((ch) => ch.id));
  const usedRelPaths = new Set<string>(diskRelPaths);
  for (const ch of chapters) {
    for (const sec of ch.sections ?? []) {
      if (typeof sec.contentFile === 'string' && sec.contentFile.trim()) {
        usedRelPaths.add(normalizePath(sec.contentFile).toLowerCase());
      }
    }
  }
  const baseId = `第${numStr}章`;
  let chapterId = baseId;
  let seq = 2;
  while (usedIds.has(chapterId) || usedRelPaths.has(`chapters/${chapterId}.md`.toLowerCase())) {
    chapterId = `${baseId}-${seq++}`;
  }
  return {
    chapterId,
    title: displayTitle,
    relPath: `chapters/${chapterId}.md`,
  };
}

/**
 * Resolves the effective post-write sync mode for the next chapter draft launch.
 * Honors project-level `creative_preferences.post_write_depth === 'full'` hard lock first,
 * then per-run `useChapterReviewStore.postWriteModeOverride`, then global `defaultPostWriteMode`.
 */
export function resolveEffectivePostWriteModeForRun(): {
  postWriteMode: PostWriteModePreference;
  lockedByProject: boolean;
} {
  const app = useAppStore.getState();
  const projectDepth = extractProjectPostWriteDepth(app.creativeFields?.creative_preferences);
  if (projectDepth === 'full') {
    return { postWriteMode: 'full_5axis', lockedByProject: true };
  }
  const override = useChapterReviewStore.getState().postWriteModeOverride;
  const fallback = app.defaultPostWriteMode ?? 'full_5axis';
  return { postWriteMode: override ?? fallback, lockedByProject: false };
}

function buildEpisodeAiDraftPrompt(
  episode: EpisodeWritingTarget,
  chapter: NovelChapterMeta | undefined,
  t: TranslatorFn,
): string {
  const { postWriteMode, lockedByProject } = resolveEffectivePostWriteModeForRun();
  const checkpointProfile = useAppStore.getState().chapterCheckpointProfile ?? 'autonomous';
  const parts = [
    t('outlinePage.episodeBridge.aiDraftPromptHeader', {
      index: (episode.index ?? 0) + 1,
      title: episode.title || chapter?.title || episode.id,
      episodeId: episode.id,
      chapterId: chapter?.id ?? '',
    }),
  ];
  if (episode.purpose?.trim()) parts.push(`- 目的: ${episode.purpose.trim()}`);
  if (episode.summary?.trim()) parts.push(`- 细纲: ${episode.summary.trim()}`);
  if (episode.core_event?.trim()) parts.push(`- 核心事件: ${episode.core_event.trim()}`);
  if (episode.hook?.trim()) parts.push(`- 章末钩子: ${episode.hook.trim()}`);
  parts.push(
    lockedByProject
      ? `- postWriteMode: ${postWriteMode}（项目已锁定完整五轴同步）`
      : `- postWriteMode: ${postWriteMode}`,
  );
  parts.push(`- checkpointProfile: ${checkpointProfile}`);
  return parts.join('\n');
}

export async function dispatchWorkbenchPromptWithDraftFallback(
  prompt: string,
  t: TranslatorFn,
): Promise<boolean> {
  const store = useAppStore.getState();
  const initialProjectPath = store.currentProject?.path;
  store.setAgentPanelOpen(true);
  if (store.agentViewReadonly && typeof store.returnToParentSession === 'function') {
    store.returnToParentSession();
  }
  await Promise.resolve();
  const latest = useAppStore.getState();
  if (latest.currentProject?.path !== initialProjectPath) return false;
  if (latest.agentViewReadonly) {
    latest.presetDraft?.(prompt);
    useToastStore
      .getState()
      .showToast(t('sourceUpdates.workbenchDraftFallbackNotice'), 'warning', 4200);
    return false;
  }
  let sent = false;
  try {
    sent = Boolean(await latest.sendAgentMessage(prompt));
  } catch {
    sent = false;
  }
  if (!sent && useAppStore.getState().currentProject?.path === initialProjectPath) {
    useAppStore.getState().presetDraft?.(prompt);
    useToastStore
      .getState()
      .showToast(t('sourceUpdates.workbenchDraftFallbackNotice'), 'warning', 4200);
  }
  return sent;
}

export async function openOrCreateChapterForEpisode(params: {
  episode: EpisodeWritingTarget;
  action: EpisodeWritingActionKind;
  t: TranslatorFn;
  skipReadinessValve?: boolean;
}): Promise<{
  ok: boolean;
  chapter?: NovelChapterMeta;
  created?: boolean;
  blockedByValve?: boolean;
  valveResult?: PreWriteReadinessIpcResult;
}> {
  const { episode, action, t, skipReadinessValve = false } = params;
  const store = useAppStore.getState();
  const project = store.currentProject;
  const projectPath = project?.path;

  const existing = findChapterForEpisode(store.novelChapters, episode);
  if (existing && action === 'open') {
    await openWriting(existing);
    return { ok: true, chapter: existing, created: false };
  }

  if (isSandboxShowcaseMeta(project)) {
    if (existing) {
      await openWriting(existing);
    }
    notifySandboxReadonly(store.resolvedLocale);
    return existing ? { ok: true, chapter: existing, created: false } : { ok: false };
  }

  if (!projectPath) {
    useToastStore
      .getState()
      .showToast(t('outlinePage.episodeBridge.noProjectError'), 'error', 2800);
    return { ok: false };
  }

  // Wave 7 M7: Enforce Pre-Write Readiness Valve BEFORE creating any empty `.md` file on disk
  // OR dispatching `ai_draft` (`closure:run-chapter-chain` / Leader write_chapter).
  // When `!passed`, NEVER leave an orphan empty `.md` file!
  if (
    !skipReadinessValve &&
    typeof window !== 'undefined' &&
    hasDesktopMethod('chapter', 'checkPreWriteReadiness')
  ) {
    let valveResult: PreWriteReadinessIpcResult;
    try {
      valveResult = await callDesktop('chapter', 'checkPreWriteReadiness', {
        projectPath,
        episodeId: episode.id,
        ...(existing?.id ? { chapterId: existing.id } : {}),
        ...(typeof episode.index === 'number' && Number.isFinite(episode.index)
          ? { targetChapterNumber: episode.index + 1 }
          : {}),
      });
    } catch (err) {
      const detail =
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : typeof err === 'string' && err.trim()
            ? err.trim()
            : t('overviewSetup.safeDelete_unknownIpcError');
      useToastStore
        .getState()
        .showToast(
          t('overviewSetup.safeDelete_operationFailedToast', { error: detail }),
          'error',
          3600,
        );
      return { ok: false };
    }

    if (!valveResult.passed) {
      usePreWriteReadinessStore.getState().openValveModal({
        projectPath,
        episode,
        action,
        chapterId: existing?.id,
        result: valveResult,
      });
      return { ok: false, blockedByValve: true, valveResult };
    }
  }

  if (existing) {
    await openWriting(existing);
    if (action === 'ai_draft') {
      const sent = await dispatchWorkbenchPromptWithDraftFallback(
        buildEpisodeAiDraftPrompt(episode, existing, t),
        t,
      );
      if (sent) {
        const sid = useAppStore.getState().agentSessionId;
        if (sid) openWritingRunView(sid);
      }
    }
    return { ok: true, chapter: existing, created: false };
  }

  const order =
    typeof episode.index === 'number' && Number.isFinite(episode.index)
      ? episode.index
      : store.novelChapters.length;
  const chaptersDir = normalizePath(`${projectPath}/chapters`);
  const diskEntries = await readDirectory(chaptersDir, 1).catch(() => []);
  const diskRelPaths = new Set<string>();
  for (const entry of diskEntries) {
    const rawRel = typeof entry.path === 'string' ? entry.path : entry.name;
    const norm = normalizePath(rawRel);
    const idx = norm.toLowerCase().lastIndexOf('/chapters/');
    if (idx >= 0) {
      diskRelPaths.add(norm.slice(idx + 1).toLowerCase());
    } else if (!norm.includes('/')) {
      diskRelPaths.add(`chapters/${norm}`.toLowerCase());
    }
  }
  const { chapterId, title, relPath } = buildUniqueChapterStem(
    store.novelChapters,
    order,
    episode.title,
    diskRelPaths,
  );
  const fullPath = normalizePath(`${projectPath}/${relPath}`);
  const initialContent = `---\norder: ${order}\nepisode_id: ${episode.id}\n---\n\n# ${title}\n\n`;
  let createdOnDisk = false;
  let updatedStore = false;
  const prevChapters = store.novelChapters;

  try {
    await createEntry(chaptersDir, true).catch(() => false);
    const createdEntry = await createEntry(fullPath, false);
    if (createdEntry !== true) {
      useToastStore
        .getState()
        .showToast(t('outlinePage.episodeBridge.createFailedError'), 'error', 2800);
      return { ok: false };
    }
    createdOnDisk = true;
    const wrote = await writeFile(fullPath, initialContent);
    if (wrote !== true) {
      await deleteProjectFile(projectPath, relPath).catch(() => undefined);
      useToastStore
        .getState()
        .showToast(t('outlinePage.episodeBridge.createFailedError'), 'error', 2800);
      return { ok: false };
    }

    const newChapter: NovelChapterMeta & { episodeId?: string } = {
      id: chapterId,
      title,
      sortOrder: order,
      status: 'draft',
      episodeId: episode.id,
      episodeRefs: [episode.id],
      sections: [
        {
          id: `${chapterId}-sec-1`,
          title,
          sortOrder: 0,
          contentFile: relPath,
        },
      ],
    };
    const insertAt = prevChapters.findIndex(
      (ch) => typeof ch.sortOrder === 'number' && ch.sortOrder > order,
    );
    const orderedChapters =
      insertAt >= 0
        ? [...prevChapters.slice(0, insertAt), newChapter, ...prevChapters.slice(insertAt)]
        : [...prevChapters, newChapter];
    store.setNovelChapters(orderedChapters, { persist: true });
    updatedStore = true;
    const flushed = await store.flushChaptersMeta();
    if (!flushed.ok) {
      store.setNovelChapters(prevChapters, { persist: false });
      await deleteProjectFile(projectPath, relPath).catch(() => undefined);
      useToastStore
        .getState()
        .showToast(
          flushed.error ?? t('outlinePage.episodeBridge.createFailedError'),
          'error',
          2800,
        );
      return { ok: false };
    }
    store.openFile(fullPath, `${chapterId}.md`, initialContent, { activate: false });
    await openWriting(newChapter);

    if (action === 'ai_draft') {
      const sent = await dispatchWorkbenchPromptWithDraftFallback(
        buildEpisodeAiDraftPrompt(episode, newChapter, t),
        t,
      );
      if (sent) {
        const sid = useAppStore.getState().agentSessionId;
        if (sid) openWritingRunView(sid);
      }
    }
    return { ok: true, chapter: newChapter, created: true };
  } catch {
    if (updatedStore) {
      store.setNovelChapters(prevChapters, { persist: false });
    }
    if (createdOnDisk) {
      await deleteProjectFile(projectPath, relPath).catch(() => undefined);
    }
    useToastStore
      .getState()
      .showToast(t('outlinePage.episodeBridge.createFailedError'), 'error', 2800);
    return { ok: false };
  }
}
