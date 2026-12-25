import { applyMinimalWindowResolution, mergeTextCharLevelThreeWay } from '@closure/native-core';
import {
  DEFAULT_MINIMAL_CONFLICT_WINDOW_CHARS as WIN_MAX,
  parseSettingMdLockedSegments,
  sealSettingMdLockedSections,
  type BranchMergeResolutionEntry,
  type CharTextSpan,
  type MinimalOverlapConflictWindow as CharWin,
  type StructuredMergeConflict,
  type StructuredMergeConflictMinimalWindow as ContractWin,
} from '@closure/shared-contracts';

type BuildId = (fp: string, dom: string, eid?: string, field?: string) => string;
type ResMap = ReadonlyMap<string, BranchMergeResolutionEntry>;
const FM_LOCK_RE =
  /^[ \t]*(?:locked[ \t]*:[ \t]*['"]?true['"]?|(?:ai_editable|aiEditable)[ \t]*:[ \t]*['"]?false['"]?)(?:[ \t]+#.*)?[ \t]*$/im;
const normLf = (t: string) => (t.charCodeAt(0) === 0xfeff ? t.slice(1) : t).replace(/\r\n/g, '\n');
const sum = (s: string) => {
  const c = s.replace(/\s+/g, ' ').trim();
  return c.length <= 120 ? c : `${c.slice(0, 119)}…`;
};
const isWholeFm = (t: string, p: ReturnType<typeof parseSettingMdLockedSegments>) =>
  p.segments.some((s) => s.kind === 'whole_doc_frontmatter') ||
  (p.frontmatterEnd > 0 && FM_LOCK_RE.test(t.slice(0, p.frontmatterEnd)));
export const isSettingsMarkdownPath = (fp: string) =>
  /^settings\/.+\.md$/i.test(fp.replace(/\\/g, '/').replace(/^\/+/, ''));

function toWin(w: CharWin, shift = 0, pre = w.prefixContext, suf = w.suffixContext): ContractWin {
  const windowBaseStart = Math.max(0, shift + w.overlapBaseStart - pre.length);
  const windowBaseEnd = Math.max(windowBaseStart, shift + w.overlapBaseEnd + suf.length);
  const { baseExcerpt, mainExcerpt, branchExcerpt } = w;
  return {
    prefixContext: pre,
    suffixContext: suf,
    baseExcerpt,
    mainExcerpt,
    branchExcerpt,
    windowBaseStart,
    windowBaseEnd,
  };
}

function resolveCustom(base: string, cw: CharWin, mw: ContractWin, raw: unknown) {
  const cv = typeof raw === 'string' ? raw : String(raw ?? '');
  const [pre, suf] = [base.slice(0, cw.overlapBaseStart), base.slice(cw.overlapBaseEnd)];
  const full = cv.startsWith(pre) && cv.endsWith(suf) && cv.length >= pre.length + suf.length;
  if (base.length < 24 || full) return [true, cv] as const;
  const { prefixContext: p, suffixContext: s } = mw;
  const win = Boolean(p) && cv.startsWith(p) && (!s || cv.endsWith(s));
  return [
    false,
    win && cv.length >= p.length + s.length ? cv.slice(p.length, s ? -s.length : undefined) : cv,
  ] as const;
}

export function resolveLockedSpansForMarkdown(filePath: string, base: string, main: string) {
  if (!isSettingsMarkdownPath(filePath)) {
    const mainSegments = parseSettingMdLockedSegments('').segments;
    return {
      hasLocks: false,
      wholeDocLocked: false,
      baseLockedSpans: [] as CharTextSpan[],
      mainSegments,
    };
  }
  const [nB, nM] = [normLf(base), normLf(main)];
  const [mP, bP] = [parseSettingMdLockedSegments(nM), parseSettingMdLockedSegments(nB)];
  const h = sealSettingMdLockedSections(nM, { docId: filePath });
  const whole =
    isWholeFm(nM, mP) || isWholeFm(nB, bP) || (h.tokenCount > 0 && !h.writableCharCount);
  const spans: CharTextSpan[] = whole
    ? [{ start: 0, end: nB.length, label: 'whole_doc_frontmatter' }]
    : bP.segments.map((s) => ({ start: s.start, end: s.end, label: s.kind }));
  for (const s of whole ? [] : mP.segments) {
    const i = s.rawText ? nB.indexOf(s.rawText) : -1;
    const hit = i !== -1 && spans.some((x) => x.start <= i && x.end >= i + s.rawText.length);
    if (i !== -1 && !hit) spans.push({ start: i, end: i + s.rawText.length, label: s.kind });
  }
  const hasLocks = whole || spans.length > 0 || mP.segments.length > 0;
  return { hasLocks, wholeDocLocked: whole, baseLockedSpans: spans, mainSegments: mP.segments };
}

export function verifyMainLockedSegmentsPreserved(normMain: string, normMerged: string): boolean {
  const mP = parseSettingMdLockedSegments(normMain);
  if (isWholeFm(normMain, mP)) return normMerged === normMain;
  if (!mP.segments.length) return true;
  const gP = parseSettingMdLockedSegments(normMerged);
  if (mP.frontmatterEnd > 0 && !gP.frontmatterEnd) return false;
  let i = 0;
  for (const s of gP.segments)
    if (mP.segments[i]?.kind === s.kind && mP.segments[i]?.rawText === s.rawText) i += 1;
  return i === mP.segments.length;
}

function makeConflict(
  id: string,
  fp: string,
  domain: string,
  fieldPath: string,
  ex: readonly [string, string, string],
  locked?: boolean,
  mw?: ContractWin,
): StructuredMergeConflict {
  return {
    id,
    filePath: fp,
    domain,
    fieldPath,
    reason: locked ? 'locked_field_protected' : 'both_modified',
    baseSummary: sum(ex[0]),
    mainSummary: sum(ex[1]),
    branchSummary: sum(ex[2]),
    recommendedResolution: 'keep_main',
    ...(locked ? { locked: true } : {}),
    ...(mw ? { minimalWindow: mw } : {}),
  };
}

function padContext(cw: CharWin, ls: readonly string[], s: number, e: number): ContractWin {
  const shift = ls.slice(0, s).reduce((a, l) => a + l.length + 1, 0);
  const [pN, sN] = [WIN_MAX - cw.prefixContext.length, WIN_MAX - cw.suffixContext.length];
  const bStr = pN > 0 && s > 0 ? `${ls.slice(0, s).join('\n')}\n`.slice(-pN) : '';
  const aStr = sN > 0 && e < ls.length ? `\n${ls.slice(e).join('\n')}`.slice(0, sN) : '';
  return toWin(cw, shift, bStr + cw.prefixContext, cw.suffixContext + aStr);
}

function applyConflicts(
  meta: readonly [string, string, ResMap, BuildId],
  t: readonly [string, string, string],
  cRes: ReturnType<typeof mergeTextCharLevelThreeWay>,
  locks?: readonly CharTextSpan[],
  lineCtx?: readonly [readonly string[], number, number],
) {
  const [fp, dom, res, buildId] = meta;
  const conflicts: StructuredMergeConflict[] = [];
  const resolvedConflicts: StructuredMergeConflict[] = [];
  const rm = new Map<number, string>();
  let whole: string | undefined;
  for (const cw of cRes.conflicts) {
    const sL = lineCtx ? lineCtx[1] + 1 : t[0].slice(0, cw.overlapBaseStart).split('\n').length;
    const eOff = Math.max(cw.overlapBaseStart, cw.overlapBaseEnd - 1);
    const eL = Math.max(sL, lineCtx ? lineCtx[2] : t[0].slice(0, eOff).split('\n').length);
    const field = cRes.conflicts.length > 1 ? `L${sL}-L${eL}#${cw.index + 1}` : `L${sL}-L${eL}`;
    const id = buildId(fp, dom, undefined, field);
    const mw = lineCtx ? padContext(cw, lineCtx[0], lineCtx[1], lineCtx[2]) : toWin(cw);
    const ex = [cw.baseExcerpt || t[0], cw.mainExcerpt || t[1], cw.branchExcerpt || t[2]] as const;
    const c = makeConflict(id, fp, dom, field, ex, cw.locked, mw);
    const r = res.get(id);
    if (!r) {
      conflicts.push(c);
      continue;
    }
    resolvedConflicts.push(c);
    if (r.action === 'keep_main') rm.set(cw.index, cw.mainExcerpt);
    else if (r.action === 'take_branch') rm.set(cw.index, cw.branchExcerpt);
    else {
      const [isW, val] = resolveCustom(t[0], cw, mw, r.customValue);
      if (isW) whole = val;
      else rm.set(cw.index, val);
    }
  }
  const merged = rm.size
    ? applyMinimalWindowResolution(
        t[0],
        t[1],
        t[2],
        Array.from(rm, ([index, replacement]) => ({ index, replacement })),
        { baseLockedSpans: locks ? [...locks] : undefined },
      ).mergedText
    : cRes.mergedText;
  return { text: whole ?? merged, conflicts, resolvedConflicts };
}

type LockedMdInput = Record<'filePath' | 'baseText' | 'mainText' | 'branchText', string> & {
  selection?: { allowLockedOverride?: boolean };
};

export function mergeLockedSettingsMarkdown(
  input: LockedMdInput,
  domain: string,
  resolutions: ResMap,
  buildId: BuildId,
) {
  if (input.selection?.allowLockedOverride) return null;
  const lock = resolveLockedSpansForMarkdown(input.filePath, input.baseText, input.mainText);
  if (!lock.hasLocks) return null;
  const t = [normLf(input.baseText), normLf(input.mainText), normLf(input.branchText)] as const;
  const cRes = mergeTextCharLevelThreeWay(t[0], t[1], t[2], {
    baseLockedSpans: lock.baseLockedSpans,
  });
  const meta = [input.filePath, domain, resolutions, buildId] as const;
  const out = applyConflicts(meta, t, cRes, lock.baseLockedSpans);
  if (!out.conflicts.length && !verifyMainLockedSegmentsPreserved(t[1], out.text)) {
    const id = buildId(input.filePath, domain, undefined, 'locked_section');
    const c = makeConflict(id, input.filePath, domain, 'locked_section', t, true);
    const r = resolutions.get(id);
    if (!r) [out.text] = [t[1], out.conflicts.push(c)];
    else {
      out.resolvedConflicts.push(c);
      const cv = normLf(String(r.customValue ?? ''));
      out.text = r.action === 'take_branch' ? t[2] : r.action === 'custom_value' ? cv : t[1];
    }
  }
  const mergedText = input.mainText.includes('\r\n') ? out.text.replace(/\n/g, '\r\n') : out.text;
  const { conflicts, resolvedConflicts } = out;
  return { mergedText, conflicts, resolvedConflicts, changed: mergedText !== input.mainText };
}

const toLines = (s: string) => (s ? s.split('\n') : []);

export function mergeTextClusterWithCharWindow(
  fp: string,
  dom: string,
  baseLines: readonly string[],
  start: number,
  end: number,
  mainSlice: readonly string[],
  branchSlice: readonly string[],
  res: ResMap,
  buildId: BuildId,
) {
  const bStr = baseLines.slice(start, end).join('\n');
  const t = [bStr, mainSlice.join('\n'), branchSlice.join('\n')] as const;
  const cRes = mergeTextCharLevelThreeWay(t[0], t[1], t[2]);
  if (cRes.ok) return { lines: toLines(cRes.mergedText), conflicts: [], resolvedConflicts: [] };
  const out = applyConflicts([fp, dom, res, buildId], t, cRes, undefined, [baseLines, start, end]);
  const { conflicts, resolvedConflicts } = out;
  return { lines: toLines(out.text), conflicts, resolvedConflicts };
}

export function tryMergeLongStringFieldWithCharWindow(
  b: unknown,
  m: unknown,
  br: unknown,
  res?: BranchMergeResolutionEntry,
) {
  if (typeof b !== 'string' || typeof m !== 'string' || typeof br !== 'string' || b.length < 24)
    return { kind: 'not_applicable' as const };
  const cRes = mergeTextCharLevelThreeWay(b, m, br);
  if (cRes.ok)
    return { kind: 'auto_merged' as const, value: cRes.mergedText, changed: cRes.mergedText !== m };
  const cw = cRes.conflicts[0]!;
  const minimalWindow = toWin(cw);
  if (res?.action !== 'custom_value' || cRes.conflicts.length !== 1)
    return { kind: 'conflict' as const, minimalWindow };
  const [isW, txt] = resolveCustom(b, cw, minimalWindow, res.customValue);
  const spliced = applyMinimalWindowResolution(b, m, br, [
    { index: cw.index, replacement: txt },
  ]).mergedText;
  return { kind: 'conflict' as const, minimalWindow, resolvedCustomValue: isW ? txt : spliced };
}

export function formatConflictLineWithWindow(c: StructuredMergeConflict, prefix = '  ·'): string {
  const f = c.fieldPath ? ` (${c.fieldPath})` : '';
  const l = c.locked ? ' · 🔒锁定字段' : '';
  const r = c.recommendedResolution ? ` · 建议=${c.recommendedResolution}` : '';
  const head = `${prefix} [${c.id}] ${c.filePath}${f} · ${c.reason}${l}${r} | main=${c.mainSummary ?? '-'} | branch=${c.branchSummary ?? '-'}`;
  const w = c.minimalWindow;
  return w
    ? `${head}\n    [minimalWindow ${w.windowBaseStart}..${w.windowBaseEnd}]\n    前文：${w.prefixContext || '(无)'}\n    [base] ${w.baseExcerpt || '(空)'}\n    [main] ${w.mainExcerpt || '(空)'}\n    [branch] ${w.branchExcerpt || '(空)'}\n    后文：${w.suffixContext || '(无)'}`
    : head;
}
