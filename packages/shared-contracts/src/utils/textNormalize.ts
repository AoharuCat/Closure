/**
 * Zero-dependency text & chapter ID/title normalization leaf module.
 *
 * Kept free of Zod and Node.js built-ins so both `@closure/shared-contracts/renderer`
 * and `@closure/shared-contracts/utils/text` can re-export these helpers with
 * zero runtime schema overhead.
 */

/** Strip a leading UTF-8 BOM (`\uFEFF`) if present. */
export function stripUtf8Bom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Normalize CRLF (`\r\n`) and lone CR (`\r`) line endings to LF (`\n`). */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * Normalize a chapter identifier by trimming surrounding whitespace and
 * stripping an optional trailing `.md` extension (case-insensitive).
 */
export function normalizeChapterId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed.replace(/\.md$/i, '');
}

/**
 * Normalize a chapter title into a clean single-line string by collapsing
 * internal newlines, tabs, and repeated whitespace.
 */
export function normalizeChapterTitle(raw: string): string {
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Format a chapter ID (and optional title) into a clean human-readable display label
 * without duplicating Chinese quantifiers like `第 第02章 章`, `第第02章章`, or `第 2 章 章`
 * (e.g. `ch-0003` -> `第 3 章`, `第02章` -> `第02章`, `第 第02章 章` -> `第02章`).
 */
export function formatChapterLabel(chapterId: string, title?: string): string {
  const clean = normalizeChapterId(chapterId).replace(/\s+/g, ' ');
  let label = clean;

  if (clean) {
    // Strip duplicated outer/inner `第 ... 章/回/节/卷/话/幕/集` wrappers (e.g. `第 第02章 章`, `第第02章章`, `第 2 章 章`)
    const dedupMatch = /^(?:第\s*)+(.+?)(?:\s*([章回节卷话幕集]))+$/.exec(clean);
    if (dedupMatch) {
      const unit = dedupMatch[2]!;
      let core = dedupMatch[1]!.trim();
      // Strip any nested repeated quantifier inside core (e.g. `第02章` inside `第 第02章 章`)
      core = core
        .replace(/^(?:第\s*)+/, '')
        .replace(/(?:\s*[章回节卷话幕集])+$/, '')
        .trim();
      const chCore = /^ch-(\d+)$/i.exec(core);
      if (chCore) {
        label = `第 ${Number(chCore[1])} ${unit}`;
      } else if (core) {
        const hadInnerSpace =
          /\s/.test(clean) &&
          !/^第\s*第/.test(clean) &&
          /^第\s+\S+\s+[章回节卷话幕集]$/.test(clean);
        label = hadInnerSpace ? `第 ${core} ${unit}` : `第${core}${unit}`;
      }
    } else {
      const chMatch = /^ch-(\d+)$/i.exec(clean);
      if (chMatch) {
        label = `第 ${Number(chMatch[1])} 章`;
      } else if (/^\d+$/.test(clean)) {
        label = `第 ${Number(clean)} 章`;
      }
    }
  }

  const cleanTitle = title ? normalizeChapterTitle(title) : '';
  if (!cleanTitle) return label;
  if (!label) return cleanTitle;
  const compactLabel = label.replace(/\s+/g, '');
  const compactTitle = cleanTitle.replace(/\s+/g, '');
  if (compactTitle.startsWith(compactLabel)) {
    return cleanTitle;
  }
  return `${label} · ${cleanTitle}`;
}

/**
 * Character-to-token heuristic ratio (mixed CJK/Latin average ~1 token / 3.5 chars),
 * aligned with `compile-report.ts` and agent `tokenEstimator.ts`.
 */
export const TOKEN_ESTIMATE_CHARS_PER_TOKEN = 3.5;

/** Lightweight heuristic text token estimator (observability/budgeting, empty -> 0). */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / TOKEN_ESTIMATE_CHARS_PER_TOKEN);
}
