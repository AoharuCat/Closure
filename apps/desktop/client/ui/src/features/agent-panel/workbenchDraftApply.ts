import {
  ASSET_CARD_TYPE_VALUES,
  assetCardSchema,
  type AssetCard,
  type AssetCardTypeDto,
  type EpisodeOutline,
  type WorkbenchDraft,
  type WorkbenchDraftType,
} from '@closure/shared-contracts';
import {
  createEntry,
  deleteProjectFile,
  readDirectory,
  readFile,
  writeFile,
} from '../../shared/api/filesystem';
import { useAppStore } from '../../shared/store/appStore';
import type { NovelChapterMeta } from '../../shared/store/novelChapterSlice';
import { normalizePath } from '../../shared/utils/paths';
import { restoreFrontmatter, splitFrontmatter } from '../../shared/utils/frontmatter';
import { randomUUID } from '../../shared/util/id';
import { projectEpisodeAdd, projectEpisodeUpdate } from '../editor/outlinePanelModel';

export type DraftApplyTargetKind =
  | 'chapter_prose'
  | 'episode_outline'
  | 'setting_card'
  | 'setting_note';

export const DRAFT_APPLY_CARD_CATEGORIES = ASSET_CARD_TYPE_VALUES;
export type DraftApplyCardCategory = AssetCardTypeDto;

export interface DraftApplyTargetOption {
  id: string;
  label: string;
  existingExcerpt?: string;
}

export interface DraftApplyResolution {
  effectiveType: WorkbenchDraftType;
  availableKinds: readonly DraftApplyTargetKind[];
  defaultKind: DraftApplyTargetKind;
  chapterOptions: readonly DraftApplyTargetOption[];
  defaultChapterId: string;
  episodeOptions: readonly DraftApplyTargetOption[];
  defaultEpisodeId: string;
  cardOptions: readonly DraftApplyTargetOption[];
  defaultCardId: string;
}

export interface DraftApplyExecutionInput {
  draft: Pick<WorkbenchDraft, 'id' | 'title' | 'body' | 'draftType'>;
  projectPath: string | null | undefined;
  targetKind: DraftApplyTargetKind;
  targetId: string;
  cardCategory?: DraftApplyCardCategory;
  confirmOverwriteExistingNote?: boolean;
}

export type DraftApplyExecutionResult =
  | { ok: true; targetKind: DraftApplyTargetKind; targetLabel: string }
  | { ok: false; error: string; requiresConfirmation?: boolean; existingRelPath?: string };

export const CREATE_NEW_TARGET_ID = '__create_new__';

function excerpt(text: string | undefined, maxLen = 220): string {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return '';
  return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
}

