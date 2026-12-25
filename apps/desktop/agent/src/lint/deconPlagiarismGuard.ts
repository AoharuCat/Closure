/** Decon origin guard: thin TS wrapper delegating scanning kernels to `@closure/native-core` (Rust). */
import {
  detectVerbatimPassageCopies as detectVerbatimPassageCopiesNative,
  evaluateFiveGramSimilarity as evaluateFiveGramSimilarityNative,
  normalizeForFiveGramScan as normalizeForFiveGramScanNative,
  runDeconPlagiarismGuardNative,
  scanDeconProperNounLeaks as scanDeconProperNounLeaksNative,
  type DeconFiveGramOptions,
  type DeconFiveGramOverlapHit,
  type DeconProperNounLeakHit,
  type DeconVerbatimCopyHit,
  type DeconVerbatimOptions,
} from '@closure/native-core';
import { COMMON_GENERIC_NOUN_STOPWORDS, type LintIssue } from '@closure/shared-contracts';

export type {
  DeconProperNounLeakHit,
  DeconVerbatimCopyHit,
  DeconFiveGramOverlapHit,
  DeconFiveGramOptions,
  DeconVerbatimOptions,
};

export interface DeconPlagiarismGuardReport {
  readonly hasWarnings: boolean;
  readonly nonBlocking: true;
  readonly properNounLeaks: readonly DeconProperNounLeakHit[];
  readonly verbatimCopies: readonly DeconVerbatimCopyHit[];
  readonly fiveGramOverlaps: readonly DeconFiveGramOverlapHit[];
  readonly advisoryMessages: readonly string[];
}

export interface DeconPlagiarismGuardInput {
  draftText: string;
  sourceProperNouns?: readonly string[];
  sourceExcerpts?: ReadonlyArray<{ label: string; text: string }>;
  projectAllowedTerms?: readonly string[];
  fiveGramOptions?: DeconFiveGramOptions;
  verbatimOptions?: DeconVerbatimOptions;
}

const HEADING_RE = /^##(?!#)\s*(.+?)\s*$/;
const EXCERPT_RE = /节选|原文附录|附录|excerpt/i;
const CARD_KEYS =
  'aliases,altNames,nicknames,otherNames,addressForms,formsOfAddress,salutations,callNames,addressMatrix,signatureItems,artifacts'.split(
    ',',
  );
const OBJ_KEYS = 'name,term,label,title,callName,addressForm'.split(',');
const isRec = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const toInt = (v: number | undefined, min: number, fb: number) =>
  Number.isFinite(v) && (v ?? 0) >= min ? Math.floor(v!) : fb;

export const normalizeForFiveGramScan = (text: string): string =>
  normalizeForFiveGramScanNative(text);

export function buildCharShingles(
  normalizedText: string,
  n = 5,
  maxShingles = 50_000,
): Set<string> {
  const size = toInt(n, 1, 5);
  const cap = toInt(maxShingles, 1, 50_000);
  const out = new Set<string>();
  if (!normalizedText || normalizedText.length < size) return out;
  for (let i = 0; i <= normalizedText.length - size && out.size < cap; i += 1) {
    out.add(normalizedText.slice(i, i + size));
  }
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
      for (const k of 'fullName,courtesyName,title,faction,organization'.split(',')) {
        add(card.basics[k]);
      }
      addAny(card.basics.aliases);
      addAny(card.basics.addressForms);
    }
    if (isRec(card.abilities)) {
      for (const k of 'core,techniques,skills,items'.split(',')) addAny(card.abilities[k]);
    }
  }
  if (isRec(creativeBrief)) {
    for (const k of 'title,protagonistName,protagonist,worldName,settingName'.split(',')) {
      add(creativeBrief[k]);
    }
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
  const allowedTerms = [...COMMON_GENERIC_NOUN_STOPWORDS, ...projectAllowedTerms];
  return scanDeconProperNounLeaksNative(draftText, [...sourceProperNouns], allowedTerms);
}

export function detectVerbatimPassageCopies(
  draftText: string,
  sourceExcerpts: ReadonlyArray<{ label: string; text: string }>,
  options: DeconVerbatimOptions = {},
): DeconVerbatimCopyHit[] {
  if (!draftText || !sourceExcerpts.length) return [];
  return detectVerbatimPassageCopiesNative(draftText, [...sourceExcerpts], options);
}

export function evaluateFiveGramSimilarity(
  draftText: string,
  sourceExcerpts: ReadonlyArray<{ label: string; text: string }>,
  options: DeconFiveGramOptions = {},
): DeconFiveGramOverlapHit[] {
  if (!draftText || !sourceExcerpts.length) return [];
  return evaluateFiveGramSimilarityNative(draftText, [...sourceExcerpts], options);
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
      if (inFence && label && fence.join('\n').trim()) {
        out.push({ label: ++seq === 1 ? label : `${label}#${seq}`, text: fence.join('\n').trim() });
      }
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
  const report = runDeconPlagiarismGuardNative({
    draftText: inp.draftText,
    sourceProperNouns: inp.sourceProperNouns ? [...inp.sourceProperNouns] : undefined,
    sourceExcerpts: inp.sourceExcerpts ? [...inp.sourceExcerpts] : undefined,
    allowedTerms: [...COMMON_GENERIC_NOUN_STOPWORDS, ...(inp.projectAllowedTerms ?? [])],
    fiveGramOptions: inp.fiveGramOptions,
    verbatimOptions: inp.verbatimOptions,
  });
  return {
    hasWarnings: report.hasWarnings,
    nonBlocking: true,
    properNounLeaks: report.properNounLeaks,
    verbatimCopies: report.verbatimCopies,
    fiveGramOverlaps: report.fiveGramOverlaps,
    advisoryMessages: report.advisoryMessages,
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
