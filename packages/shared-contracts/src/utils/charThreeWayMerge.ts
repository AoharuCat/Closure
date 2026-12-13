/** Zero-dep bounded char-level 3-way merge with `±512` overlap windows & pre-FF lock guard. */

export const DEFAULT_MINIMAL_CONFLICT_WINDOW_CHARS = 512;
const DEFAULT_MAX_DIFF_CELLS = 250_000;
const SPLIT_RES = [/[。！？；.!?\n]+/g, /\n/g] as const;

export interface CharTextSpan {
  readonly start: number;
  readonly end: number;
  readonly label?: string;
}
export interface CharDiffHunk {
  readonly baseStart: number;
  readonly baseEnd: number;
  readonly replacement: string;
}
export interface MinimalOverlapConflictWindow {
  readonly index: number;
  readonly overlapBaseStart: number;
  readonly overlapBaseEnd: number;
  readonly windowBaseStart: number;
  readonly windowBaseEnd: number;
  readonly prefixContext: string;
  readonly suffixContext: string;
  readonly baseExcerpt: string;
  readonly mainExcerpt: string;
  readonly branchExcerpt: string;
  readonly locked?: boolean;
  readonly lockLabel?: string;
}
export interface CharThreeWayMergeOptions {
  readonly contextWindowChars?: number;
  readonly baseLockedSpans?: readonly CharTextSpan[];
  readonly maxDiffCells?: number;
}
export interface CharThreeWayMergeResult {
  readonly ok: boolean;
  readonly mergedText: string;
  readonly strategy: 'identical' | 'fast_forward' | 'char_auto_merged' | 'conflict';
  readonly autoMergedHunkCount: number;
  readonly conflicts: readonly MinimalOverlapConflictWindow[];
  readonly hasLockedViolation: boolean;
}

type Tok = readonly [text: string, start: number, end: number];
interface Cluster {
  start: number;
  end: number;
  main: CharDiffHunk[];
  branch: CharDiffHunk[];
  lockedSpan?: CharTextSpan;
}

const isSurrSplit = (s: string, i: number) =>
  i > 0 &&
  i < s.length &&
  s.charCodeAt(i) >= 0xdc00 &&
  s.charCodeAt(i) <= 0xdfff &&
  s.charCodeAt(i - 1) >= 0xd800 &&
  s.charCodeAt(i - 1) <= 0xdbff;

function clampSurr(s: string, i: number): number {
  const c = Math.max(0, Math.min(s.length, i));
  return isSurrSplit(s, c) ? c - 1 : c;
}

function trimAffixes(base: string, target: string) {
  const lim = Math.min(base.length, target.length);
  let p = 0;
  while (p < lim && base.charCodeAt(p) === target.charCodeAt(p)) p += 1;
  if (isSurrSplit(base, p) || isSurrSplit(target, p)) p -= 1;
  let s = 0;
  while (
    s < lim - p &&
    base.charCodeAt(base.length - 1 - s) === target.charCodeAt(target.length - 1 - s)
  ) {
    s += 1;
  }
  if (s > 0 && base.length - s > p && isSurrSplit(base, base.length - s)) s -= 1;
  return [p, base.length - s, target.length - s] as const;
}

function lcsDiff(m: number, n: number, eq: (i: number, j: number) => boolean) {
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i -= 1) {
    const [r, nr] = [i * stride, (i + 1) * stride];
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[r + j] = eq(i, j) ? dp[nr + j + 1]! + 1 : Math.max(dp[nr + j]!, dp[r + j + 1]!);
    }
  }
  const out: Array<[number, number, number, number]> = [];
  for (let i = 0, j = 0; i < m || j < n; ) {
    if (i < m && j < n && eq(i, j)) {
      i += 1;
      j += 1;
      continue;
    }
    const [a0, b0] = [i, j];
    while (i < m || j < n) {
      if (i < m && j < n && eq(i, j)) break;
      if (i < m && (j === n || dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!)) i += 1;
      else if (j < n) j += 1;
    }
    out.push([a0, i, b0, j]);
  }
  return out;
}

