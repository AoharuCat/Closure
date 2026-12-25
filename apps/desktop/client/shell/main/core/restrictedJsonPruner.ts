/**
 * Pure Fail-Closed structured restricted-block, frontmatter & JSON sanitizer.
 * Split from `restrictedBlockSanitizer.ts` so every module stays <= 420 lines
 * with zero upward imports. Also absorbs `valueContainsAdultSignal`.
 */
import { closeSync, openSync, readSync } from 'node:fs';
import * as yaml from 'yaml';
import { detectConservativeRatingScope, hasExplicitR18Tag } from '@closure/shared-contracts';

export const AUTHOR_ONLY_BLOCK_MARKER =
  /<!--\s*\/?\s*AUTHOR_ONLY\s*-->|<\s*\/?\s*author_only\b[^>]*>|\[\s*\/?\s*author_only\s*\]|"visibility"\s*:\s*"author_only"|visibility\s*[:=]\s*author_only/i;

export const ADULT_ONLY_BLOCK_MARKER =
  /<!--\s*\/?\s*ADULT_ONLY\s*-->|<\s*\/?\s*adult_only\b[^>]*>|\[\s*\/?\s*adult_only\s*\]|"adult_only"\s*:\s*true|adult_only\s*[:=]\s*true|"adultOnly"\s*:\s*true|adultOnly\s*[:=]\s*true|"explicitAdult"\s*:\s*true|explicitAdult\s*[:=]\s*true|"rating_scope"\s*:\s*"adult_only"|"ratingScope"\s*:\s*"adult_only"|rating_scope\s*[:=]\s*adult_only|ratingScope\s*[:=]\s*adult_only|"distribution_mode"\s*:\s*"internal_unlocked"|"distributionMode"\s*:\s*"internal_unlocked"|distribution_mode\s*[:=]\s*internal_unlocked|distributionMode\s*[:=]\s*internal_unlocked|"canon_memory_policy"\s*:\s*"(?:isolated_if_branch|facts_only_sanitized)"|"canonMemoryPolicy"\s*:\s*"(?:isolated_if_branch|facts_only_sanitized)"|content_rating\s*[:=]\s*["']?(?:r18|18\+|nsfw|adult_only|adult)["']?|尺度轨[:：]\s*R18/i;

const ADULT_HTML_SPAN_REGEX = /<!--\s*ADULT_ONLY\s*-->[\s\S]*?(?:<!--\s*\/\s*ADULT_ONLY\s*-->|$)/gi;
const AUTHOR_HTML_SPAN_REGEX =
  /<!--\s*AUTHOR_ONLY\s*-->[\s\S]*?(?:<!--\s*\/\s*AUTHOR_ONLY\s*-->|$)/gi;
const ADULT_XML_SPAN_REGEX = /<\s*adult_only\b[^>]*>[\s\S]*?(?:<\s*\/\s*adult_only\s*>|$)/gi;
const AUTHOR_XML_SPAN_REGEX = /<\s*author_only\b[^>]*>[\s\S]*?(?:<\s*\/\s*author_only\s*>|$)/gi;
const ADULT_BRACKET_SPAN_REGEX = /\[\s*ADULT_ONLY\s*\][\s\S]*?\[\s*\/\s*ADULT_ONLY\s*\]/gi;
const AUTHOR_BRACKET_SPAN_REGEX = /\[\s*AUTHOR_ONLY\s*\][\s\S]*?\[\s*\/\s*AUTHOR_ONLY\s*\]/gi;
const ADULT_UNCLOSED_BRACKET_BLOCK_REGEX = /^[ \t]*\[\s*ADULT_ONLY\s*\][ \t]*(?:\r?\n[\s\S]*|$)/gim;
const AUTHOR_UNCLOSED_BRACKET_BLOCK_REGEX =
  /^[ \t]*\[\s*AUTHOR_ONLY\s*\][ \t]*(?:\r?\n[\s\S]*|$)/gim;

const FRONTMATTER_BLOCK_REGEX =
  /^\uFEFF?(?:[ \t]*\r?\n)*---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/;
const FRONTMATTER_ADULT_FALLBACK_REGEX =
  /(?:^|\n)[ \t]*(?:rating_scope|ratingScope)\s*:\s*['"]?adult_only['"]?|(?:^|\n)[ \t]*(?:distribution_mode|distributionMode)\s*:\s*['"]?internal_unlocked['"]?|(?:^|\n)[ \t]*(?:canon_memory_policy|canonMemoryPolicy)\s*:\s*['"]?(?:isolated_if_branch|facts_only_sanitized)['"]?|(?:^|\n)[ \t]*(?:adult_only|adultOnly|explicitAdult|explicit_adult|r18)\s*:\s*true\b|(?:^|\n)[ \t]*(?:content_rating|contentRating|track|rating_track|ratingTrack)\s*:\s*['"]?(?:r18|18\+|nsfw|adult_only|adult|dual_adult|dual_track_adult|adult_native_r18|internal_unlocked)['"]?/i;
const FRONTMATTER_AUTHOR_FALLBACK_REGEX =
  /(?:^|\n)[ \t]*(?:visibility\s*:\s*['"]?author_only['"]?|(?:author_only|authorOnly)\s*:\s*true\b)/i;

const ADULT_TRACK_VALUES = new Set([
  'adult_only',
  'dual_adult',
  'dual_track_adult',
  'adult_native_r18',
  'r18',
  'adult',
  'nsfw',
  '18+',
  'internal_unlocked',
]);

export interface RestrictedSanitizeOptions {
  stripAuthorOnly: boolean;
  stripAdultOnly: boolean;
}

export const DEFAULT_ADULT_FRONTMATTER_OPTS: RestrictedSanitizeOptions = {
  stripAuthorOnly: false,
  stripAdultOnly: true,
};

function isTruthyFlag(value: unknown): boolean {
  return value === true || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
}

export function normLowerStr(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().toLowerCase()
    : undefined;
}

/**
 * Conservative whole-document frontmatter restriction detector (supports optional UTF-8 BOM `\uFEFF`).
 */
export function hasRestrictedFrontmatterDocument(
  text: string,
  opts: RestrictedSanitizeOptions = DEFAULT_ADULT_FRONTMATTER_OPTS,
): boolean {
  if (!text || (!opts.stripAuthorOnly && !opts.stripAdultOnly)) return false;
  const match = text.match(FRONTMATTER_BLOCK_REGEX);
  if (!match) return false;
  const rawYaml = match[1] ?? '';
  if (!rawYaml.trim()) return false;

  try {
    const parsed = yaml.parse(rawYaml) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return isRestrictedJsonRecord(parsed as Record<string, unknown>, opts);
    }
  } catch {
    // Malformed YAML frontmatter: fall back to conservative line regex below.
  }

  if (opts.stripAuthorOnly && FRONTMATTER_AUTHOR_FALLBACK_REGEX.test(rawYaml)) return true;
  if (opts.stripAdultOnly && FRONTMATTER_ADULT_FALLBACK_REGEX.test(rawYaml)) return true;
  return false;
}

const FRONTMATTER_HEAD_BYTES = 8192;

/**
 * Lightweight bounded head-read check for whole-document restricted frontmatter.
 */
export function hasRestrictedFrontmatterFileSync(
  filePath: string,
  opts: RestrictedSanitizeOptions = DEFAULT_ADULT_FRONTMATTER_OPTS,
): boolean {
  if (!opts.stripAuthorOnly && !opts.stripAdultOnly) return false;
  let fd: number | undefined;
  try {
    // sync-fs-allow: moved-security-guard
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(FRONTMATTER_HEAD_BYTES);
    // sync-fs-allow: moved-security-guard
    const bytesRead = readSync(fd, buf, 0, FRONTMATTER_HEAD_BYTES, 0);
    if (bytesRead <= 0) return false;
    const head = buf.subarray(0, bytesRead).toString('utf8');
    if (!/^\uFEFF?(?:[ \t]*\r?\n)*---/.test(head)) return false;
    return hasRestrictedFrontmatterDocument(head, opts);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        // sync-fs-allow: moved-security-guard
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

export function isRestrictedJsonRecord(
  rec: Record<string, unknown>,
  opts: RestrictedSanitizeOptions,
): boolean {
  if (opts.stripAuthorOnly) {
    if (normLowerStr(rec.visibility) === 'author_only') return true;
    if (isTruthyFlag(rec.author_only) || isTruthyFlag(rec.authorOnly)) return true;
  }
  if (opts.stripAdultOnly) {
    if (
      isTruthyFlag(rec.adult_only) ||
      isTruthyFlag(rec.adultOnly) ||
      isTruthyFlag(rec.explicitAdult) ||
      isTruthyFlag(rec.explicit_adult) ||
      isTruthyFlag(rec.r18)
    ) {
      return true;
    }
    if (
      normLowerStr(rec.rating_scope) === 'adult_only' ||
      normLowerStr(rec.ratingScope) === 'adult_only'
    ) {
      return true;
    }
    if (
      normLowerStr(rec.distribution_mode) === 'internal_unlocked' ||
      normLowerStr(rec.distributionMode) === 'internal_unlocked'
    ) {
      return true;
    }
    const canonSnake = normLowerStr(rec.canon_memory_policy);
    const canonCamel = normLowerStr(rec.canonMemoryPolicy);
    if (
      canonSnake === 'isolated_if_branch' ||
      canonSnake === 'facts_only_sanitized' ||
      canonCamel === 'isolated_if_branch' ||
      canonCamel === 'facts_only_sanitized'
    ) {
      return true;
    }
    for (const rawTrack of [rec.track, rec.rating_track, rec.ratingTrack]) {
      const track = normLowerStr(rawTrack);
      if (track && ADULT_TRACK_VALUES.has(track)) return true;
    }
    for (const crRaw of [rec.content_rating, rec.contentRating]) {
      if (typeof crRaw === 'string') {
        const crLower = crRaw.trim().toLowerCase();
        if (ADULT_TRACK_VALUES.has(crLower) || hasExplicitR18Tag(undefined, crRaw)) return true;
      } else if (crRaw && typeof crRaw === 'object' && !Array.isArray(crRaw)) {
        const crObj = crRaw as Record<string, unknown>;
        const sex = normLowerStr(crObj.sex);
        const rating = normLowerStr(crObj.rating);
        if (
          isTruthyFlag(crObj.r18) ||
          sex === 's3' ||
          sex === 's4' ||
          (rating !== undefined &&
            (ADULT_TRACK_VALUES.has(rating) || hasExplicitR18Tag(undefined, rating)))
        ) {
          return true;
        }
      }
    }
    if (Array.isArray(rec.tags)) {
      const strTags = rec.tags.filter((t): t is string => typeof t === 'string');
      if (
        hasExplicitR18Tag(strTags) ||
        strTags.some((t) => ADULT_TRACK_VALUES.has(t.trim().toLowerCase()))
      ) {
        return true;
      }
    }
  }
  return false;
}

export function pruneRestrictedJsonValue<T>(value: T, opts: RestrictedSanitizeOptions): T {
  if (!opts.stripAuthorOnly && !opts.stripAdultOnly) return value;
  const pruned = pruneInner(value, opts);
  return (pruned === undefined ? (Array.isArray(value) ? [] : {}) : pruned) as T;
}

function pruneInner(value: unknown, opts: RestrictedSanitizeOptions): unknown {
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        if (isRestrictedJsonRecord(item as Record<string, unknown>, opts)) continue;
      }
      const next = pruneInner(item, opts);
      if (next !== undefined) out.push(next);
    }
    return out;
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (isRestrictedJsonRecord(rec, opts)) return undefined;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      const pruned = pruneInner(v, opts);
      if (pruned !== undefined) next[k] = pruned;
    }
    return next;
  }
  if (typeof value === 'string') {
    return stripRestrictedTextBlocks(value, opts);
  }
  return value;
}

export function stripRestrictedTextBlocks(text: string, opts: RestrictedSanitizeOptions): string {
  if (!text || (!opts.stripAuthorOnly && !opts.stripAdultOnly)) return text;

  if (hasRestrictedFrontmatterDocument(text, opts)) {
    return '';
  }

  const trimmed = text.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const pruned = pruneInner(parsed, opts);
      return pruned === undefined ? '{}' : JSON.stringify(pruned, null, 2);
    } catch {
      // Not valid JSON; continue with Markdown/text block scanner.
    }
  }

  let working = text;
  if (opts.stripAdultOnly) {
    working = working
      .replace(ADULT_HTML_SPAN_REGEX, '')
      .replace(ADULT_XML_SPAN_REGEX, '')
      .replace(ADULT_BRACKET_SPAN_REGEX, '')
      .replace(ADULT_UNCLOSED_BRACKET_BLOCK_REGEX, '');
  }
  if (opts.stripAuthorOnly) {
    working = working
      .replace(AUTHOR_HTML_SPAN_REGEX, '')
      .replace(AUTHOR_XML_SPAN_REGEX, '')
      .replace(AUTHOR_BRACKET_SPAN_REGEX, '')
      .replace(AUTHOR_UNCLOSED_BRACKET_BLOCK_REGEX, '');
  }

  const matchesMarker = (line: string): boolean =>
    (opts.stripAuthorOnly && AUTHOR_ONLY_BLOCK_MARKER.test(line)) ||
    (opts.stripAdultOnly && ADULT_ONLY_BLOCK_MARKER.test(line));

  const lines = working.split('\n');
  const kept: string[] = [];
  let skipHeadingLevel: number | null = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const headingMatch = line.match(/^(#{1,6})\s+/);

    if (skipHeadingLevel !== null) {
      if (headingMatch && headingMatch[1]!.length <= skipHeadingLevel) {
        skipHeadingLevel = null;
      } else {
        i += 1;
        continue;
      }
    }

    if (headingMatch && matchesMarker(line)) {
      skipHeadingLevel = headingMatch[1]!.length;
      i += 1;
      continue;
    }

    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const blockLines: string[] = [line];
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        blockLines.push(cur);
        i += 1;
        if (cur.trim().startsWith(fence)) break;
      }
      if (!blockLines.some(matchesMarker)) {
        kept.push(...blockLines);
      }
      continue;
    }

    if (line.trim().length === 0) {
      kept.push(line);
      i += 1;
      continue;
    }

    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      if (next.trim().length === 0 || /^(#{1,6})\s+/.test(next) || /^\s*(`{3,}|~{3,})/.test(next)) {
        break;
      }
      paraLines.push(next);
      i += 1;
    }
    if (!paraLines.some(matchesMarker)) {
      kept.push(...paraLines);
    }
  }

  return kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function recordContainsAdultSignal(
  value: unknown,
  adultCategories: ReadonlySet<string>,
  depth = 0,
): boolean {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    return ADULT_ONLY_BLOCK_MARKER.test(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => recordContainsAdultSignal(item, adultCategories, depth + 1));
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (isRestrictedJsonRecord(rec, DEFAULT_ADULT_FRONTMATTER_OPTS)) return true;
    const cat = normLowerStr(rec.customCategory) ?? normLowerStr(rec.custom_category);
    if (cat && adultCategories.has(cat)) return true;
    for (const v of Object.values(rec)) {
      if (recordContainsAdultSignal(v, adultCategories, depth + 1)) return true;
    }
  }
  return false;
}

