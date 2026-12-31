import type { DeconArc, DeconStatsPayload } from '@closure/shared-contracts';
import {
  chapterRangeLabel,
  type ChapterHeadingInfo,
} from '@closure/storage-engine/db/chapterHeadings';
import { listDeconPassStates } from '@closure/storage-engine/db/closure-decon';

export const DECON_P5_FULL_HEADING_TABLE_MAX = 120;
export const DECON_P5_GROUP_CHAR_LIMIT = 90_000;
export const DECON_P5_SYNTH_DRAFT_CHAR_LIMIT = 120_000;
export const DECON_P5_SYNTH_DRAFT_MAX_BYTES_NON_ACP = 280_000;

/** Compact 1-line-per-arc directory for large-book prompts (>120 chapters). */
export function renderDeconArcDirectory(
  arcs: readonly DeconArc[],
  headings: ReadonlyMap<number, ChapterHeadingInfo>,
): string {
  if (arcs.length === 0) return '【弧级目录】（暂无弧切分）';
  const lines = ['【弧级目录（全书剧情段总览）】'];
  for (const arc of arcs) {
    const range = chapterRangeLabel(headings, arc.fromChapter, arc.toChapter);
    const title = arc.title ? `｜${arc.title}` : '';
    lines.push(`- 弧 ${arc.index}｜${range}｜${arc.chapterCount} 章${title}`);
  }
  return lines.join('\n');
}

/**
 * Select landmark chapters for large-book synthesis (>120 chapters):
 * opening 3 chapters + each arc's first/peak/last chapter + ending 3 chapters, capped at `maxRows`.
 */
export function selectDeconLandmarkChapterIndexes(
  orderedChapterIndexes: readonly number[],
  arcs: readonly DeconArc[],
  highlightCountByChapter?: ReadonlyMap<number, number>,
  maxRows = DECON_P5_FULL_HEADING_TABLE_MAX,
): number[] {
  const validSet = new Set(orderedChapterIndexes);
  const picked = new Set<number>();
  const add = (idx: number) => {
    if (validSet.has(idx)) picked.add(idx);
  };

  for (const idx of orderedChapterIndexes.slice(0, 3)) add(idx);
  for (const idx of orderedChapterIndexes.slice(-3)) add(idx);

  for (const arc of arcs) {
    add(arc.fromChapter);
    add(arc.toChapter);
    const inArc = orderedChapterIndexes.filter(
      (ci) => ci >= arc.fromChapter && ci <= arc.toChapter,
    );
    if (inArc.length > 0) {
      let peak = inArc[Math.floor(inArc.length / 2)]!;
      if (highlightCountByChapter && highlightCountByChapter.size > 0) {
        let bestCount = -1;
        for (const ci of inArc) {
          const c = highlightCountByChapter.get(ci) ?? 0;
          if (c > bestCount) {
            bestCount = c;
            peak = ci;
          }
        }
      }
      add(peak);
    }
  }

  const sorted = [...picked].sort((a, b) => a - b);
  if (sorted.length <= maxRows) return sorted;

  const trimmed = new Set<number>();
  for (let i = 0; i < maxRows; i += 1) {
    const pos = Math.round((i * (sorted.length - 1)) / Math.max(1, maxRows - 1));
    trimmed.add(sorted[pos]!);
  }
  return [...trimmed].sort((a, b) => a - b);
}

