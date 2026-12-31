import type {
  EscalateFindingsItem,
  SceneCraftFindingSummary,
} from '../../shared/store/chainTimeline';
import type { ReviewHighlightQuote } from '../editor/TiptapEditor';

export type InlineReviewAnnotationSeverity = 'warn' | 'block';
export type InlineReviewAnnotationSource = 'reader-audit' | 'scene-craft';
export type InlineReviewAnnotationStatus = 'pending' | 'accepted' | 'dismissed' | 'edited';

export interface InlineReviewAnnotation {
  id: string;
  source: InlineReviewAnnotationSource;
  severity: InlineReviewAnnotationSeverity;
  dimension: string;
  sceneId?: string;
  location?: string;
  quote: string;
  explanation: string;
  suggestion?: string;
  attribution?: string;
}

export interface InlineReviewDecision {
  status: Exclude<InlineReviewAnnotationStatus, 'pending'>;
  appliedText?: string;
}

function normalizeTextKey(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function stableShortHash(input: string): string {
  let hash = 5381;
  for (let i = 0; i < input.length; i += 1) {
    hash = ((hash << 5) + hash + input.charCodeAt(i)) >>> 0;
  }
  return hash.toString(36);
}

/**
 * Deterministic ID shared between FiveSignalAuditPanel click targets and
 * InlineManuscriptReviewTray cards / TiptapEditor read-only quote highlights.
 */
export function getSceneCraftAnnotationId(
  finding: Pick<
    SceneCraftFindingSummary,
    'sceneId' | 'dimension' | 'severity' | 'summary' | 'quote'
  >,
  index: number,
): string {
  const sig = [
    finding.sceneId ?? '',
    finding.dimension,
    finding.severity,
    normalizeTextKey(finding.quote ?? ''),
    normalizeTextKey(finding.summary),
  ].join('|');
  return `craft-${stableShortHash(sig)}-${index}`;
}

export function getEscalateAnnotationId(
  item: Pick<EscalateFindingsItem, 'subClass' | 'severity' | 'quote' | 'location' | 'explanation'>,
  index: number,
): string {
  const sig = [
    item.subClass ?? '',
    item.severity,
    normalizeTextKey(item.quote),
    normalizeTextKey(item.location),
    normalizeTextKey(item.explanation),
  ].join('|');
  return `audit-${stableShortHash(sig)}-${index}`;
}

export const REVIEW_DIMENSION_KEY_MAP: Readonly<Record<string, string>> = {
  polarity: 'writingPage.directorReview.dim.polarity',
  goal_obstacle: 'writingPage.directorReview.dim.goalObstacle',
  goal: 'writingPage.directorReview.dim.goalObstacle',
  staging: 'writingPage.directorReview.dim.staging',
  cadence: 'writingPage.directorReview.dim.cadence',
  info_gap: 'writingPage.directorReview.dim.infoGap',
  infoGap: 'writingPage.directorReview.dim.infoGap',
  novel_translation: 'writingPage.directorReview.dim.novelTranslation',
  prose_scale: 'writingPage.directorReview.dim.proseScale',
  character_bone: 'writingPage.directorReview.dim.characterBone',
  voice: 'writingPage.directorReview.dim.characterBone',
};

/** Resolve localized label for any 8-dimension or 5-signal key; uses `t(mappedKey)` directly for known dims. */
export function resolveReviewDimensionLabel(
  dimension: string,
  t: (key: string) => string,
  tOr?: (key: string, fallback: string) => string,
): string {
  const mappedKey = REVIEW_DIMENSION_KEY_MAP[dimension];
  if (mappedKey) return t(mappedKey);
  const fallbackKey = `writingPage.directorReview.dim.${dimension}`;
  return typeof tOr === 'function' ? tOr(fallbackKey, dimension) : t(fallbackKey);
}

interface QuoteMatchResult {
  indices: number[];
  matchedLength: number;
}

function scanQuoteOccurrences(haystack: string, needle: string, limit?: number): number[] {
  const hits: number[] = [];
  let cursor = 0;
  while (cursor <= haystack.length - needle.length) {
    const hit = haystack.indexOf(needle, cursor);
    if (hit < 0) break;
    hits.push(hit);
    cursor = hit + 1;
    if (limit !== undefined && hits.length >= limit) break;
  }
  return hits;
}

const LEADING_PARA_TAG_RE = /^\s*\[\s*P([1-9]\d*)\s*\]\s*/i;
const EXPLICIT_PARA_HINT_RE = /(?:\[\s*P([1-9]\d*)\s*\]|第\s*([1-9]\d*)\s*段)/i;
const BARE_PARA_HINT_RE =
  /(?<![A-Za-z0-9_/])P([1-9]\d*)(?![A-Za-z0-9_])(?!\s*(?:\/\s*P\d|[-–—]\s*P\d|问题|级|阻塞|红线|建议|警告|错误|缺陷|提示|优化|优先级))/gi;

function stripLeadingParaTag(rawQuote: string): { needle: string; quoteParaIndex?: number } {
  let needle = rawQuote.trim();
  let quoteParaIndex: number | undefined;
  const tagMatch = LEADING_PARA_TAG_RE.exec(needle);
  if (tagMatch) {
    const parsed = Number(tagMatch[1]);
    if (Number.isInteger(parsed) && parsed >= 1) quoteParaIndex = parsed;
    needle = needle.slice(tagMatch[0].length).trim();
  }
  return { needle, quoteParaIndex };
}

function unwrapOuterCornerBrackets(text: string): string | null {
  const pair: readonly [string, string] | null =
    text.startsWith('「') && text.endsWith('」')
      ? ['「', '」']
      : text.startsWith('『') && text.endsWith('』')
        ? ['『', '』']
        : null;
  if (!pair) return null;
  const [open, close] = pair;
  const inner = text.slice(1, -1);
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth < 0) return null;
    }
  }
  if (depth !== 0) return null;
  const trimmed = inner.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseParagraphHint(hint?: string): number | undefined {
  if (!hint) return undefined;
  const explicitMatch = EXPLICIT_PARA_HINT_RE.exec(hint);
  if (explicitMatch) {
    const parsed = Number(explicitMatch[1] ?? explicitMatch[2]);
    return Number.isInteger(parsed) && parsed >= 1 ? parsed : undefined;
  }
  for (const bareMatch of hint.matchAll(BARE_PARA_HINT_RE)) {
    const parsed = Number(bareMatch[1]);
    if (Number.isInteger(parsed) && parsed >= 1) return parsed;
  }
  return undefined;
}

