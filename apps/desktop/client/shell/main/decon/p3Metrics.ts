import type {
  DeconArc,
  DeconArcsPayload,
  DeconChapterLabels,
  DeconDistribution,
  DeconFacts,
  DeconJob,
  DeconProgressEvent,
  DeconStatsPayload,
  GenrePlotRulerPreset,
  Material,
  PlotRulerBand,
  PlotRulerProfile,
} from '@closure/shared-contracts';
import {
  DECON_EMOTIONAL_BEATS,
  DECON_HOOK_TYPES,
  DECON_INFO_GAP_TYPES,
  DECON_PLOT_PHASES,
  DECON_TRANSITION_TYPES,
  GENRE_PLOT_RULER_PRESETS,
  GENRE_PLOT_RULER_PRESET_KEYS,
  deconArcsPayloadSchema,
  deconChapterLabelsSchema,
  deconStatsPayloadSchema,
  plotRulerProfileSchema,
  resolveGenrePlotRulerPreset,
} from '@closure/shared-contracts';
import { getDb } from '../db/index';
import {
  getDeconPassState,
  getDeconProduct,
  listDeconChapterFacts,
  listDeconProducts,
  upsertDeconProduct,
} from '../db/closure-decon';
import {
  splitParagraphBlocks,
  stripChapterMarkerLines,
  type MaterialParagraphBlock,
} from '../ipc/toolHandlers/materialIngest';
import {
  DECON_STALE_NOTE,
  checkDeconRunBoundary,
  failDeconUnit,
  loadExtractableMaterial,
  loadRunningDeconJob,
  readDeconDerivedTextFor,
  sha256DeconContent,
  writeDeconPassState,
  type DeconBoundaryStop,
} from './deconRun';
import { decideDeconPassReentry, extractMaterialId, transitionDeconJob } from './deconJob';
import { hashDeconProductOutput } from './p3Label';

// ── E10.3b（task 09-05）W2：P3b 纯代码算数（child B design §2——打标的手 / 算数的账之账）──
//
// 两 unit（product 表 p3b 两行）：
// - **unit='arcs' 弧切分定稿**（弧 = P4/P5 的通读单元）：卷界优先（纯代码扫章 title 的
//   「卷/篇/部」分界词）→ 无卷界退化 P3a arcBoundary 候选聚合（置信阈值 + 相邻合并）→
//   守卫（弧字数目标带 30K-100K——过小并弧 / 过大在候选点拆弧）。
// - **unit='stats' 统计族**（全部可纯代码复算——AC2 同输入两跑同输出）：章字数分布 /
//   爽点段计数+字数分布+间隔 / 钩子 by 11 型 / 转折 by 9 型 / 情绪拍分布 / **infoGap 计数
//   by 6 型（消费 P1b——F-08 不重打）** / 伏笔埋点密度 / 设定段字数分布（维 5 证据 F-09）/
//   铺垫-高潮跨度（钩子 → 其后首个 kernel 事件章距）/ **style_stats**（句长分布 / 对话行
//   占比 / 段落长度分布——纯代码 stylometry，ADR-3 四块之一最小落地，风格维原料）。
//
// **零 LLM**（范式判据 parent design §9 P3 行——打标 LLM / 算数纯代码）：无 LLM 内核依赖、
// 无预算门、无 cost 记账。断点语义同族：done+hash 一致 skip（重算免费但保持幂等面统一——
// 读侧 hash 同基 hashDeconProductOutput）。
//
// expected_downstream_consumers:
// - W3b p4Craft（弧级问题单输入=弧 synopsis 序列+弧计量统计）、p4Style（style_stats 原料）。
// - W4 p5Output（book_reading 骨架/节奏公式输入=弧聚合+统计；scene_annotation 候选=
//   爽点/高潮密度峰）。
// - W6 拆书页（计量面板呈现——stats payload 直读）。

// ── 常量（推测值起步——dogfood 首本标定回调，B design §11 风险②）──

/** 弧字数守卫带下限（R2 计量化：211 万字 ≈ 35-40 段 → ~5-6 万字/段；30K 为并弧阈值推测值）。 */
export const DECON_ARC_MIN_CHARS = 30_000;

/** 弧字数守卫带上限（过大拆弧阈值——推测值，与 DECON_ARC_CHARS=60k 预估中值成带）。 */
export const DECON_ARC_MAX_CHARS = 100_000;

/** arcBoundary 候选置信阈值（切点只认强候选——推测值）。 */
export const DECON_ARC_BOUNDARY_CONFIDENCE = 0.6;

/** 拆弧候选置信阈值（拆点接受弱候选——推测值，低于切点阈值）。 */
export const DECON_ARC_SPLIT_CONFIDENCE = 0.3;

/** 相邻候选合并距离（章距 ≤1 视为同一弧界——留先者）。 */
export const DECON_ARC_ADJACENT_MERGE_CHAPTERS = 1;

/**
 * 卷界章题探测（材料 schema 无显式卷字段——title 正则；「第X卷/X卷/卷X/上下篇」三族词序 +
 * 篇/部同族）。启发式推测值：误命中（如章题恰以「卷宗」起头）由守卫带兜底，dogfood 标定。
 */
const VOL_NUM = '[0-9一二三四五六七八九十百千万零两]+';
export const DECON_VOLUME_TITLE_RE = new RegExp(
  `^(?:第?${VOL_NUM}[卷篇部]|[卷篇部]${VOL_NUM}|[上下][卷篇部])`,
);

/** 对话行探测（style_stats 启发式——含中文引号起的行；推测值 dogfood 标定）。 */
export const DECON_DIALOGUE_MARK_RE = /[「『“]/;

// ── 章字数（干净文本口径——章区间与段落块交集，标记行/空白不计数）──

/**
 * 逐章干净字数（两指针——块与章区间相交长度合计；基面与 buildChapterSegments 同一交集
 * 判定，章字数/分段口径一致）。纯函数。
 */
export function chapterCharCounts(
  blocks: readonly MaterialParagraphBlock[],
  chapters: readonly { charStart: number; charEnd: number }[],
): number[] {
  const counts = new Array<number>(chapters.length).fill(0);
  let base = 0;
  for (let ci = 0; ci < chapters.length; ci++) {
    const { charStart, charEnd } = chapters[ci]!;
    while (base < blocks.length && blocks[base]!.end <= charStart) base += 1;
    let sum = 0;
    for (let j = base; j < blocks.length && blocks[j]!.start < charEnd; j++) {
      const s = Math.max(blocks[j]!.start, charStart);
      const e = Math.min(blocks[j]!.end, charEnd);
      if (e > s) sum += e - s;
    }
    counts[ci] = sum;
  }
  return counts;
}

// ── 弧切分（纯函数——卷界探测 / 候选聚合 / 守卫带）──

/** 弧切分的章最小面（title 参与 title 探测；charStart/charEnd 参与字数）。 */
export interface DeconArcChapterInput {
  index: number;
  title: string | null;
}

/** 卷界切点探测（index>0 的卷题章——首章是书起点非切点；弧 0 卷名经 arcTitleAt 另取）。 */
export function detectVolumeBoundaries(
  chapters: readonly DeconArcChapterInput[],
): Array<{ chapterIndex: number; title: string }> {
  const out: Array<{ chapterIndex: number; title: string }> = [];
  for (const ch of chapters) {
    if (ch.index === 0 || ch.title === null) continue;
    const title = ch.title.trim();
    if (DECON_VOLUME_TITLE_RE.test(title)) out.push({ chapterIndex: ch.index, title });
  }
  return out;
}

interface DeconArcWorkSeg {
  /** 起位置（含——chapters 数组序）。 */
  from: number;
  /** 止位置（不含）。 */
  to: number;
  origin: 'volume' | 'boundary' | 'single';
}

/**
 * 拆弧切点选择：段内（开区间）候选点（置信 ≥ SPLIT 阈值）中选累计字数最接近段半量者；
 * 无候选退而取最接近半量的普通章（确定性 tie-break：位置序取先者）。
 */
function pickArcSplitPosition(
  seg: DeconArcWorkSeg,
  chapterChars: readonly number[],
  candidates: readonly { pos: number; confidence: number }[],
): number {
  const rangeChars = (from: number, to: number): number => {
    let sum = 0;
    for (let i = from; i < to; i++) sum += chapterChars[i] ?? 0;
    return sum;
  };
  const total = rangeChars(seg.from, seg.to);
  const target = total / 2;
  const pool = candidates
    .filter((c) => c.pos > seg.from && c.pos < seg.to && c.confidence >= DECON_ARC_SPLIT_CONFIDENCE)
    .map((c) => c.pos);
  const positions =
    pool.length > 0
      ? pool
      : Array.from({ length: seg.to - seg.from - 1 }, (_, k) => seg.from + 1 + k);
  let best = seg.from + 1;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (const p of positions) {
    const diff = Math.abs(rangeChars(seg.from, p) - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = p;
    }
  }
  return best;
}

/**
 * 弧切分定稿（纯函数——B design §2「弧切分定稿」全算法）：
 * ①卷界优先（title 探测切点）→ ②无卷界退化候选聚合（置信 ≥ 阈值 + 相邻合并留先者）→
 * ③守卫过小并弧（< MIN 并邻，并前优先、弧 0 并后；全书一段不并）→ ④守卫过大拆弧
 * （> MAX 在候选点拆，无候选退半量章）。审计留痕（volumeBoundaries/候选数/并拆计数）——
 * 守卫参数是推测值，dogfood 标定面。
 */