function splitTokens(text: string, re: RegExp): Tok[] {
  const out: Tok[] = [];
  let cur = 0;
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const end = m.index + m[0].length;
    out.push([text.slice(cur, end), cur, end]);
    cur = end;
  }
  if (cur < text.length) out.push([text.slice(cur), cur, text.length]);
  return out;
}

function diffRec(
  base: string,
  target: string,
  off: number,
  max: number,
  d: number,
): CharDiffHunk[] {
  if (base === target) return [];
  const [p, bEnd, tEnd] = trimAffixes(base, target);
  const [a, b, baseOff] = [base.slice(p, bEnd), target.slice(p, tEnd), off + p];
  if (!a && !b) return [];
  if (!a || !b) return [{ baseStart: baseOff, baseEnd: baseOff + a.length, replacement: b }];
  if (a.length * b.length <= max) {
    return lcsDiff(a.length, b.length, (i, j) => a.charCodeAt(i) === b.charCodeAt(j)).map(
      ([a0, a1, b0, b1]) => ({
        baseStart: baseOff + a0,
        baseEnd: baseOff + a1,
        replacement: b.slice(b0, b1),
      }),
    );
  }
  for (const re of SPLIT_RES) {
    const [ta, tb] = [splitTokens(a, re), splitTokens(b, re)];
    if ((ta.length > 1 || tb.length > 1) && ta.length * tb.length <= max) {
      const out: CharDiffHunk[] = [];
      for (const [a0, a1, b0, b1] of lcsDiff(
        ta.length,
        tb.length,
        (i, j) => ta[i]![0] === tb[j]![0],
      )) {
        const s0 = a0 < ta.length ? ta[a0]![1] : ta.length ? ta[ta.length - 1]![2] : 0;
        const s1 = a1 > a0 ? ta[a1 - 1]![2] : s0;
        const bs = a.slice(s0, s1);
        const ts = tb
          .slice(b0, b1)
          .map((t) => t[0])
          .join('');
        if (d < 2 && bs && ts && (a1 - a0 < ta.length || b1 - b0 < tb.length)) {
          out.push(...diffRec(bs, ts, baseOff + s0, max, d + 1));
        } else out.push({ baseStart: baseOff + s0, baseEnd: baseOff + s1, replacement: ts });
      }
      return out;
    }
  }
  return [{ baseStart: baseOff, baseEnd: baseOff + a.length, replacement: b }];
}

const SENT_SEP_RE = /[\n。！？；.!?]/;

function coalesceCloseHunks(base: string, hunks: CharDiffHunk[]): CharDiffHunk[] {
  if (hunks.length < 2) return hunks;
  const out: CharDiffHunk[] = [hunks[0]!];
  for (let i = 1; i < hunks.length; i += 1) {
    const [prev, cur] = [out[out.length - 1]!, hunks[i]!];
    const gap = base.slice(prev.baseEnd, cur.baseStart);
    if (gap.length <= 2 && !SENT_SEP_RE.test(gap)) {
      out[out.length - 1] = {
        baseStart: prev.baseStart,
        baseEnd: cur.baseEnd,
        replacement: prev.replacement + gap + cur.replacement,
      };
    } else out.push(cur);
  }
  return out;
}

export function computeBoundedCharDiffHunks(
  base: string,
  target: string,
  maxDiffCells = DEFAULT_MAX_DIFF_CELLS,
): CharDiffHunk[] {
  const lim =
    Number.isFinite(maxDiffCells) && maxDiffCells > 0 ? maxDiffCells : DEFAULT_MAX_DIFF_CELLS;
  return coalesceCloseHunks(base, diffRec(base, target, 0, lim, 0));
}

