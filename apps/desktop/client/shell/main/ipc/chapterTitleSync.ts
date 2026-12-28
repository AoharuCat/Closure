import { existsSync, readFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import {
  orderedChapterEpisodes,
  resolveSceneEpisodeIds,
  stripChapterFrontmatter,
  type EpisodeAccessorInput,
  type ScenePlacement,
} from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';

const PLACEHOLDER_TITLES = new Set([
  '未命名章节',
  '未命名章節',
  '未命名',
  'untitled',
  'untitled chapter',
  '無題の章',
  '無題',
  '무제 챕터',
  '이름 없음',
  'capítulo sin título',
  'sin título',
  'chapitre sans titre',
  'sans titre',
  'unbenanntes kapitel',
  'unbenannt',
  'capítulo sem título',
  'sem título',
  'глава без названия',
  'без названия',
]);

const CHAPTER_H1_RE = /^[ \t]{0,3}#[ \t]+([^\r\n]+)$/m;
const MAX_CHAPTER_TITLE_LENGTH = 120;

/**
 * Returns true when a stored chapter title is empty or a default placeholder
 * (e.g. `未命名章节`) that should be upgraded from the chapter's real `# H1` heading.
 */
export function isPlaceholderChapterTitle(title: unknown): boolean {
  if (typeof title !== 'string') return true;
  const trimmed = title.trim();
  if (!trimmed) return true;
  return PLACEHOLDER_TITLES.has(trimmed.toLowerCase());
}

/**
 * Extracts the first Markdown `# H1` heading from chapter content (after stripping
 * optional BOM and YAML frontmatter). Returns undefined if absent or itself a placeholder.
 */
export function extractChapterH1Title(markdown: string): string | undefined {
  const body = stripChapterFrontmatter(markdown);
  const match = CHAPTER_H1_RE.exec(body);
  const heading = match?.[1]
    ?.replace(/[ \t]+#+[ \t]*$/, '')
    .trim()
    .slice(0, MAX_CHAPTER_TITLE_LENGTH);
  if (!heading || isPlaceholderChapterTitle(heading)) return undefined;
  return heading;
}

/**
 * Resolves the effective display title for a chapter:
 * - Preserves an explicit non-placeholder stored title;
 * - Upgrades empty / `未命名章节` titles to the real on-disk `# H1` heading when available;
 * - Falls back to stored title or `fallbackTitle` (e.g. filename stem).
 */
export function resolveEffectiveChapterTitle(
  storedTitle: unknown,
  diskH1Title: string | undefined,
  fallbackTitle: string,
): string {
  if (!isPlaceholderChapterTitle(storedTitle)) {
    return (storedTitle as string).trim();
  }
  if (diskH1Title && !isPlaceholderChapterTitle(diskH1Title)) {
    return diskH1Title.trim();
  }
  if (typeof storedTitle === 'string' && storedTitle.trim().length > 0) {
    return storedTitle.trim();
  }
  return fallbackTitle;
}

/**
 * Body word count matching `projectIpc.ts:parseDiskChapterMeta` (strips frontmatter
 * and whitespace so `chapter_write` and `reconcileChaptersMeta` produce identical counts).
 */
export function computeChapterBodyWordCount(markdown: string): number {
  return stripChapterFrontmatter(markdown).replace(/\s/g, '').length;
}

/**
 * Best-effort bounded read of the `# H1` title from a chapter markdown file on disk.
 */
export function readChapterH1TitleFromDisk(
  projectDir: string,
  contentFile: string,
): string | undefined {
  try {
    const resolvedDir = path.resolve(projectDir);
    const normalizedRel = contentFile.replace(/^\/+/, '');
    const fullPath = path.resolve(resolvedDir, normalizedRel);
    assertWithinProject(resolvedDir, fullPath);
    if (!existsSync(fullPath)) return undefined;
    const raw = readFileSync(fullPath, 'utf-8');
    return extractChapterH1Title(raw);
  } catch {
    return undefined;
  }
}

/**
 * Synchronizes an existing `novel.chapters` index entry in `project.yaml`
 * (placeholder title -> `# H1`, plus body `word_count`) under the caller's project lock.
 *
 * Only updates an already-registered chapter entry; returns `false` (no-op) when
 * `project.yaml` is absent, unreadable, has no matching chapter entry, or nothing changed.
 */
export async function syncChapterMetaInProjectDocumentUnlocked(
  projectDir: string,
  chapterId: string,
  markdown: string,
  options?: { syncExplicitTitle?: boolean },
): Promise<boolean> {
  const projectFile = path.join(projectDir, 'project.yaml');
  if (!existsSync(projectFile)) return false;

  const { loadProject, saveProject } = await import('../sync');
  const doc = loadProject(projectDir) as Record<string, any> | null;
  if (!doc || !doc.novel || !Array.isArray(doc.novel.chapters)) return false;

  const targetIndex = doc.novel.chapters.findIndex(
    (ch: unknown) =>
      ch !== null && typeof ch === 'object' && (ch as { id?: unknown }).id === chapterId,
  );
  if (targetIndex < 0) return false;

  const next = structuredClone(doc) as Record<string, any>;
  const chapter = next.novel.chapters[targetIndex] as Record<string, any>;
  const h1Title = extractChapterH1Title(markdown);
  const wordCount = computeChapterBodyWordCount(markdown);
  let changed = false;

  const allowExplicitTitleSync = options?.syncExplicitTitle !== false;
  if (
    h1Title &&
    chapter.title !== h1Title &&
    (allowExplicitTitleSync || isPlaceholderChapterTitle(chapter.title))
  ) {
    chapter.title = h1Title;
    changed = true;
  }

  if (typeof chapter.word_count === 'number' && chapter.word_count !== wordCount) {
    chapter.word_count = wordCount;
    changed = true;
  }

  if (Array.isArray(chapter.sections) && chapter.sections.length > 0) {
    const expectedContentFile = `chapters/${chapterId}.md`;
    const matchedSectionIdx = chapter.sections.findIndex(
      (sec: unknown) =>
        sec !== null &&
        typeof sec === 'object' &&
        ((sec as { content_file?: unknown }).content_file === expectedContentFile ||
          (sec as { contentFile?: unknown }).contentFile === expectedContentFile),
    );
    const secIdx = matchedSectionIdx >= 0 ? matchedSectionIdx : 0;
    const section = chapter.sections[secIdx] as Record<string, any>;
    if (section && section.word_count !== wordCount) {
      section.word_count = wordCount;
      changed = true;
    }
  }

  if (!changed) return false;
  if (!next.meta || typeof next.meta !== 'object') next.meta = {};
  next.meta.version = (typeof next.meta.version === 'number' ? next.meta.version : 0) + 1;
  next.meta.updated_at = new Date().toISOString();
  saveProject(projectDir, next as never);
  return true;
}

const FRONTMATTER_ORDER_RE = /^---\r?\n[\s\S]*?^order:\s*(\d+)\s*$/m;
const CHAPTER_ID_ORDINAL_RE = /(?:第|ch(?:apter)?[-_]?|ep[-_]?)0*([1-9]\d{0,4})(?:章|$|[-_\s])/i;

function inferSortOrderForNewChapter(
  chapterId: string,
  markdown: string,
  existingChapters: readonly Record<string, unknown>[],
): number {
  const occupied = new Set(
    existingChapters
      .map((ch) => ch.sort_order)
      .filter((v): v is number => typeof v === 'number' && Number.isInteger(v)),
  );
  const maxOrder = existingChapters.reduce(
    (max, ch) => (typeof ch.sort_order === 'number' && ch.sort_order > max ? ch.sort_order : max),
    -1,
  );
  const fmMatch = FRONTMATTER_ORDER_RE.exec(markdown.replace(/^\uFEFF/, ''));
  if (fmMatch) {
    const explicit = Number.parseInt(fmMatch[1]!, 10);
    if (Number.isSafeInteger(explicit) && explicit >= 0 && !occupied.has(explicit)) {
      return explicit;
    }
  }
  const idMatch = CHAPTER_ID_ORDINAL_RE.exec(chapterId) ?? /^0*([1-9]\d{0,4})$/.exec(chapterId);
  if (idMatch) {
    const ordinal = Number.parseInt(idMatch[1]!, 10);
    if (Number.isSafeInteger(ordinal) && ordinal >= 1 && !occupied.has(ordinal - 1)) {
      return ordinal - 1;
    }
  }
  return maxOrder + 1;
}

/**
 * Auto-registers a newly created chapter file (`chapters/<chapterId>.md`) into
 * `project.yaml:novel.chapters` when `chapter_write` lands a chapter not yet present
 * in the index. Must be called under the caller's project lock (before reading the
 * post-write native source document so source receipts capture the registration).
 */
export async function ensureChapterRegisteredInProjectDocumentUnlocked(
  projectDir: string,
  chapterId: string,
  markdown: string,
): Promise<boolean> {
  const projectFile = path.join(projectDir, 'project.yaml');
  try {
    await access(projectFile);
  } catch {
    return false;
  }

  const { loadProject, saveProject } = await import('../sync');
  const doc = loadProject(projectDir) as Record<string, any> | null;
  if (!doc) return false;

  const existingChapters: Record<string, unknown>[] = Array.isArray(doc.novel?.chapters)
    ? (doc.novel.chapters as Record<string, unknown>[])
    : [];
  if (existingChapters.some((ch) => ch && typeof ch === 'object' && ch.id === chapterId)) {
    return false;
  }

  const next = structuredClone(doc) as Record<string, any>;
  next.novel ??= { chapters: [] };
  if (!Array.isArray(next.novel.chapters)) next.novel.chapters = [];

  const sortOrder = inferSortOrderForNewChapter(chapterId, markdown, existingChapters);
  const title = extractChapterH1Title(markdown) ?? chapterId;
  const wordCount = computeChapterBodyWordCount(markdown);
  const relativePath = `chapters/${chapterId}.md`;

  const boundEpisodes = new Set<string>();
  for (const ch of existingChapters) {
    if (Array.isArray(ch.episodeRefs)) {
      for (const epId of ch.episodeRefs) {
        if (typeof epId === 'string' && epId.trim()) boundEpisodes.add(epId.trim());
      }
    }
  }
  const orderedEpisodes = orderedChapterEpisodes(next.episode_outlines) ?? [];
  const candidateEpisode = orderedEpisodes[sortOrder];
  const matchedEpisodeId =
    candidateEpisode?.id && !boundEpisodes.has(candidateEpisode.id)
      ? candidateEpisode.id
      : undefined;
  const bindings = deriveBindingsForChapterRegistration(next, matchedEpisodeId);

  next.novel.chapters.push({
    id: chapterId,
    title,
    sort_order: sortOrder,
    status: 'draft',
    word_count: wordCount,
    ...(bindings.episodeRefs ? { episodeRefs: bindings.episodeRefs } : {}),
    ...(bindings.sceneSpanBindings ? { sceneSpanBindings: bindings.sceneSpanBindings } : {}),
    sections: [
      {
        id: `${chapterId}-section`,
        sort_order: 0,
        content_file: relativePath,
        word_count: wordCount,
      },
    ],
  });
  next.novel.chapters.sort(
    (a: { sort_order?: unknown }, b: { sort_order?: unknown }) =>
      (typeof a?.sort_order === 'number' ? a.sort_order : Number.MAX_SAFE_INTEGER) -
      (typeof b?.sort_order === 'number' ? b.sort_order : Number.MAX_SAFE_INTEGER),
  );
  if (!next.meta || typeof next.meta !== 'object') next.meta = {};
  next.meta.version = (typeof next.meta.version === 'number' ? next.meta.version : 0) + 1;
  next.meta.updated_at = new Date().toISOString();
  saveProject(projectDir, next as never);
  return true;
}

function deriveBindingsForChapterRegistration(
  project: Record<string, any>,
  episodeId: string | undefined,
): {
  readonly episodeRefs?: string[];
  readonly sceneSpanBindings?: Array<{
    readonly sceneId: string;
    readonly spanPos?: number;
    readonly spanRole?: 'start' | 'continue' | 'close';
  }>;
} {
  const cleanEpId = typeof episodeId === 'string' ? episodeId.trim() : '';
  if (!cleanEpId) return {};
  const epList = Array.isArray(project?.episode_outlines) ? project.episode_outlines : [];
  const sceneNodes = Array.isArray(project?.scene_graph?.nodes) ? project.scene_graph.nodes : [];
  const epAccessors: EpisodeAccessorInput[] = epList.flatMap(
    (ep: { id?: unknown; index?: unknown }) =>
      ep && typeof ep.id === 'string' && typeof ep.index === 'number'
        ? [{ id: ep.id, index: ep.index }]
        : [],
  );
  const seen = new Set<string>();
  const sceneSpanBindings: Array<{
    readonly sceneId: string;
    readonly spanPos?: number;
    readonly spanRole?: 'start' | 'continue' | 'close';
  }> = [];
  for (const node of sceneNodes as Array<{
    id?: string;
    placement?: ScenePlacement;
    episodeId?: string;
    presentationOrder?: { chapter?: number; pos?: number };
    presentationSpans?: Array<{ episodeId?: string; pos?: number }>;
  }>) {
    if (!node || typeof node.id !== 'string' || !node.id.trim()) continue;
    if (!resolveSceneEpisodeIds(node, epAccessors).includes(cleanEpId)) continue;
    seen.add(node.id);
    const spans = Array.isArray(node.presentationSpans) ? node.presentationSpans : [];
    const spanIdx = spans.findIndex((s) => s?.episodeId === cleanEpId);
    if (spanIdx >= 0) {
      const span = spans[spanIdx]!;
      const spanRole =
        spans.length <= 1
          ? undefined
          : spanIdx === 0
            ? 'start'
            : spanIdx === spans.length - 1
              ? 'close'
              : 'continue';
      sceneSpanBindings.push({
        sceneId: node.id,
        ...(typeof span.pos === 'number' && span.pos >= 0 ? { spanPos: span.pos } : {}),
        ...(spanRole ? { spanRole } : {}),
      });
    } else {
      const pos = node.presentationOrder?.pos;
      sceneSpanBindings.push({
        sceneId: node.id,
        ...(typeof pos === 'number' && pos >= 0 ? { spanPos: pos } : {}),
      });
    }
  }
  const epOutline = epList.find((ep: { id?: unknown }) => ep?.id === cleanEpId) as
    | { sceneRefs?: unknown }
    | undefined;
  if (Array.isArray(epOutline?.sceneRefs)) {
    for (const refId of epOutline.sceneRefs) {
      const cleanRef = typeof refId === 'string' ? refId.trim() : '';
      if (!cleanRef || seen.has(cleanRef)) continue;
      seen.add(cleanRef);
      sceneSpanBindings.push({ sceneId: cleanRef, spanPos: sceneSpanBindings.length });
    }
  }
  return {
    episodeRefs: [cleanEpId],
    ...(sceneSpanBindings.length > 0 ? { sceneSpanBindings } : {}),
  };
}

/** storyTime window formatting: closed interval `${start}-${end}` or single value; null when absent. */
export function formatStoryTimeWindow(
  start: number | null | undefined,
  end: number | null | undefined,
): string | null {
  const s = typeof start === 'number' && Number.isFinite(start) ? start : null;
  const e = typeof end === 'number' && Number.isFinite(end) ? end : null;
  if (s !== null && e !== null) return s === e ? `${s}` : `${s}-${e}`;
  if (e !== null) return `${e}`;
  if (s !== null) return `${s}`;
  return null;
}
