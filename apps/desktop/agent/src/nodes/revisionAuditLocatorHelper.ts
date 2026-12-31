import {
  buildSelectionAnchor,
  REVIEW_ATTRIBUTION_VALUES,
  type EscalateFinding,
  type SelectionAnchor,
} from '@closure/shared-contracts';
import { splitNumberedParagraphs, type AiSlopParagraphSpan } from '../lint/aiSlopSixDimDetector';

export const MAX_AUDIT_FINDINGS = 8;
export const MAX_BATCH_REVISION_POINTS = 3;
export const REVISION_OPTIMIZER_MAX_TOOL_ROUNDS = 2;

type Span = { from: number; to: number };
type ParaRange = { start: number; end: number };

const QUOTE_PUNCT_ALIAS: Record<string, string> = Object.fromEntries(
  Array.from('，。：；？！（）【】《》、·—－–―“”‘’「」『』').map((ch, idx) => [
    ch,
    ',.:;?!()[]<>,.----""\'\'""""'[idx]!,
  ]),
);
const CHAPTER_WIDE_SUBCLASS_RE =
  /(trait_checklist_recitation|contrived_trait_trigger|ink_allocation_inverted|empty_lyricism|imagery[_-]staleness|character[_-]bone|cadence|prose[_-]scale|novel[_-]translation)/i;
const CHAPTER_WIDE_DIMS = new Set(
  'character_bone,character-bone,cadence,pacing,rhythm,structure,prose_scale,prose-scale,voice,tone,style'.split(
    ',',
  ),
);
const CHARACTER_CARD_CHECK_RE = /(character[_-]bone|\bvoice(?:[_-]|\b))/i;
const LOCAL_PROSE_SUBCLASS_RE =
  /^(prosecraft\.|scenecraft\.(cadence|staging|prose_scale|novel_translation|polarity|goal_obstacle))/i;
const EXPLICIT_P_RANGE_RE =
  /\[P([1-9]\d{0,3})\]\s*[-–—~到至]\s*\[P([1-9]\d{0,3})\]|\[P([1-9]\d{0,3})(?:\s*[-–—~到至]\s*P?([1-9]\d{0,3}))?\]|第\s*([1-9]\d{0,3})\s*(?:[-–—~到至、]\s*([1-9]\d{0,3})\s*)?段/gi;
const BARE_P_RANGE_RE =
  /(?<![A-Za-z0-9/])P([1-9]\d{0,3})(?:\s*[-–—~到至]\s*P?([1-9]\d{0,3}))?(?![A-Za-z0-9])/gi;
const P0_RANGE_PREFIX_RE = /(?<![A-Za-z0-9])P0\s*[-–—~到至/]\s*$/i;
const PRIORITY_SUFFIX_RE =
  /^(?:\s*(?:级|问题|阻塞|建议|缺陷|风险|类|项|优先|告警|警告|错误|blocker\b|issue\b|warn(?:ing)?\b|priority\b|level\b)|-level\b|\/P?[0-3](?![A-Za-z0-9]))/i;

export interface ProjectedAuditFindingItem {
  dimName: string;
  finding: EscalateFinding;
  suggestion?: string;
}

export type AuditLocatorPlan =
  | {
      mode: 'single_span';
      anchor: SelectionAnchor;
      passage: string;
      findings: EscalateFinding[];
      allFindings: EscalateFinding[];
      maxToolRounds: number;
    }
  | {
      mode: 'whole_draft_targeted';
      reason:
        | 'multi_non_adjacent_spans'
        | 'unlocated_block'
        | 'chapter_wide_defect'
        | 'no_located_findings'
        | 'batch_limit_exceeded';
      findings: EscalateFinding[];
      locatedCount: number;
      unlocatedBlockCount: number;
      maxToolRounds: number;
    };

function normalizeQuoteWithMap(text: string): { norm: string; map: number[] } {
  let [norm, lastWasDash] = ['', false];
  const map: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (/\s/.test(ch)) continue;
    const code = ch.charCodeAt(0);
    const mapped =
      code >= 0xff01 && code <= 0xff5e
        ? String.fromCharCode(code - 0xfee0)
        : (QUOTE_PUNCT_ALIAS[ch] ?? ch);
    if (mapped === '-' && lastWasDash) continue;
    lastWasDash = mapped === '-';
    norm += mapped;
    map.push(i);
  }
  return { norm, map };
}

const toRange = (rawA: unknown, rawB: unknown): ParaRange | undefined => {
  const [a, b] = [Number(rawA), rawB ? Number(rawB) : Number(rawA)];
  return a >= 1 && b >= 1 ? { start: Math.min(a, b), end: Math.max(a, b) } : undefined;
};