function applyHunks(base: string, hunks: readonly CharDiffHunk[], start: number, end: number) {
  if (!hunks.length) return base.slice(start, end);
  const parts: string[] = [];
  let cur = start;
  for (const h of hunks) {
    if (h.baseStart > cur) parts.push(base.slice(cur, h.baseStart));
    parts.push(h.replacement);
    cur = h.baseEnd;
  }
  return cur < end ? parts.join('') + base.slice(cur, end) : parts.join('');
}

function findIntrudedLock(
  hunks: readonly CharDiffHunk[],
  spans: readonly CharTextSpan[] | undefined,
  len: number,
) {
  if (!spans?.length || !hunks.length) return undefined;
  for (const h of hunks) {
    for (const sp of spans) {
      if (sp.label === 'whole_doc_frontmatter') return sp;
      const s = Math.max(0, Math.min(len, sp.start));
      const e = Math.max(s, Math.min(len, sp.end));
      if (s === e) continue;
      if (
        h.baseStart < h.baseEnd
          ? h.baseStart < e && h.baseEnd > s
          : (h.baseStart > s && h.baseStart < e) || (s === 0 && e === len)
      )
        return sp;
    }
  }
  return undefined;
}

function snapBound(base: string, raw: number, anchor: number, isStart: boolean): number {
  if (isStart ? raw <= 0 : raw >= base.length) return isStart ? 0 : base.length;
  const lim = isStart
    ? raw + Math.floor((anchor - raw) / 2)
    : anchor + Math.ceil((raw - anchor) / 2);
  for (let i = isStart ? raw : raw - 1; isStart ? i < lim : i >= lim; i += isStart ? 1 : -1) {
    if ('\n。！？；'.includes(base[i]!)) return clampSurr(base, i + 1);
  }
  return clampSurr(base, raw);
}

function buildClusters(
  mainH: readonly CharDiffHunk[],
  branchH: readonly CharDiffHunk[],
  spans: readonly CharTextSpan[] | undefined,
  len: number,
): Cluster[] {
  const clusters: Cluster[] = [];
  for (let mi = 0, bi = 0; mi < mainH.length || bi < branchH.length; ) {
    const start = Math.min(mainH[mi]?.baseStart ?? Infinity, branchH[bi]?.baseStart ?? Infinity);
    let end = start;
    const [main, branch]: [CharDiffHunk[], CharDiffHunk[]] = [[], []];
    const pull = (src: readonly CharDiffHunk[], idx: number, dst: CharDiffHunk[]) => {
      while (idx < src.length) {
        const h = src[idx]!;
        const ov =
          !main.length && !branch.length
            ? h.baseStart === start
            : h.baseStart < end ||
              (h.baseStart === end && (h.baseStart === h.baseEnd || end === start));
        if (!ov) break;
        dst.push(h);
        if (h.baseEnd > end) end = h.baseEnd;
        idx += 1;
      }
      return idx;
    };
    for (;;) {
      const [pm, pb] = [mi, bi];
      mi = pull(mainH, mi, main);
      bi = pull(branchH, bi, branch);
      if (mi === pm && bi === pb) break;
    }
    const lockedSpan = findIntrudedLock(branch, spans, len);
    clusters.push({ start, end, main, branch, ...(lockedSpan ? { lockedSpan } : {}) });
  }
  return clusters;
}

const cleanMerge = (
  mergedText: string,
  strategy: 'identical' | 'fast_forward',
  autoMergedHunkCount: number,
): CharThreeWayMergeResult => ({
  ok: true,
  mergedText,
  strategy,
  autoMergedHunkCount,
  conflicts: [],
  hasLockedViolation: false,
});

