/** Leading chapter metadata fence matchers supporting both empty (`---\n---`) and non-empty blocks. */
const FRONTMATTER_OPENING_RE = /^\uFEFF?---[ \t]*\r?\n/;
const FRONTMATTER_CLOSING_RE = /^---[ \t]*(?:\r?\n|(?![\s\S]))/m;
const AUTHOR_PROVENANCE_LINE_RE = /^author_provenance[ \t]*:[ \t]*(.*)$/;

export const CHAPTER_AUTHOR_PROVENANCES = ['ai_generated', 'human_edited', 'human_locked'] as const;

export type ChapterAuthorProvenance = (typeof CHAPTER_AUTHOR_PROVENANCES)[number];

const PROVENANCE_SET: ReadonlySet<string> = new Set(CHAPTER_AUTHOR_PROVENANCES);

export type ChapterFrontmatterSplit = {
  /** Exact matched source substring, including delimiters, BOM and original line endings. */
  frontmatter: string | null;
  body: string;
};

type MatchedFrontmatter = {
  opening: string;
  rawInner: string;
  closing: string;
  frontmatter: string;
  inner: string;
  body: string;
};

function matchChapterFrontmatter(text: string): MatchedFrontmatter | null {
  const opening = FRONTMATTER_OPENING_RE.exec(text);
  if (!opening) return null;
  const remainder = text.slice(opening[0].length);
  const closing = FRONTMATTER_CLOSING_RE.exec(remainder);
  if (!closing) return null;
  const end = opening[0].length + closing.index + closing[0].length;
  const rawInner = remainder.slice(0, closing.index);
  return {
    opening: opening[0],
    rawInner,
    closing: closing[0],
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

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    if (first === '"' || first === "'") {
      const closeIdx = trimmed.indexOf(first, 1);
      if (closeIdx > 0) {
        const trailing = trimmed.slice(closeIdx + 1).trim();
        if (trailing === '' || trailing.startsWith('#')) {
          return trimmed.slice(1, closeIdx).trim();
        }
      }
      return '';
    }
  }
  const commentIdx = trimmed.search(/[ \t]#/);
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

export function parseChapterAuthorProvenance(
  markdown: string,
): ChapterAuthorProvenance | undefined {
  const inner = chapterFrontmatterInner(markdown);
  if (!inner) return undefined;
  for (const line of inner.split(/\r?\n/)) {
    const match = AUTHOR_PROVENANCE_LINE_RE.exec(line);
    if (!match) continue;
    const value = unquoteYamlScalar(match[1] ?? '');
    return PROVENANCE_SET.has(value) ? (value as ChapterAuthorProvenance) : undefined;
  }
  return undefined;
}

function detectEol(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

export function withChapterAuthorProvenance(
  markdown: string,
  provenance: ChapterAuthorProvenance,
): string {
  if (!PROVENANCE_SET.has(provenance)) {
    throw new RangeError(`Invalid chapter author_provenance: ${String(provenance)}`);
  }
  const match = matchChapterFrontmatter(markdown);
  if (!match) {
    const hasBom = markdown.charCodeAt(0) === 0xfeff;
    const bom = hasBom ? '\uFEFF' : '';
    const body = hasBom ? markdown.slice(1) : markdown;
    const eol = detectEol(body);
    return `${bom}---${eol}author_provenance: ${provenance}${eol}---${eol}${body}`;
  }
  const eol = detectEol(match.opening + match.rawInner + match.closing);
  if (match.rawInner.length === 0) {
    return `${match.opening}author_provenance: ${provenance}${eol}${match.closing}${match.body}`;
  }
  const linesWithEnds = match.rawInner.match(/[^\r\n]*(?:\r?\n|$)/g) ?? [];
  const nextParts: string[] = [];
  let replaced = false;
  for (const segment of linesWithEnds) {
    if (segment === '') continue;
    const lineEolMatch = /\r?\n$/.exec(segment);
    const lineEol = lineEolMatch ? lineEolMatch[0] : '';
    const lineBody = lineEol ? segment.slice(0, -lineEol.length) : segment;
    if (AUTHOR_PROVENANCE_LINE_RE.test(lineBody)) {
      if (!replaced) {
        nextParts.push(`author_provenance: ${provenance}${lineEol || eol}`);
        replaced = true;
      }
      continue;
    }
    nextParts.push(segment);
  }
  if (!replaced) {
    const prev = nextParts.join('');
    const sep = prev.length > 0 && !prev.endsWith('\n') ? eol : '';
    return `${match.opening}${prev}${sep}author_provenance: ${provenance}${eol}${match.closing}${match.body}`;
  }
  return `${match.opening}${nextParts.join('')}${match.closing}${match.body}`;
}