export function segmentDeconArcs(
  chapters: readonly DeconArcChapterInput[],
  chapterChars: readonly number[],
  labels: ReadonlyMap<number, DeconChapterLabels>,
): DeconArcsPayload {
  const n = chapters.length;
  const posByIndex = new Map<number, number>();
  chapters.forEach((c, p) => posByIndex.set(c.index, p));

  const volumeBoundaries = detectVolumeBoundaries(chapters);

  // 全量候选（阈值前——审计 candidatesTotal + 拆点池共用）。
  const allCandidates: Array<{ pos: number; confidence: number }> = [];
  for (const [chapterIndex, l] of labels) {
    const ab = l.arcBoundary;
    if (ab === null || !ab.isCandidate) continue;
    const pos = posByIndex.get(chapterIndex);
    if (pos === undefined || pos === 0) continue; // 章 0 是书起点非切点
    allCandidates.push({ pos, confidence: ab.confidence });
  }
  allCandidates.sort((a, b) => a.pos - b.pos);

  const rangeChars = (from: number, to: number): number => {
    let sum = 0;
    for (let i = from; i < to; i++) sum += chapterChars[i] ?? 0;
    return sum;
  };

  // ①② 切点：卷界优先 → 候选聚合。
  let cutPositions: number[] = [];
  let source: DeconArcsPayload['audit']['source'] = 'single';
  if (volumeBoundaries.length > 0) {
    cutPositions = volumeBoundaries
      .map((b) => posByIndex.get(b.chapterIndex))
      .filter((p): p is number => p !== undefined)
      .sort((a, b) => a - b);
    source = 'volume';
  } else {
    const strong = allCandidates.filter((c) => c.confidence >= DECON_ARC_BOUNDARY_CONFIDENCE);
    const mergedCuts: number[] = [];
    for (const c of strong) {
      const last = mergedCuts[mergedCuts.length - 1];
      if (last !== undefined && c.pos - last <= DECON_ARC_ADJACENT_MERGE_CHAPTERS) continue; // 相邻合并——留先者
      mergedCuts.push(c.pos);
    }
    cutPositions = mergedCuts;
    if (cutPositions.length > 0) source = 'boundary';
  }

  // 初始段。
  const segs: DeconArcWorkSeg[] = [];
  {
    let start = 0;
    for (const p of cutPositions) {
      if (p <= start || p >= n) continue;
      segs.push({ from: start, to: p, origin: source });
      start = p;
    }
    segs.push({ from: start, to: n, origin: source });
  }

  // ③ 守卫过小并弧（并前优先，弧 0 并后；全书一段不并）。
  let arcsMerged = 0;
  for (let i = 0; i < segs.length; ) {
    if (segs.length > 1 && rangeChars(segs[i]!.from, segs[i]!.to) < DECON_ARC_MIN_CHARS) {
      if (i > 0) {
        segs[i - 1]!.to = segs[i]!.to;
        segs.splice(i, 1);
        i -= 1; // 并入后重检（链式小段）
      } else {
        segs[1]!.from = 0;
        segs.splice(0, 1);
      }
      arcsMerged += 1;
    } else {
      i += 1;
    }
  }

  // ④ 守卫过大拆弧（> MAX 在候选点拆；单章段不拆——无可再分位置）。
  let arcsSplit = 0;
  for (let i = 0; i < segs.length; i++) {
    while (
      rangeChars(segs[i]!.from, segs[i]!.to) > DECON_ARC_MAX_CHARS &&
      segs[i]!.to - segs[i]!.from > 1
    ) {
      const cut = pickArcSplitPosition(segs[i]!, chapterChars, allCandidates);
      const head: DeconArcWorkSeg = { from: segs[i]!.from, to: cut, origin: segs[i]!.origin };
      segs.splice(i, 0, head);
      segs[i + 1]!.from = cut;
      arcsSplit += 1;
    }
  }

  const arcTitleAt = (pos: number): string | null => {
    const t = chapters[pos]?.title;
    if (t === null || t === undefined) return null;
    const trimmed = t.trim();
    return DECON_VOLUME_TITLE_RE.test(trimmed) ? trimmed : null;
  };

  const arcs: DeconArc[] = segs.map((s, idx) => ({
    index: idx,
    title: arcTitleAt(s.from),
    fromChapter: chapters[s.from]!.index,
    toChapter: chapters[s.to - 1]!.index,
    chapterCount: s.to - s.from,
    charCount: rangeChars(s.from, s.to),
    origin: s.origin,
  }));

  return {
    arcs,
    audit: {
      source,
      volumeBoundaries,
      candidatesTotal: allCandidates.length,
      candidatesUsed: cutPositions.length,
      arcsMerged,
      arcsSplit,
    },
  };
}

// ── 统计族（纯函数——AC2 可复算）──

/** 数值分布摘要（总体 σ；count=0 全 0——空集约定）。 */
export function deconDistribution(values: readonly number[]): DeconDistribution {
  const n = values.length;
  if (n === 0) return { count: 0, min: 0, avg: 0, max: 0, sigma: 0 };
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  let sum = 0;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
  }
  const avg = sum / n;
  let variance = 0;
  for (const v of values) variance += (v - avg) * (v - avg);
  return { count: n, min, avg, max, sigma: Math.sqrt(variance / n) };
}

/** 全键列齐零计记录（by 型明细分键面——消费者免补键判断）。 */
function zeroRecord(keys: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of keys) out[k] = 0;
  return out;
}

/** 统计族计算输入（chapters 序 = 登记序；chapterChars 与 chapters 平行）。 */
export interface DeconStatsComputeInput {
  chapters: readonly { index: number }[];
  chapterChars: readonly number[];
  labelsByChapter: ReadonlyMap<number, DeconChapterLabels>;
  factsByChapter: ReadonlyMap<number, DeconFacts>;
  arcs: readonly DeconArc[];
  /** 派生 .md 全文（style_stats 基面——内部剥章标记行）。 */
  derivedText: string;
}

/**
 * 统计族计算（纯函数——design §2 统计族全项）。by 型明细住书级（全键列齐）；弧级 = 聚合
 * 计数面 + 章字数分布 + 相位分布。infoGap/伏笔/kernel 消费 P1b facts（F-08）；铺垫-高潮
 * 跨度 = 各钩子章 → 其后首个 kernel 事件章（同章兑现 = 0；无后续 kernel 的钩子不计）。
 */
export function computeDeconStats(input: DeconStatsComputeInput): DeconStatsPayload {
  const { chapters, chapterChars, labelsByChapter, factsByChapter, arcs, derivedText } = input;

  const hooksByType = zeroRecord([...DECON_HOOK_TYPES, 'other']);
  const transitionsByType = zeroRecord([...DECON_TRANSITION_TYPES, 'other']);
  const emotionalBeatsByType = zeroRecord(DECON_EMOTIONAL_BEATS);
  const infoGapByType = zeroRecord(DECON_INFO_GAP_TYPES);

  let highlightCount = 0;
  const highlightCharLens: number[] = [];
  const highlightOrder: Array<{ chapterIndex: number; charStart: number }> = [];
  const expositionCharLens: number[] = [];
  let foreshadowCount = 0;
  const kernelChapters: number[] = [];
  const hookChapters: number[] = [];

  for (let p = 0; p < chapters.length; p++) {
    const ch = chapters[p]!;
    const labels = labelsByChapter.get(ch.index);
    if (labels !== undefined) {
      for (const h of labels.hooks) {
        hooksByType[h.type] = (hooksByType[h.type] ?? 0) + 1;
        hookChapters.push(ch.index);
      }
      for (const t of labels.transitions)
        transitionsByType[t.type] = (transitionsByType[t.type] ?? 0) + 1;
      for (const b of labels.emotionalBeats)
        emotionalBeatsByType[b.beat] = (emotionalBeatsByType[b.beat] ?? 0) + 1;
      highlightCount += labels.highlightSpans.length;
      for (const s of labels.highlightSpans) {
        highlightCharLens.push(s.charEnd - s.charStart);
        highlightOrder.push({ chapterIndex: ch.index, charStart: s.charStart });
      }
      for (const s of labels.expositionSpans) expositionCharLens.push(s.charEnd - s.charStart);
    }
    const facts = factsByChapter.get(ch.index);
    if (facts !== undefined) {
      for (const g of facts.infoGap) infoGapByType[g.type] = (infoGapByType[g.type] ?? 0) + 1;
      foreshadowCount += facts.foreshadowPlanted.length;
      if (facts.events.some((e) => e.kernel === true)) kernelChapters.push(ch.index);
    }
  }

  // 爽点间隔（阅读序——章内按 charStart 稳定排序；间隔 = 章距，同章 = 0）。
  highlightOrder.sort((a, b) => a.chapterIndex - b.chapterIndex || a.charStart - b.charStart);
  const highlightIntervals: number[] = [];
  for (let i = 1; i < highlightOrder.length; i++) {
    highlightIntervals.push(highlightOrder[i]!.chapterIndex - highlightOrder[i - 1]!.chapterIndex);
  }

  // 铺垫-高潮跨度：各钩子章 → 其后首个 kernel 事件章（二分下界）。
  kernelChapters.sort((a, b) => a - b);
  const hookToKernelSpans: number[] = [];
  for (const hc of hookChapters) {
    let lo = 0;
    let hi = kernelChapters.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (kernelChapters[mid]! < hc) lo = mid + 1;
      else hi = mid;
    }
    if (lo < kernelChapters.length) hookToKernelSpans.push(kernelChapters[lo]! - hc);
  }

  const charCount = chapterChars.reduce((sum, v) => sum + v, 0);

  // 弧级统计（聚合计数面——弧区间按章 index 闭区间过滤）。
  const arcStats = arcs.map((arc) => {
    const positions: number[] = [];
    for (let p = 0; p < chapters.length; p++) {
      const idx = chapters[p]!.index;
      if (idx >= arc.fromChapter && idx <= arc.toChapter) positions.push(p);
    }
    const plotPhaseCounts = zeroRecord(DECON_PLOT_PHASES);
    let hookCount = 0;
    let transitionCount = 0;
    let arcHighlightCount = 0;
    let beatCount = 0;
    let infoGapCount = 0;
    let arcForeshadowCount = 0;
    for (const p of positions) {
      const idx = chapters[p]!.index;
      const labels = labelsByChapter.get(idx);
      if (labels !== undefined) {
        hookCount += labels.hooks.length;
        transitionCount += labels.transitions.length;
        arcHighlightCount += labels.highlightSpans.length;
        beatCount += labels.emotionalBeats.length;
        if (labels.plotPhase !== null)
          plotPhaseCounts[labels.plotPhase] = (plotPhaseCounts[labels.plotPhase] ?? 0) + 1;
      }
      const facts = factsByChapter.get(idx);
      if (facts !== undefined) {
        infoGapCount += facts.infoGap.length;
        arcForeshadowCount += facts.foreshadowPlanted.length;
      }
    }
    return {
      index: arc.index,
      fromChapter: arc.fromChapter,
      toChapter: arc.toChapter,
      chapterCount: positions.length,
      charCount: positions.reduce((sum, p) => sum + (chapterChars[p] ?? 0), 0),
      chapterChars: deconDistribution(positions.map((p) => chapterChars[p] ?? 0)),
      hookCount,
      transitionCount,
      highlightCount: arcHighlightCount,
      emotionalBeatCount: beatCount,
      infoGapCount,
      foreshadowPlantedCount: arcForeshadowCount,
      plotPhaseCounts,
    };
  });

  // style_stats（纯代码 stylometry——基面 = 剥章标记行的派生 .md）。
  const clean = stripChapterMarkerLines(derivedText);
  const sentences = clean
    .split(/(?<=[。！？!?…])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const paragraphs = splitParagraphBlocks(clean);
  const nonEmptyLines = clean
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const dialogueLines = nonEmptyLines.filter((l) => DECON_DIALOGUE_MARK_RE.test(l)).length;

  return {
    book: {
      chapterCount: chapters.length,
      charCount,
      chapterChars: deconDistribution(chapterChars),
      highlightCount,
      highlightChars: deconDistribution(highlightCharLens),
      highlightIntervalChapters: deconDistribution(highlightIntervals),
      hooksByType,
      transitionsByType,
      emotionalBeatsByType,
      infoGapByType,
      foreshadowPlantedCount: foreshadowCount,
      foreshadowDensityPer10k: charCount > 0 ? foreshadowCount / (charCount / 10_000) : 0,
      expositionChars: deconDistribution(expositionCharLens),
      hookToKernelChapterSpan: deconDistribution(hookToKernelSpans),
    },
    arcs: arcStats,
    styleStats: {
      sentenceChars: deconDistribution(sentences.map((s) => s.length)),
      paragraphChars: deconDistribution(paragraphs.map((b) => b.end - b.start)),
      dialogueLineRatio: nonEmptyLines.length === 0 ? 0 : dialogueLines / nonEmptyLines.length,
    },
  };
}

