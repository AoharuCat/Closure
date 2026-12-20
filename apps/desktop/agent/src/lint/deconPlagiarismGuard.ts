/** Pure TS decon origin guard (zero fs/DB/LLM): proper-noun leak, >=18-char verbatim copy & 5-gram. */
import { COMMON_GENERIC_NOUN_STOPWORDS, type LintIssue } from '@closure/shared-contracts';

export interface DeconProperNounLeakHit {
  readonly term: string;
  readonly count: number;
  readonly sampleOffsets: readonly number[];
  readonly paragraphIds: readonly string[];
}
export interface DeconVerbatimCopyHit {
  readonly sourceLabel: string;
  readonly matchedNormalized: string;
  readonly matchedExcerpt: string;
  readonly charCount: number;
  readonly paragraphId: string;
  readonly draftOffset: number;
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
  readonly verbatimCopies: readonly DeconVerbatimCopyHit[];
  readonly fiveGramOverlaps: readonly DeconFiveGramOverlapHit[];
  readonly advisoryMessages: readonly string[];
}
export interface DeconFiveGramOptions {
  n?: number;
  jaccardWarnThreshold?: number;
  containmentWarnThreshold?: number;
  minSharedShingles?: number;
}
export interface DeconVerbatimOptions {
  minConsecutiveChars?: number;
  maxHitsPerSource?: number;
}
export interface DeconPlagiarismGuardInput {
  draftText: string;
  sourceProperNouns?: readonly string[];
  sourceExcerpts?: ReadonlyArray<{ label: string; text: string }>;
  projectAllowedTerms?: readonly string[];
  fiveGramOptions?: DeconFiveGramOptions;
  verbatimOptions?: DeconVerbatimOptions;
}

const ASCII_RE = /^[A-Za-z0-9]+(?:[ _-][A-Za-z0-9]+)*$/;
const HEADING_RE = /^##(?!#)\s*(.+?)\s*$/;
const EXCERPT_RE = /节选|原文附录|附录|excerpt/i;
const SUBST_RE = /[\p{L}\p{N}]/u;
const CARD_KEYS =
  'aliases,altNames,nicknames,otherNames,addressForms,formsOfAddress,salutations,callNames,addressMatrix,signatureItems,artifacts'.split(
    ',',
  );
const OBJ_KEYS = 'name,term,label,title,callName,addressForm'.split(',');
const isWord = (c: string | undefined) => c !== undefined && /[A-Za-z0-9_]/.test(c);
const round4 = (v: number) => Math.round(v * 10_000) / 10_000;
const isRec = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const toInt = (v: number | undefined, min: number, fb: number) =>
  Number.isFinite(v) && (v ?? 0) >= min ? Math.floor(v!) : fb;

function splitParas(text: string) {
  const out: Array<{ id: string; raw: string; lower: string; offset: number }> = [];
  let cursor = 0;
  let seq = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim())
      out.push({ id: `P${(seq += 1)}`, raw: line, lower: line.toLowerCase(), offset: cursor });
    cursor += line.length + (text[cursor + line.length] === '\r' ? 2 : 1);
  }
  return out;
}

export const normalizeForFiveGramScan = (text: string): string =>
  text ? text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') : '';

export function buildCharShingles(
  normalizedText: string,
  n = 5,
  maxShingles = 50_000,
): Set<string> {
  const size = toInt(n, 1, 5);
  const cap = toInt(maxShingles, 1, 50_000);
  const out = new Set<string>();
  if (!normalizedText || normalizedText.length < size) return out;
  for (let i = 0; i <= normalizedText.length - size && out.size < cap; i += 1)
    out.add(normalizedText.slice(i, i + size));
  return out;
}