/** Match `split_numbered_paragraphs_native` (1-indexed non-empty lines) while preserving original offsets. */
function getNonEmptyParagraphRange(
  content: string,
  oneBasedIndex: number,
): { start: number; end: number } | null {
  if (!Number.isInteger(oneBasedIndex) || oneBasedIndex < 1) return null;
  let paraIdx = 0;
  let lineStart = 0;
  while (lineStart <= content.length) {
    const lf = content.indexOf('\n', lineStart);
    const rawEnd = lf === -1 ? content.length : lf;
    const lineEnd = rawEnd > lineStart && content[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd;
    if (content.slice(lineStart, lineEnd).trim().length > 0) {
      paraIdx += 1;
      if (paraIdx === oneBasedIndex) return { start: lineStart, end: lineEnd };
    }
    if (lf === -1) break;
    lineStart = lf + 1;
  }
  return null;
}

function scanWithCrlfFallback(haystack: string, needle: string, limit?: number): QuoteMatchResult {
  const exactHits = scanQuoteOccurrences(haystack, needle, limit);
  if (exactHits.length > 0) {
    return { indices: exactHits, matchedLength: needle.length };
  }

  const lfNeedle = needle.replace(/\r?\n/g, '\n');
  const crlfNeedle = lfNeedle.replace(/\n/g, '\r\n');
  const candidates = haystack.includes('\r\n') ? [crlfNeedle, lfNeedle] : [lfNeedle, crlfNeedle];
  for (const candidate of candidates) {
    if (candidate === needle) continue;
    const fallbackHits = scanQuoteOccurrences(haystack, candidate, limit);
    if (fallbackHits.length > 0) {
      return { indices: fallbackHits, matchedLength: candidate.length };
    }
  }
  return { indices: [], matchedLength: 0 };
}

/**
 * Single-source quote matcher shared by UI preflight (`countQuoteMatches`) and
 * strict replacement (`applyInlineReviewReplacement`). Strips optional leading `[P#]`
 * tags and scans verbatim first (preserving dialogue corner brackets `「」`/`『』`),
 * falling back to stripping balanced outer `「」`/`『』` only when verbatim scan finds 0 hits.
 * Disambiguates multi-hit quotes using a 1-indexed `[P#]`/`第N段`/safe bare `P#` hint.
 */
export function findQuoteMatches(
  content: string,
  quote: string,
  limit?: number,
  locationHint?: string,
): QuoteMatchResult {
  const { needle, quoteParaIndex } = stripLeadingParaTag(quote);
  if (!needle || !content) return { indices: [], matchedLength: 0 };

  let activeNeedle = needle;
  let fullDoc = scanWithCrlfFallback(content, activeNeedle, limit);
  if (fullDoc.indices.length === 0) {
    const unwrapped = unwrapOuterCornerBrackets(needle);
    if (unwrapped) {
      activeNeedle = unwrapped;
      fullDoc = scanWithCrlfFallback(content, activeNeedle, limit);
    }
  }
  if (fullDoc.indices.length > 1) {
    const paraIndex = quoteParaIndex ?? parseParagraphHint(locationHint);
    const range = paraIndex !== undefined ? getNonEmptyParagraphRange(content, paraIndex) : null;
    if (range) {
      const slice = content.slice(range.start, range.end);
      const scoped = scanWithCrlfFallback(slice, activeNeedle, limit);
      return {
        indices: scoped.indices.map((i) => i + range.start),
        matchedLength: scoped.matchedLength,
      };
    }
  }
  return fullDoc;
}

/** Count quote occurrences using the same exact + CRLF/LF fallback + `[P#]` disambiguation semantics as replacement. */
export function countQuoteMatches(content: string, quote: string, locationHint?: string): number {
  return findQuoteMatches(content, quote, undefined, locationHint).indices.length;
}

/**
 * Normalize EscalateFindingsItem and SceneCraftFindingSummary into one unified
 * severity contract (`warn` = 灰区 / `block` = 红线) so the right-hand five-signal
 * panel and the inline manuscript review tray never disagree on severity.
 * `severity: 'info'` (positive highlights) are strictly excluded from the revision tray.
 */
export function normalizeInlineReviewAnnotations(params: {
  escalateItems?: readonly EscalateFindingsItem[];
  sceneCraftFindings?: readonly SceneCraftFindingSummary[];
}): InlineReviewAnnotation[] {
  const out: InlineReviewAnnotation[] = [];
  const indexByKey = new Map<string, number>();

  const pushOrMerge = (next: InlineReviewAnnotation) => {
    const dedupeKey = [
      next.severity,
      normalizeTextKey(next.quote),
      normalizeTextKey(next.explanation),
    ].join('||');
    const existingIdx = indexByKey.get(dedupeKey);
    if (existingIdx !== undefined) {
      const prev = out[existingIdx]!;
      out[existingIdx] = {
        ...prev,
        suggestion: prev.suggestion || next.suggestion,
        sceneId: prev.sceneId || next.sceneId,
        location: prev.location || next.location,
        attribution: prev.attribution || next.attribution,
      };
      return;
    }
    indexByKey.set(dedupeKey, out.length);
    out.push(next);
  };

  for (let i = 0; i < (params.sceneCraftFindings?.length ?? 0); i += 1) {
    const f = params.sceneCraftFindings![i]!;
    const rawSev = f.severity as string;
    if (rawSev === 'info' || (rawSev !== 'warn' && rawSev !== 'block')) continue;
    const explanation = f.summary.trim();
    if (!explanation) continue;
    pushOrMerge({
      id: getSceneCraftAnnotationId(f, i),
      source: 'scene-craft',
      severity: rawSev === 'block' ? 'block' : 'warn',
      dimension: f.dimension.trim() || 'general',
      ...(f.sceneId ? { sceneId: f.sceneId } : {}),
      ...(f.sceneId ? { location: f.sceneId } : {}),
      quote: f.quote?.trim() ?? '',
      explanation,
      ...(f.suggestion?.trim() ? { suggestion: f.suggestion.trim() } : {}),
    });
  }

  for (let i = 0; i < (params.escalateItems?.length ?? 0); i += 1) {
    const item = params.escalateItems![i]!;
    const explanation = item.explanation.trim();
    const quote = item.quote.trim();
    if (!explanation || !quote) continue;
    pushOrMerge({
      id: getEscalateAnnotationId(item, i),
      source: 'reader-audit',
      severity: item.severity === 'block' ? 'block' : 'warn',
      dimension: item.subClass?.trim() || 'continuity',
      ...(item.location.trim() ? { location: item.location.trim() } : {}),
      quote,
      explanation,
      ...(item.attribution ? { attribution: item.attribution } : {}),
    });
  }

  return out.sort((a, b) => {
    if (a.severity === b.severity) return 0;
    return a.severity === 'block' ? -1 : 1;
  });
}

/** Build read-only ProseMirror quote highlights, skipping empty quotes and resolved annotations. */
export function toReviewHighlightQuotes(
  annotations: readonly InlineReviewAnnotation[],
  activeAnnotationId?: string | null,
  decisions?: Readonly<Record<string, InlineReviewDecision>>,
): ReviewHighlightQuote[] {
  const highlights: ReviewHighlightQuote[] = [];
  for (const item of annotations) {
    if (decisions?.[item.id]) continue;
    const quote = item.quote.trim();
    if (!quote) continue;
    highlights.push({
      id: item.id,
      quote,
      severity: item.severity,
      ...(activeAnnotationId && item.id === activeAnnotationId ? { active: true } : {}),
    });
  }
  return highlights;
}
