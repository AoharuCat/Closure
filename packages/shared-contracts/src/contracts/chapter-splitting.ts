import { MATERIAL_CHAPTER_CONFIDENCE, MATERIAL_CHAPTER_METHODS } from './material';
import type { MaterialChapterConfidence, MaterialChapterMethod } from './material';

// 文档级智能分章器（纯函数、零 LLM/网络/Date/random）。仅识别章起始行，不切章内正文。

/** 章标层级：卷级（卷/部/册/辑、量词前置、正文、上/中/下[部卷册辑]）vs 章级。 */
export type ChapterHeadingTier = 'volume' | 'chapter';

/**
 * 章标格式表条目。`format` 是格式族标签（人读 + matchedFormats 回报——「按什么格式切的」
 * 可解释）；`regex` 一律首尾锚定、对**单行 trim 后文本**（markdown ATX 前缀已剥）整行匹配。
 */
export interface ChapterHeadingPattern {
  id: string;
  regex: RegExp;
  format: string;
  tier: ChapterHeadingTier;
}

/** 汉字数字字族（含大写数字：壹贰叁…；零〇两均在——「第两百零三章」类全兼容）。 */
const HANZI_NUMERAL_CLASS = '一二三四五六七八九十百千万亿零〇两壹贰叁肆伍陆柒捌玖拾佰仟萬';

/** 标题尾（需分隔符族；可选裸章标）。 */
const TITLED_TAIL = '(?:(?:[ \\t　]+|[：:、，,·・.．（][ \\t　]*)(?<title>\\S.*))?$';
/** 标题尾（直接衔接族）。 */
const DIRECT_TAIL = '(?:[ \\t　]*(?<title>\\S.*))?$';
const UNIT_CHARS = [...'卷部章回节集话幕场篇辑册'] as const;

/** 数字系统 × 量词的交叉表（格式族计数主来源）。 */
const NUMERAL_SYSTEMS = [
  { key: 'hanzi', label: '汉字数字', cls: HANZI_NUMERAL_CLASS },
  { key: 'arabic', label: '阿拉伯数字', cls: '0-9' },
  { key: 'fullwidth', label: '全角数字', cls: '０-９' },
] as const;

/** 卷级量词字表：全书命中 ≥3 条章级标题时，独立卷级行不单独切出假章。 */
const VOLUME_UNIT_CHARS: ReadonlySet<string> = new Set(['卷', '部', '册', '辑']);

const p = (
  id: string,
  format: string,
  regex: RegExp,
  tier: ChapterHeadingTier = 'chapter',
): ChapterHeadingPattern => ({ id, format, regex, tier });

/** 第X量词族：12 量词 × 3 数字系统 = 36 条（第X卷/第X部/…/第X册，汉字/阿拉伯/全角各一）。 */
const UNIT_PATTERNS: ChapterHeadingPattern[] = UNIT_CHARS.flatMap((unit) => {
  const tier: ChapterHeadingTier = VOLUME_UNIT_CHARS.has(unit) ? 'volume' : 'chapter';
  return NUMERAL_SYSTEMS.map((sys) =>
    p(
      `di-${unit}-${sys.key}`,
      `第X${unit}·${sys.label}`,
      new RegExp(`^第[${sys.cls}]+${unit}${TITLED_TAIL}`),
      tier,
    ),
  );
});