export function collectProjectEntityTerms(assetCards: unknown, creativeBrief?: unknown): string[] {
  const terms = new Set<string>();
  const add = (v: unknown) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (s.length >= 2 && s.length <= 40) terms.add(s);
  };
  const addAny = (v: unknown) => {
    if (typeof v === 'string') for (const p of v.split(/[,，、;；/|]+/)) add(p);
    else if (Array.isArray(v)) {
      for (const it of v) {
        if (typeof it === 'string') add(it);
        else if (isRec(it)) for (const k of OBJ_KEYS) add(it[k]);
      }
    } else if (isRec(v)) {
      for (const [k, val] of Object.entries(v)) {
        add(k);
        if (typeof val === 'string' || Array.isArray(val)) addAny(val);
      }
    }
  };
  const list = Array.isArray(assetCards)
    ? assetCards
    : isRec(assetCards) && Array.isArray(assetCards.cards)
      ? assetCards.cards
      : [];
  for (const card of list) {
    if (!isRec(card)) continue;
    add(card.name);
    add(card.title);
    for (const k of CARD_KEYS) addAny(card[k]);
    if (isRec(card.basics)) {
      for (const k of 'fullName,courtesyName,title,faction,organization'.split(','))
        add(card.basics[k]);
      addAny(card.basics.aliases);
      addAny(card.basics.addressForms);
    }
    if (isRec(card.abilities))
      for (const k of 'core,techniques,skills,items'.split(',')) addAny(card.abilities[k]);
  }
  if (isRec(creativeBrief)) {
    for (const k of 'title,protagonistName,protagonist,worldName,settingName'.split(','))
      add(creativeBrief[k]);
    for (const k of 'keyTerms,coreEntities,factions,locations'.split(',')) addAny(creativeBrief[k]);
  }
  return [...terms];
}

export function scanDeconProperNounLeaks(
  draftText: string,
  sourceProperNouns: readonly string[],
  projectAllowedTerms: readonly string[] = [],
): DeconProperNounLeakHit[] {
  if (!draftText || !sourceProperNouns.length) return [];
  const allowed = new Set(
    [...COMMON_GENERIC_NOUN_STOPWORDS, ...projectAllowedTerms].map((t) => t.trim().toLowerCase()),
  );
  const seen = new Set<string>();
  const cands = sourceProperNouns.flatMap((raw) => {
    const term = raw.trim();
    const lower = term.toLowerCase();
    if (term.length < 2 || seen.has(lower) || allowed.has(lower)) return [];
    seen.add(lower);
    return [{ term, lower, ascii: ASCII_RE.test(term) }];
  });
  if (!cands.length) return [];
  const paras = splitParas(draftText);
  return cands.flatMap((c) => {
    let count = 0;
    const sampleOffsets: number[] = [];
    const paragraphIds: string[] = [];
    for (const p of paras) {
      let matched = false;
      for (let from = 0; from <= p.lower.length - c.lower.length; ) {
        const idx = p.lower.indexOf(c.lower, from);
        if (idx < 0) break;
        const end = idx + c.lower.length;
        if (!c.ascii || (!isWord(p.lower[idx - 1]) && !isWord(p.lower[end]))) {
          count += 1;
          matched = true;
          if (sampleOffsets.length < 5) sampleOffsets.push(p.offset + idx);
        }
        from = end;
      }
      if (matched && paragraphIds.length < 8) paragraphIds.push(p.id);
    }
    return count > 0 ? [{ term: c.term, count, sampleOffsets, paragraphIds }] : [];
  });
}

