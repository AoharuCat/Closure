import * as yaml from 'yaml';
import { normalizeCraftDocType, type CraftKbRatingScope } from '@closure/shared-contracts';

/**
 * Pure markdown-frontmatter parser for craft KB docs (Story 2.1 + Wave 10).
 *
 * Craft docs are markdown + YAML frontmatter (Obsidian-style, user-editable):
 *
 *   ---
 *   id: shuangdian-catalog          # stable craft_id (defaults to filename slug)
 *   title: "高潮反推三法"            # optional display title
 *   craft_type: shuangdian          # 9-class taxonomy + uncategorized (normalized via normalizeCraftDocType)
 *   rating_scope: general           # 'general' | 'adult_only' (strict dual-track isolation)
 *   tags: [网文, 爽点, 先抑后扬]     # orthogonal facets (genre/component links)
 *   source: wj-stup+本地笔记         # curation provenance
 *   summary: 爽点先抑后扬的节奏手册   # one-line curated summary (Story 8.7 R2)
 *   ---
 *   # 正文（craft 模式内容）
 *
 * Kept pure (no fs / no db) so it is unit-testable under plain vitest and
 * importable by both `craftKbPaths.ts` (scan/dedup) and `closureCraftIndexer.ts`
 * (reindex) without a cycle.
 */

export type CraftFrontmatter = {
  id?: string;
  title?: string;
  craft_type?: string;
  rating_scope?: CraftKbRatingScope;
  tags?: string[];
  genre_tags?: string[];
  source?: string;
  source_url?: string;
  /** One-line curated summary (Story 8.7 R2). */
  summary?: string;
};

export type ParsedCraftMd = {
  frontmatter: CraftFrontmatter;
  body: string;
};

// U+FEFF (UTF-8 BOM) as a char code, checked below. Written this way (not as a
// literal / escape in a string) so eslint's no-irregular-whitespace rule does
// not flag the source.
const BOM_CHAR_CODE = 0xfeff;

/** Strip one or more leading UTF-8 BOM (U+FEFF) markers from text. */
export function stripUtf8Bom(content: string): string {
  let out = content;
  while (out.length > 0 && out.charCodeAt(0) === BOM_CHAR_CODE) {
    out = out.slice(1);
  }
  return out;
}

/**
 * Normalize raw `rating_scope` frontmatter or database column values into the
 * strict two-value domain `'general' | 'adult_only'`.
 * Legacy `'all'`, `NULL`, `''`, or unrecognized non-adult values normalize to `'general'`.
 */
export function normalizeCraftRatingScope(raw: unknown): CraftKbRatingScope {
  if (typeof raw !== 'string') return 'general';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'adult_only' || normalized === 'adult-only' || normalized === 'r18') {
    return 'adult_only';
  }
  return 'general';
}

function parseStringList(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const strs = raw
      .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
      .map((t) => t.trim());
    return strs.length > 0 ? strs : undefined;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const strs = raw
      .split(/[，,]/)
      .map((t) => t.trim())
      .filter(Boolean);
    return strs.length > 0 ? strs : undefined;
  }
  return undefined;
}

/**
 * Parse the leading `---\n...\n---` frontmatter block. Always strips UTF-8 BOM
 * before matching the YAML fence. A doc with no frontmatter (or malformed YAML)
 * returns `{ frontmatter: {}, body: <bom-stripped content> }` - degrade, don't drop.
 */
export function parseCraftMd(content: string): ParsedCraftMd {
  const bomStripped = stripUtf8Bom(content);
  const opening = bomStripped.match(/^\s*---[ \t]*\r?\n/);
  if (!opening) return { frontmatter: {}, body: bomStripped };
  const remainder = bomStripped.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\r?\n|(?![\s\S]))/m.exec(remainder);
  if (!closing) return { frontmatter: {}, body: bomStripped };
  const fmRaw = remainder.slice(0, closing.index);
  const body = remainder.slice(closing.index + closing[0].length);
  let frontmatter: CraftFrontmatter = {};
  try {
    const emptyHeader = fmRaw.split(/\r?\n/).every((line) => /^[ \t]*(?:#.*)?$/.test(line));
    const parsed = emptyHeader ? {} : yaml.parse(fmRaw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      frontmatter = normalizeFrontmatter(parsed as Record<string, unknown>);
    }
  } catch {
    // malformed YAML frontmatter -> preserve adult_only fail-closed signal if present, body still indexed
    if (
      /^\s*rating_scope\s*:\s*['"]?(?:adult_only|adult-only|r18)['"]?(?:\s*#.*)?\s*$/im.test(fmRaw)
    ) {
      frontmatter = { rating_scope: 'adult_only' };
    }
  }
  return { frontmatter, body: body ?? '' };
}

function normalizeFrontmatter(raw: Record<string, unknown>): CraftFrontmatter {
  const fm: CraftFrontmatter = {};
  const id = raw.id;
  if (typeof id === 'string' && id.trim()) fm.id = id.trim();
  const title = raw.title;
  if (typeof title === 'string' && title.trim()) fm.title = title.trim();
  const craftType = raw.craft_type;
  if (typeof craftType === 'string' && craftType.trim()) {
    fm.craft_type = normalizeCraftDocType(craftType);
  }
  if (raw.rating_scope !== undefined && raw.rating_scope !== null) {
    fm.rating_scope = normalizeCraftRatingScope(raw.rating_scope);
  }
  const source = raw.source;
  if (typeof source === 'string' && source.trim()) fm.source = source.trim();
  const sourceUrl = raw.source_url ?? raw.sourceUrl;
  if (typeof sourceUrl === 'string' && sourceUrl.trim()) fm.source_url = sourceUrl.trim();
  const summary = raw.summary;
  if (typeof summary === 'string' && summary.trim()) fm.summary = summary.trim();
  const tags = parseStringList(raw.tags);
  if (tags) fm.tags = tags;
  const genreTags = parseStringList(raw.genre_tags ?? raw.genreTags);
  if (genreTags) fm.genre_tags = genreTags;
  return fm;
}

/**
 * Extract the doc's display name: the first level-1 heading (`# Foo`) in the
 * body. Returns null when no H1 is present (caller falls back to craft_id).
 * Exported for unit testing.
 */
export function extractCraftName(body: string): string | null {
  const m = body.match(/^#\s+(.+?)\s*$/m);
  return m ? m[1].trim() : null;
}

/**
 * Derive the stable craft_id: frontmatter `id` wins, else the filename without
 * the `.md` extension. The craft_id is the closure_craft_entry PK + the FTS/vec
 * join key. Exported for unit testing + reuse by the path scanner.
 */
export function deriveCraftId(fileName: string, fm: CraftFrontmatter): string {
  if (fm.id && fm.id.trim()) return fm.id.trim();
  return fileName.replace(/\.md$/i, '').trim();
}