export function parseAllParagraphRangeMarkers(
  text: string,
  opts?: { allowBare?: boolean },
): ParaRange[] {
  if (!text) return [];
  const ranges: ParaRange[] = [];
  for (const m of text.matchAll(EXPLICIT_P_RANGE_RE)) {
    const r = toRange(m[1] ?? m[3] ?? m[5], m[2] ?? m[4] ?? m[6]);
    if (r) ranges.push(r);
  }
  if (opts?.allowBare === false) return ranges;
  for (const m of text.matchAll(BARE_P_RANGE_RE)) {
    const [idx, endIdx] = [m.index ?? 0, (m.index ?? 0) + m[0].length];
    if (
      (idx > 0 && text[idx - 1] === '[' && text[endIdx] === ']') ||
      P0_RANGE_PREFIX_RE.test(text.slice(0, idx)) ||
      PRIORITY_SUFFIX_RE.test(text.slice(endIdx))
    )
      continue;
    const r = toRange(m[1], m[2]);
    if (r) ranges.push(r);
  }
  return ranges;
}
export const parseParagraphRangeMarkers = (
  text: string,
  opts?: { allowBare?: boolean },
): ParaRange | undefined => parseAllParagraphRangeMarkers(text, opts)[0];
export const isChapterWideDefectFinding = (dimName: string, f: { subClass?: string }): boolean =>
  CHAPTER_WIDE_DIMS.has(dimName.trim().toLowerCase()) ||
  Boolean(f.subClass && CHAPTER_WIDE_SUBCLASS_RE.test(f.subClass));
export function isLocalProseOnlyFinding(dimName: string, f: { subClass?: string }): boolean {
  const [dim, sub] = [dimName.trim().toLowerCase(), f.subClass?.trim() ?? ''];
  if (CHARACTER_CARD_CHECK_RE.test(dim) || CHARACTER_CARD_CHECK_RE.test(sub)) return false;
  return CHAPTER_WIDE_DIMS.has(dim) || Boolean(sub && LOCAL_PROSE_SUBCLASS_RE.test(sub));
}
export const resolveOptimizerMaxToolRounds = (
  items: ReadonlyArray<Pick<ProjectedAuditFindingItem, 'dimName' | 'finding'>>,
): number =>
  items.length === 0 || items.every((i) => isLocalProseOnlyFinding(i.dimName, i.finding))
    ? 0
    : REVISION_OPTIMIZER_MAX_TOOL_ROUNDS;

export function projectAuditFindingsWithMeta(reviewArt: unknown): ProjectedAuditFindingItem[] {
  const dims = (reviewArt as { dimensions?: unknown } | null | undefined)?.dimensions;
  if (!Array.isArray(dims)) return [];
  const [blocks, warns]: [ProjectedAuditFindingItem[], ProjectedAuditFindingItem[]] = [[], []];
  const str = (v: unknown): string => (typeof v === 'string' ? v : '');
  for (const dim of dims) {
    if (!dim || typeof dim !== 'object') continue;
    const { name, findings } = dim as { name?: unknown; findings?: unknown };
    if (!Array.isArray(findings)) continue;
    for (const f of findings) {
      if (!f || typeof f !== 'object') continue;
      const r = f as Record<string, unknown>;
      const [quote, location, explanation] = [str(r.quote), str(r.location), str(r.explanation)];
      if ((r.severity !== 'block' && r.severity !== 'warn') || !quote || !location || !explanation)
        continue;
      const attribution = REVIEW_ATTRIBUTION_VALUES.find((v) => v === r.attribution);
      const suggestion = (str(r.suggestion) || str(r.recommendation)).trim() || undefined;
      (r.severity === 'block' ? blocks : warns).push({
        dimName: str(name),
        finding: {
          severity: r.severity,
          quote,
          location,
          explanation,
          ...(typeof r.subClass === 'string' ? { subClass: r.subClass } : {}),
          ...(attribution !== undefined ? { attribution } : {}),
        },
        ...(suggestion ? { suggestion } : {}),
      });
    }
  }
  return [...blocks, ...warns].slice(0, MAX_AUDIT_FINDINGS);
}

export const projectAuditFindings = (reviewArt: unknown): EscalateFinding[] =>
  projectAuditFindingsWithMeta(reviewArt).map((item) => item.finding);

function resolveParagraphRangeSpan(
  draftText: string,
  paragraphs: readonly AiSlopParagraphSpan[],
  range: ParaRange,
): Span | undefined {
  const matched = paragraphs.filter((p) => {
    const n = Number(/^P(\d+)$/i.exec(p.paragraphId)?.[1] ?? NaN);
    return n >= range.start && n <= range.end;
  });
  if (!matched.length) return undefined;
  const [from, to] = [
    Math.min(...matched.map((p) => p.start)),
    Math.max(...matched.map((p) => p.end)),
  ];
  return from >= 0 && to <= draftText.length && draftText.slice(from, to).trim()
    ? { from, to }
    : undefined;
}

