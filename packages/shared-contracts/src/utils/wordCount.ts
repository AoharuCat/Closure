/**
 * Unified cross-language manuscript word & character counting utilities.
 *
 * Single source of truth shared by `@closure/desktop-shell` (`projectIpc`,
 * `projectFileIpc`) and `@closure/desktop-ui` (`EditorStatusBar`,
 * `chapterDiskDerivation`, `shared/utils/wordCount`).
 *
 * Design invariants:
 * 1. Strips UTF-8 BOM and leading YAML frontmatter so metadata never inflates word counts.
 * 2. Strips only real HTML tags (known HTML tag names) and HTML comments — NEVER uses
 *    `/<[^>]+>/g`, preserving web-novel angle-bracket prose such as `<系统提示：...>`.
 * 3. Strips common Markdown syntax wrappers (headings, blockquotes, links/images URLs,
 *    fences, emphasis markers) while keeping visible prose text and line structure.
 * 4. Counts CJK (Han, Kana, Hangul) per character and Latin / Cyrillic / numeric runs
 *    per word so all 10 supported locales produce accurate, consistent `words` counts.
 */

import { splitChapterFrontmatter } from '../contracts/chapter-frontmatter';

/** Leading empty frontmatter edge case (`---\n---`) not covered by non-empty regexes. */
const EMPTY_FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n---[ \t]*(?:\r?\n|$)/;

/** HTML comments (`<!-- ... -->`). */
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

/**
 * Matches only standard HTML element tags (opening, closing, self-closing) so
 * arbitrary angle-bracket text like `<系统提示：经验+100>` or `a < b > c` is preserved.
 */
const REAL_HTML_TAG_RE =
  /<\/?(?:a|abbr|address|article|aside|audio|b|bdi|bdo|blockquote|body|br|button|canvas|caption|cite|code|col|colgroup|data|datalist|dd|del|details|dfn|dialog|div|dl|dt|em|embed|fieldset|figcaption|figure|footer|form|h[1-6]|head|header|hgroup|hr|html|i|iframe|img|input|ins|kbd|label|legend|li|link|main|map|mark|menu|meta|meter|nav|noscript|object|ol|optgroup|option|output|p|param|picture|pre|progress|q|rp|rt|ruby|s|samp|script|search|section|select|slot|small|source|span|strong|style|sub|summary|sup|svg|table|tbody|td|template|textarea|tfoot|th|thead|time|title|tr|track|u|ul|var|video|wbr)\b(?:\s+[^<>]*)?\/?>/gi;

/** CJK characters counted individually (Han, Kana, Hangul, CJK Extensions). */
const CJK_CHAR_RE =
  /[\u3040-\u30FF\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF66-\uFF9F\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F\u{20000}-\u{2FA1F}]/gu;

/**
 * Word runs for Latin (including accented European letters), Cyrillic (Russian),
 * and digits, allowing internal apostrophes or hyphens (e.g. `don't`, `L'été`,
 * `state-of-the-art`, `из-за`).
 */
