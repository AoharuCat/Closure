/** Pure TS decon origin guard (zero fs/DB/LLM); strictly non-blocking soft advisories. */
export interface DeconProperNounLeakHit {
  readonly term: string;
  readonly count: number;
  readonly sampleOffsets: readonly number[];
  readonly paragraphIds: readonly string[];
}
export interface DeconFiveGramOverlapHit {
  readonly sourceLabel: string;
  readonly jaccard: number;
  readonly containment: number;
  readonly sharedShingleCount: number;
  readonly sampleOverlaps: readonly string[];
  readonly flagged: boolean;
}
export interface DeconPlagiarismGuardReport {
  readonly hasWarnings: boolean;
  readonly nonBlocking: true;
  readonly properNounLeaks: readonly DeconProperNounLeakHit[];
  readonly fiveGramOverlaps: readonly DeconFiveGramOverlapHit[];
  readonly advisoryMessages: readonly string[];
}
export interface DeconFiveGramOptions {
  n?: number;
  jaccardWarnThreshold?: number;
  containmentWarnThreshold?: number;
  minSharedShingles?: number;
}
export interface DeconPlagiarismGuardInput {
  draftText: string;
  sourceProperNouns?: readonly string[];
  sourceExcerpts?: ReadonlyArray<{ label: string; text: string }>;
  projectAllowedTerms?: readonly string[];
  fiveGramOptions?: DeconFiveGramOptions;
}
const DEFAULT_N = 5;
const DEFAULT_MAX_SHINGLES = 50_000;
const ASCII_WORD_RE = /^[A-Za-z0-9]+(?:[ _-][A-Za-z0-9]+)*$/;
const HEADING_RE = /^##(?!#)\s*(.+?)\s*$/;
const EXCERPT_HEADING_RE = /节选|原文附录|附录|excerpt/i;
const isWordChar = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_]/.test(ch);
const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;

/** Lowercase and strip whitespace/punctuation, keeping only Unicode letters and digits. */
export function normalizeForFiveGramScan(text: string): string {
  return text ? text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') : '';
}

/** Build a bounded set of character n-gram shingles from normalized text. */
export function buildCharShingles(
  normalizedText: string,
  n = DEFAULT_N,
  maxShingles = DEFAULT_MAX_SHINGLES,
): Set<string> {
  const size = Number.isFinite(n) && n >= 1 ? Math.floor(n) : DEFAULT_N;
  const cap =
    Number.isFinite(maxShingles) && maxShingles > 0
      ? Math.floor(maxShingles)
      : DEFAULT_MAX_SHINGLES;
  const out = new Set<string>();
  if (!normalizedText || normalizedText.length < size) return out;
  for (let i = 0; i <= normalizedText.length - size && out.size < cap; i += 1)
    out.add(normalizedText.slice(i, i + size));
  return out;
}

/** Scan draft text for leaked source proper nouns (excluding `projectAllowedTerms`). */
export function scanDeconProperNounLeaks(
  draftText: string,
  sourceProperNouns: readonly string[],
  projectAllowedTerms: readonly string[] = [],
): DeconProperNounLeakHit[] {
  if (!draftText || sourceProperNouns.length === 0) return [];
  const allowed = new Set(projectAllowedTerms.map((t) => t.trim().toLowerCase()).filter(Boolean));
  const seen = new Set<string>();
  const candidates: Array<{ term: string; lower: string; asciiBoundary: boolean }> = [];
  for (const raw of sourceProperNouns) {
    const term = raw.trim();
    const lower = term.toLowerCase();
    if (term.length < 2 || seen.has(lower) || allowed.has(lower)) continue;
    seen.add(lower);
    candidates.push({ term, lower, asciiBoundary: ASCII_WORD_RE.test(term) });
  }
  if (candidates.length === 0) return [];

  const paragraphs: Array<{ id: string; lower: string; offset: number }> = [];
  let cursor = 0;
  let seq = 0;
  for (const line of draftText.split(/\r?\n/)) {
    if (line.trim().length > 0) {
      seq += 1;
      paragraphs.push({ id: `P${seq}`, lower: line.toLowerCase(), offset: cursor });
    }
    cursor += line.length + (draftText[cursor + line.length] === '\r' ? 2 : 1);
  }

  const hits: DeconProperNounLeakHit[] = [];
  for (const c of candidates) {
    let count = 0;
    const sampleOffsets: number[] = [];
    const paragraphIds: string[] = [];
    for (const p of paragraphs) {
      let from = 0;
      let matched = false;
      while (from <= p.lower.length - c.lower.length) {
        const idx = p.lower.indexOf(c.lower, from);
        if (idx < 0) break;
        const end = idx + c.lower.length;
        const ok = !c.asciiBoundary || (!isWordChar(p.lower[idx - 1]) && !isWordChar(p.lower[end]));
        if (ok) {
          count += 1;
          matched = true;
          if (sampleOffsets.length < 5) sampleOffsets.push(p.offset + idx);
        }
        from = end;
      }
      if (matched && paragraphIds.length < 8) paragraphIds.push(p.id);
    }
    if (count > 0) hits.push({ term: c.term, count, sampleOffsets, paragraphIds });
  }
  return hits;
}