/** Render full heading table when `headings.size <= 120`, else arc directory + subset table. */
export function renderDeconHeadingTableForScale(args: {
  headings: ReadonlyMap<number, ChapterHeadingInfo>;
  orderedChapterIndexes: readonly number[];
  arcs: readonly DeconArc[];
  mode: 'full' | 'group' | 'synthesis';
  groupArcs?: readonly DeconArc[];
  highlightCountByChapter?: ReadonlyMap<number, number>;
}): string {
  const { headings, mode } = args;
  const fullHeader =
    '【章节章标对照表（提到任何一章时，引用必须照抄此表里的章标原词；禁止按内部序号自行推算章号）】';
  if (headings.size <= DECON_P5_FULL_HEADING_TABLE_MAX) {
    return [fullHeader, ...[...headings.values()].map((info) => `- ${info.label}`)].join('\n');
  }

  const dir = renderDeconArcDirectory(args.arcs, headings);
  if (mode === 'group' && args.groupArcs && args.groupArcs.length > 0) {
    const lines = ['【本组章节章标对照表（引用本组章节时照抄原词；跨组只参考弧级目录）】'];
    for (const [ci, info] of headings) {
      if (args.groupArcs.some((a) => ci >= a.fromChapter && ci <= a.toChapter)) {
        lines.push(`- ${info.label}`);
      }
    }
    return `${dir}\n\n${lines.join('\n')}`;
  }

  const landmarks = selectDeconLandmarkChapterIndexes(
    args.orderedChapterIndexes,
    args.arcs,
    args.highlightCountByChapter,
    DECON_P5_FULL_HEADING_TABLE_MAX,
  );
  const lines = [
    `【全书关键地标章对照表（共 ${headings.size} 章，精选 ${landmarks.length} 个开篇/弧首峰末/结局节点；引用章节时照抄原词）】`,
  ];
  for (const ci of landmarks) {
    const info = headings.get(ci);
    if (info) lines.push(`- ${info.label}`);
  }
  return `${dir}\n\n${lines.join('\n')}`;
}

/** Contiguous greedy grouping by character limit with no hard cap of 5 groups. */
export function splitDeconP5GroupsDynamic(
  contributions: readonly number[],
  limit = DECON_P5_GROUP_CHAR_LIMIT,
): number[][] {
  if (contributions.length === 0) return [];
  const cap = Math.max(1_000, limit);
  const groups: number[][] = [];
  let current: number[] = [];
  let acc = 0;
  for (let i = 0; i < contributions.length; i += 1) {
    const size = Math.max(0, contributions[i] ?? 0);
    if (current.length > 0 && acc + size > cap) {
      groups.push(current);
      current = [];
      acc = 0;
    }
    current.push(i);
    acc += size;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** Count `skipped_error` pass_state rows across the specified pass names for a job. */
export function countDeconSkippedErrorUnits(jobId: string, passes?: readonly string[]): number {
  const filter = passes ? new Set(passes) : null;
  let count = 0;
  for (const row of listDeconPassStates(jobId)) {
    if (row.status !== 'skipped_error') continue;
    if (filter !== null && !filter.has(row.pass)) continue;
    count += 1;
  }
  return count;
}

/** Gentle report header note when chapters were skipped; avoids `第N章` tokens. */
export function formatDeconSkippedReportPrefix(skippedCount: number): string {
  if (skippedCount <= 0) return '';
  return `> 说明：本次拆解已跳过 ${skippedCount} 个异常或受限单元，其余内容分析完整不受影响。\n\n`;
}

/** Build a chapter-index -> highlight count map from p3a labels (or empty map when unavailable). */
export function buildHighlightCountMap(
  labelsByChapter: ReadonlyMap<number, { highlightSpans: readonly unknown[] }>,
): Map<number, number> {
  const out = new Map<number, number>();
  for (const [ci, labels] of labelsByChapter) {
    out.set(ci, labels.highlightSpans.length);
  }
  return out;
}

/** Estimate total draft chars for triggering hierarchical synthesis reduction on non-ACP paths. */
export function shouldReduceP5DraftsByChars(
  drafts: readonly string[],
  limit = DECON_P5_SYNTH_DRAFT_CHAR_LIMIT,
): boolean {
  let total = 0;
  for (const d of drafts) total += d.length;
  return total > limit;
}

/** Extract ordered highlight counts from stats fallback when p3a labels are not loaded. */
export function sumArcStatsForLandmarkNote(stats: DeconStatsPayload | null): number {
  return stats?.arcs.length ?? 0;
}
