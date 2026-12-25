import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { stripChapterFrontmatter } from '@closure/shared-contracts';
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