/** Evaluate character n-gram (default 5-gram) Jaccard and Containment overlap against excerpts. */
export function evaluateFiveGramSimilarity(
  draftText: string,
  sourceExcerpts: ReadonlyArray<{ label: string; text: string }>,
  options: DeconFiveGramOptions = {},
): DeconFiveGramOverlapHit[] {
  const n =
    Number.isFinite(options.n) && (options.n ?? 0) >= 1 ? Math.floor(options.n!) : DEFAULT_N;
  const jaccardThreshold = options.jaccardWarnThreshold ?? 0.08;
  const containmentThreshold = options.containmentWarnThreshold ?? 0.18;
  const minShared = options.minSharedShingles ?? 6;
  const draftShingles = buildCharShingles(normalizeForFiveGramScan(draftText), n);
  if (draftShingles.size === 0 || sourceExcerpts.length === 0) return [];

  const results: DeconFiveGramOverlapHit[] = [];
  for (const excerpt of sourceExcerpts) {
    const refShingles = buildCharShingles(normalizeForFiveGramScan(excerpt.text), n);
    if (refShingles.size === 0) continue;
    let shared = 0;
    const sampleOverlaps: string[] = [];
    const smaller = draftShingles.size <= refShingles.size ? draftShingles : refShingles;
    const larger = smaller === draftShingles ? refShingles : draftShingles;
    for (const s of smaller) {
      if (larger.has(s)) {
        shared += 1;
        if (sampleOverlaps.length < 5) sampleOverlaps.push(s);
      }
    }
    const union = draftShingles.size + refShingles.size - shared;
    const minSize = Math.min(draftShingles.size, refShingles.size);
    const jaccard = union > 0 ? round4(shared / union) : 0;
    const containment = minSize > 0 ? round4(shared / minSize) : 0;
    results.push({
      sourceLabel: excerpt.label,
      jaccard,
      containment,
      sharedShingleCount: shared,
      sampleOverlaps,
      flagged:
        shared >= minShared && (jaccard >= jaccardThreshold || containment >= containmentThreshold),
    });
  }
  return results;
}

/** Fence-aware extractor for `节选` / `原文附录` blocks inside `settings/style.md`. */
export function extractDeconStyleExcerptsFromMarkdown(
  styleMarkdown: string,
): Array<{ label: string; text: string }> {
  if (!styleMarkdown || !styleMarkdown.trim()) return [];
  const excerpts: Array<{ label: string; text: string }> = [];
  let activeLabel: string | null = null;
  let inFence = false;
  let fenceLines: string[] = [];
  let sectionLines: string[] = [];
  let blockSeq = 0;

  const flush = () => {
    const plain = sectionLines.join('\n').trim();
    if (activeLabel && blockSeq === 0 && plain.length >= 20)
      excerpts.push({ label: activeLabel, text: plain });
  };
  for (const line of styleMarkdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      if (inFence && activeLabel && fenceLines.join('\n').trim()) {
        blockSeq += 1;
        excerpts.push({
          label: blockSeq === 1 ? activeLabel : `${activeLabel}#${blockSeq}`,
          text: fenceLines.join('\n').trim(),
        });
      }
      inFence = !inFence;
      fenceLines = [];
      continue;
    }
    if (inFence) {
      if (activeLabel) fenceLines.push(line);
      continue;
    }
    const heading = HEADING_RE.exec(line);
    if (heading) {
      flush();
      const t = (heading[1] ?? '').trim();
      activeLabel = EXCERPT_HEADING_RE.test(t)
        ? /附录/.test(t)
          ? 'style:appendix'
          : 'style:excerpt'
        : null;
      sectionLines = [];
      blockSeq = 0;
    } else if (activeLabel) sectionLines.push(line);
  }
  flush();
  return excerpts;
}

/** Run proper-noun leak scan and 5-gram similarity check as a strictly non-blocking report. */
export function runDeconPlagiarismGuard(
  input: DeconPlagiarismGuardInput,
): DeconPlagiarismGuardReport {
  const properNounLeaks = scanDeconProperNounLeaks(
    input.draftText,
    input.sourceProperNouns ?? [],
    input.projectAllowedTerms ?? [],
  );
  const fiveGramOverlaps = evaluateFiveGramSimilarity(
    input.draftText,
    input.sourceExcerpts ?? [],
    input.fiveGramOptions,
  );
  const advisoryMessages: string[] = [
    ...properNounLeaks.map(
      (l) =>
        `[拆书防串名软提醒] 正文出现疑似原书专名「${l.term}」（${l.count} 处，段落 ${l.paragraphIds.join('、')}），请确认是否替换为本项目设定名。`,
    ),
    ...fiveGramOverlaps
      .filter((h) => h.flagged)
      .map(
        (h) =>
          `[拆书防抄袭软提醒] 与参考节选「${h.sourceLabel}」5-gram 重合偏高（Jaccard=${h.jaccard}，Containment=${h.containment}，共享 ${h.sharedShingleCount} 项），建议拉开句式与措辞。`,
      ),
  ];
  return {
    hasWarnings: properNounLeaks.length > 0 || fiveGramOverlaps.some((h) => h.flagged),
    nonBlocking: true,
    properNounLeaks,
    fiveGramOverlaps,
    advisoryMessages,
  };
}
