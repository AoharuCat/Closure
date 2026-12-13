/** Leading chapter metadata fence matchers supporting both empty (`---\n---`) and non-empty blocks. */
const FRONTMATTER_OPENING_RE = /^\uFEFF?---[ \t]*\r?\n/;
const FRONTMATTER_CLOSING_RE = /^---[ \t]*(?:\r?\n|(?![\s\S]))/m;

export type ChapterFrontmatterSplit = {
  /** Exact matched source substring, including delimiters, BOM and original line endings. */
  frontmatter: string | null;
  body: string;
};

function matchChapterFrontmatter(text: string): {
  frontmatter: string;
  inner: string;
  body: string;
} | null {
  const opening = FRONTMATTER_OPENING_RE.exec(text);
  if (!opening) return null;
  const remainder = text.slice(opening[0].length);
  const closing = FRONTMATTER_CLOSING_RE.exec(remainder);
  if (!closing) return null;
  const end = opening[0].length + closing.index + closing[0].length;
  const rawInner = remainder.slice(0, closing.index);
  return {
    frontmatter: text.slice(0, end),
    inner: rawInner.replace(/\r?\n$/, ''),
    body: text.slice(end),
  };
}

export function splitChapterFrontmatter(text: string): ChapterFrontmatterSplit {
  const match = matchChapterFrontmatter(text);
  return match
    ? { frontmatter: match.frontmatter, body: match.body }
    : { frontmatter: null, body: text };
}

export function chapterFrontmatterInner(text: string): string | null {
  return matchChapterFrontmatter(text)?.inner ?? null;
}