const EMPTY_ADULT_CATEGORIES: ReadonlySet<string> = new Set();

/**
 * Checks whether raw text (Markdown, YAML, or JSON) carries restricted adult frontmatter,
 * inline adult block/tag markers, or structured adult JSON fields.
 */
export function hasAdultRestrictedTextContent(text: string): boolean {
  if (!text) return false;
  if (hasRestrictedFrontmatterDocument(text, DEFAULT_ADULT_FRONTMATTER_OPTS)) return true;
  if (ADULT_ONLY_BLOCK_MARKER.test(text)) return true;
  const trimmed = text.trim();
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (recordContainsAdultSignal(parsed, EMPTY_ADULT_CATEGORIES)) return true;
    } catch {
      // Not valid JSON; text marker check above already ran.
    }
  }
  return false;
}

/**
 * Deeply inspects a structured value (string, array, object) for any restricted or
 * conservatively classified adult signal. Absorbed from `creativeFieldDualTrackGuard.ts`.
 */
export function valueContainsAdultSignal(
  value: unknown,
  adultCustomCategoryIds?: ReadonlySet<string>,
  depth = 0,
): boolean {
  if (depth > 10 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    if (!value.trim()) return false;
    return (
      hasAdultRestrictedTextContent(value) ||
      detectConservativeRatingScope({ text: value }) === 'adult_only'
    );
  }
  if (Array.isArray(value)) {
    return value.some((item) => valueContainsAdultSignal(item, adultCustomCategoryIds, depth + 1));
  }
  if (typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (isRestrictedJsonRecord(rec, DEFAULT_ADULT_FRONTMATTER_OPTS)) return true;
    const cat = normLowerStr(rec.customCategory) ?? normLowerStr(rec.custom_category);
    if (cat && adultCustomCategoryIds?.has(cat)) return true;
    for (const v of Object.values(rec)) {
      if (valueContainsAdultSignal(v, adultCustomCategoryIds, depth + 1)) return true;
    }
  }
  return false;
}
