import { stripFrontmatter } from '../../shared/utils/frontmatter';

const LEADING_H1_RE = /^#[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;

const PLACEHOLDER_CHAPTER_TITLES = new Set([
  '未命名章节',
  '未命名章節',
  '未命名',
  'untitled chapter',
  'untitled',
  '無題の章',
  '無題',
  '이름 없는 챕터',
  '이름 없음',
  'capítulo sin título',
  'sin título',
  'chapitre sans titre',
  'sans titre',
  'unbenanntes kapitel',
  'ohne titel',
  'capítulo sem título',
  'sem título',
  'глава без названия',
  'без названия',
]);

const FORMATTED_UNNAMED_RE =
  /^[（(]\s*(?:未命名|untitled|無題|이름 없음|sin título|sans titre|ohne titel|sem título|без названия)(?=\s|[）)])[^）)]*[）)]$/iu;

/**
 * Extract the first leading Markdown H1 (`# Title`) from chapter content after
 * stripping any YAML frontmatter. Only inspects the first non-empty line so
 * mid-chapter headings never hijack the chapter title.
 */
export function extractLeadingMarkdownH1(content: string | undefined): string | null {
  if (!content) return null;
  const body = stripFrontmatter(content);
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = LEADING_H1_RE.exec(trimmed);
    if (!match) return null;
    const heading = match[1]?.trim() ?? '';
    return heading.length > 0 ? heading : null;
  }
  return null;
}

/**
 * Returns true when a stored chapter metadata title is blank or a default
 * unnamed-chapter placeholder that should yield to a real `# H1` heading.
 */
export function isPlaceholderChapterTitle(title: string | undefined): boolean {
  const trimmed = title?.trim() ?? '';
  if (!trimmed) return true;
  if (PLACEHOLDER_CHAPTER_TITLES.has(trimmed.toLowerCase())) return true;
  if (FORMATTED_UNNAMED_RE.test(trimmed)) return true;
  return false;
}

/**
 * Resolve the display title for a chapter across sidebar tree, top header
 * breadcrumb, and embedded editor: uses stored metadata title when authored,
 * or falls back seamlessly to the live `# H1` heading when metadata is empty
 * or still holds a default placeholder like `未命名章节`.
 */
export function resolveChapterDisplayTitle(
  chapter: { id: string; title?: string },
  content: string | undefined,
  formatUnnamed: (id: string) => string,
): string {
  const stored = chapter.title?.trim() ?? '';
  if (stored && !isPlaceholderChapterTitle(stored)) {
    return stored;
  }
  const h1 = extractLeadingMarkdownH1(content);
  if (h1 && !isPlaceholderChapterTitle(h1)) {
    return h1;
  }
  if (stored) return stored;
  return formatUnnamed(chapter.id);
}