/** Locate a single finding span via verbatim quote, normalized quote, or `[P#]`/`第N段` fallback. */
export function locateSingleFindingSpan(
  draftText: string,
  draftNormalized: { norm: string; map: number[] },
  paragraphs: readonly AiSlopParagraphSpan[],
  finding: { quote: string; location: string; explanation: string; suggestion?: string },
): Span | undefined {
  const { quote } = finding;
  if (quote.trim().length >= 2) {
    let [rawFrom, rawEnd] = [draftText.indexOf(quote), -1];
    if (rawFrom >= 0) rawEnd = rawFrom + quote.length;
    else {
      const qNorm = normalizeQuoteWithMap(quote).norm;
      const idx = qNorm.length >= 2 ? draftNormalized.norm.indexOf(qNorm) : -1;
      if (idx >= 0)
        [rawFrom, rawEnd] = [
          draftNormalized.map[idx]!,
          draftNormalized.map[idx + qNorm.length - 1]! + 1,
        ];
    }
    if (rawFrom >= 0) {
      const from = draftText.lastIndexOf('\n', rawFrom) + 1;
      const nlAfter = draftText.indexOf('\n', Math.max(rawFrom, rawEnd - 1));
      const to = nlAfter === -1 ? draftText.length : nlAfter;
      if (draftText.slice(from, to).trim()) return { from, to };
    }
  }
  const pick = (text: string, allowBare: boolean): Span | undefined => {
    for (const r of parseAllParagraphRangeMarkers(text, { allowBare })) {
      const span = resolveParagraphRangeSpan(draftText, paragraphs, r);
      if (span) return span;
    }
    return undefined;
  };
  for (const field of [
    finding.location,
    finding.quote,
    finding.explanation,
    finding.suggestion ?? '',
  ]) {
    const span = pick(field, false);
    if (span) return span;
  }
  return pick(finding.location, true);
}

/** Decide focused single-span revision vs whole-draft targeted revision for audit findings. */
export function planAuditRevisionScope(
  draftText: string,
  reviewArt: unknown,
): AuditLocatorPlan | undefined {
  if (!draftText.trim()) return undefined;
  const items = projectAuditFindingsWithMeta(reviewArt);
  if (!items.length) return undefined;
  const [draftNormalized, paragraphs] = [
    normalizeQuoteWithMap(draftText),
    splitNumberedParagraphs(draftText),
  ];
  const rawLocated: Array<{ span: Span; finding: EscalateFinding }> = [];
  let unlocatedBlockCount = 0;
  for (const item of items) {
    const span = locateSingleFindingSpan(draftText, draftNormalized, paragraphs, {
      ...item.finding,
      suggestion: item.suggestion,
    });
    if (!span) {
      if (item.finding.severity === 'block' && item.finding.quote.trim().length > 0)
        unlocatedBlockCount += 1;
      continue;
    }
    rawLocated.push({ span, finding: item.finding });
  }
  rawLocated.sort((a, b) => a.span.from - b.span.from || a.span.to - b.span.to);
  const merged: Array<{ span: Span; findings: EscalateFinding[] }> = [];
  for (const entry of rawLocated) {
    const prev = merged[merged.length - 1];
    if (prev && entry.span.from <= prev.span.to) {
      prev.span.to = Math.max(prev.span.to, entry.span.to);
      prev.findings.push(entry.finding);
    } else merged.push({ span: { ...entry.span }, findings: [entry.finding] });
  }
  const [allFindings, maxToolRounds] = [
    items.map((i) => i.finding),
    resolveOptimizerMaxToolRounds(items),
  ];
  const wholeDraft = (
    reason: Extract<AuditLocatorPlan, { mode: 'whole_draft_targeted' }>['reason'],
  ): AuditLocatorPlan => ({
    mode: 'whole_draft_targeted',
    reason,
    findings: allFindings,
    locatedCount: rawLocated.length,
    unlocatedBlockCount,
    maxToolRounds,
  });
  if (merged.length === 0) return wholeDraft('no_located_findings');
  if (unlocatedBlockCount > 0) return wholeDraft('unlocated_block');
  if (items.some((i) => isChapterWideDefectFinding(i.dimName, i.finding)))
    return wholeDraft('chapter_wide_defect');
  if (
    merged.some(
      (e, i) => i > 0 && draftText.slice(merged[i - 1]!.span.to, e.span.from).trim().length > 0,
    )
  )
    return wholeDraft('multi_non_adjacent_spans');
  const located = merged.flatMap((e) => e.findings);
  const ordered = [
    ...located.filter((f) => f.severity === 'block'),
    ...located.filter((f) => f.severity !== 'block'),
  ];
  if (ordered.length > MAX_BATCH_REVISION_POINTS) return wholeDraft('batch_limit_exceeded');
  const [from, to] = [merged[0]!.span.from, merged[merged.length - 1]!.span.to];
  const passage = draftText.slice(from, to);
  return passage.trim()
    ? {
        mode: 'single_span',
        anchor: buildSelectionAnchor(draftText, passage, from, to),
        passage,
        findings: ordered,
        allFindings,
        maxToolRounds,
      }
    : wholeDraft('no_located_findings');
}