export function detectVerbatimPassageCopies(
  draftText: string,
  sourceExcerpts: ReadonlyArray<{ label: string; text: string }>,
  options: DeconVerbatimOptions = {},
): DeconVerbatimCopyHit[] {
  const minLen = toInt(options.minConsecutiveChars, 6, 18);
  const maxPer = toInt(options.maxHitsPerSource, 1, 3);
  if (!draftText || !sourceExcerpts.length) return [];
  const nChars: string[] = [];
  const nMeta: Array<[number, string]> = [];
  for (const p of splitParas(draftText)) {
    for (let j = 0; j < p.raw.length; j += 1) {
      if (!SUBST_RE.test(p.raw[j]!)) continue;
      nChars.push(p.raw[j]!.toLowerCase());
      nMeta.push([p.offset + j, p.id]);
    }
  }
  const dNorm = nChars.join('');
  if (dNorm.length < minLen) return [];
  const hits: DeconVerbatimCopyHit[] = [];
  for (const ex of sourceExcerpts) {
    const rNorm = normalizeForFiveGramScan(ex.text);
    if (rNorm.length < minLen) continue;
    const idx = new Map<string, number[]>();
    for (let r = 0; r <= rNorm.length - minLen; r += 1) {
      const seed = rNorm.slice(r, r + minLen);
      const arr = idx.get(seed);
      if (arr) {
        if (arr.length < 4) arr.push(r);
      } else idx.set(seed, [r]);
    }
    for (let i = 0, got = 0; i <= dNorm.length - minLen && got < maxPer; ) {
      const pos = idx.get(dNorm.slice(i, i + minLen));
      if (!pos) {
        i += 1;
        continue;
      }
      let best = minLen;
      for (const rp of pos) {
        let l = minLen;
        while (i + l < dNorm.length && rp + l < rNorm.length && dNorm[i + l] === rNorm[rp + l])
          l += 1;
        if (l > best) best = l;
      }
      const [sOff, pId] = nMeta[i]!;
      hits.push({
        sourceLabel: ex.label,
        matchedNormalized: dNorm.slice(i, i + best),
        matchedExcerpt: draftText.slice(sOff, nMeta[i + best - 1]![0] + 1).trim(),
        charCount: best,
        paragraphId: pId,
        draftOffset: sOff,
      });
      got += 1;
      i += best;
    }
  }
  return hits;
}

export function evaluateFiveGramSimilarity(
  draftText: string,
  sourceExcerpts: ReadonlyArray<{ label: string; text: string }>,
  options: DeconFiveGramOptions = {},
): DeconFiveGramOverlapHit[] {
  const n = toInt(options.n, 1, 5);
  const jTh = options.jaccardWarnThreshold ?? 0.14;
  const cTh = options.containmentWarnThreshold ?? 0.25;
  const minSh = options.minSharedShingles ?? 12;
  const dSet = buildCharShingles(normalizeForFiveGramScan(draftText), n);
  if (!dSet.size || !sourceExcerpts.length) return [];
  return sourceExcerpts.flatMap((ex) => {
    const rSet = buildCharShingles(normalizeForFiveGramScan(ex.text), n);
    if (!rSet.size) return [];
    let shared = 0;
    const sampleOverlaps: string[] = [];
    const [sm, lg] = dSet.size <= rSet.size ? [dSet, rSet] : [rSet, dSet];
    for (const s of sm) {
      if (!lg.has(s)) continue;
      shared += 1;
      if (sampleOverlaps.length < 5) sampleOverlaps.push(s);
    }
    const union = dSet.size + rSet.size - shared;
    const jaccard = union > 0 ? round4(shared / union) : 0;
    const containment = round4(shared / Math.min(dSet.size, rSet.size));
    return [
      {
        sourceLabel: ex.label,
        jaccard,
        containment,
        sharedShingleCount: shared,
        sampleOverlaps,
        flagged: shared >= minSh && (jaccard >= jTh || containment >= cTh),
      },
    ];
  });
}

