/**
 * 单源纯函数叶模块：段落块 `[start, end)` 与章区间 `[charStart, charEnd)` 的
 * 线性映射与分桶联合正则编译。零 db/ipc 依赖。
 * 保持半开相交语义 `b.end > ch.charStart && b.start < ch.charEnd`；
 * 单调有序走二分/双指针 O(B + C)，否则安全回退线性扫描。
 */
export interface CharSpan {
  readonly start: number;
  readonly end: number;
}
export interface ChapterCharSpan {
  readonly charStart: number;
  readonly charEnd: number;
}
export interface BlockRange {
  readonly first: number;
  readonly last: number;
  readonly count: number;
}

export const DEFAULT_TERM_REGEX_CHUNK_SIZE = 180;
const REGEXP_META_RE = /[.*+?^${}()|[\]\\]/g;
const frozenBlockMonoCache = new WeakMap<readonly CharSpan[], boolean>();

function isBlocksMono(blocks: readonly CharSpan[]): boolean {
  for (let i = 1; i < blocks.length; i += 1) {
    const p = blocks[i - 1]!;
    const c = blocks[i]!;
    if (c.start < p.start || c.end < p.end) return false;
  }
  return true;
}

function isBlocksMonoSafe(blocks: readonly CharSpan[]): boolean {
  if (blocks.length <= 1) return true;
  if (!Object.isFrozen(blocks)) return isBlocksMono(blocks);
  const cached = frozenBlockMonoCache.get(blocks);
  if (cached !== undefined) return cached;
  const ok = isBlocksMono(blocks);
  frozenBlockMonoCache.set(blocks, ok);
  return ok;
}

function isChaptersMono(chapters: readonly ChapterCharSpan[]): boolean {
  for (let i = 1; i < chapters.length; i += 1) {
    const p = chapters[i - 1]!;
    const c = chapters[i]!;
    if (c.charStart < p.charStart || c.charEnd < p.charEnd) return false;
  }
  return true;
}

function rangeLinear(
  blocks: readonly CharSpan[],
  charStart: number,
  charEnd: number,
): BlockRange | null {
  let first = -1;
  let last = -1;
  let count = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i]!;
    if (b.end > charStart && b.start < charEnd) {
      if (first === -1) first = i;
      last = i;
      count += 1;
    }
  }
  return first === -1 ? null : { first, last, count };
}

function rangeOrdered(
  blocks: readonly CharSpan[],
  charStart: number,
  charEnd: number,
): BlockRange | null {
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (blocks[mid]!.end <= charStart) lo = mid + 1;
    else hi = mid;
  }
  if (lo >= blocks.length || blocks[lo]!.start >= charEnd) return null;
  let last = lo;
  for (let i = lo + 1; i < blocks.length && blocks[i]!.start < charEnd; i += 1) last = i;
  return { first: lo, last, count: last - lo + 1 };
}

/**
 * 查找与 `[charStart, charEnd)` 半开相交的块索引闭区间 `[first, last]`（及实际相交数 `count`）。
 * 仅对 `Object.isFrozen(blocks)` 缓存单调判定，可变数组每次直检避免脏缓存；
 * 批量循环调用方应优先使用 `mapChaptersToBlockRanges` 单趟预计算。
 */
export function findIntersectingBlockRange(
  blocks: readonly CharSpan[],
  charStart: number,
  charEnd: number,
): BlockRange | null {
  if (blocks.length === 0 || charEnd <= charStart) return null;
  return isBlocksMonoSafe(blocks)
    ? rangeOrdered(blocks, charStart, charEnd)
    : rangeLinear(blocks, charStart, charEnd);
}

/** 批量映射章 → 相交块索引闭区间（长度 === `chapters.length`），单调时 O(B + C)。 */
export function mapChaptersToBlockRanges(
  blocks: readonly CharSpan[],
  chapters: readonly ChapterCharSpan[],
): Array<BlockRange | null> {
  const out = new Array<BlockRange | null>(chapters.length).fill(null);
  if (blocks.length === 0 || chapters.length === 0) return out;
  if (!isBlocksMono(blocks)) {
    for (let ci = 0; ci < chapters.length; ci += 1) {
      const ch = chapters[ci]!;
      out[ci] = ch.charEnd <= ch.charStart ? null : rangeLinear(blocks, ch.charStart, ch.charEnd);
    }
    return out;
  }
  if (!isChaptersMono(chapters)) {
    for (let ci = 0; ci < chapters.length; ci += 1) {
      const ch = chapters[ci]!;
      out[ci] = ch.charEnd <= ch.charStart ? null : rangeOrdered(blocks, ch.charStart, ch.charEnd);
    }
    return out;
  }
  let p = 0;
  for (let ci = 0; ci < chapters.length; ci += 1) {
    const ch = chapters[ci]!;
    if (ch.charEnd <= ch.charStart) continue;
    while (p < blocks.length && blocks[p]!.end <= ch.charStart) p += 1;
    if (p >= blocks.length || blocks[p]!.start >= ch.charEnd) continue;
    let last = p;
    for (let q = p + 1; q < blocks.length && blocks[q]!.start < ch.charEnd; q += 1) last = q;
    out[ci] = { first: p, last, count: last - p + 1 };
  }
  return out;
}

/** 批量映射块 → 首个相交章数组下标（长度 === `blocks.length`，跳过零宽空章），单调时 O(B + C)。 */
export function mapBlocksToChapterIndex(
  blocks: readonly CharSpan[],
  chapters: readonly ChapterCharSpan[],
): Array<number | null> {
  const out = new Array<number | null>(blocks.length).fill(null);
  if (blocks.length === 0 || chapters.length === 0) return out;
  if (!isBlocksMono(blocks) || !isChaptersMono(chapters)) {
    for (let bi = 0; bi < blocks.length; bi += 1) {
      const b = blocks[bi]!;
      for (let ci = 0; ci < chapters.length; ci += 1) {
        const ch = chapters[ci]!;
        if (ch.charEnd <= ch.charStart) continue;
        if (b.end > ch.charStart && b.start < ch.charEnd) {
          out[bi] = ci;
          break;
        }
      }
    }
    return out;
  }
  let ci = 0;
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const b = blocks[bi]!;
    while (
      ci < chapters.length &&
      (chapters[ci]!.charEnd <= chapters[ci]!.charStart || chapters[ci]!.charEnd <= b.start)
    ) {
      ci += 1;
    }
    const ch = chapters[ci];
    if (ch && b.end > ch.charStart && b.start < ch.charEnd) out[bi] = ci;
  }
  return out;
}

/** 去重过滤空串、按长度降序转义分桶编译联合正则（默认每桶 180 词）。 */
export function compileChunkedTermRegexes(
  terms: readonly string[],
  chunkSize = DEFAULT_TERM_REGEX_CHUNK_SIZE,
): RegExp[] {
  const unique = [...new Set(terms.filter((t) => t.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  if (unique.length === 0) return [];
  const size = Number.isFinite(chunkSize)
    ? Math.max(1, Math.floor(chunkSize))
    : DEFAULT_TERM_REGEX_CHUNK_SIZE;
  const regexes: RegExp[] = [];
  for (let i = 0; i < unique.length; i += size) {
    const pat = unique
      .slice(i, i + size)
      .map((t) => t.replace(REGEXP_META_RE, '\\$&'))
      .join('|');
    regexes.push(new RegExp(pat));
  }
  return regexes;
}