// ── P3b 编排（两 unit 顺序跑——arcs → stats；零 LLM 无预算门）──

export interface DeconP3bStats {
  chapters: number;
  arcs: number;
  arcSource: DeconArcsPayload['audit']['source'];
  /** 消费的 p3a product 行数 / P1b facts 行数（观测面）。 */
  labelRows: number;
  factsRows: number;
}

export type DeconP3bResult =
  | { status: 'done'; stats: DeconP3bStats }
  | { status: 'paused'; stats: DeconP3bStats }
  | { status: 'cancelled'; stats: DeconP3bStats }
  | { status: 'capped'; message: string; stats: DeconP3bStats }
  | { status: 'failed'; message: string; stats: DeconP3bStats }
  | { status: 'stale'; message: string };

export interface DeconP3bDeps {
  /** 派生 .md 读取注入（style_stats 基面——缺省生产 readDeconDerivedTextFor；测试注入绕过 fs）。 */
  readDerivedText?: (material: Material) => string | null;
  /** 逐 unit running 进度事件注入（CR-8）。 */
  notify?: (event: DeconProgressEvent) => void;
  /** 材料读重试等待注入（C4-F12——测试零延迟；缺省 ~1s×10 实时钟）。 */
  waitMs?: (ms: number) => Promise<void>;
  now?: () => Date;
}

function emptyStats(chapters: number): DeconP3bStats {
  return { chapters, arcs: 0, arcSource: 'single', labelRows: 0, factsRows: 0 };
}

/** 边界/门停走映射（CR-7——paused/cancelled/stale 如实，其余 failed）。 */
function boundaryToP3bResult(stop: DeconBoundaryStop, stats: DeconP3bStats): DeconP3bResult {
  if (stop.status === 'paused') return { status: 'paused', stats };
  if (stop.status === 'cancelled') return { status: 'cancelled', stats };
  return { status: stop.status, message: stop.message, stats };
}

/**
 * 跑 P3b（pass='p3b'，unit='arcs'|'stats' 两行）。零 LLM：无预算门 / 无 cost 记账。
 * 输入读取：labels 从 product 表读回（p3a 产物——相位序保证先行）、facts 按材料指纹逐章、
 * 章界/字数从 material 行 + 派生 .md。断点重入 per unit（done+hash 一致 skip；重算免费但
 * 保持幂等面统一）；unit 边界感知 pause/cancel（CR-7）；产物 + pass_state done 同事务。
 */
export async function runDeconP3b(jobId: string, deps: DeconP3bDeps = {}): Promise<DeconP3bResult> {
  const now = deps.now ?? (() => new Date());
  const nowIso = (): string => now().toISOString();

  const gate = loadRunningDeconJob(jobId);
  if (!gate.ok) {
    if (gate.stop === 'paused') return { status: 'paused', stats: emptyStats(0) };
    if (gate.stop === 'cancelled' || gate.stop === 'not-found')
      return { status: 'cancelled', stats: emptyStats(0) };
    if (gate.stop === 'stale') return { status: 'stale', message: gate.message };
    return { status: 'failed', message: gate.message, stats: emptyStats(0) };
  }
  const job: DeconJob = gate.job;

  // C4-F12 材料读重试 + C4-F16 写侧（材料级前置失败只 transitionDeconJob——job 行 error 承载）。
  const loaded = await loadExtractableMaterial(extractMaterialId(job.materialRef), {
    waitMs: deps.waitMs,
  });
  if (!loaded.ok) {
    transitionDeconJob(jobId, 'fail', loaded.message);
    return { status: 'failed', message: loaded.message, stats: emptyStats(0) };
  }
  const material = loaded.material;
  const derived = (deps.readDerivedText ?? readDeconDerivedTextFor)(material);
  if (derived === null) {
    const message = '派生 .md 读取失败（缺失或车道不可解析）——无法计算章字数与 style_stats';
    transitionDeconJob(jobId, 'fail', message);
    return { status: 'failed', message, stats: emptyStats(material.chapters.length) };
  }
  if (sha256DeconContent(derived) !== job.derivedHash) {
    transitionDeconJob(jobId, 'stale', DECON_STALE_NOTE);
    return { status: 'stale', message: DECON_STALE_NOTE };
  }
  const blocks = splitParagraphBlocks(derived);
  if (blocks.length === 0) {
    const message = '材料无有效段落（派生 .md 全空白）——不可统计';
    transitionDeconJob(jobId, 'fail', message);
    return { status: 'failed', message, stats: emptyStats(material.chapters.length) };
  }

  const chapterChars = chapterCharCounts(blocks, material.chapters);
  const labelsByChapter = new Map<number, DeconChapterLabels>();
  for (const row of listDeconProducts(jobId, 'p3a')) {
    const parsed = deconChapterLabelsSchema.safeParse(row.payload);
    if (parsed.success) labelsByChapter.set(Number(row.unit), parsed.data);
  }
  const factsByChapter = new Map<number, DeconFacts>();
  for (const row of listDeconChapterFacts(job.materialRef, job.derivedHash)) {
    factsByChapter.set(row.chapterIndex, row.facts);
  }

  const stats: DeconP3bStats = {
    chapters: material.chapters.length,
    arcs: 0,
    arcSource: 'single',
    labelRows: labelsByChapter.size,
    factsRows: factsByChapter.size,
  };

  // ── unit='arcs'：弧切分定稿 ──
  const stopArcs = checkDeconRunBoundary(jobId);
  if (stopArcs !== null) return boundaryToP3bResult(stopArcs, stats);
  deps.notify?.({ jobId, status: 'running', pass: 'p3b', unit: 'arcs' });

  const arcsState = getDeconPassState(jobId, 'p3b', 'arcs');
  const arcsProduct = getDeconProduct(jobId, 'p3b', 'arcs');
  const arcsDecision = decideDeconPassReentry(
    arcsState,
    arcsProduct === null ? null : hashDeconProductOutput(arcsProduct.payload),
  );

  let arcsPayload: DeconArcsPayload | null = null;
  if (arcsDecision === 'skip' && arcsProduct !== null) {
    const stored = deconArcsPayloadSchema.safeParse(arcsProduct.payload);
    if (stored.success) arcsPayload = stored.data;
    // 存量坏行 → 落回重算（DERIVED 可重算面——不 fail）。
  }
  if (arcsPayload === null) {
    writeDeconPassState(jobId, 'p3b', 'arcs', 'running', null, nowIso());
    const computed = segmentDeconArcs(material.chapters, chapterChars, labelsByChapter);
    if (!deconArcsPayloadSchema.safeParse(computed).success) {
      const message = '弧切分产物未过契约校验（内部错误——切分实现与契约漂移，请报告）';
      failDeconUnit(jobId, 'p3b', 'arcs', message, nowIso());
      return { status: 'failed', message, stats };
    }
    const outputHash = hashDeconProductOutput(computed);
    const wrote = getDb().transaction(() => {
      const ok = upsertDeconProduct({
        jobId,
        pass: 'p3b',
        unit: 'arcs',
        payload: computed,
        updatedAt: nowIso(),
      });
      if (ok) {
        writeDeconPassState(
          jobId,
          'p3b',
          'arcs',
          'done',
          { outputRef: 'product:p3b:arcs', outputHash },
          nowIso(),
        );
      }
      return ok;
    })();
    if (!wrote) {
      const message = '弧切分落库被写侧门拒收（内部错误——payload 与契约漂移，请报告）';
      failDeconUnit(jobId, 'p3b', 'arcs', message, nowIso());
      return { status: 'failed', message, stats };
    }
    arcsPayload = computed;
  }
  stats.arcs = arcsPayload.arcs.length;
  stats.arcSource = arcsPayload.audit.source;

  // ── unit='stats'：统计族 ──
  const stopStats = checkDeconRunBoundary(jobId);
  if (stopStats !== null) return boundaryToP3bResult(stopStats, stats);
  deps.notify?.({ jobId, status: 'running', pass: 'p3b', unit: 'stats' });

  const statsState = getDeconPassState(jobId, 'p3b', 'stats');
  const statsProduct = getDeconProduct(jobId, 'p3b', 'stats');
  const statsDecision = decideDeconPassReentry(
    statsState,
    statsProduct === null ? null : hashDeconProductOutput(statsProduct.payload),
  );
  if (statsDecision !== 'skip') {
    writeDeconPassState(jobId, 'p3b', 'stats', 'running', null, nowIso());
    const computed = computeDeconStats({
      chapters: material.chapters,
      chapterChars,
      labelsByChapter,
      factsByChapter,
      arcs: arcsPayload.arcs,
      derivedText: derived,
    });
    if (!deconStatsPayloadSchema.safeParse(computed).success) {
      const message = '统计族产物未过契约校验（内部错误——统计实现与契约漂移，请报告）';
      failDeconUnit(jobId, 'p3b', 'stats', message, nowIso());
      return { status: 'failed', message, stats };
    }
    const outputHash = hashDeconProductOutput(computed);
    const wrote = getDb().transaction(() => {
      const ok = upsertDeconProduct({
        jobId,
        pass: 'p3b',
        unit: 'stats',
        payload: computed,
        updatedAt: nowIso(),
      });
      if (ok) {
        writeDeconPassState(
          jobId,
          'p3b',
          'stats',
          'done',
          { outputRef: 'product:p3b:stats', outputHash },
          nowIso(),
        );
      }
      return ok;
    })();
    if (!wrote) {
      const message = '统计族落库被写侧门拒收（内部错误——payload 与契约漂移，请报告）';
      failDeconUnit(jobId, 'p3b', 'stats', message, nowIso());
      return { status: 'failed', message, stats };
    }
  }

  return { status: 'done', stats };
}