export function extractDeconStyleExcerptsFromMarkdown(
  md: string,
): Array<{ label: string; text: string }> {
  if (!md?.trim()) return [];
  const out: Array<{ label: string; text: string }> = [];
  let label: string | null = null;
  let inFence = false;
  let fence: string[] = [];
  let sec: string[] = [];
  let seq = 0;
  const flush = () => {
    const txt = sec.join('\n').trim();
    if (label && seq === 0 && txt.length >= 20) out.push({ label, text: txt });
  };
  for (const line of md.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      if (inFence && label && fence.join('\n').trim())
        out.push({ label: ++seq === 1 ? label : `${label}#${seq}`, text: fence.join('\n').trim() });
      inFence = !inFence;
      fence = [];
      continue;
    }
    if (inFence) {
      if (label) fence.push(line);
      continue;
    }
    const h = HEADING_RE.exec(line);
    if (h) {
      flush();
      const t = (h[1] ?? '').trim();
      label = EXCERPT_RE.test(t) ? (/附录/.test(t) ? 'style:appendix' : 'style:excerpt') : null;
      sec = [];
      seq = 0;
    } else if (label) sec.push(line);
  }
  flush();
  return out;
}

export function runDeconPlagiarismGuard(
  inp: DeconPlagiarismGuardInput,
): DeconPlagiarismGuardReport {
  const leaks = scanDeconProperNounLeaks(
    inp.draftText,
    inp.sourceProperNouns ?? [],
    inp.projectAllowedTerms ?? [],
  );
  const copies = detectVerbatimPassageCopies(
    inp.draftText,
    inp.sourceExcerpts ?? [],
    inp.verbatimOptions,
  );
  const overlaps = evaluateFiveGramSimilarity(
    inp.draftText,
    inp.sourceExcerpts ?? [],
    inp.fiveGramOptions,
  );
  const flagged = overlaps.filter((h) => h.flagged);
  return {
    hasWarnings: leaks.length > 0 || copies.length > 0 || flagged.length > 0,
    nonBlocking: true,
    properNounLeaks: leaks,
    verbatimCopies: copies,
    fiveGramOverlaps: overlaps,
    advisoryMessages: [
      ...leaks.map(
        (l) =>
          `[拆书防串名] 疑似原书专名「${l.term}」（${l.count}处/${l.paragraphIds.join('、')}）。`,
      ),
      ...copies.map(
        (c) =>
          `[拆书防照搬] ${c.paragraphId}与「${c.sourceLabel}」连续重合${c.charCount}字（「${c.matchedExcerpt.slice(0, 28)}」）。`,
      ),
      ...flagged.map(
        (h) =>
          `[拆书防抄袭软提醒] 与「${h.sourceLabel}」5-gram 重合偏高（J=${h.jaccard},C=${h.containment}）。`,
      ),
    ],
  };
}

export function buildDeconLintIssues(
  report: DeconPlagiarismGuardReport,
  chapterId: string,
): LintIssue[] {
  const mk = (
    ruleId: string,
    title: string,
    hi: boolean,
    match: string,
    detail: string,
  ): LintIssue => ({
    namespace: 'closure-decon',
    chapterId,
    line: 1,
    column: 1,
    endLine: 1,
    endColumn: 1,
    ruleId,
    title,
    level: hi ? 'high' : 'low',
    review: hi ? 'agent' : 'human',
    fixability: hi ? 'candidate' : 'manual',
    match,
    detail,
    context: { before: '', current: match, after: '' },
  });
  return [
    ...report.properNounLeaks.map((l) =>
      mk(
        'closure-decon.proper-noun-leak',
        '拆书防串名',
        true,
        l.term,
        `疑似原书专名「${l.term}」（${l.count}处）`,
      ),
    ),
    ...report.verbatimCopies.map((c) =>
      mk(
        'closure-decon.verbatim-copy',
        '拆书连续原句照搬',
        true,
        c.matchedExcerpt,
        `${c.paragraphId}与「${c.sourceLabel}」连续重合${c.charCount}字`,
      ),
    ),
    ...report.fiveGramOverlaps
      .filter((h) => h.flagged)
      .map((h) =>
        mk(
          'closure-decon.five-gram-overlap',
          '拆书防抄袭提醒',
          false,
          h.sampleOverlaps[0] ?? h.sourceLabel,
          `与「${h.sourceLabel}」5-gram重合偏高(J=${h.jaccard})`,
        ),
      ),
  ];
}