const NON_CJK_WORD_RE =
  /[A-Za-z0-9\u00C0-\u024F\u1E00-\u1EFF\u0400-\u052F]+(?:['’-][A-Za-z0-9\u00C0-\u024F\u1E00-\u1EFF\u0400-\u052F]+)*/g;

export interface TextStats {
  /** Non-whitespace character count of cleaned prose body. */
  chars: number;
  /** Raw character count of cleaned prose body (including whitespace). */
  totalChars: number;
  /** CJK character count (counted per character). */
  cjkChars: number;
  /** Unified cross-language word count: CJK chars + Latin/Cyrillic/alphanumeric words. */
  words: number;
  /** Line count of cleaned prose body (split by `\n`). */
  lines: number;
  /** Non-empty paragraph count of cleaned prose body (separated by blank lines). */
  paragraphs: number;
}

const EMPTY_STATS: TextStats = {
  chars: 0,
  totalChars: 0,
  cjkChars: 0,
  words: 0,
  lines: 0,
  paragraphs: 0,
};

/**
 * Strips leading UTF-8 BOM and YAML frontmatter block if present.
 */
export function stripLeadingFrontmatter(input: string): string {
  if (!input) return '';
  const noBom = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const split = splitChapterFrontmatter(noBom);
  if (split.frontmatter !== null) {
    return split.body;
  }
  return noBom.replace(EMPTY_FRONTMATTER_RE, '');
}

/**
 * Strips leading YAML frontmatter, real HTML tags/comments, and common Markdown
 * formatting tokens while preserving prose text (including web-novel `<...>` text)
 * and newline/paragraph structure.
 */
export function stripFrontmatterAndMarkup(input: string): string {
  if (!input) return '';
  let text = stripLeadingFrontmatter(input);
  if (!text) return '';

  // Normalize CRLF -> LF for consistent line & paragraph stats.
  text = text.replace(/\r\n?/g, '\n');

  // Strip HTML comments and real HTML tags (replace with space so adjacent words stay separated).
  text = text.replace(HTML_COMMENT_RE, ' ');
  text = text.replace(REAL_HTML_TAG_RE, ' ');
  text = text.replace(/&nbsp;/gi, ' ');

  // Strip Markdown fenced code block markers (keep inner lines), horizontal rules,
  // ATX heading prefixes/suffixes, and blockquote markers.
  text = text.replace(/^[ \t]{0,3}(?:`{3,}|~{3,})[^\n]*$/gm, '');
  text = text.replace(/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, '');
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '');
  text = text.replace(/[ \t]+#+[ \t]*$/gm, '');
  text = text.replace(/^[ \t]{0,3}>[ \t]?/gm, '');

  // Keep visible alt/label text of Markdown images and links, drop destination URLs.
  text = text.replace(/!\[([^\]]*)\]\([^)\n]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)\n]*\)/g, '$1');

  // Unwrap inline code and emphasis markers without mangling underscores in identifiers.
  text = text.replace(/`([^`\n]+)`/g, '$1');
  text = text.replace(/(\*\*|__|~~)(?=\S)([^\n]*?\S)\1/g, '$2');
  text = text.replace(/(?<!\*)\*(?=\S)([^\n*]*?\S)\*(?!\*)/g, '$1');

  return text;
}

/**
 * Computes text statistics on already-cleaned plain prose text.
 */
export function countTextStats(text: string): TextStats {
  if (!text) return { ...EMPTY_STATS };

  const normalized = text.replace(/\r\n?/g, '\n');
  const totalChars = normalized.length;
  const chars = normalized.replace(/\s/g, '').length;
  const lines = normalized.split('\n').length;

  if (chars === 0) {
    return { ...EMPTY_STATS, totalChars, lines };
  }

  const cjkChars = (normalized.match(CJK_CHAR_RE) ?? []).length;
  const nonCjkWords = (normalized.match(NON_CJK_WORD_RE) ?? []).length;
  const words = cjkChars + nonCjkWords;
  const paragraphs = normalized.split(/\n\s*\n/).filter((p) => p.trim().length > 0).length;

  return { chars, totalChars, cjkChars, words, lines, paragraphs };
}

/**
 * Strips leading YAML frontmatter, real HTML tags, and Markdown syntax, then returns
 * unified cross-language word/character statistics.
 */
export function countManuscriptStats(input: string): TextStats {
  return countTextStats(stripFrontmatterAndMarkup(input));
}

/**
 * Unified manuscript word count (CJK characters + Latin/Cyrillic/numeric words)
 * after stripping YAML frontmatter, real HTML tags, and Markdown syntax.
 */
export function countManuscriptWords(input: string): number {
  return countManuscriptStats(input).words;
}

/**
 * Alias of `countManuscriptStats` for drop-in UI compatibility.
 */
export function countMarkup(input: string): TextStats {
  return countManuscriptStats(input);
}