// ── Wave 8A.2：Decon P3 计量 → 自适应节奏标尺 PlotRulerProfile 确定性推导（ADR-3 纯代码零随机）──

/**
 * 拆书 6 型信息差正典词形 → E6 创作引擎 InfoRelease 模式映射单源。
 * 对齐 `creative-fields.ts` 的 6 态信息差枚举，供 Director 默认偏好消费。
 */
export const DECON_INFO_GAP_TO_RELEASE_MODE: Readonly<Record<string, string>> = {
  爽感预期: 'protagonist_advantage',
  信息前置: 'reveal_first',
  悬疑未知: 'sustain_unknown',
  方法预期: 'method_foreseen',
  全知巧合: 'omniscient_coincidence',
  主观误导: 'subjective_mislead',
};

/** 安全限幅（防 NaN/Infinity 透传）。 */
function clampMetric(value: number, floor: number, ceil: number): number {
  if (!Number.isFinite(value)) return floor;
  return Math.min(ceil, Math.max(floor, value));
}

/** 确定性小数舍入（消除 -0）。 */
function roundMetric(value: number, precision: number): number {
  const factor = 10 ** Math.max(0, Math.trunc(precision));
  const rounded = Math.round(value * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

/**
 * 确定性分位数（R-7 线性插值，零随机）。要求 `sorted` 已升序且非空。
 */
export function deterministicPercentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const clampedP = clampMetric(p, 0, 1);
  const pos = (sorted.length - 1) * clampedP;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

/** 分布区间构造选项（含安全上下界、单样本呼吸外展与兜底）。 */
export interface PlotRulerBandOptions {
  floor: number;
  ceil: number;
  precision: number;
  fallback: PlotRulerBand;
  /** 单样本或全等样本时的外展比例（防退化为机械单一死线，默认 0.25）。 */
  spreadRatio?: number;
  /** 单样本或全等样本时的最小绝对半宽（防 0 附近外展为 0，默认 0.1）。 */
  minStep?: number;
  buildVarianceNote?: (ctx: {
    band: { min: number; p25: number; p75: number; max: number };
    sampleCount: number;
    collapsed: boolean;
    usedFallback: boolean;
  }) => string;
}

function finalizePlotRulerBand(
  raw: { min: number; p25: number; p75: number; max: number },
  floor: number,
  ceil: number,
  precision: number,
  varianceNote?: string,
): PlotRulerBand {
  const cMin = roundMetric(clampMetric(raw.min, floor, ceil), precision);
  const cP25 = roundMetric(clampMetric(Math.max(cMin, raw.p25), floor, ceil), precision);
  const cP75 = roundMetric(clampMetric(Math.max(cP25, raw.p75), floor, ceil), precision);
  const cMax = roundMetric(clampMetric(Math.max(cP75, raw.max), floor, ceil), precision);
  const min = cMin;
  const p25 = Math.max(min, cP25);
  const p75 = Math.max(p25, cP75);
  const max = Math.max(p75, cMax);
  return {
    min,
    p25,
    p75,
    max,
    ...(varianceNote !== undefined && varianceNote.trim().length > 0
      ? { variance_note: varianceNote.trim() }
      : {}),
  };
}

function expandCollapsedBandValues(
  center: number,
  floor: number,
  ceil: number,
  precision: number,
  spreadRatio: number,
  minStep: number,
): { min: number; p25: number; p75: number; max: number } {
  const safeCenter = clampMetric(center, floor, ceil);
  const halfOuter = Math.max(minStep, Math.abs(safeCenter) * spreadRatio);
  const halfInner = Math.max(minStep * 0.5, halfOuter * 0.5);
  const raw = {
    min: safeCenter - halfOuter,
    p25: safeCenter - halfInner,
    p75: safeCenter + halfInner,
    max: safeCenter + halfOuter,
  };
  const finalized = finalizePlotRulerBand(raw, floor, ceil, precision);
  return { min: finalized.min, p25: finalized.p25, p75: finalized.p75, max: finalized.max };
}

/**
 * 从实测样本数组确定性构造非均质分布区间 `{ min, p25, p75, max, variance_note }`：
 * - 空样本：回退 `fallback`（不除零、不崩）；
 * - 单样本或全部样本相同：以受控呼吸外展生成非坍缩区间，避免退化为单一均值死线（V3 §3.5.5）；
 * - 多样本：R-7 精确分位数 + 安全限幅 + 单调性不变量 `min <= p25 <= p75 <= max`。
 */
export function computePlotRulerBandFromSamples(
  values: readonly number[],
  opts: PlotRulerBandOptions,
): PlotRulerBand {
  const clean = values.filter((v) => Number.isFinite(v));
  const spreadRatio = opts.spreadRatio ?? 0.25;
  const minStep = opts.minStep ?? 0.1;

  if (clean.length === 0) {
    const base = finalizePlotRulerBand(opts.fallback, opts.floor, opts.ceil, opts.precision);
    const note =
      opts.buildVarianceNote?.({
        band: base,
        sampleCount: 0,
        collapsed: false,
        usedFallback: true,
      }) ?? opts.fallback.variance_note;
    return finalizePlotRulerBand(base, opts.floor, opts.ceil, opts.precision, note);
  }

  const sorted = [...clean].sort((a, b) => a - b);
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;

  if (sorted.length === 1 || last <= first) {
    const expanded = expandCollapsedBandValues(
      first,
      opts.floor,
      opts.ceil,
      opts.precision,
      spreadRatio,
      minStep,
    );
    const note =
      opts.buildVarianceNote?.({
        band: expanded,
        sampleCount: sorted.length,
        collapsed: true,
        usedFallback: false,
      }) ?? `基于 ${sorted.length} 组集中样本并保留弹性呼吸带，避免按单一死线排布`;
    return finalizePlotRulerBand(expanded, opts.floor, opts.ceil, opts.precision, note);
  }

  const raw = {
    min: first,
    p25: deterministicPercentile(sorted, 0.25),
    p75: deterministicPercentile(sorted, 0.75),
    max: last,
  };
  let band = finalizePlotRulerBand(raw, opts.floor, opts.ceil, opts.precision);
  let collapsed = false;
  if (band.max <= band.min) {
    const expanded = expandCollapsedBandValues(
      band.min,
      opts.floor,
      opts.ceil,
      opts.precision,
      spreadRatio,
      minStep,
    );
    band = finalizePlotRulerBand(expanded, opts.floor, opts.ceil, opts.precision);
    collapsed = true;
  }
  const note =
    opts.buildVarianceNote?.({
      band,
      sampleCount: sorted.length,
      collapsed,
      usedFallback: false,
    }) ??
    `基于 ${sorted.length} 组实测采样分布（核心区间 ${band.p25}–${band.p75}，允许在 ${band.min}–${band.max} 间错落变奏）`;
  return finalizePlotRulerBand(band, opts.floor, opts.ceil, opts.precision, note);
}

/**
 * 从已有 `DeconDistribution`（`{ count, min, avg, max, sigma }`）确定性推导非均质分布区间：
 * 当原始采样已聚合成 P3b `DeconStatsPayload` 时，按标准四分位偏距 `0.6745 * sigma`
 * 截断于 `[min, max]` 还原 `[min, p25, p75, max]`（零随机、防单样本/零标准差退化）。
 */
export function computePlotRulerBandFromDistribution(
  dist: DeconDistribution,
  opts: PlotRulerBandOptions,
): PlotRulerBand {
  const spreadRatio = opts.spreadRatio ?? 0.25;
  const minStep = opts.minStep ?? 0.1;

  if (dist.count <= 0 || !Number.isFinite(dist.avg)) {
    const base = finalizePlotRulerBand(opts.fallback, opts.floor, opts.ceil, opts.precision);
    const note =
      opts.buildVarianceNote?.({
        band: base,
        sampleCount: 0,
        collapsed: false,
        usedFallback: true,
      }) ?? opts.fallback.variance_note;
    return finalizePlotRulerBand(base, opts.floor, opts.ceil, opts.precision, note);
  }

  if (dist.count === 1 || dist.max <= dist.min) {
    const expanded = expandCollapsedBandValues(
      dist.avg,
      opts.floor,
      opts.ceil,
      opts.precision,
      spreadRatio,
      minStep,
    );
    const note =
      opts.buildVarianceNote?.({
        band: expanded,
        sampleCount: dist.count,
        collapsed: true,
        usedFallback: false,
      }) ?? `基于 ${dist.count} 组集中采样并保留呼吸裕度，鼓励长短错落`;
    return finalizePlotRulerBand(expanded, opts.floor, opts.ceil, opts.precision, note);
  }

  const spread =
    Number.isFinite(dist.sigma) && dist.sigma > 0
      ? 0.6745 * dist.sigma
      : (dist.max - dist.min) * 0.25;
  const raw = {
    min: dist.min,
    p25: Math.max(dist.min, Math.min(dist.avg, dist.avg - spread)),
    p75: Math.min(dist.max, Math.max(dist.avg, dist.avg + spread)),
    max: dist.max,
  };
  let band = finalizePlotRulerBand(raw, opts.floor, opts.ceil, opts.precision);
  let collapsed = false;
  if (band.max <= band.min) {
    const expanded = expandCollapsedBandValues(
      dist.avg,
      opts.floor,
      opts.ceil,
      opts.precision,
      spreadRatio,
      minStep,
    );
    band = finalizePlotRulerBand(expanded, opts.floor, opts.ceil, opts.precision);
    collapsed = true;
  }
  const note =
    opts.buildVarianceNote?.({ band, sampleCount: dist.count, collapsed, usedFallback: false }) ??
    `基于 ${dist.count} 组实测分布（均值 ${roundMetric(dist.avg, opts.precision)}，核心区间 ${band.p25}–${band.p75}，允许在 ${band.min}–${band.max} 间呼吸变奏）`;
  return finalizePlotRulerBand(band, opts.floor, opts.ceil, opts.precision, note);
}

/** 拆书 P3 计量 → 自适应节奏标尺推导输入。 */
export interface DerivePlotRulerFromDeconInput {
  stats: DeconStatsPayload;
  /** 拆书材料显示名（写入 `sourceDeconTitle` 与 `label`）。 */
  sourceDeconTitle?: string | null;
  /** 来源拆书会话 ID（写入 `sourceRef`）。 */
  jobId?: string;
  /** 可选：P3a 逐章打标明细（存在时启用滑窗分位数采样，提升分布区间精度）。 */
  labelsByChapter?: ReadonlyMap<number, DeconChapterLabels>;
  /** 可选：时间戳（测试确定性注入；默认当前 ISO 时间）。 */
  generatedAt?: string;
  /** 可选：核心节奏公式摘要（留空时由计量特征纯代码合成）。 */
  coreRhythmFormula?: string | null;
}

/** P3 计量摘要（用于 UI 导入预览弹窗透明展示数据依据）。 */
export interface DeconPlotRulerMetricsSummaryData {
  chapterCount: number;
  charCount: number;
  arcCount: number;
  highlightCount: number;
  hookCount: number;
  foreshadowPlantedCount: number;
  foreshadowDensityPer10k: number;
  highlightIntervalAvg: number;
  hookToKernelSpanAvg: number;
  usedChapterSamples: boolean;
}

/** 推荐流派预设对比视图（与 `deconPlotRulerPresetComparisonSchema` 同形）。 */
export interface DeconRecommendedPresetComparison {
  presetKey: string;
  label: string;
  matchReason: 'genre_hint' | 'metrics_similarity';
  similarityScore: number;
  preset: GenrePlotRulerPreset;
}

function sumRecordValues(record: Readonly<Record<string, number>>): number {
  let total = 0;
  for (const value of Object.values(record)) {
    if (Number.isFinite(value) && value > 0) total += value;
  }
  return total;
}

/** 按平滑比值把「压抑/铺垫章数 vs 释放/收获章数」映射至 emotion-verify 的压爽比口径。 */
function computeSmoothedPhaseCompressionRatio(
  compressionCount: number,
  releaseCount: number,
): number {
  return ((Math.max(0, compressionCount) + 0.5) / (Math.max(0, releaseCount) + 0.5)) * 0.7;
}

/** 按 7 类情绪拍权重计算压抑-反弹倾向比值（无有效拍时返回 null）。 */
function computeEmotionalBeatCompressionRatio(
  beats: Readonly<Record<string, number>>,
): number | null {
  const compressionWeight =
    (beats['下行'] ?? 0) + 0.6 * (beats['拉扯'] ?? 0) + 0.4 * (beats['持续动态'] ?? 0);
  const reboundWeight =
    (beats['上行'] ?? 0) +
    0.6 * (beats['起伏'] ?? 0) +
    0.5 * (beats['层层递进'] ?? 0) +
    0.3 * (beats['推动'] ?? 0);
  if (compressionWeight + reboundWeight <= 0) return null;
  return clampMetric(((compressionWeight + 0.5) / (reboundWeight + 0.5)) * 0.85, 0.2, 2.6);
}

/** 按固定窗口切分逐章标签序列（确定性，尾窗过短时并入末窗防极小分母噪声）。 */
function chunkSortedChapterLabels(
  labelsByChapter: ReadonlyMap<number, DeconChapterLabels>,
): Array<Array<{ chapterIndex: number; labels: DeconChapterLabels }>> {
  const entries = [...labelsByChapter.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([chapterIndex, labels]) => ({ chapterIndex, labels }));
  if (entries.length < 4) return [];

  const chunkSize = entries.length >= 10 ? 10 : Math.max(2, Math.floor(entries.length / 2));
  const chunks: Array<Array<{ chapterIndex: number; labels: DeconChapterLabels }>> = [];
  for (let i = 0; i < entries.length; i += chunkSize) {
    chunks.push(entries.slice(i, i + chunkSize));
  }
  if (
    chunks.length >= 2 &&
    chunks[chunks.length - 1]!.length < Math.max(2, Math.floor(chunkSize / 2))
  ) {
    const tail = chunks.pop()!;
    chunks[chunks.length - 1]!.push(...tail);
  }
  return chunks.length >= 2 ? chunks : [];
}

/** 从 `DeconStatsPayload` 抽取透明计量摘要（供 IPC 响应与 UI 确认预览）。 */
export function summarizeDeconStatsForPlotRuler(
  stats: DeconStatsPayload,
  usedChapterSamples: boolean,
): DeconPlotRulerMetricsSummaryData {
  return {
    chapterCount: stats.book.chapterCount,
    charCount: stats.book.charCount,
    arcCount: stats.arcs.length,
    highlightCount: stats.book.highlightCount,
    hookCount: sumRecordValues(stats.book.hooksByType),
    foreshadowPlantedCount: stats.book.foreshadowPlantedCount,
    foreshadowDensityPer10k: roundMetric(Math.max(0, stats.book.foreshadowDensityPer10k), 2),
    highlightIntervalAvg: roundMetric(Math.max(0, stats.book.highlightIntervalChapters.avg), 2),
    hookToKernelSpanAvg: roundMetric(Math.max(0, stats.book.hookToKernelChapterSpan.avg), 2),
    usedChapterSamples,
  };
}

/**
 * 基于 P3 拆书计量产出（`DeconStatsPayload` + 可选 P3a 逐章打标采样）确定性推导
 * 严格符合 `plotRulerProfileSchema` 的自适应节奏标尺 `PlotRulerProfile`（零随机、防除零/单样本退化）。
 */
export function derivePlotRulerFromDeconMetrics(
  input: DerivePlotRulerFromDeconInput,
): PlotRulerProfile {
  const { stats, labelsByChapter } = input;
  const chapterChunks =
    labelsByChapter && labelsByChapter.size > 0 ? chunkSortedChapterLabels(labelsByChapter) : [];

  // 1. 压爽比分布区间（compressionToReboundRatioBand）：优先弧级相位采样 → 逐章滑窗相位/情绪拍 → 全书情绪拍+离散度
  const arcPhaseRatios: number[] = [];
  for (const arc of stats.arcs) {
    const comp = (arc.plotPhaseCounts['拉仇恨'] ?? 0) + (arc.plotPhaseCounts['积蓄'] ?? 0);
    const rel = (arc.plotPhaseCounts['释放'] ?? 0) + (arc.plotPhaseCounts['落袋为安'] ?? 0);
    if (comp + rel > 0) {
      arcPhaseRatios.push(computeSmoothedPhaseCompressionRatio(comp, rel));
    }
  }

  const chunkPhaseRatios: number[] = [];
  for (const chunk of chapterChunks) {
    let comp = 0;
    let rel = 0;
    const chunkBeats: Record<string, number> = {};
    for (const { labels } of chunk) {
      if (labels.plotPhase === '拉仇恨' || labels.plotPhase === '积蓄') comp += 1;
      else if (labels.plotPhase === '释放' || labels.plotPhase === '落袋为安') rel += 1;
      for (const b of labels.emotionalBeats) {
        chunkBeats[b.beat] = (chunkBeats[b.beat] ?? 0) + 1;
      }
    }
    if (comp + rel > 0) {
      chunkPhaseRatios.push(computeSmoothedPhaseCompressionRatio(comp, rel));
    } else {
      const beatRatio = computeEmotionalBeatCompressionRatio(chunkBeats);
      if (beatRatio !== null) chunkPhaseRatios.push(beatRatio);
    }
  }

  const bookBeatRatio = computeEmotionalBeatCompressionRatio(stats.book.emotionalBeatsByType);
  const ratioSamples =
    chunkPhaseRatios.length >= 2
      ? chunkPhaseRatios
      : arcPhaseRatios.length >= 2
        ? arcPhaseRatios
        : [...arcPhaseRatios, ...(bookBeatRatio !== null ? [bookBeatRatio] : [])];

  // 从爽点间隔/铺垫跨度的离散系数推导单样本呼吸带宽，避免全书同质化。
  const dispersionSource =
    stats.book.highlightIntervalChapters.count >= 2 && stats.book.highlightIntervalChapters.avg > 0
      ? stats.book.highlightIntervalChapters
      : stats.book.hookToKernelChapterSpan.count >= 2 && stats.book.hookToKernelChapterSpan.avg > 0
        ? stats.book.hookToKernelChapterSpan
        : null;
  const derivedSpreadRatio =
    dispersionSource !== null
      ? clampMetric(dispersionSource.sigma / Math.max(0.5, dispersionSource.avg), 0.22, 0.55)
      : 0.35;

  const compressionToReboundRatioBand = computePlotRulerBandFromSamples(ratioSamples, {
    floor: 0.15,
    ceil: 3.0,
    precision: 2,
    spreadRatio: derivedSpreadRatio,
    minStep: 0.12,
    fallback: {
      min: 0.3,
      p25: 0.5,
      p75: 1.2,
      max: 1.8,
      variance_note: '原书缺少相位与情绪拍采样，暂按均衡张弛基准区间兜底',
    },
    buildVarianceNote: ({ band, sampleCount, collapsed, usedFallback }) => {
      if (usedFallback) return '原书缺少相位与情绪拍采样，暂按均衡张弛基准区间兜底';
      if (collapsed) {
        return `基于 ${sampleCount} 组压爽样本外展呼吸带（核心 ${band.p25}–${band.p75}），避免每章按同一压爽比机械排布`;
      }
      return `基于 ${sampleCount} 组拆书压爽采样（核心 ${band.p25}–${band.p75}，允许在 ${band.min}–${band.max} 间交替快爽与深蓄）`;
    },
  });

  // 2. 小故事单元章幅分布区间（unitChapterSpanBand）：优先 hookToKernelChapterSpan（+2 含起收章）→ highlightInterval → arcs
  const unitSpanFallback: PlotRulerBand = {
    min: 3,
    p25: 4,
    p75: 8,
    max: 12,
    variance_note: '原书缺少钩子到核心事件的跨度采样，暂按 3–12 章常规单元弹性带兜底',
  };
  let unitChapterSpanBand: PlotRulerBand;
  if (stats.book.hookToKernelChapterSpan.count > 0) {
    const h2k = stats.book.hookToKernelChapterSpan;
    unitChapterSpanBand = computePlotRulerBandFromDistribution(
      {
        count: h2k.count,
        min: h2k.min + 2,
        avg: h2k.avg + 2,
        max: h2k.max + 2,
        sigma: h2k.sigma,
      },
      {
        floor: 2,
        ceil: 20,
        precision: 0,
        spreadRatio: 0.3,
        minStep: 1,
        fallback: unitSpanFallback,
        buildVarianceNote: ({ band, sampleCount, collapsed }) =>
          collapsed
            ? `由 ${sampleCount} 组钩子→核心事件跨度外展单元章幅（${band.min}–${band.max} 章），鼓励短中长单元交错`
            : `由 ${sampleCount} 组钩子→核心事件实测跨度推导（常见 ${band.p25}–${band.p75} 章，全幅允许 ${band.min}–${band.max} 章错落）`,
      },
    );
  } else if (stats.book.highlightIntervalChapters.count > 0) {
    const hi = stats.book.highlightIntervalChapters;
    unitChapterSpanBand = computePlotRulerBandFromDistribution(
      {
        count: hi.count,
        min: hi.min * 1.5 + 2,
        avg: hi.avg * 1.5 + 2,
        max: hi.max * 1.5 + 2,
        sigma: hi.sigma * 1.5,
      },
      {
        floor: 2,
        ceil: 20,
        precision: 0,
        spreadRatio: 0.3,
        minStep: 1,
        fallback: unitSpanFallback,
        buildVarianceNote: ({ band, sampleCount }) =>
          `无钩子跨度样本，由 ${sampleCount} 组爽点间隔推算单元章幅（核心 ${band.p25}–${band.p75} 章，范围 ${band.min}–${band.max} 章）`,
      },
    );
  } else if (stats.arcs.length > 0) {
    const arcSpans = stats.arcs.map((a) => clampMetric(a.chapterCount, 2, 18));
    unitChapterSpanBand = computePlotRulerBandFromSamples(arcSpans, {
      floor: 2,
      ceil: 20,
      precision: 0,
      spreadRatio: 0.3,
      minStep: 1,
      fallback: unitSpanFallback,
      buildVarianceNote: ({ band, sampleCount }) =>
        `由 ${sampleCount} 段弧章幅折算单元区间（核心 ${band.p25}–${band.p75} 章，范围 ${band.min}–${band.max} 章）`,
    });
  } else {
    unitChapterSpanBand = unitSpanFallback;
  }

  // 3. 每 10 章钩子密度分布区间（hookDensityPer10EpisodesBand）：优先逐章窗口采样 → 弧级采样 → 全书均值外展
  const totalHooks = sumRecordValues(stats.book.hooksByType);
  const chunkHookDensities = chapterChunks.map((chunk) => {
    const hooks = chunk.reduce((sum, item) => sum + item.labels.hooks.length, 0);
    return (hooks / Math.max(1, chunk.length)) * 10;
  });
  const arcHookDensities =
    stats.arcs.length >= 2 && totalHooks > 0
      ? stats.arcs.map((arc) => (arc.hookCount / Math.max(1, arc.chapterCount)) * 10)
      : [];
  const bookHookDensitySamples =
    stats.book.chapterCount > 0 && totalHooks > 0
      ? [(totalHooks / stats.book.chapterCount) * 10]
      : [];
  const hookDensitySamples =
    chunkHookDensities.length >= 2 && chunkHookDensities.some((v) => v > 0)
      ? chunkHookDensities
      : arcHookDensities.length >= 2
        ? arcHookDensities
        : bookHookDensitySamples;

  const hookDensityPer10EpisodesBand = computePlotRulerBandFromSamples(hookDensitySamples, {
    floor: 0.5,
    ceil: 25,
    precision: 1,
    spreadRatio: 0.3,
    minStep: 1,
    fallback: {
      min: 4,
      p25: 6,
      p75: 8,
      max: 10,
      variance_note: '原书未检出钩子打标样本，暂按每 10 章 4–10 钩的常规留白带兜底',
    },
    buildVarianceNote: ({ band, sampleCount, collapsed, usedFallback }) => {
      if (usedFallback) return '原书未检出钩子打标样本，暂按每 10 章 4–10 钩的常规留白带兜底';
      if (collapsed) {
        return `基于 ${sampleCount} 组钩子密度外展弹性带（每 10 章 ${band.p25}–${band.p75} 个），允许过渡章自然收束不强挂钩`;
      }
      return `基于 ${sampleCount} 段窗口实测钩子密度（常见每 10 章 ${band.p25}–${band.p75} 个，全幅 ${band.min}–${band.max} 个）`;
    },
  });

  // 4. 核心卖点最大允许断粮章数（sellingPointMaxStarvationChapters）
  let sellingPointMaxStarvationChapters: number;
  if (stats.book.highlightIntervalChapters.count > 0) {
    sellingPointMaxStarvationChapters = Math.round(
      clampMetric(Math.ceil(stats.book.highlightIntervalChapters.avg * 1.8), 2, 10),
    );
  } else if (stats.book.highlightCount > 0 && stats.book.chapterCount > 0) {
    sellingPointMaxStarvationChapters = Math.round(
      clampMetric(Math.ceil((stats.book.chapterCount / stats.book.highlightCount) * 1.5), 2, 10),
    );
  } else {
    sellingPointMaxStarvationChapters = 4;
  }

  // 5. 万字伏笔埋点密度分布区间（foreshadowDensityPer10kBand）
  const arcForeshadowDensities =
    stats.book.foreshadowPlantedCount > 0
      ? stats.arcs
          .filter((arc) => arc.charCount > 0)
          .map((arc) => arc.foreshadowPlantedCount / (arc.charCount / 10_000))
      : [];
  const foreshadowSamples =
    arcForeshadowDensities.length >= 2
      ? arcForeshadowDensities
      : stats.book.foreshadowDensityPer10k > 0
        ? [stats.book.foreshadowDensityPer10k]
        : [];

  const foreshadowDensityPer10kBand = computePlotRulerBandFromSamples(foreshadowSamples, {
    floor: 0,
    ceil: 15,
    precision: 2,
    spreadRatio: 0.35,
    minStep: 0.3,
    fallback: {
      min: 0.4,
      p25: 0.8,
      p75: 1.8,
      max: 3.0,
      variance_note: '原书未检出显式伏笔埋点，提供保守低密参考区间，可按悬疑强度自由调整',
    },
    buildVarianceNote: ({ band, sampleCount, collapsed, usedFallback }) => {
      if (usedFallback) return '原书未检出显式伏笔埋点，提供保守低密参考区间，可按悬疑强度自由调整';
      if (collapsed) {
        return `按全书万字伏笔密度外展参考带（核心 ${band.p25}–${band.p75}/万字），蓄势卷可加密、收束卷可减密`;
      }
      return `基于 ${sampleCount} 段弧实测万字伏笔密度（常见 ${band.p25}–${band.p75}/万字，全幅 ${band.min}–${band.max}/万字）`;
    },
  });

  // 6. 偏好信息差 Top-3（映射至 E6 规范模式名）
  const infoGapOrder = new Map<string, number>(DECON_INFO_GAP_TYPES.map((k, idx) => [k, idx]));
  const preferredInfoGapModes = Object.entries(stats.book.infoGapByType)
    .filter(([, count]) => Number.isFinite(count) && count > 0)
    .sort(
      (a, b) =>
        b[1] - a[1] ||
        (infoGapOrder.get(a[0]) ?? 99) - (infoGapOrder.get(b[0]) ?? 99) ||
        a[0].localeCompare(b[0]),
    )
    .slice(0, 3)
    .map(([key]) => DECON_INFO_GAP_TO_RELEASE_MODE[key] ?? key)
    .filter((mode, idx, arr) => arr.indexOf(mode) === idx);

  // 7. 情绪蓄水池伴生阈值（与 emotion-verify.ts 语义一致）
  const maxConsecutiveSuppressionChapters = Math.round(
    clampMetric(Math.round(compressionToReboundRatioBand.p75 * 2.6 + 0.8), 2, 6),
  );
  const maxConsecutiveClimaxChapters =
    stats.book.highlightIntervalChapters.count > 0 &&
    stats.book.highlightIntervalChapters.avg <= 1.5
      ? 3
      : 2;
  const minCompressionDip = roundMetric(
    -clampMetric(0.1 + compressionToReboundRatioBand.p25 * 0.18, 0.1, 0.32),
    2,
  );

  const trimmedTitle = input.sourceDeconTitle?.trim() || undefined;
  const trimmedFormula = input.coreRhythmFormula?.trim() || undefined;
  const topBeats = Object.entries(stats.book.emotionalBeatsByType)
    .filter(([, count]) => Number.isFinite(count) && count > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 2)
    .map(([beat]) => beat);
  const synthesizedFormula =
    trimmedFormula ??
    (stats.book.chapterCount > 0
      ? `实测单元 ${unitChapterSpanBand.p25}–${unitChapterSpanBand.p75} 章 · 压爽核心 ${compressionToReboundRatioBand.p25}–${compressionToReboundRatioBand.p75}${topBeats.length > 0 ? ` · 主导情绪拍：${topBeats.join('/')}` : ''} · 卖点断粮上限 ${sellingPointMaxStarvationChapters} 章`
      : undefined);

  const profile: PlotRulerProfile = {
    source: 'decon_derived',
    ...(input.jobId ? { sourceRef: input.jobId } : {}),
    ...(trimmedTitle ? { sourceDeconTitle: trimmedTitle } : {}),
    label: trimmedTitle ? `拆书实测标尺 · 《${trimmedTitle}》` : '拆书实测节奏标尺',
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    compressionToReboundRatioBand,
    unitChapterSpanBand,
    hookDensityPer10EpisodesBand,
    sellingPointMaxStarvationChapters,
    foreshadowDensityPer10kBand,
    ...(preferredInfoGapModes.length > 0 ? { preferredInfoGapModes } : {}),
    ...(synthesizedFormula ? { coreRhythmFormula: synthesizedFormula } : {}),
    maxConsecutiveSuppressionChapters,
    maxConsecutiveClimaxChapters,
    minCompressionDip,
    goldenOpeningMaxNamedChars: 5,
  };

  return plotRulerProfileSchema.parse(profile);
}

function bandMidpoint(band: PlotRulerBand | undefined): number | null {
  if (!band) return null;
  const mid = (band.p25 + band.p75) / 2;
  return Number.isFinite(mid) ? mid : null;
}

/** 计算实测标尺与某个内置流派预设的归一化几何相似度（0–1，确定性纯代码）。 */
function computeProfilePresetSimilarity(
  profile: PlotRulerProfile,
  preset: GenrePlotRulerPreset,
): number {
  const diffs: number[] = [];
  const addDiff = (
    a: number | null | undefined,
    b: number | null | undefined,
    scale: number,
  ): void => {
    if (
      typeof a !== 'number' ||
      typeof b !== 'number' ||
      !Number.isFinite(a) ||
      !Number.isFinite(b) ||
      scale <= 0
    ) {
      return;
    }
    diffs.push(Math.min(1, Math.abs(a - b) / scale));
  };

  addDiff(
    bandMidpoint(profile.compressionToReboundRatioBand),
    bandMidpoint(preset.compressionToReboundRatioBand),
    2.0,
  );
  addDiff(
    bandMidpoint(profile.unitChapterSpanBand),
    bandMidpoint(preset.unitChapterSpanBand),
    12.0,
  );
  addDiff(
    bandMidpoint(profile.hookDensityPer10EpisodesBand),
    bandMidpoint(preset.hookDensityPer10EpisodesBand),
    12.0,
  );
  addDiff(profile.sellingPointMaxStarvationChapters, preset.sellingPointMaxStarvationChapters, 8.0);
  addDiff(
    bandMidpoint(profile.foreshadowDensityPer10kBand),
    bandMidpoint(preset.foreshadowDensityPer10kBand),
    6.0,
  );

  if (diffs.length === 0) return 0.5;
  const meanDiff = diffs.reduce((sum, d) => sum + d, 0) / diffs.length;
  return roundMetric(clampMetric(1 - meanDiff, 0, 1), 2);
}

/**
 * 为拆书实测标尺匹配关联流派预设以供对照：
 * 1. 若调用方传入 `genreHint` 且命中 18 套预设之一，优先返回该流派预设（`matchReason: 'genre_hint'`）；
 * 2. 否则按 5 维节奏中值归一化距离在 18 套内置预设中确定性找出最相近流派（`matchReason: 'metrics_similarity'`）。
 */
export function recommendGenrePlotRulerPreset(
  profile: PlotRulerProfile | null | undefined,
  genreHint?: string | readonly string[] | null,
): DeconRecommendedPresetComparison {
  const hinted = resolveGenrePlotRulerPreset(genreHint);
  if (hinted) {
    return {
      presetKey: hinted.presetKey,
      label: hinted.label,
      matchReason: 'genre_hint',
      similarityScore: profile ? computeProfilePresetSimilarity(profile, hinted) : 1,
      preset: hinted,
    };
  }

  let best = GENRE_PLOT_RULER_PRESETS[GENRE_PLOT_RULER_PRESET_KEYS[0]];
  let bestScore = -1;
  for (const key of GENRE_PLOT_RULER_PRESET_KEYS) {
    const candidate = GENRE_PLOT_RULER_PRESETS[key];
    const score = profile ? computeProfilePresetSimilarity(profile, candidate) : 0.5;
    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }
  return {
    presetKey: best.presetKey,
    label: best.label,
    matchReason: 'metrics_similarity',
    similarityScore: bestScore < 0 ? 0.5 : bestScore,
    preset: best,
  };
}

// ── Wave 8B.2：Decon P3 纯代码「地图层级与换图跨度梯」（零 LLM、确定性复算）──

/** 单个地点实体的全书活跃跨度统计。 */
export interface SpatialPlaceSpanMetric {
  placeName: string;
  firstChapter: number;
  lastChapter: number;
  /** 活跃章跨度（lastChapter - firstChapter + 1）。 */
  activeChapterSpan: number;
  /** 该地点出现的全部章号（升序去重）。 */
  mentionChapters: number[];
  /** 作为当章主导舞台的章号（升序）。 */
  primaryChapters: number[];
  chapterCount: number;
  totalMentions: number;
  /** 在首次成为主导舞台之前的最早铺垫/提及章号（无前兆则省略）。 */
  precursorFirstChapter?: number;
}

/** 聚落舞台阶段（连续主导舞台聚合成的地图阶梯）。 */
export interface SpatialLadderStage {
  stageIndex: number;
  /** 地图层级序号（1 起：仅新开地图递增；旧图回访沿用该旧图首次层级）。 */
  tierRank: number;
  primaryPlace: string;
  /** 本阶段伴生共现地点（按出现频次降序）。 */
  coOccurringPlaces: string[];
  fromChapter: number;
  toChapter: number;
  /** 阶段起止章幅（toChapter - fromChapter + 1）。 */
  chapterSpan: number;
  /** 阶段内实际检出主导地点的章数。 */
  activeChapterCount: number;
  isRevisit: boolean;
  /** 新开地图首次登场前的最早前兆提前章数（首阶段或无前兆省略）。 */
  precursorLeadChapters?: number;
}

/** 新地图前兆引入窗口采样。 */
export interface SpatialMapPrecursorSignal {
  placeName: string;
  precursorChapter: number;
  stageStartChapter: number;
  leadChapters: number;
  source: 'entity' | 'foreshadow' | 'synopsis_or_event';
}

/** 旧图回访记录。 */
export interface SpatialMapRevisitEvent {
  placeName: string;
  originalEndChapter: number;
  revisitChapters: number[];
}

/** P3 纯代码「地图层级与换图跨度梯」计量产物。 */
export interface SpatialLadderMetrics {
  totalChaptersAnalyzed: number;
  totalChaptersWithPlaces: number;
  totalUniquePlaces: number;
  /** 各地点活跃跨度（按首现章升序、频次降序）。 */
  places: SpatialPlaceSpanMetric[];
  /** 聚落舞台阶段序列（阅读序）。 */
  stages: SpatialLadderStage[];
  /** 阶段切换总次数（stages.length - 1，空/单阶段为 0）。 */
  mapSwitchCount: number;
  /** 切入全新主地图的次数（不含旧图回访）。 */
  newMapSwitchCount: number;
  /** 平均换图章距（相邻阶段起点的章距均值；< 2 阶段为 0）。 */
  avgMapSwitchChapters: number;
  mapSwitchIntervalDistribution: DeconDistribution;
  /** 新地图前兆引入窗口明细。 */
  precursorSignals: SpatialMapPrecursorSignal[];
  /** 新地图前兆引入平均提前章数（无前兆信号为 0）。 */
  avgPrecursorWindowChapters: number;
  precursorWindowDistribution: DeconDistribution;
  /** 已有后续舞台接替的旧主地图数。 */
  completedMapCount: number;
  /** 离开原阶段后在后续章节被再次回访的旧主地图数。 */
  revisitedMapCount: number;
  /** 旧图回访率（revisitedMapCount / completedMapCount，0–1）。 */
  oldMapRevisitRate: number;
  revisitEvents: SpatialMapRevisitEvent[];
}

export type SpatialLadderChapterFactsInput =
  | ReadonlyMap<number, DeconFacts>
  | ReadonlyArray<{ chapterIndex: number; facts: DeconFacts }>;

function normalizeChapterFactsList(
  input: SpatialLadderChapterFactsInput,
): Array<{ chapterIndex: number; facts: DeconFacts }> {
  const rows: Array<{ chapterIndex: number; facts: DeconFacts }> = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      rows.push({ chapterIndex: item.chapterIndex, facts: item.facts });
    }
  } else {
    for (const [chapterIndex, facts] of (input as ReadonlyMap<number, DeconFacts>).entries()) {
      rows.push({ chapterIndex, facts });
    }
  }
  return rows.sort((a, b) => a.chapterIndex - b.chapterIndex);
}

