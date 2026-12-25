import * as yaml from 'yaml';
import {
  detectConservativeRatingScope,
  hasExplicitR18Tag,
  stripSettingMdLockMarkersForIndex,
  type RatingScope,
} from '@closure/shared-contracts';
import {
  hasRestrictedFrontmatterDocument,
  isRestrictedAdultRelativePath,
  isRestrictedJsonRecord,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

/**
 * Pure markdown-frontmatter parser for per-project long-form setting prose
 * (Story 2.3, design §3.1).
 *
 * Setting prose docs are markdown + YAML frontmatter (Obsidian-style,
 * user-editable), living at `<project>/settings/*.md`:
 *
 *   ---
 *   id: magic-system                # stable settingId (defaults to filename slug)
 *   type: magic_system              # open string (magic_system/faction/...)
 *   tags: [魔法, 代价]              # orthogonal facets
 *   linked_entities: [char-protag]  # related asset_card ids (retrieval boosting)
 *   source: 用户笔记                 # provenance
 *   summary: 以代价驱动的硬魔法体系   # one-line curated summary (Story 8.7 R2)
 *   ---
 *   # 魔法体系
 *   （长 form prose 正文）
 *
 * Kept pure (no fs / no db) so it is unit-testable under plain vitest and
 * importable by both `settingMdPaths.ts` (scan) and `settingMdIndexer.ts`
 * (reindex) without a cycle. `js-yaml` is already a shell dependency (mirror
 * craftMd.ts); it handles flow sequences, quotes, and CJK values a flat parser
 * cannot.
 *
 * Mirror of `craftMd.ts` (CR-craft-kb-004 BOM/whitespace tolerance, malformed
 * -> degrade not drop, CR-craft-kb-007 empty-id guard). Differences from craft:
 * `type` (open string) instead of `craft_type`; adds `linked_entities` (string[]
 * of related asset_card ids for retrieval relevance boosting - parsed + hashed
 * here, the boosting consumer is downstream retrieval).
 */

export type SettingFrontmatter = {
  id?: string;
  type?: string;
  tags?: string[];
  linked_entities?: string[];
  source?: string;
  /** One-line curated summary (Story 8.7 R2). Optional - passthrough parse only;
   *  the indexer consuming it (summary_text column + hashPayload) is Story 8.7 S4. */
  summary?: string;
  /** Dual-track content rating scope (`'general'` | `'adult_only'`). */
  rating_scope?: RatingScope;
  adult_only?: boolean;
  content_rating?: string;
  visibility?: string;
  author_only?: boolean;
  locked?: boolean;
  ai_editable?: boolean;
};

const ADULT_SCOPE_VALUES = new Set([
  'adult_only',
  'adult',
  'r18',
  'nsfw',
  '18+',
  'dual_adult',
  'dual_track_adult',
  'adult_native_r18',
  'internal_unlocked',
]);

const FRONTMATTER_EXTRACT_RE =
  /^\uFEFF?(?:[ \t]*\r?\n)*[ \t]*---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/;
const FRONTMATTER_OPENING_RE = /^\uFEFF?\s*---[ \t]*\r?\n/;
const UNCLOSED_FM_HEAD_LIMIT = 4096;
const MALFORMED_FM_ADULT_FALLBACK_RE =
  /(?:^|\n)[ \t]*(?:rating_scope|ratingScope|track|rating_track|ratingTrack|content_rating|contentRating|distribution_mode|distributionMode)\s*:\s*['"]?(?:adult_only|adult|r18|nsfw|18\+|dual_adult|dual_track_adult|adult_native_r18|internal_unlocked)['"]?(?:[ \t]*(?:#.*)?$|\s)|(?:^|\n)[ \t]*(?:adult_only|adultOnly|explicit_adult|explicitAdult|r18)\s*:\s*true\b|(?:^|\n)[ \t]*(?:canon_memory_policy|canonMemoryPolicy)\s*:\s*['"]?(?:isolated_if_branch|facts_only_sanitized)['"]?|(?:^|\n)[ \t]*tags\s*:[^\n]*(?:\br18\b|\bnsfw\b|\badult_only\b|\bdual_track_adult\b|\bdual_adult\b|\badult_native_r18\b|18\+|成人向|限制级)|(?:^|\n)[ \t]*-[ \t]*['"]?(?:r18|nsfw|adult_only|dual_track_adult|dual_adult|adult_native_r18|18\+)['"]?(?:[ \t]*(?:#.*)?$)/i;
const MALFORMED_FM_AUTHOR_FALLBACK_RE =
  /(?:^|\n)[ \t]*(?:visibility\s*:\s*['"]?author_only['"]?|(?:author_only|authorOnly)\s*:\s*true\b)/i;
const MALFORMED_FM_LOCKED_FALLBACK_RE =
  /(?:^|\n)[ \t]*(?:locked[ \t]*:[ \t]*['"]?true['"]?|(?:ai_editable|aiEditable)[ \t]*:[ \t]*['"]?false['"]?)/i;
const LOCK_MARKER_HINT_RE = /<!--\s*\/?\s*(?:closure_)?lock(?:ed)?(?:\s*[:：]|-->|\s)/i;

function extractUnclosedFrontmatterHead(content: string): string | null {
  const opening = content.match(FRONTMATTER_OPENING_RE);
  if (!opening) return null;
  return content.slice(opening[0].length, opening[0].length + UNCLOSED_FM_HEAD_LIMIT);
}

const RESTRICTED_ADULT_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const RESTRICTED_AUTHOR_OPTS = { stripAuthorOnly: true, stripAdultOnly: false } as const;
const INDEX_GENERAL_STRIP_OPTS = { stripAuthorOnly: true, stripAdultOnly: true } as const;
const INDEX_ADULT_STRIP_OPTS = { stripAuthorOnly: true, stripAdultOnly: false } as const;

/**
 * Single-source explicit rating-scope classifier for parsed YAML frontmatter records.
 * Reuses `isRestrictedJsonRecord` and extends coverage to all adult track aliases and comma-separated tags.
 */
export function parseFrontmatterExplicitRatingScope(
  raw: Record<string, unknown>,
): RatingScope | null {
  if (isRestrictedJsonRecord(raw, RESTRICTED_ADULT_OPTS)) return 'adult_only';
  const rawScope =
    typeof raw.rating_scope === 'string'
      ? raw.rating_scope
      : typeof raw.ratingScope === 'string'
        ? raw.ratingScope
        : '';
  const normScope = rawScope.trim().toLowerCase();
  if (normScope && ADULT_SCOPE_VALUES.has(normScope)) return 'adult_only';
  if (typeof raw.tags === 'string' && raw.tags.trim()) {
    const strs = raw.tags
      .split(/[，,]/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (hasExplicitR18Tag(strs) || strs.some((t) => ADULT_SCOPE_VALUES.has(t.toLowerCase()))) {
      return 'adult_only';
    }
  }
  if (normScope === 'general') return 'general';
  return null;
}

/** Fail-closed whole-document frontmatter adult detector (valid, malformed, and unclosed YAML). */
export function hasDocumentAdultFrontmatter(content: string): boolean {
  if (!content) return false;
  if (hasRestrictedFrontmatterDocument(content, RESTRICTED_ADULT_OPTS)) return true;
  const match = content.match(FRONTMATTER_EXTRACT_RE);
  if (!match) {
    const unclosedHead = extractUnclosedFrontmatterHead(content);
    return unclosedHead !== null && MALFORMED_FM_ADULT_FALLBACK_RE.test(unclosedHead);
  }
  const rawYaml = match[1] ?? '';
  if (!rawYaml.trim()) return false;
  try {
    const parsed = yaml.parse(rawYaml) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return (
        parseFrontmatterExplicitRatingScope(parsed as Record<string, unknown>) === 'adult_only'
      );
    }
  } catch {
    // Malformed YAML: fall through to Fail-Closed regex check.
  }
  return MALFORMED_FM_ADULT_FALLBACK_RE.test(rawYaml);
}

/** Fail-closed whole-document frontmatter `author_only` detector (valid, malformed, and unclosed YAML). */
export function hasDocumentAuthorOnlyFrontmatter(content: string): boolean {
  if (!content) return false;
  if (hasRestrictedFrontmatterDocument(content, RESTRICTED_AUTHOR_OPTS)) return true;
  const match = content.match(FRONTMATTER_EXTRACT_RE);
  if (!match) {
    const unclosedHead = extractUnclosedFrontmatterHead(content);
    return unclosedHead !== null && MALFORMED_FM_AUTHOR_FALLBACK_RE.test(unclosedHead);
  }
  const rawYaml = match[1] ?? '';
  if (!rawYaml.trim()) return false;
  try {
    const parsed = yaml.parse(rawYaml) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return isRestrictedJsonRecord(parsed as Record<string, unknown>, RESTRICTED_AUTHOR_OPTS);
    }
  } catch {
    // Malformed YAML: fall through to Fail-Closed regex check.
  }
  return MALFORMED_FM_AUTHOR_FALLBACK_RE.test(rawYaml);
}

export function isSettingAuthorOnly(fm: SettingFrontmatter): boolean {
  return fm.author_only === true || fm.visibility?.trim().toLowerCase() === 'author_only';
}

export function isSettingWholeDocLocked(fm: SettingFrontmatter): boolean {
  return fm.locked === true || fm.ai_editable === false;
}

/**
 * Strips inline restricted blocks before indexing into FTS / vectors / StoryGraph:
 * - `general` documents strip both `adult_only` and `author_only` inline blocks;
 * - `adult_only` documents strip `author_only` blocks while preserving legitimate adult prose;
 * - Pure LOCKED comment markers are stripped afterward while preserving locked prose;
 * - Clean documents without restricted/lock markers keep original whitespace & offsets untouched.
 */
export function sanitizeIndexableTextForScope(rawText: string, ratingScope: RatingScope): string {
  if (!rawText) return rawText;
  const opts = ratingScope === 'adult_only' ? INDEX_ADULT_STRIP_OPTS : INDEX_GENERAL_STRIP_OPTS;
  const stripped = stripRestrictedTextBlocks(rawText, opts);
  const base = stripped === rawText.replace(/\n{3,}/g, '\n\n').trim() ? rawText : stripped;
  if (!LOCK_MARKER_HINT_RE.test(base)) return base;
  const withoutLockMarkers = stripSettingMdLockMarkersForIndex(base);
  const normalizedBase = base.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const comparableBase = normalizedBase.endsWith('\n')
    ? normalizedBase.slice(0, -1)
    : normalizedBase;
  return withoutLockMarkers === comparableBase ? base : withoutLockMarkers;
}

export type ParsedSettingMd = {
  frontmatter: SettingFrontmatter;
  body: string;
  /** Normalization may preserve body indexing while losing author link input. */
  linkMetadataIssue?: string;
};

// U+FEFF (UTF-8 BOM) as a char code (mirror craftMd.ts - avoids eslint's
// no-irregular-whitespace flagging a literal BOM in source).
const BOM_CHAR_CODE = 0xfeff;

/**
 * Parse the leading `---\n...\n---` frontmatter block. A doc with no frontmatter
 * (or malformed YAML) returns `{ frontmatter: {}, body: <full content> }` - the
 * doc is still indexable as `type=uncategorized` with the filename as settingId
 * (never reject a user's setting doc over a frontmatter typo - degrade, don't
 * drop). Mirror craftMd.parseCraftMd.
 */
export function parseSettingMd(content: string): ParsedSettingMd {
  // Strip a UTF-8 BOM (U+FEFF) + tolerate leading whitespace / blank lines before
  // the `---` fence (mirror craftMd CR-craft-kb-004: Windows editors save with a
  // BOM / leading blank line; an anchored `^---` would miss it -> mis-indexed).
  const bomStripped = content.charCodeAt(0) === BOM_CHAR_CODE ? content.slice(1) : content;
  const opening = bomStripped.match(/^\s*---[ \t]*\r?\n/);
  if (!opening) return { frontmatter: {}, body: bomStripped };
  const remainder = bomStripped.slice(opening[0].length);
  const closing = /^---[ \t]*(?:\r?\n|(?![\s\S]))/m.exec(remainder);
  if (!closing) {
    const headSample = remainder.slice(0, 4096);
    const fallbackFm: SettingFrontmatter = {};
    if (MALFORMED_FM_ADULT_FALLBACK_RE.test(headSample)) {
      fallbackFm.rating_scope = 'adult_only';
      fallbackFm.adult_only = true;
    }
    if (MALFORMED_FM_AUTHOR_FALLBACK_RE.test(headSample)) {
      fallbackFm.visibility = 'author_only';
      fallbackFm.author_only = true;
    }
    if (MALFORMED_FM_LOCKED_FALLBACK_RE.test(headSample)) {
      fallbackFm.locked = true;
    }
    return {
      frontmatter: fallbackFm,
      body: bomStripped,
      linkMetadataIssue: 'setting-link-frontmatter-invalid',
    };
  }
  const fmRaw = remainder.slice(0, closing.index);
  const body = remainder.slice(closing.index + closing[0].length);
  let frontmatter: SettingFrontmatter = {};
  let linkMetadataIssue: string | undefined;
  let parsedAsObject = false;
  try {
    const emptyHeader = fmRaw.split(/\r?\n/).every((line) => /^[ \t]*(?:#.*)?$/.test(line));
    const parsed = emptyHeader ? {} : yaml.parse(fmRaw);
    // js-yaml can construct timestamps and binary values; only a record is metadata.
    if (parsed && Object.prototype.toString.call(parsed) === '[object Object]') {
      const raw = parsed as Record<string, unknown>;
      frontmatter = normalizeFrontmatter(raw);
      parsedAsObject = true;
      if (Object.hasOwn(raw, 'linked_entities')) {
        const linked = raw.linked_entities;
        if (
          !(
            (Array.isArray(linked) &&
              linked.every((value) => typeof value === 'string' && value.trim() !== '')) ||
            (typeof linked === 'string' &&
              linked.trim() !== '' &&
              linked.split(/[，,]/).every((value) => value.trim() !== ''))
          )
        )
          linkMetadataIssue = 'setting-link-metadata-unsupported';
      }
    } else if (parsed !== undefined) linkMetadataIssue = 'setting-link-frontmatter-unsupported';
  } catch {
    // malformed YAML frontmatter -> Fail-Closed for restricted adult/author_only signals (body still indexed)
    linkMetadataIssue = 'setting-link-frontmatter-invalid';
  }
  if (!parsedAsObject && fmRaw.trim().length > 0) {
    if (
      hasRestrictedFrontmatterDocument(bomStripped, RESTRICTED_ADULT_OPTS) ||
      MALFORMED_FM_ADULT_FALLBACK_RE.test(fmRaw)
    ) {
      frontmatter.rating_scope = 'adult_only';
      frontmatter.adult_only = true;
    }
    if (
      hasRestrictedFrontmatterDocument(bomStripped, RESTRICTED_AUTHOR_OPTS) ||
      MALFORMED_FM_AUTHOR_FALLBACK_RE.test(fmRaw)
    ) {
      frontmatter.visibility = 'author_only';
      frontmatter.author_only = true;
    }
    if (MALFORMED_FM_LOCKED_FALLBACK_RE.test(fmRaw)) {
      frontmatter.locked = true;
    }
  }
  return { frontmatter, body: body ?? '', ...(linkMetadataIssue ? { linkMetadataIssue } : {}) };
}

function normalizeFrontmatter(raw: Record<string, unknown>): SettingFrontmatter {
  const fm: SettingFrontmatter = {};
  const id = raw.id;
  if (typeof id === 'string' && id.trim()) fm.id = id.trim();
  const type = raw.type;
  if (typeof type === 'string' && type.trim()) fm.type = type.trim();
  const source = raw.source;
  if (typeof source === 'string' && source.trim()) fm.source = source.trim();
  const summary = raw.summary;
  if (typeof summary === 'string' && summary.trim()) fm.summary = summary.trim();
  const tags = raw.tags;
  if (Array.isArray(tags)) {
    const strs = tags
      .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
      .map((t) => t.trim());
    if (strs.length > 0) fm.tags = strs;
  } else if (typeof tags === 'string' && tags.trim()) {
    // tolerate a comma/sep string: `tags: a, b`
    fm.tags = tags
      .split(/[，,]/)
      .map((t) => t.trim())
      .filter(Boolean);
  }
  const linked = raw.linked_entities;
  if (Array.isArray(linked)) {
    const strs = linked
      .filter((t): t is string => typeof t === 'string' && t.trim() !== '')
      .map((t) => t.trim());
    if (strs.length > 0) fm.linked_entities = strs;
  } else if (typeof linked === 'string' && linked.trim()) {
    // tolerate a comma/sep string: `linked_entities: char-a, char-b`
    fm.linked_entities = linked
      .split(/[，,]/)
      .map((t) => t.trim())
      .filter(Boolean);
  }
  const explicitScope = parseFrontmatterExplicitRatingScope(raw);
  if (explicitScope) {
    fm.rating_scope = explicitScope;
  }
  if (raw.adult_only === true || raw.adultOnly === true) {
    fm.adult_only = true;
    fm.rating_scope = 'adult_only';
  }
  if (isRestrictedJsonRecord(raw, RESTRICTED_AUTHOR_OPTS)) {
    fm.visibility = 'author_only';
    fm.author_only = true;
  } else if (typeof raw.visibility === 'string' && raw.visibility.trim()) {
    fm.visibility = raw.visibility.trim();
  }
  const contentRating =
    typeof raw.content_rating === 'string'
      ? raw.content_rating
      : typeof raw.contentRating === 'string'
        ? raw.contentRating
        : undefined;
  if (contentRating && contentRating.trim()) {
    fm.content_rating = contentRating.trim();
  }
  const lockedVal = parseFrontmatterBool(raw.locked);
  if (lockedVal !== undefined) fm.locked = lockedVal;
  const aiEditableVal = parseFrontmatterBool(raw.ai_editable ?? raw.aiEditable);
  if (aiEditableVal !== undefined) fm.ai_editable = aiEditableVal;
  return fm;
}

function parseFrontmatterBool(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase();
    if (norm === 'true') return true;
    if (norm === 'false') return false;
  }
  return undefined;
}

/** Resolve a setting markdown document's dual-track `RatingScope` conservatively from frontmatter, path, and body. */
export function resolveSettingMdRatingScope(
  fm: SettingFrontmatter,
  body: string,
  filePath?: string,
): RatingScope {
  if (filePath && isRestrictedAdultRelativePath(filePath)) return 'adult_only';
  const explicitScope = fm.adult_only === true ? 'adult_only' : fm.rating_scope;
  return detectConservativeRatingScope({
    explicitScope,
    tags: fm.tags,
    contentRating: fm.content_rating,
    filePath,
    text: body,
  });
}

/**
 * Extract the doc's display name: the first level-1 heading (`# Foo`) in the
 * body. Returns null when no H1 is present (caller falls back to settingId).
 * Mirror craftMd.extractCraftName. Exported for unit testing.
 */
export function extractSettingName(body: string): string | null {
  const m = body.match(/^#\s+(.+?)\s*$/m);
  return m ? m[1].trim() : null;
}

/**
 * Derive the stable settingId: frontmatter `id` wins, else the filename without
 * the `.md` extension. The settingId is namespaced into `entry_id` as
 * `${projectId}:${settingId}` by the indexer (avoids the cross-project PK
 * collision risk Story 2.7's raw card.id has - design §6). Exported for unit
 * testing + reuse by the path scanner.
 *
 * Mirror craftMd.deriveCraftId (CR-craft-kb-007): returns the EMPTY string when
 * the derived id is empty / whitespace-only (a `.md` filename, or a
 * whitespace-only frontmatter `id`). Callers (scan path / indexer) MUST guard:
 * skip + warn when the return is empty (don't index a setting with no stable id).
 */
export function deriveSettingId(fileName: string, fm: SettingFrontmatter): string {
  if (fm.id && fm.id.trim()) return fm.id.trim();
  // trim the filename-derived slug; a `.md` file derives to ''.
  return fileName.replace(/\.md$/i, '').trim();
}