function executeMerge(
  base: string,
  main: string,
  branch: string,
  options: CharThreeWayMergeOptions | undefined,
  resMap?: ReadonlyMap<number, string>,
): CharThreeWayMergeResult {
  if (branch === base || branch === main) return cleanMerge(main, 'identical', 0);
  const maxCells = options?.maxDiffCells ?? DEFAULT_MAX_DIFF_CELLS;
  const ctx = Math.max(0, options?.contextWindowChars ?? DEFAULT_MINIMAL_CONFLICT_WINDOW_CHARS);
  const branchH = computeBoundedCharDiffHunks(base, branch, maxCells);
  const mainIsBase = main === base;
  const mainH = mainIsBase ? [] : computeBoundedCharDiffHunks(base, main, maxCells);
  if (mainIsBase && !findIntrudedLock(branchH, options?.baseLockedSpans, base.length)) {
    return cleanMerge(branch, 'fast_forward', branchH.length);
  }
  const parts: string[] = [];
  const conflicts: MinimalOverlapConflictWindow[] = [];
  let [cur, autoMerged, hasLock, ord] = [0, 0, false, 0];
  for (const c of buildClusters(mainH, branchH, options?.baseLockedSpans, base.length)) {
    if (c.start > cur) parts.push(base.slice(cur, c.start));
    const mEx = applyHunks(base, c.main, c.start, c.end);
    const bEx = applyHunks(base, c.branch, c.start, c.end);
    const isLock = Boolean(c.lockedSpan);
    if (isLock || (c.main.length > 0 && c.branch.length > 0 && mEx !== bEx)) {
      const idx = ord++;
      if (resMap?.has(idx)) parts.push(resMap.get(idx)!);
      else {
        if (isLock) hasLock = true;
        const ws = snapBound(base, Math.max(0, c.start - ctx), c.start, true);
        const we = snapBound(base, Math.min(base.length, c.end + ctx), c.end, false);
        conflicts.push({
          index: idx,
          overlapBaseStart: c.start,
          overlapBaseEnd: c.end,
          windowBaseStart: ws,
          windowBaseEnd: we,
          prefixContext: base.slice(ws, c.start),
          suffixContext: base.slice(c.end, we),
          baseExcerpt: base.slice(c.start, c.end),
          mainExcerpt: mEx,
          branchExcerpt: bEx,
          ...(c.lockedSpan
            ? { locked: true, ...(c.lockedSpan.label ? { lockLabel: c.lockedSpan.label } : {}) }
            : {}),
        });
        parts.push(mEx);
      }
    } else if (c.branch.length > 0) {
      parts.push(bEx);
      autoMerged += c.branch.length;
    } else parts.push(mEx);
    cur = c.end;
  }
  if (cur < base.length) parts.push(base.slice(cur));
  return {
    ok: conflicts.length === 0,
    mergedText: parts.join(''),
    strategy: conflicts.length > 0 ? 'conflict' : 'char_auto_merged',
    autoMergedHunkCount: autoMerged,
    conflicts,
    hasLockedViolation: hasLock,
  };
}

export function mergeTextCharLevelThreeWay(
  base: string,
  main: string,
  branch: string,
  options?: CharThreeWayMergeOptions,
): CharThreeWayMergeResult {
  return executeMerge(base, main, branch, options);
}

export function applyMinimalWindowResolution(
  base: string,
  main: string,
  branch: string,
  resolutionsByConflictIndex: ReadonlyMap<number, string>,
  options?: CharThreeWayMergeOptions,
) {
  const r = executeMerge(base, main, branch, options, resolutionsByConflictIndex);
  return { ok: r.ok, mergedText: r.mergedText, remainingConflicts: r.conflicts };
}

export function preserveAuthorEditsOnRederive(
  base: string,
  currentWithAuthorEdits: string,
  rederived: string,
  options?: CharThreeWayMergeOptions,
) {
  const r = mergeTextCharLevelThreeWay(base, currentWithAuthorEdits, rederived, options);
  return r.ok && !r.hasLockedViolation
    ? {
        status: 'preserved' as const,
        mergedText: r.mergedText,
        autoMergedHunkCount: r.autoMergedHunkCount,
      }
    : {
        status: 'conflict_needs_review' as const,
        mergedText: r.mergedText,
        conflicts: r.conflicts,
      };
}
