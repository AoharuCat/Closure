/**
 * 低置信分章辅助叶模块：
 * - 高命中低置信正则保留判定与离群大段局部补扫
 * - 4,000 字严格沿段落边界对齐的确定性定长分章兜底（绝不劈段）
 *
 * 零 DB / IPC / LLM 依赖，严守 <= 240 行。
 */
import {
  SPLIT_DRIFT_RATIO,
  scanLines,
  type SplitChapterSpan,
} from '@closure/shared-contracts/server';

/** 原文基面章边界（归一化文本上的半开区间 [start, end)）。 */
export interface ChapterBoundary {
  start: number;
  end: number;
  title: string | null;
}

/** 确定性兜底目标章长（字）。 */
export const FIXED_LENGTH_TARGET_CHARS = 4_000;

/** 阶 1：高命中正则保留门槛。 */
export const HIGH_HIT_REGEX_MIN_CHAPTERS = 10;
export const HIGH_HIT_REGEX_MIN_COVERAGE = 0.7;
export const HIGH_HIT_REGEX_MIN_MEDIAN_GAP = 400;
const HIGH_HIT_MAX_GAP_MULTIPLIER = 25;
const HIGH_HIT_MAX_GAP_FLOOR = 80_000;
const HIGH_HIT_GIANT_OUTLIER_FLOOR = 20_000;
const HIGH_HIT_GIANT_OUTLIER_MAX_RATIO = 0.3;

/** 局部补扫使用的轻量宽松标题模式（仅作用于 > median * 8 的离群大段内短行）。 */
const RELAXED_OUTLIER_HEADING_RE =
  /^(?:第[一二三四五六七八九十百千万亿零〇两0-9０-９]+[章回节话幕集]|Chapter\s+[0-9]+|[0-9]{1,4}[.、．]\s*\S{1,24}|[（(][0-9一二三四五六七八九十百]+[)）]\s*\S{0,24})/i;

/** 计算中位数（空数组返回 0）。 */
export function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export interface SplitRetentionMetrics {
  count: number;
  coverage: number;
  medianGap: number;
  maxGap: number;
  giantOutlierRatio: number;
}

/** 评估 splitChapters 输出的保留指标（扣除前导游离与巨型未切离群段）。 */
export function computeSplitRetentionMetrics(
  textLength: number,
  chapters: readonly SplitChapterSpan[],
): SplitRetentionMetrics {
  if (textLength <= 0 || chapters.length === 0) {
    return { count: 0, coverage: 0, medianGap: 0, maxGap: 0, giantOutlierRatio: 0 };
  }
  const lengths = chapters.map((c) => c.charEnd - c.charStart);
  const medianGap = computeMedian(lengths);
  const maxGap = Math.max(...lengths);
  const giantThreshold = Math.max(medianGap * SPLIT_DRIFT_RATIO, HIGH_HIT_GIANT_OUTLIER_FLOOR);
  const first = chapters[0]!;
  const firstLen = lengths[0]!;
  const hasLeadingGap =
    chapters.length >= 2 && first.title === null && medianGap > 0 && firstLen > medianGap * 2;
  const leadingGap = hasLeadingGap ? firstLen : first.charStart;
  const tailOutlierSum = lengths.reduce(
    (s, len, i) => s + ((i === 0 && hasLeadingGap) || len <= giantThreshold ? 0 : len),
    0,
  );
  const giantOutlierRatio =
    (tailOutlierSum + (hasLeadingGap && firstLen > giantThreshold ? firstLen : 0)) / textLength;
  const coverage = Math.max(0, 1 - (leadingGap + tailOutlierSum) / textLength);
  return { count: chapters.length, coverage, medianGap, maxGap, giantOutlierRatio };
}

/** 判定低置信正则是否满足高命中保留门槛。 */
export function shouldRetainHighHitRegex(
  textLength: number,
  chapters: readonly SplitChapterSpan[],
): { retain: boolean; metrics: SplitRetentionMetrics } {
  const metrics = computeSplitRetentionMetrics(textLength, chapters);
  const maxAllowedGap = Math.max(
    metrics.medianGap * HIGH_HIT_MAX_GAP_MULTIPLIER,
    HIGH_HIT_MAX_GAP_FLOOR,
  );
  const retain =
    metrics.count >= HIGH_HIT_REGEX_MIN_CHAPTERS &&
    metrics.coverage >= HIGH_HIT_REGEX_MIN_COVERAGE &&
    metrics.medianGap >= HIGH_HIT_REGEX_MIN_MEDIAN_GAP &&
    metrics.maxGap <= maxAllowedGap &&
    metrics.giantOutlierRatio <= HIGH_HIT_GIANT_OUTLIER_MAX_RATIO;
  return { retain, metrics };
}