function slugifyFileStem(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function normalizeTitle(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^#+\s*/, '');
}

function asEpisodeList(raw: unknown): EpisodeOutline[] {
  return Array.isArray(raw) ? (raw as EpisodeOutline[]) : [];
}

function asAssetCardList(raw: unknown): AssetCard[] {
  return Array.isArray(raw) ? (raw as AssetCard[]) : [];
}

export function resolveDraftApplyTargets(params: {
  draft: Pick<WorkbenchDraft, 'title' | 'body' | 'draftType'>;
  novelChapters: readonly NovelChapterMeta[];
  writingChapterId: string | null;
  episodeOutlines: unknown;
  assetCards: unknown;
  openFiles: ReadonlyArray<{ path: string; content: string }>;
  projectPath?: string | null;
}): DraftApplyResolution {
  const effectiveType: WorkbenchDraftType = params.draft.draftType ?? 'general';
  const defaultKind: DraftApplyTargetKind =
    effectiveType === 'chapter_prose'
      ? 'chapter_prose'
      : effectiveType === 'episode_outline'
        ? 'episode_outline'
        : effectiveType === 'setting_card'
          ? 'setting_card'
          : 'chapter_prose';
  const availableKinds: readonly DraftApplyTargetKind[] =
    effectiveType === 'general'
      ? ['chapter_prose', 'episode_outline', 'setting_card', 'setting_note']
      : [defaultKind];

  const openMap = new Map<string, string>();
  for (const file of params.openFiles) {
    openMap.set(normalizePath(file.path), file.content);
  }

  const chapterOptions: DraftApplyTargetOption[] = params.novelChapters.map((ch) => {
    const relPath = ch.sections[0]?.contentFile ?? `chapters/${ch.id}.md`;
    const fullPath = params.projectPath ? normalizePath(`${params.projectPath}/${relPath}`) : '';
    const openContent = fullPath ? openMap.get(fullPath) : undefined;
    return {
      id: ch.id,
      label: ch.title || ch.id,
      existingExcerpt:
        openContent !== undefined ? excerpt(splitFrontmatter(openContent).body) : undefined,
    };
  });
  const activeChapterExists =
    params.writingChapterId !== null &&
    params.novelChapters.some((ch) => ch.id === params.writingChapterId);
  const defaultChapterId = activeChapterExists
    ? (params.writingChapterId as string)
    : (chapterOptions[0]?.id ?? CREATE_NEW_TARGET_ID);

  const normalizedDraftTitle = normalizeTitle(params.draft.title);
  const episodes = asEpisodeList(params.episodeOutlines);
  const episodeOptions: DraftApplyTargetOption[] = episodes.map((ep) => ({
    id: ep.id,
    label: `E${(ep.index ?? 0) + 1} · ${ep.title || ep.id}`,
    existingExcerpt: excerpt(ep.summary || ep.purpose),
  }));
  const matchedEp = episodes.find((ep) => normalizeTitle(ep.title) === normalizedDraftTitle);
  const defaultEpisodeId = matchedEp?.id ?? episodeOptions[0]?.id ?? CREATE_NEW_TARGET_ID;

  // Exclude location cards here because AssetCard location mutations require native author history sync.
  const cards = asAssetCardList(params.assetCards).filter((c) => c.type !== 'location');
  const cardOptions: DraftApplyTargetOption[] = cards.map((card) => ({
    id: card.id,
    label: card.name,
    existingExcerpt: excerpt(card.summary),
  }));
  const matchedCard = cards.find((card) => normalizeTitle(card.name) === normalizedDraftTitle);
  const defaultCardId = matchedCard?.id ?? CREATE_NEW_TARGET_ID;

  return {
    effectiveType,
    availableKinds,
    defaultKind,
    chapterOptions,
    defaultChapterId,
    episodeOptions,
    defaultEpisodeId,
    cardOptions,
    defaultCardId,
  };
}

function buildChapterMarkdownBody(title: string, body: string): string {
  const trimmedBody = body.replace(/^\uFEFF/, '').trimStart();
  if (/^#\s+/.test(trimmedBody)) {
    return `${trimmedBody}\n`;
  }
  const heading = title.trim() || '未命名章节';
  return trimmedBody ? `# ${heading}\n\n${trimmedBody}\n` : `# ${heading}\n`;
}

export async function applyWorkbenchDraftWithConfirmation(
  input: DraftApplyExecutionInput,
): Promise<DraftApplyExecutionResult> {
  const { draft, projectPath, targetKind, targetId } = input;
  const trimmedBody = draft.body.trim();
  if (!trimmedBody) {
    return { ok: false, error: 'workbench.drafts.apply.emptyBodyError' };
  }

  const state = useAppStore.getState();

  if (targetKind === 'chapter_prose') {
    if (!projectPath) {
      return { ok: false, error: 'workbench.drafts.apply.noProjectError' };
    }
    const chapters = state.novelChapters;
    if (targetId === CREATE_NEW_TARGET_ID || chapters.length === 0) {
      const nextSortOrder =
        chapters.reduce(
          (max, ch) => Math.max(max, typeof ch.sortOrder === 'number' ? ch.sortOrder : -1),
          -1,
        ) + 1;
      const padded = String(nextSortOrder + 1).padStart(2, '0');
      const baseId = `ch-${padded}-${slugifyFileStem(draft.title, 'draft')}`;
      const usedIds = new Set(chapters.map((ch) => ch.id));
      const usedRelPaths = new Set<string>();
      for (const ch of chapters) {
        for (const sec of ch.sections ?? []) {
          if (typeof sec.contentFile === 'string' && sec.contentFile.trim()) {
            usedRelPaths.add(normalizePath(sec.contentFile).toLowerCase());
          }
        }
      }
      const diskEntries = await readDirectory(normalizePath(`${projectPath}/chapters`), 1).catch(
        () => [],
      );
      for (const entry of diskEntries) {
        const rawRel = typeof entry.path === 'string' ? entry.path : entry.name;
        const norm = normalizePath(rawRel);
        const idx = norm.toLowerCase().lastIndexOf('/chapters/');
        usedRelPaths.add((idx >= 0 ? norm.slice(idx + 1) : `chapters/${norm}`).toLowerCase());
      }
      let chapterId = baseId;
      let suffix = 2;
      while (usedIds.has(chapterId) || usedRelPaths.has(`chapters/${chapterId}.md`.toLowerCase())) {
        chapterId = `${baseId}-${suffix++}`;
      }
      const relPath = `chapters/${chapterId}.md`;
      const fullPath = normalizePath(`${projectPath}/${relPath}`);
      const frontmatter = `---\norder: ${nextSortOrder}\n---\n\n`;
      const nextFileText = `${frontmatter}${buildChapterMarkdownBody(draft.title, draft.body)}`;

      const created = await createEntry(fullPath, false);
      if (created !== true) {
        return { ok: false, error: 'workbench.drafts.apply.writeFailedError' };
      }
      const wrote = await writeFile(fullPath, nextFileText);
      if (wrote !== true) {
        await deleteProjectFile(projectPath, relPath).catch(() => undefined);
        return { ok: false, error: 'workbench.drafts.apply.writeFailedError' };
      }
      const nextChapter: NovelChapterMeta = {
        id: chapterId,
        title: draft.title.trim() || chapterId,
        sortOrder: nextSortOrder,
        status: 'draft',
        sections: [
          {
            id: `${chapterId}-sec-1`,
            title: draft.title.trim() || chapterId,
            sortOrder: 0,
            contentFile: relPath,
          },
        ],
      };
      const prevChapters = chapters;
      state.setNovelChapters([...chapters, nextChapter], { persist: true });
      const flushed = await state.flushChaptersMeta();
      if (!flushed.ok) {
        state.setNovelChapters(prevChapters, { persist: false });
        await deleteProjectFile(projectPath, relPath).catch(() => undefined);
        return { ok: false, error: flushed.error ?? 'workbench.drafts.apply.writeFailedError' };
      }
      state.openFile(fullPath, `${chapterId}.md`, nextFileText, { activate: false });
      state.selectWritingChapter(chapterId);
      return { ok: true, targetKind, targetLabel: nextChapter.title };
    }

    const chapter = chapters.find((ch) => ch.id === targetId);
    if (!chapter) {
      return { ok: false, error: 'workbench.drafts.apply.targetMissingError' };
    }
    const relPath = chapter.sections[0]?.contentFile ?? `chapters/${chapter.id}.md`;
    const fullPath = normalizePath(`${projectPath}/${relPath}`);
    const existingTab = state.openFiles.find((f) => normalizePath(f.path) === fullPath);
    const existingRaw = existingTab?.content ?? (await readFile(fullPath));
    const baseFrontmatter =
      existingRaw !== null
        ? splitFrontmatter(existingRaw).frontmatter
        : `---\norder: ${chapter.sortOrder}\n---\n\n`;
    const nextContent = restoreFrontmatter(
      baseFrontmatter,
      buildChapterMarkdownBody(draft.title || chapter.title, draft.body),
    );

    if (!existingTab) {
      const fileName = relPath.split('/').pop() ?? `${chapter.id}.md`;
      state.openFile(fullPath, fileName, existingRaw ?? nextContent, { activate: false });
    }
    state.updateFileContent(fullPath, nextContent);
    const saved = await state.saveFile(fullPath);
    if (!saved) {
      const directWrite = await writeFile(fullPath, nextContent);
      if (directWrite !== true) {
        return { ok: false, error: 'workbench.drafts.apply.writeFailedError' };
      }
    }
    state.selectWritingChapter(chapter.id);
    return { ok: true, targetKind, targetLabel: chapter.title };
  }

  if (targetKind === 'episode_outline') {
    if (state.fieldMetadata.episode_outlines?.locked) {
      return { ok: false, error: 'workbench.drafts.apply.fieldLockedError' };
    }
    const currentEpisodes = state.creativeFields.episode_outlines;
    const list = asEpisodeList(currentEpisodes);
    const phases = Array.isArray(
      (state.creativeFields.outline as { phases?: unknown } | undefined)?.phases,
    )
      ? (state.creativeFields.outline as { phases: Array<{ id: string }> }).phases
      : [];
    const fallbackPhaseId = phases[0]?.id ?? 'phase-1';

    if (targetId === CREATE_NEW_TARGET_ID || list.length === 0) {
      const added = projectEpisodeAdd(
        currentEpisodes,
        fallbackPhaseId,
        draft.title.trim() || '新章节',
      );
      if (!added || added.length === 0) {
        return { ok: false, error: 'workbench.drafts.apply.writeFailedError' };
      }
      const createdEp = added[added.length - 1];
      const next = projectEpisodeUpdate(added, createdEp.id, {
        title: draft.title.trim() || createdEp.title,
        summary: trimmedBody,
      });
      if (!next) {
        return { ok: false, error: 'workbench.drafts.apply.writeFailedError' };
      }
      state.updateField('episode_outlines', next);
      return { ok: true, targetKind, targetLabel: createdEp.title };
    }

    const matchedEp = list.find((ep) => ep.id === targetId);
    if (!matchedEp) {
      return { ok: false, error: 'workbench.drafts.apply.targetMissingError' };
    }
    const next = projectEpisodeUpdate(list, matchedEp.id, {
      summary: trimmedBody,
      ...(draft.title.trim() ? { title: draft.title.trim() } : {}),
    });
    if (!next) {
      return { ok: false, error: 'workbench.drafts.apply.writeFailedError' };
    }
    state.updateField('episode_outlines', next);
    return { ok: true, targetKind, targetLabel: draft.title.trim() || matchedEp.title };
  }

  if (targetKind === 'setting_card') {
    if (state.fieldMetadata.asset_cards?.locked) {
      return { ok: false, error: 'workbench.drafts.apply.fieldLockedError' };
    }
    const currentCards = asAssetCardList(state.creativeFields.asset_cards);
    const name = draft.title.trim() || '未命名设定卡';
    if (targetId === CREATE_NEW_TARGET_ID) {
      const cardType: DraftApplyCardCategory = input.cardCategory ?? 'lore';
      const newCard = assetCardSchema.parse({
        id: `card-${randomUUID()}`,
        type: cardType,
        name,
        summary: trimmedBody,
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'draft',
      });
      state.updateField('asset_cards', [...currentCards, newCard]);
      return { ok: true, targetKind, targetLabel: newCard.name };
    }

    const idx = currentCards.findIndex((card) => card.id === targetId && card.type !== 'location');
    if (idx < 0) {
      return { ok: false, error: 'workbench.drafts.apply.targetMissingError' };
    }
    const existing = currentCards[idx];
    const updatedCard: AssetCard = {
      ...existing,
      name,
      summary: trimmedBody,
    };
    const nextCards = [...currentCards];
    nextCards[idx] = updatedCard;
    state.updateField('asset_cards', nextCards);
    return { ok: true, targetKind, targetLabel: updatedCard.name };
  }

  // targetKind === 'setting_note'
  if (!projectPath) {
    return { ok: false, error: 'workbench.drafts.apply.noProjectError' };
  }
  const stem = slugifyFileStem(draft.title, 'setting-note');
  const relPath = `settings/${stem}.md`;
  const fullPath = normalizePath(`${projectPath}/${relPath}`);
  const existingNote = await readFile(fullPath);
  if (existingNote !== null && input.confirmOverwriteExistingNote !== true) {
    return {
      ok: false,
      error: 'workbench.drafts.apply.settingNoteExistsError',
      requiresConfirmation: true,
      existingRelPath: relPath,
    };
  }
  if (existingNote === null) {
    await createEntry(fullPath, false);
  }
  const noteMarkdown = `# ${draft.title.trim() || stem}\n\n${trimmedBody}\n`;
  const wrote = await writeFile(fullPath, noteMarkdown);
  if (wrote !== true) {
    return { ok: false, error: 'workbench.drafts.apply.writeFailedError' };
  }
  return { ok: true, targetKind, targetLabel: relPath };
}