/** 章标正则库（表驱动，69 格式）。宁多认不漏认，误命中交置信启发式与下游兜底。 */
export const CHAPTER_HEADING_PATTERNS: readonly ChapterHeadingPattern[] = [
  ...UNIT_PATTERNS,
  p(
    'unit-first',
    '卷一·量词前置',
    new RegExp(`^[卷部册集辑][0-9０-９${HANZI_NUMERAL_CLASS}]+${TITLED_TAIL}`),
    'volume',
  ),
  p(
    'bracket-cn',
    '【第X章】',
    new RegExp(`^【第[${HANZI_NUMERAL_CLASS}0-9０-９]+[卷部章回节]】${DIRECT_TAIL}`),
  ),
  p(
    'bracket-ascii',
    '[第X章]',
    new RegExp(`^\\[第[${HANZI_NUMERAL_CLASS}0-9０-９]+[卷部章回节]\\]${DIRECT_TAIL}`),
  ),
  p('xuzhang', '序章', new RegExp(`^序章${TITLED_TAIL}`)),
  p('xuyan', '序言', new RegExp(`^序言${TITLED_TAIL}`)),
  p('qianyan', '前言', new RegExp(`^前言${TITLED_TAIL}`)),
  p('xiemu', '楔子', new RegExp(`^楔子${TITLED_TAIL}`)),
  p('yinzi', '引子', new RegExp(`^引子${TITLED_TAIL}`)),
  p('yinyan', '引言', new RegExp(`^引言${TITLED_TAIL}`)),
  p('xumu', '序幕', new RegExp(`^序幕${TITLED_TAIL}`)),
  p('kaipian', '开篇', new RegExp(`^开篇${TITLED_TAIL}`)),
  p('weisheng', '尾声', new RegExp(`^尾声${TITLED_TAIL}`)),
  p('houji', '后记', new RegExp(`^后记${TITLED_TAIL}`)),
  p('zhongzhang', '终章', new RegExp(`^终章${TITLED_TAIL}`)),
  p('zuizhongzhang', '最终章', new RegExp(`^最终章${TITLED_TAIL}`)),
  p(
    'fanwai',
    '番外（含番外N/番外篇）',
    new RegExp(`^番外(?:[0-9０-９一二三四五六七八九十百]*(?:篇|章)?)?${TITLED_TAIL}`),
  ),
  p(
    'waizhuan',
    '外传',
    new RegExp(`^外传(?:[0-9０-９一二三四五六七八九十百]*(?:篇|章)?)?${TITLED_TAIL}`),
  ),
  p(
    'fulu',
    '附录（含附录A/附录三）',
    new RegExp(`^附录[0-9A-Za-z０-９一二三四五六七八九十]*${TITLED_TAIL}`),
  ),
  p('zhengwen', '正文（正文起卷标记）', new RegExp(`^正文${TITLED_TAIL}`), 'volume'),
  p(
    'chapter-en',
    'Chapter N',
    new RegExp(`^(?:[Cc]hapter|CHAPTER)[ \\t]+[0-9０-９IVXivx]+${TITLED_TAIL}`),
  ),
  p('paren-hanzi', '（一）标题', new RegExp(`^[（(][${HANZI_NUMERAL_CLASS}]+[)）]${DIRECT_TAIL}`)),
  p('paren-arabic', '（1）标题', new RegExp(`^[（(][0-9０-９]+[)）]${DIRECT_TAIL}`)),
  p(
    'cn-dunhao',
    '一、标题（汉字数字加顿号）',
    new RegExp(`^[一二三四五六七八九十百]+、${DIRECT_TAIL}`),
  ),
  p('cn-standalone', '汉字数字独立行', /^[一二三四五六七八九十百千零〇两]{1,6}$/),
  p('num-standalone', '纯数字独立行', /^[0-9０-９]{1,4}$/),
  p('shang-zhong-xia', '上/中/下', /^[上中下]$/),
  p('shang-pian', '上篇/中篇/下篇', new RegExp(`^[上中下][篇部卷册集辑]${TITLED_TAIL}`), 'volume'),
  p(
    'date-cn',
    '2024年3月5日',
    new RegExp(`^[0-9０-９]{4}年[0-9０-９]{1,2}月[0-9０-９]{1,2}日${TITLED_TAIL}`),
  ),
  p('date-iso', '2024-03-05', /^[0-9０-９]{4}[-/／．.][0-9０-９]{1,2}[-/／．.][0-9０-９]{1,2}$/),
  p(
    'date-diary',
    '3月5日（日记体）',
    new RegExp(
      `^[0-9０-９]{1,2}月[0-9０-９]{1,2}日(?:[ \\t\u3000]*(?:星期|周|礼拜)[一二三四五六日天])?${TITLED_TAIL}`,
    ),
  ),
  p('num-dot', '1. 标题（数字加点/顿号独立行）', new RegExp(`^[0-9０-９]+[．.、]${DIRECT_TAIL}`)),
  p('roman-latin', '罗马数字 I/II/III', /^[IVXLCDM]{1,6}$/),
  p('roman-unicode', '罗马数字 Ⅰ/Ⅱ/Ⅲ', /^[ⅠⅡⅢⅣⅤⅥⅦⅧⅨⅩⅪⅫ]{1,3}$/),
];

// ── 行扫描（确定性，无 Date/random）──