/**
 * 仅对 > median * SPLIT_DRIFT_RATIO 的离群大段做局部宽松补扫（不触碰其余正常章节）。
 * 仅接受段首行、非句读结尾且与前后切点间距 >= 400 字的候选行，避免制造碎假章。
 */
export function rescanOutlierSegments(
  normalized: string,
  chapters: readonly SplitChapterSpan[],
  medianGap: number,
): { boundaries: ChapterBoundary[]; rescannedCount: number; addedSplits: number } {
  const outlierThreshold = medianGap * SPLIT_DRIFT_RATIO;
  const boundaries: ChapterBoundary[] = [];
  let rescannedCount = 0;
  let addedSplits = 0;

  for (const ch of chapters) {
    const chLen = ch.charEnd - ch.charStart;
    if (medianGap <= 0 || chLen <= outlierThreshold) {
      boundaries.push({ start: ch.charStart, end: ch.charEnd, title: ch.title });
      continue;
    }
    rescannedCount += 1;
    const slice = normalized.slice(ch.charStart, ch.charEnd);
    const lines = scanLines(slice);
    const subCuts: Array<{ offset: number; title: string }> = [];
    let lastOffset = 0;

    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i]!;
      const t = line.trimmed;
      if (t.length === 0 || t.length > 40) continue;
      if (/[。；，,、；：:]$/.test(t)) continue;
      const isAfterBlank = lines[i - 1]!.trimmed === '';
      if (!isAfterBlank) continue;
      // 剥除常见装饰包裹符后尝试宽松匹配
      const cleaned = t.replace(/^[【\[\s—–·*#]+|[】\]\s—–·*]+$/g, '');
      if (!RELAXED_OUTLIER_HEADING_RE.test(cleaned)) continue;
      if (line.start - lastOffset < HIGH_HIT_REGEX_MIN_MEDIAN_GAP) continue;
      if (chLen - line.start < HIGH_HIT_REGEX_MIN_MEDIAN_GAP) continue;
      subCuts.push({ offset: line.start, title: cleaned });
      lastOffset = line.start;
    }

    if (subCuts.length === 0) {
      boundaries.push({ start: ch.charStart, end: ch.charEnd, title: ch.title });
      continue;
    }
    addedSplits += subCuts.length;
    let cursor = ch.charStart;
    let title: string | null = ch.title;
    for (const cut of subCuts) {
      const abs = ch.charStart + cut.offset;
      boundaries.push({ start: cursor, end: abs, title });
      cursor = abs;
      title = cut.title;
    }
    boundaries.push({ start: cursor, end: ch.charEnd, title });
  }

  return { boundaries, rescannedCount, addedSplits };
}

/**
 * 确定性段落对齐定长切分（绝不劈段）。
 *
 * 按段落块（[start, end)）贪心累加，达到 targetChars 时在下一段落起点切开；
 * 若尾段不足 targetChars 的四分之一且前段已存在，则并入前段以避免碎尾章。
 */
export function splitFixedLengthByParagraphs(
  text: string,
  blocks: ReadonlyArray<{ start: number; end: number }>,
  targetChars: number = FIXED_LENGTH_TARGET_CHARS,
): ChapterBoundary[] {
  if (text.length === 0) return [];
  const safeTarget = Math.max(500, targetChars);
  if (blocks.length === 0 || text.length <= safeTarget) {
    return [{ start: 0, end: text.length, title: null }];
  }

  const cuts: number[] = [0];
  let segmentStart = blocks[0]!.start;
  let lastEnd = blocks[0]!.end;

  for (let i = 1; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (lastEnd - segmentStart >= safeTarget) {
      cuts.push(block.start);
      segmentStart = block.start;
    }
    lastEnd = block.end;
  }

  // 若末段过短（< 25% 目标长度）且存在至少一个切点，则并入前段
  if (cuts.length > 1 && text.length - cuts[cuts.length - 1]! < safeTarget * 0.25) {
    cuts.pop();
  }

  const out: ChapterBoundary[] = [];
  for (let i = 0; i < cuts.length; i += 1) {
    const start = cuts[i]!;
    const end = i + 1 < cuts.length ? cuts[i + 1]! : text.length;
    if (end > start) {
      out.push({ start, end, title: null });
    }
  }
  return out.length > 0 ? out : [{ start: 0, end: text.length, title: null }];
}