/**
 * 纯代码计算「地图层级与换图跨度梯」计量指标（零 LLM、确定性可复算）：
 * 1. 地点活跃跨度（首末现章、跨度、主导章与总提及频次）；
 * 2. 聚落舞台阶段聚类（连续主导地点成阶梯，区分新开地图层级与旧图回访）；
 * 3. 平均换图章距（相邻换图起点的章距均值与分布）；
 * 4. 新地图前兆引入窗口（新图正式成为舞台前，在实体/伏笔/概要/事件中的最早提前埋点章距）；
 * 5. 旧图回访率（离开主舞台后被后续章节重访的旧地图占比）。
 */
export function computeSpatialLadderMetrics(
  chapterFactsInput: SpatialLadderChapterFactsInput,
): SpatialLadderMetrics {
  const rows = normalizeChapterFactsList(chapterFactsInput);

  interface PlaceAccumulator {
    placeName: string;
    firstChapter: number;
    lastChapter: number;
    mentionChapters: Set<number>;
    primaryChapters: number[];
    totalMentions: number;
  }

  const placeMap = new Map<string, PlaceAccumulator>();
  const chapterPlaceCounts = new Map<number, Map<string, number>>();
  let totalChaptersWithPlaces = 0;

  for (const { chapterIndex, facts } of rows) {
    const counts = new Map<string, number>();
    for (const entity of facts.entities) {
      if (entity.type !== 'place') continue;
      const name = entity.name.trim();
      if (!name) continue;
      counts.set(name, (counts.get(name) ?? 0) + 1);

      let acc = placeMap.get(name);
      if (!acc) {
        acc = {
          placeName: name,
          firstChapter: chapterIndex,
          lastChapter: chapterIndex,
          mentionChapters: new Set<number>(),
          primaryChapters: [],
          totalMentions: 0,
        };
        placeMap.set(name, acc);
      }
      if (chapterIndex < acc.firstChapter) acc.firstChapter = chapterIndex;
      if (chapterIndex > acc.lastChapter) acc.lastChapter = chapterIndex;
      acc.mentionChapters.add(chapterIndex);
      acc.totalMentions += 1;
    }
    if (counts.size > 0) {
      totalChaptersWithPlaces += 1;
      chapterPlaceCounts.set(chapterIndex, counts);
    }
  }

  // Determine primary place per chapter (highest mention count; tie-break: earlier firstChapter, then name)
  const chapterPrimaryList: Array<{
    chapterIndex: number;
    primaryPlace: string;
    allPlaces: string[];
  }> = [];
  for (const { chapterIndex } of rows) {
    const counts = chapterPlaceCounts.get(chapterIndex);
    if (!counts || counts.size === 0) continue;
    const ranked = [...counts.entries()].sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      const firstA = placeMap.get(a[0])!.firstChapter;
      const firstB = placeMap.get(b[0])!.firstChapter;
      if (firstA !== firstB) return firstA - firstB;
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });
    const primaryPlace = ranked[0]![0];
    placeMap.get(primaryPlace)!.primaryChapters.push(chapterIndex);
    chapterPrimaryList.push({
      chapterIndex,
      primaryPlace,
      allPlaces: ranked.map(([name]) => name),
    });
  }

  // Build contiguous spatial stages (map ladder)
  interface RawStage {
    primaryPlace: string;
    fromChapter: number;
    toChapter: number;
    activeChapterCount: number;
    coCounts: Map<string, number>;
    isRevisit: boolean;
    tierRank: number;
  }

  const rawStages: RawStage[] = [];
  const tierRankByPlace = new Map<string, number>();
  let nextTierRank = 1;

  for (const item of chapterPrimaryList) {
    const prev = rawStages[rawStages.length - 1];
    if (prev && prev.primaryPlace === item.primaryPlace) {
      prev.toChapter = item.chapterIndex;
      prev.activeChapterCount += 1;
      for (const p of item.allPlaces) {
        if (p !== prev.primaryPlace) {
          prev.coCounts.set(p, (prev.coCounts.get(p) ?? 0) + 1);
        }
      }
      continue;
    }
    const existingRank = tierRankByPlace.get(item.primaryPlace);
    const isRevisit = existingRank !== undefined;
    const tierRank = isRevisit ? existingRank : nextTierRank++;
    if (!isRevisit) tierRankByPlace.set(item.primaryPlace, tierRank);

    const coCounts = new Map<string, number>();
    for (const p of item.allPlaces) {
      if (p !== item.primaryPlace) coCounts.set(p, 1);
    }
    rawStages.push({
      primaryPlace: item.primaryPlace,
      fromChapter: item.chapterIndex,
      toChapter: item.chapterIndex,
      activeChapterCount: 1,
      coCounts,
      isRevisit,
      tierRank,
    });
  }

  // Detect new-map precursor introduction windows (earliest mention before stage start)
  const precursorSignals: SpatialMapPrecursorSignal[] = [];
  const precursorByPlace = new Map<string, SpatialMapPrecursorSignal>();

  for (let i = 1; i < rawStages.length; i += 1) {
    const stage = rawStages[i]!;
    if (stage.isRevisit) continue;
    const targetName = stage.primaryPlace;
    let found: SpatialMapPrecursorSignal | null = null;

    for (const { chapterIndex, facts } of rows) {
      if (chapterIndex >= stage.fromChapter) break;
      const inEntity = facts.entities.some(
        (e) => e.type === 'place' && e.name.trim() === targetName,
      );
      if (inEntity) {
        found = {
          placeName: targetName,
          precursorChapter: chapterIndex,
          stageStartChapter: stage.fromChapter,
          leadChapters: stage.fromChapter - chapterIndex,
          source: 'entity',
        };
        break;
      }
      const inForeshadow = facts.foreshadowPlanted.some((f) => f.hint.includes(targetName));
      if (inForeshadow) {
        found = {
          placeName: targetName,
          precursorChapter: chapterIndex,
          stageStartChapter: stage.fromChapter,
          leadChapters: stage.fromChapter - chapterIndex,
          source: 'foreshadow',
        };
        break;
      }
      const inSynopsisOrEvent =
        facts.synopsis.includes(targetName) ||
        facts.events.some((ev) => ev.what.includes(targetName));
      if (inSynopsisOrEvent) {
        found = {
          placeName: targetName,
          precursorChapter: chapterIndex,
          stageStartChapter: stage.fromChapter,
          leadChapters: stage.fromChapter - chapterIndex,
          source: 'synopsis_or_event',
        };
        break;
      }
    }

    if (found) {
      precursorSignals.push(found);
      precursorByPlace.set(targetName, found);
    }
  }

  const stages: SpatialLadderStage[] = rawStages.map((s, idx) => {
    const precursor = !s.isRevisit ? precursorByPlace.get(s.primaryPlace) : undefined;
    const coOccurringPlaces = [...s.coCounts.entries()]
      .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, 6)
      .map(([name]) => name);
    return {
      stageIndex: idx,
      tierRank: s.tierRank,
      primaryPlace: s.primaryPlace,
      coOccurringPlaces,
      fromChapter: s.fromChapter,
      toChapter: s.toChapter,
      chapterSpan: s.toChapter - s.fromChapter + 1,
      activeChapterCount: s.activeChapterCount,
      isRevisit: s.isRevisit,
      ...(precursor ? { precursorLeadChapters: precursor.leadChapters } : {}),
    };
  });

  // Map-switch chapter intervals
  const switchIntervals: number[] = [];
  for (let i = 1; i < stages.length; i += 1) {
    switchIntervals.push(Math.max(0, stages[i]!.fromChapter - stages[i - 1]!.fromChapter));
  }
  const mapSwitchIntervalDistribution = deconDistribution(switchIntervals);
  const avgMapSwitchChapters = roundMetric(mapSwitchIntervalDistribution.avg, 2);

  // Precursor window distribution
  const precursorWindowDistribution = deconDistribution(
    precursorSignals.map((p) => p.leadChapters),
  );
  const avgPrecursorWindowChapters = roundMetric(precursorWindowDistribution.avg, 2);

  // Old-map revisit rate: among distinct primary maps that have finished their initial stage
  // before a later stage begins, how many reappear in chapters after their initial stage ended?
  const initialStageEndByPlace = new Map<string, number>();
  for (let i = 0; i < stages.length - 1; i += 1) {
    const s = stages[i]!;
    if (!s.isRevisit && !initialStageEndByPlace.has(s.primaryPlace)) {
      initialStageEndByPlace.set(s.primaryPlace, s.toChapter);
    }
  }
  const revisitEvents: SpatialMapRevisitEvent[] = [];
  for (const [placeName, originalEndChapter] of initialStageEndByPlace.entries()) {
    const acc = placeMap.get(placeName);
    if (!acc) continue;
    const laterChapters = [...acc.mentionChapters]
      .filter((ci) => ci > originalEndChapter)
      .sort((a, b) => a - b);
    if (laterChapters.length > 0) {
      revisitEvents.push({
        placeName,
        originalEndChapter,
        revisitChapters: laterChapters,
      });
    }
  }
  const completedMapCount = initialStageEndByPlace.size;
  const revisitedMapCount = revisitEvents.length;
  const oldMapRevisitRate =
    completedMapCount > 0 ? roundMetric(revisitedMapCount / completedMapCount, 3) : 0;

  const places: SpatialPlaceSpanMetric[] = [...placeMap.values()]
    .map((acc) => {
      const mentionChapters = [...acc.mentionChapters].sort((a, b) => a - b);
      const precursor = precursorByPlace.get(acc.placeName);
      return {
        placeName: acc.placeName,
        firstChapter: acc.firstChapter,
        lastChapter: acc.lastChapter,
        activeChapterSpan: acc.lastChapter - acc.firstChapter + 1,
        mentionChapters,
        primaryChapters: [...acc.primaryChapters].sort((a, b) => a - b),
        chapterCount: mentionChapters.length,
        totalMentions: acc.totalMentions,
        ...(precursor ? { precursorFirstChapter: precursor.precursorChapter } : {}),
      };
    })
    .sort(
      (a, b) =>
        a.firstChapter - b.firstChapter ||
        b.totalMentions - a.totalMentions ||
        a.placeName.localeCompare(b.placeName),
    );

  return {
    totalChaptersAnalyzed: rows.length,
    totalChaptersWithPlaces,
    totalUniquePlaces: places.length,
    places,
    stages,
    mapSwitchCount: Math.max(0, stages.length - 1),
    newMapSwitchCount: stages.filter((s, idx) => idx > 0 && !s.isRevisit).length,
    avgMapSwitchChapters,
    mapSwitchIntervalDistribution,
    precursorSignals,
    avgPrecursorWindowChapters,
    precursorWindowDistribution,
    completedMapCount,
    revisitedMapCount,
    oldMapRevisitRate,
    revisitEvents,
  };
}