export interface LineSpan {
  /** 物理行号（0 起）。 */
  index: number;
  /** 行首偏移（含行首缩进）。 */
  start: number;
  /** 行尾偏移（不含 \n）。 */
  end: number;
  /** trim 后行文本（BOM/空白/行尾 \r 均剥）。 */
  trimmed: string;
}

export function scanLines(text: string): LineSpan[] {
  const lines: LineSpan[] = [];
  let start = 0;
  let index = 0;
  while (start <= text.length) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? text.length : nl;
    lines.push({ index, start, end, trimmed: text.slice(start, end).trim() });
    if (nl === -1) break;
    start = nl + 1;
    index += 1;
  }
  return lines;
}

/** 剥 markdown ATX 标题前缀（`## 第一章` → `第一章`）——md/epub 来源材料的章标同样可识别。 */
function stripAtx(line: string): string {
  return line.replace(/^#{1,6}[ \t]+/, '');
}

const AUX_PATTERN_IDS = new Set(
  'xuzhang xuyan qianyan xiemu yinzi yinyan xumu kaipian weisheng houji zhongzhang zuizhongzhang fanwai waizhuan fulu'.split(
    ' ',
  ),
);

/** 细分动态 tier（区分【第X卷】/【第X章】、上卷/上篇、卷一/集一）。 */
function resolveEffectiveTier(
  pattern: ChapterHeadingPattern,
  stripped: string,
): ChapterHeadingTier {
  if (pattern.id === 'unit-first') return stripped[0] === '集' ? 'chapter' : 'volume';
  if (pattern.id === 'shang-pian') {
    const unit = stripped[1];
    return unit !== undefined && VOLUME_UNIT_CHARS.has(unit) ? 'volume' : 'chapter';
  }
  if (pattern.id === 'bracket-cn' || pattern.id === 'bracket-ascii') {
    const closeIdx = pattern.id === 'bracket-cn' ? stripped.indexOf('】') : stripped.indexOf(']');
    const unit = closeIdx > 0 ? stripped[closeIdx - 1] : undefined;
    return unit !== undefined && VOLUME_UNIT_CHARS.has(unit) ? 'volume' : 'chapter';
  }
  return pattern.tier;
}

/** 整行章标匹配：按表序首个命中返回格式族、标题、层级及是否辅助标题。 */
function matchHeadingLine(
  line: string,
): { format: string; title: string | null; tier: ChapterHeadingTier; isAux: boolean } | null {
  const stripped = stripAtx(line);
  for (const pattern of CHAPTER_HEADING_PATTERNS) {
    const m = pattern.regex.exec(stripped);
    if (m) {
      const title = m.groups?.title?.trim() ?? null;
      return {
        format: pattern.format,
        title: title === '' ? null : title,
        tier: resolveEffectiveTier(pattern, stripped),
        isAux: AUX_PATTERN_IDS.has(pattern.id),
      };
    }
  }
  return null;
}

// ── splitChapters：正则分章 + 置信分级启发式 ──

/** 高置信最小命中数 / 覆盖率下限 / 间距 CV 上限 / 大段游离倍数。 */
export const SPLIT_HIGH_MIN_HITS = 3;
export const SPLIT_HIGH_COVERAGE = 0.95;
export const SPLIT_HIGH_CV_MAX = 0.9;
export const SPLIT_DRIFT_RATIO = 8;

/** 卷首目录块去噪参数：全文前 5% 内连续 ≥5 行短间距（<40 字）标题簇不计入切点与中位数。 */
const TOC_REGION_RATIO = 0.05;
const TOC_CLUSTER_MIN_RUN = 5;
const TOC_CLUSTER_MAX_GAP = 40;

/** 长篇单章漂移宽容校准参数（hits ≥ 20 且离群比例 ≤ 3% 且最大章 ≤ 25× 中位数）。 */
const SPLIT_LONG_BOOK_MIN_HITS = 20;
const SPLIT_LONG_BOOK_OUTLIER_MAX_RATIO = 0.03;
const SPLIT_LONG_BOOK_MAX_GAP_MULTIPLIER = 25;
const SPLIT_LONG_BOOK_MEDIAN_MIN = 500;
const SPLIT_LONG_BOOK_MEDIAN_MAX = 30_000;

interface HeadingHit {
  start: number;
  end: number;
  format: string;
  title: string | null;
  tier: ChapterHeadingTier;
  isAux: boolean;
}

/** 过滤全文前 5% 区间内连续 ≥5 行、间距 <40 字的目录标题簇（保护簇末真实首章/唯一尾章）。 */
function filterTocClusters(hits: readonly HeadingHit[], text: string): HeadingHit[] {
  const textLength = text.length;
  if (hits.length < TOC_CLUSTER_MIN_RUN || textLength === 0) return [...hits];
  const tocLimit = textLength * TOC_REGION_RATIO;
  const drop = new Set<number>();
  let i = 0;
  while (i < hits.length && hits[i].start <= tocLimit) {
    let j = i;
    while (
      j + 1 < hits.length &&
      hits[j + 1].start <= tocLimit &&
      hits[j + 1].start - hits[j].start < TOC_CLUSTER_MAX_GAP
    ) {
      j += 1;
    }
    const lastIsRealChapterStart =
      j > i &&
      (j + 1 < hits.length
        ? hits[j + 1].start - hits[j].start >= TOC_CLUSTER_MAX_GAP &&
          text.slice(hits[j].end, hits[j + 1].start).trim().length > 0
        : text.slice(hits[j - 1].end, hits[j].start).includes('\n\n') &&
          textLength - hits[j].end >= TOC_CLUSTER_MAX_GAP &&
          text.slice(hits[j].end).trim().length > 0);
    const dropEnd = lastIsRealChapterStart ? j - 1 : j;
    const runLen = dropEnd - i + 1;
    if (runLen >= TOC_CLUSTER_MIN_RUN) {
      for (let k = i; k <= dropEnd; k += 1) drop.add(k);
    }
    i = j + 1;
  }
  if (drop.size === 0) return [...hits];
  return hits.filter((_, idx) => !drop.has(idx));
}

/** 卷/章分层：仅当非辅助章级命中 >= 3 且 >= 卷级数时降级卷标（防卷制书含序/尾声/番外误塌缩）。 */
function resolveActiveHeadings(
  text: string,
  hits: readonly HeadingHit[],
): Array<{ start: number; title: string | null; format: string }> {
  let mainChapterCount = 0;
  let volumeCount = 0;
  for (const h of hits) {
    if (h.tier === 'volume') volumeCount += 1;
    else if (!h.isAux) mainChapterCount += 1;
  }
  if (mainChapterCount < SPLIT_HIGH_MIN_HITS || mainChapterCount < volumeCount) {
    return hits.map((h) => ({ start: h.start, title: h.title, format: h.format }));
  }
  const active: Array<{ start: number; title: string | null; format: string }> = [];
  let pendingVolumeStart: number | null = null;
  let pendingVolumeEnd: number | null = null;
  for (const h of hits) {
    if (h.tier === 'volume') {
      if (pendingVolumeStart === null) {
        pendingVolumeStart = h.start;
      } else if (pendingVolumeEnd !== null && text.slice(pendingVolumeEnd, h.start).trim() !== '') {
        pendingVolumeStart = h.start;
      }
      pendingVolumeEnd = h.end;
      continue;
    }
    const absorbVolumePrefix =
      pendingVolumeStart !== null &&
      pendingVolumeEnd !== null &&
      text.slice(pendingVolumeEnd, h.start).trim() === '';
    active.push({
      start: absorbVolumePrefix ? pendingVolumeStart! : h.start,
      title: h.title,
      format: h.format,
    });
    pendingVolumeStart = null;
    pendingVolumeEnd = null;
  }
  return active;
}

/** 分章置信（机器三档；`manual` 是章标记层概念，不进本函数输出）。 */
export type SplitConfidence = 'high' | 'medium' | 'low';

/** 单个材料章 span（半开 [charStart, charEnd)，不含 para 区间）。 */
export interface SplitChapterSpan {
  index: number;
  title: string | null;
  charStart: number;
  charEnd: number;
}
export interface SplitChaptersResult {
  chapters: SplitChapterSpan[];
  confidence: SplitConfidence;
  matchedFormats: string[];
}
/** 文档级正则分章（纯函数；高/中置信直用，低置信交摄取编排阶梯分流）。 */
export function splitChapters(text: string): SplitChaptersResult {
  if (text.trim() === '') {
    return { chapters: [], confidence: 'low', matchedFormats: [] };
  }
  const lines = scanLines(text);
  const rawHits: HeadingHit[] = [];
  for (const line of lines) {
    if (line.trimmed === '') continue;
    const hit = matchHeadingLine(line.trimmed);
    if (!hit) continue;
    rawHits.push({
      start: line.start,
      end: line.end,
      format: hit.format,
      title: hit.title,
      tier: hit.tier,
      isAux: hit.isAux,
    });
  }

  const denoisedHits = filterTocClusters(rawHits, text);
  const activeHeadings = resolveActiveHeadings(text, denoisedHits);
  const headingStarts: number[] = [];
  const headingTitles = new Map<number, string | null>();
  const matchedFormats: string[] = [];
  for (const h of activeHeadings) {
    headingStarts.push(h.start);
    headingTitles.set(h.start, h.title);
    if (!matchedFormats.includes(h.format)) matchedFormats.push(h.format);
  }

  // 边界 = 全文首尾 + 各标题行行首；相邻段纯空白（前导空白/相邻标题已被行界切开的空档）不产章
  const bounds = [...new Set<number>([0, ...headingStarts, text.length])].sort((a, b) => a - b);
  const chapters: SplitChapterSpan[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const charStart = bounds[i];
    const charEnd = bounds[i + 1];
    if (text.slice(charStart, charEnd).trim() === '') continue;
    chapters.push({
      index: chapters.length,
      title: headingTitles.get(charStart) ?? null,
      charStart,
      charEnd,
    });
  }
  return { chapters, confidence: assessConfidence(text, headingStarts), matchedFormats };
}

/**
 * 置信分级（纯代码可解释启发式；章段 = 相邻标题行行首间距 + 末标题到全文末的尾段——尾段
 * 超长同样是漏检信号，纳入游离判定）。长篇（≥20 命中）容忍极少数离群章（≤3% 且 maxGap ≤ 25×
 * 中位数且中位数在 [500, 30_000]），降为 'medium' 而非打入 'low'。
 */
function assessConfidence(text: string, headingStarts: readonly number[]): SplitConfidence {
  const hits = headingStarts.length;
  if (hits < SPLIT_HIGH_MIN_HITS) return 'low';
  const gaps: number[] = [];
  for (let i = 1; i < headingStarts.length; i++) gaps.push(headingStarts[i] - headingStarts[i - 1]);
  gaps.push(text.length - headingStarts[hits - 1]);
  const sorted = [...gaps].sort((a, b) => a - b);
  const median =
    (sorted[Math.floor(sorted.length / 2)] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
  const outlierCount = gaps.filter((g) => g > median * SPLIT_DRIFT_RATIO).length;
  if (outlierCount > 0) {
    const maxGap = sorted[sorted.length - 1];
    if (
      hits >= SPLIT_LONG_BOOK_MIN_HITS &&
      outlierCount / hits <= SPLIT_LONG_BOOK_OUTLIER_MAX_RATIO &&
      maxGap <= median * SPLIT_LONG_BOOK_MAX_GAP_MULTIPLIER &&
      median >= SPLIT_LONG_BOOK_MEDIAN_MIN &&
      median <= SPLIT_LONG_BOOK_MEDIAN_MAX
    ) {
      return 'medium';
    }
    return 'low'; // 系统性大段游离（漏检信号）
  }
  const coverage = 1 - headingStarts[0] / text.length; // 首标题前游离正文占比的补数
  if (coverage < SPLIT_HIGH_COVERAGE) return 'medium';
  const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length;
  const variance = gaps.reduce((s, g) => s + (g - mean) ** 2, 0) / gaps.length;
  if (Math.sqrt(variance) / mean > SPLIT_HIGH_CV_MAX) return 'medium'; // 间距忽长忽短
  return 'high';
}

// ── extractHeadingCandidates：弱模式候选行（LLM 兜底约束消费）──

/** 弱候选行长上限（章标题行几乎不可能超过 30 字——超长行走正文，不进候选浪费预算）。 */
export const HEADING_CANDIDATE_MAX_CHARS = 30;

const NOT_TITLE_ENDINGS = new Set([...'。；，、…—：:,;.）)」』】']);
const THEMATIC_BREAK_RE = /^([-_*])(?:[ \t]*\1){2,}$/;
export interface HeadingCandidate {
  lineIndex: number;
  text: string;
}
/** 弱模式候选行全量枚举（绝不截断）。 */
export function extractHeadingCandidates(text: string): HeadingCandidate[] {
  const lines = scanLines(text);
  const out: HeadingCandidate[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trimmed === '') continue;
    const stripped = stripAtx(line.trimmed);
    if (stripped === '' || stripped.startsWith('<!--') || THEMATIC_BREAK_RE.test(stripped))
      continue;
    if (matchHeadingLine(line.trimmed)) {
      out.push({ lineIndex: line.index, text: stripped });
      continue;
    }
    const isBlockStart = i === 0 || lines[i - 1].trimmed === '';
    if (!isBlockStart) continue;
    if (stripped.length > HEADING_CANDIDATE_MAX_CHARS) continue;
    if (NOT_TITLE_ENDINGS.has(stripped[stripped.length - 1])) continue;
    out.push({ lineIndex: line.index, text: stripped });
  }
  return out;
}

// ── 章标记协议（派生 .md ↔ 登记层，design §2.3）──

/** 章标记（派生 .md 独立行 HTML 注释；method 判别裁决来源）。 */
export interface ChapterMarker {
  index: number;
  title: string | null;
  method: MaterialChapterMethod;
  confidence?: MaterialChapterConfidence;
}
export interface ParsedChapterMarker extends ChapterMarker {
  lineIndex: number;
}
const MARKER_LINE_RE = /^<!--\s*mat-chapter\s+(.*?)\s*-->$/;
function escapeMarkerTitle(title: string): string {
  return title
    .replace(/[\r\n]+/g, ' ')
    .replace(/"/g, '&quot;')
    .replace(/-->/g, '--&gt;');
}
function unescapeMarkerTitle(title: string): string {
  return title.replace(/--&gt;/g, '-->').replace(/&quot;/g, '"');
}
/** 章标记序列化（markers → 独立行注释，\n 连接）。 */
export function serializeChapterMarkers(markers: readonly ChapterMarker[]): string {
  return markers
    .map((m) => {
      const parts = [`index=${m.index}`];
      if (m.title !== null) parts.push(`title="${escapeMarkerTitle(m.title)}"`);
      parts.push(`method=${m.method}`);
      if (m.confidence !== undefined) parts.push(`confidence=${m.confidence}`);
      return `<!-- mat-chapter ${parts.join(' ')} -->`;
    })
    .join('\n');
}

/** 章标记解析（仅认独立行注释；method 缺失/非法 → manual；confidence 非法丢弃）。 */
export function parseChapterMarkers(text: string): ParsedChapterMarker[] {
  const out: ParsedChapterMarker[] = [];
  for (const line of scanLines(text)) {
    if (line.trimmed === '') continue;
    const m = MARKER_LINE_RE.exec(line.trimmed);
    if (!m) continue;
    const attrs = new Map<string, string>();
    const attrRe = /([a-zA-Z]+)\s*=\s*(?:"([^"]*)"|([^\s"=]+))/g;
    let am: RegExpExecArray | null;
    while ((am = attrRe.exec(m[1])) !== null) attrs.set(am[1], am[2] ?? am[3] ?? '');
    const rawTitle = attrs.get('title');
    const title = rawTitle !== undefined && rawTitle !== '' ? unescapeMarkerTitle(rawTitle) : null;
    const parsedIndex = Number.parseInt(attrs.get('index') ?? '', 10);
    const method = parseMarkerMethod(attrs.get('method'));
    const confidence = parseMarkerConfidence(attrs.get('confidence'));
    const marker: ParsedChapterMarker = {
      lineIndex: line.index,
      index: Number.isFinite(parsedIndex) ? parsedIndex : 0,
      title,
      method,
    };
    if (confidence !== undefined) marker.confidence = confidence;
    out.push(marker);
  }
  return out;
}

/** method 缺失/非法 → 'manual'（手写标记 = 人工裁决意图）。 */
function parseMarkerMethod(raw: string | undefined): MaterialChapterMethod {
  return raw !== undefined && (MATERIAL_CHAPTER_METHODS as readonly string[]).includes(raw)
    ? (raw as MaterialChapterMethod)
    : 'manual';
}

/** confidence 非法/缺失 → undefined（可选随行置信，二态纪律）。 */
function parseMarkerConfidence(raw: string | undefined): MaterialChapterConfidence | undefined {
  return raw !== undefined && (MATERIAL_CHAPTER_CONFIDENCE as readonly string[]).includes(raw)
    ? (raw as MaterialChapterConfidence)
    : undefined;
}