/** 纯代码格式化「地图层级与换图跨度梯」摘要（供 P4/P5 注入与 spatial_ladder 手艺卡渲染）。 */
export function formatSpatialLadderSummary(
  metrics: SpatialLadderMetrics,
  chapterLabel: (chapterIndex: number) => string = (ci) => `第${ci + 1}章`,
): string {
  if (metrics.totalUniquePlaces === 0) {
    return '（未在 P1b 事实层检出明确地点实体，暂无地图层级与换图跨度统计）';
  }
  const lines: string[] = [
    `- 地点概览：检出 ${metrics.totalUniquePlaces} 处地点（覆盖 ${metrics.totalChaptersWithPlaces}/${metrics.totalChaptersAnalyzed} 章），聚落舞台阶段 ${metrics.stages.length} 段（新开地图 ${metrics.newMapSwitchCount} 次，总换图 ${metrics.mapSwitchCount} 次）`,
    `- 平均换图章距：${metrics.mapSwitchCount > 0 ? `${metrics.avgMapSwitchChapters} 章（最小 ${metrics.mapSwitchIntervalDistribution.min} / 最大 ${metrics.mapSwitchIntervalDistribution.max}）` : '单舞台未换图'}`,
    `- 新地图前兆引入窗口：${metrics.precursorSignals.length > 0 ? `均值提前 ${metrics.avgPrecursorWindowChapters} 章（检出 ${metrics.precursorSignals.length} 处前兆埋点）` : '未检出显式跨章前兆提及'}`,
    `- 旧图回访率：${Math.round(metrics.oldMapRevisitRate * 100)}%（${metrics.revisitedMapCount}/${metrics.completedMapCount} 个已离场主地图在后续章节被回访）`,
  ];
  if (metrics.stages.length > 0) {
    lines.push('聚落舞台阶梯：');
    for (const s of metrics.stages.slice(0, 16)) {
      const range =
        s.fromChapter === s.toChapter
          ? chapterLabel(s.fromChapter)
          : `${chapterLabel(s.fromChapter)}–${chapterLabel(s.toChapter)}`;
      const tag = s.isRevisit ? '旧图回访' : `第 ${s.tierRank} 阶新图`;
      const lead =
        s.precursorLeadChapters !== undefined ? `，前兆提前 ${s.precursorLeadChapters} 章` : '';
      const co =
        s.coOccurringPlaces.length > 0
          ? `（伴生：${s.coOccurringPlaces.slice(0, 3).join('、')}）`
          : '';
      lines.push(
        `  - 阶段 ${s.stageIndex + 1} [${tag}] ${s.primaryPlace}（${range}，跨 ${s.chapterSpan} 章${lead}）${co}`,
      );
    }
  }
  return lines.join('\n');
}
