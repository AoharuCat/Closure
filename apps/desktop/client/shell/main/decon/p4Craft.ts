import { mkdirSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  craftCardCategorySchema,
  deconArcsPayloadSchema,
  deconChapterLabelsSchema,
  deconFindingsSchema,
  deconStatsPayloadSchema,
  normalizeCraftDocType,
  utf8ByteLength,
  type CraftKbRatingScope,
  type DeconArc,
  type DeconChapterLabels,
  type DeconCraftDimensionId,
  type DeconFacts,
  type DeconFindings,
  type DeconJob,
  type DeconProgressEvent,
  type DeconSpan,
  type DeconStatsPayload,
  type Material,
} from '@closure/shared-contracts';
import { getDb } from '../db/index';
import {
  getDeconDictionary,
  getDeconPassState,
  getDeconProduct,
  listDeconChapterFacts,
  listDeconProducts,
  upsertDeconProduct,
} from '../db/closure-decon';
import { getLogger } from '../logger';
import { mapChaptersToBlockRanges } from '../ipc/toolHandlers/materialParagraphMap';
import {
  splitParagraphBlocks,
  type MaterialParagraphBlock,
} from '../ipc/toolHandlers/materialIngest';
import {
  DECON_STALE_NOTE,
  capDeconUnit,
  checkDeconRunBoundary,
  failDeconUnit,
  loadExtractableMaterial,
  loadRunningDeconJob,
  readDeconDerivedTextFor,
  runDeconLlmCall,
  sha256DeconContent,
  writeDeconPassState,
  type DeconBoundaryStop,
} from './deconRun';
import {
  buildChapterHeadings as buildDeconChapterHeadings,
  chapterShortLabel as deconChapterShortLabel,
  chapterFullLabel as deconChapterFullLabel,
  joinChapterShortLabels as joinDeconChapterShortLabels,
} from '../db/chapterHeadings';
import {
  anonymizeDeconCraftText,
  buildDeconStaticPrefixPrompt,
  getDeconLlmCore,
  parseJsonObjectSlice,
  verifyDeconExampleQuotes,
  type DeconGenerateText,
  type DeconNamedEntityRef,
} from './deconLlmCore';
import {
  DECON_ACP_CHUNK_MAX_UTF8_BYTES,
  isDeconSlotAntigravityAcp,
  runDeconP4AdaptiveBisect,
  shouldTriggerDeconAdaptiveSplit,
  splitDeconArcGroupsByUtf8Bytes,
} from './deconAcpBudget';
import { DECON_HUOKE_CHAPTER_WINDOW } from './deconBudget';
import { decideDeconPassReentry, extractMaterialId, transitionDeconJob } from './deconJob';
import { buildDeconAnchor, isQuoteInSpan, type DeconParaRange } from './p1Extract';
import { hashDeconProductOutput } from './p3Label';
import {
  computeSpatialLadderMetrics,
  formatSpatialLadderSummary,
  type SpatialLadderMetrics,
} from './p3Metrics';
import { DECON_P4_GRANULARITY, buildDeconP4SystemPrompt } from './p4Questionnaires';
import { getCraftKbUserDir } from '../db/craftKbPaths';
import { normalizeCraftRatingScope } from '../db/craftMd';
import { reindexCraftDoc } from '../db/closureCraftIndexer';
import { isSafePath } from '../ipc/pathGuard';

// 单源在 deconBudget（CR-1——预估与章级 unit 集共消费；此处再导出保既有 import 面不破）。
export { DECON_HUOKE_CHAPTER_WINDOW };

// ── E10.3b + W3A: P4 手艺层 runner（Prefix Cache / 句界自适应二分 / 逐字引文核验 / 规则去名）──

// ── 常量（推测值起步——dogfood 首本标定）──

/** 每单元 findings 输出 token 预算（独立核算——E10.2a CR-2 纪律）：~40 条 × 150-200 tokens。 */
export const DECON_P4_FINDINGS_MAX_TOKENS = 8_192;

/** 每单元条目数上限（幻觉闸门族——超限 unit 失败诚实挂起，不静默截断）。 */
export const DECON_P4_MAX_FINDINGS_PER_UNIT = 40;

/** 弧级输入字符上限（sansheng 分组纪律——超限拆组）。 */
export const DECON_P4_ARC_INPUT_CHAR_LIMIT = 80_000;

/** 弧分组数量钳制带（sansheng：3-5 组 ≤80K 字组内蒸馏）。 */
export const DECON_P4_ARC_GROUP_MIN = 3;
export const DECON_P4_ARC_GROUP_MAX = 5;

/** 弧聚合引文单条字符上限（事实 span 切原文的截断——硬切不加省略号，保引文子串可核验）。 */
export const DECON_P4_ARC_QUOTE_CHAR_CAP = 80;

/** 出场退场表行数上限（弧注入体量闸——超出截断计数留痕）。 */
export const DECON_P4_APPEARANCE_CAP = 40;

/** 同类场景聚类的实体集 Jaccard 阈值（纯代码候选——变奏判断归 LLM）。 */
export const DECON_SCENE_CLUSTER_JACCARD = 0.6;

// ── 锚定窗口（可引用的原文段落区间——findings 证据的合法性域）──

/** 一个可引用窗口：全局块号半开区间 + 所属章（span 映射的 chapterIndex 来源）。 */
export interface DeconP4AnchorWindow {
  blockStart: number;
  blockEnd: number;
  chapterIndex: number;
}

// ── LLM 输出契约解析（W3a DECON_P4_*_OUTPUT_CONTRACT 的对侧——条目级容错）──

/** findings 条目（锚定核验前的 LLM 原始形态——paraRange+quote）。 */
export interface DeconRawFindingItem {
  insight: string;
  elaboration: string;
  evidence: Array<{ paraRange: DeconParaRange; quote: string }>;
  craftHint: { category?: string; termHint?: string; tags?: string[] } | null;
}

export interface DeconP4FindingsResponse {
  findings: DeconRawFindingItem[];
  synthesis: string;
}

/**
 * 解析问题单应答（条目级容错，mirror p3Label parseDeconLabelsSegmentResponse）：顶层坏
 * （无 JSON 对象 / findings 非数组且 synthesis 缺失）→ null 整体拒收；条目坏形状（缺
 * insight/elaboration / evidence 全坏 / 坏 paraRange 缺 quote）→ 丢条 + 计数；craftHint 坏
 * 形状或 category 越出 13 大类受控词表 → **hint 置 null 保条**（证据已合法——路由提示坏不
 * 连坐发现本体）+ 计数。
 */
export function parseDeconFindingsResponse(
  raw: string,
): { output: DeconP4FindingsResponse; droppedMalformed: number; itemCount: number } | null {
  const o = parseJsonObjectSlice(raw);
  if (o === null) return null;
  if (!Array.isArray(o.findings) && typeof o.synthesis !== 'string') return null;

  let dropped = 0;
  const takeStr = (v: unknown): string | null =>
    typeof v === 'string' && v.trim().length > 0 ? v : null;
  const takeParaRange = (v: unknown): DeconParaRange | null => {
    if (v === null || typeof v !== 'object') return null;
    const pr = v as Record<string, unknown>;
    if (typeof pr.start !== 'number' || !Number.isInteger(pr.start) || pr.start < 0) return null;
    if (typeof pr.end !== 'number' || !Number.isInteger(pr.end) || pr.end < 0) return null;
    return { start: pr.start, end: pr.end };
  };

  const findings: DeconRawFindingItem[] = [];
  if (Array.isArray(o.findings)) {
    for (const el of o.findings) {
      if (el === null || typeof el !== 'object') {
        dropped += 1;
        continue;
      }
      const r = el as Record<string, unknown>;
      const insight = takeStr(r.insight);
      const elaboration = takeStr(r.elaboration);
      if (insight === null || elaboration === null) {
        dropped += 1;
        continue;
      }
      const evidence: DeconRawFindingItem['evidence'] = [];
      if (Array.isArray(r.evidence)) {
        for (const ev of r.evidence) {
          if (ev === null || typeof ev !== 'object') {
            dropped += 1;
            continue;
          }
          const e = ev as Record<string, unknown>;
          const paraRange = takeParaRange(e.paraRange);
          const quote = takeStr(e.quote);
          if (paraRange === null || quote === null) {
            dropped += 1;
            continue;
          }
          evidence.push({ paraRange, quote });
        }
      }
      if (evidence.length === 0) {
        dropped += 1; // 无可用证据条——整条丢（输出契约 evidence ≥1）
        continue;
      }
      let craftHint: DeconRawFindingItem['craftHint'] = null;
      if (r.craftHint !== null && r.craftHint !== undefined) {
        if (typeof r.craftHint !== 'object') {
          dropped += 1;
        } else {
          const h = r.craftHint as Record<string, unknown>;
          const category = takeStr(h.category);
          const termHint = takeStr(h.termHint);
          const tags = Array.isArray(h.tags)
            ? h.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            : undefined;
          const hasTags = tags !== undefined && tags.length > 0;
          if (category === null && termHint === null && !hasTags) {
            dropped += 1; // 空壳 hint = 坏形状
          } else if (category !== null && !craftCardCategorySchema.safeParse(category).success) {
            dropped += 1; // category 越出 13 大类受控词表——hint 作废保条
          } else {
            craftHint = {
              ...(category !== null ? { category } : {}),
              ...(termHint !== null ? { termHint } : {}),
              ...(hasTags ? { tags } : {}),
            };
          }
        }
      }
      findings.push({ insight, elaboration, evidence, craftHint });
    }
  }

  const synthesis = typeof o.synthesis === 'string' ? o.synthesis : '';
  return { output: { findings, synthesis }, droppedMalformed: dropped, itemCount: findings.length };
}

// ── 章级输入装配（纯函数——章全文 + facts/labels 预注）──

export interface DeconP4ChapterPromptInput {
  derived: string;
  blocks: readonly MaterialParagraphBlock[];
  chapterIndex: number;
  /** 章块范围（buildChapterSegments 的首末段并集——含首不含尾）。 */
  blockStart: number;
  blockEnd: number;
  facts: DeconFacts | null;
  labels: DeconChapterLabels | null;
}

/** 章级 user prompt（章全文【P段号】+ 事实/打标预注——窗口 = 章块范围整体）。 */
export function buildDeconP4ChapterUserPrompt(input: DeconP4ChapterPromptInput): {
  prompt: string;
  windows: readonly DeconP4AnchorWindow[];
} {
  const numbered: string[] = [];
  for (let i = input.blockStart; i < input.blockEnd; i++) {
    numbered.push(`【P${i}】${input.derived.slice(input.blocks[i]!.start, input.blocks[i]!.end)}`);
  }
  const factLines: string[] = [];
  if (input.facts !== null) {
    factLines.push(`- 章概要：${input.facts.synopsis}`);
    for (const e of input.facts.events) {
      factLines.push(
        `- 事件：${e.what}${e.kernel === true ? '〔核心事件〕' : ''}（段落 P${e.span.paraStart}–P${e.span.paraEnd - 1}）`,
      );
    }
    for (const f of input.facts.foreshadowPlanted) {
      factLines.push(`- 伏笔埋点：${f.hint}（段落 P${f.span.paraStart}–P${f.span.paraEnd - 1}）`);
    }
    for (const g of input.facts.infoGap) {
      factLines.push(`- 信息差标注：${g.type}（段落 P${g.span.paraStart}–P${g.span.paraEnd - 1}）`);
    }
  }
  const labelLines: string[] = [];
  if (input.labels !== null) {
    for (const h of input.labels.hooks) {
      labelLines.push(`- 钩子：${h.type}（段落 P${h.span.paraStart}–P${h.span.paraEnd - 1}）`);
    }
    for (const t of input.labels.transitions) {
      labelLines.push(`- 转折：${t.type}（段落 P${t.span.paraStart}–P${t.span.paraEnd - 1}）`);
    }
    for (const b of input.labels.emotionalBeats) {
      labelLines.push(`- 情绪拍：${b.beat}（段落 P${b.span.paraStart}–P${b.span.paraEnd - 1}）`);
    }
    if (input.labels.plotPhase !== null)
      labelLines.push(`- 本章主导相位：${input.labels.plotPhase}`);
    for (const s of input.labels.highlightSpans) {
      labelLines.push(`- 爽点段：段落 P${s.paraStart}–P${s.paraEnd - 1}`);
    }
    for (const s of input.labels.expositionSpans) {
      labelLines.push(`- 设定说明段：段落 P${s.paraStart}–P${s.paraEnd - 1}`);
    }
  }
  const prompt = [
    '【本章正文（【P段落号】标记每段开始；段落号是全文档全局编号）】',
    numbered.join('\n\n'),
    ...(factLines.length > 0
      ? ['', '【本章事实提取（上游产物预注——只解读不重打）】', ...factLines]
      : []),
    ...(labelLines.length > 0
      ? ['', '【本章打标（上游产物预注——只解读不重打）】', ...labelLines]
      : []),
    `（本片段段落号范围 P${input.blockStart}–P${input.blockEnd - 1}；结论的 paraRange 只能引用该范围内实际出现的段落号）`,
  ].join('\n');
  return {
    prompt,
    windows: [
      { blockStart: input.blockStart, blockEnd: input.blockEnd, chapterIndex: input.chapterIndex },
    ],
  };
}

// ── 弧级聚合（纯函数——出场退场表 / 逐字引文窗口 / 同类场景聚类）──

/** 弧级单章块（概要 + 锚定引文——「@P段号」标记可引用窗口）。 */
export interface DeconP4ArcChapterBlock {
  chapterIndex: number;
  text: string;
  windows: readonly DeconP4AnchorWindow[];
}

function sliceQuote(derived: string, span: DeconSpan): string {
  return derived
    .slice(span.charStart, span.charEnd)
    .slice(0, DECON_P4_ARC_QUOTE_CHAR_CAP)
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 弧级单章块装配（事件/伏笔的引文 = facts span 切原文硬截——可引用窗口随行）。纯函数。
 * `chapterLabel` = chapterIndex → 真实章标行（C5——index+1 算术在简介伪章形态下错位，F19）。
 */
export function buildDeconP4ArcChapterBlock(
  ch: { index: number; title: string | null; facts: DeconFacts | null },
  derived: string,
  chapterLabel: (chapterIndex: number) => string,
): DeconP4ArcChapterBlock {
  const windows: DeconP4AnchorWindow[] = [];
  const lines: string[] = [];
  lines.push(
    `${chapterLabel(ch.index)}概要：${ch.facts?.synopsis ?? '（无概要——该章无事实提取行）'}`,
  );
  if (ch.facts !== null) {
    for (const e of ch.facts.events) {
      lines.push(
        `  · 事件：${e.what}${e.kernel === true ? '〔核心〕' : ''}「${sliceQuote(derived, e.span)}」@P${e.span.paraStart}–P${e.span.paraEnd - 1}`,
      );
      windows.push({
        blockStart: e.span.paraStart,
        blockEnd: e.span.paraEnd,
        chapterIndex: e.span.chapterIndex,
      });
    }
    for (const f of ch.facts.foreshadowPlanted) {
      lines.push(
        `  · 伏笔埋点：${f.hint}「${sliceQuote(derived, f.span)}」@P${f.span.paraStart}–P${f.span.paraEnd - 1}`,
      );
      windows.push({
        blockStart: f.span.paraStart,
        blockEnd: f.span.paraEnd,
        chapterIndex: f.span.chapterIndex,
      });
    }
    if (ch.facts.infoGap.length > 0) {
      const gaps = ch.facts.infoGap.map((g) => `${g.type}@P${g.span.paraStart}`).join('、');
      lines.push(`  · 信息差：${gaps}`);
    }
  }
  return { chapterIndex: ch.index, text: lines.join('\n'), windows };
}

/**
 * 出场退场表（弧内实体 → 弧内出现章 + 全书首末章——renshe 等弧级维预注）。纯函数。
 * `chapterLabel` = chapterIndex → 真实章标短标签（C5——F19 章号错位根治；多章并排走
 * joinDeconChapterShortLabels 压缩形态）。
 */
export function buildDeconP4Appearances(
  arc: Pick<DeconArc, 'fromChapter' | 'toChapter'>,
  factsByChapter: ReadonlyMap<number, DeconFacts>,
  chapterLabel: (chapterIndex: number) => string,
): { lines: string[]; droppedForCap: number } {
  const arcChapters: number[] = [];
  for (const [chapterIndex, facts] of factsByChapter) {
    if (
      chapterIndex >= arc.fromChapter &&
      chapterIndex <= arc.toChapter &&
      facts.entities.length > 0
    ) {
      arcChapters.push(chapterIndex);
    }
  }
  arcChapters.sort((a, b) => a - b);
  const nameArcChapters = new Map<string, number[]>();
  for (const ci of arcChapters) {
    for (const e of factsByChapter.get(ci)!.entities) {
      const list = nameArcChapters.get(e.name) ?? [];
      if (!list.includes(ci)) list.push(ci);
      nameArcChapters.set(e.name, list);
    }
  }
  const nameBookWide = new Map<string, { first: number; last: number }>();
  for (const [ci, facts] of [...factsByChapter.entries()].sort((a, b) => a[0] - b[0])) {
    for (const e of facts.entities) {
      const rec = nameBookWide.get(e.name) ?? { first: ci, last: ci };
      nameBookWide.set(e.name, { first: Math.min(rec.first, ci), last: Math.max(rec.last, ci) });
    }
  }
  const rows = [...nameArcChapters.entries()]
    .sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([name, chapters]) => {
      const wide = nameBookWide.get(name) ?? { first: chapters[0]!, last: chapters.at(-1)! };
      return `- ${name}：弧内出现${joinDeconChapterShortLabels(chapters.map(chapterLabel))}；全书首现 ${chapterLabel(wide.first)}、末现 ${chapterLabel(wide.last)}`;
    });
  const kept = rows.slice(0, DECON_P4_APPEARANCE_CAP);
  return { lines: kept, droppedForCap: rows.length - kept.length };
}

/** 同类场景聚类组（纯代码候选——按章实体集 Jaccard 归组；变奏判断归 LLM，R4-H）。 */
export interface DeconSceneClusterGroup {
  chapters: number[];
  sharedEntities: string[];
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const v of a) if (b.has(v)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/**
 * 同类场景聚类（纯函数——duizhao 弧级预注）：贪心种子归组（章序扫描，种子与后续未归组章
 * Jaccard ≥ 阈值同组），组内实体交集为共同阵容（交集空 = 非真同阵容，弃组）。确定性
 * tie-break：章序。
 */
export function clusterDeconSameScenes(
  chapters: ReadonlyArray<{ index: number; entities: ReadonlyArray<{ name: string }> | undefined }>,
  threshold: number = DECON_SCENE_CLUSTER_JACCARD,
): DeconSceneClusterGroup[] {
  const sets = chapters.map((c) => new Set((c.entities ?? []).map((e) => e.name)));
  const assigned = new Array<boolean>(chapters.length).fill(false);
  const groups: DeconSceneClusterGroup[] = [];
  for (let i = 0; i < chapters.length; i++) {
    if (assigned[i] || sets[i]!.size === 0) continue;
    const members = [i];
    for (let j = i + 1; j < chapters.length; j++) {
      if (assigned[j] || sets[j]!.size === 0) continue;
      if (jaccard(sets[i]!, sets[j]!) >= threshold) {
        members.push(j);
      }
    }
    if (members.length < 2) continue;
    let shared = [...sets[i]!];
    for (const j of members) shared = shared.filter((n) => sets[j]!.has(n));
    if (shared.length === 0) continue;
    for (const j of members) assigned[j] = true;
    groups.push({
      chapters: members.map((j) => chapters[j]!.index),
      sharedEntities: shared.sort(),
    });
  }
  return groups;
}

// ── 弧分组（sansheng 纪律——>80K 拆 3-5 组）──

/**
 * 弧内章分组（纯函数，确定性）：总贡献 ≤ 上限 → 单组；超限 → 组数 = clamp(ceil(总/上限)，3，5)，
 * 贪心按目标配额连续装箱（贡献以渲染块实长计——非估算公式）。
 */
export function splitDeconArcGroups(
  contributions: readonly number[],
  limit: number = DECON_P4_ARC_INPUT_CHAR_LIMIT,
): number[][] {
  const n = contributions.length;
  if (n === 0) return [];
  const total = contributions.reduce((s, v) => s + v, 0);
  if (total <= limit) return [Array.from({ length: n }, (_, i) => i)];
  const groupCount = Math.min(
    DECON_P4_ARC_GROUP_MAX,
    Math.max(DECON_P4_ARC_GROUP_MIN, Math.ceil(total / limit)),
  );
  const target = total / groupCount;
  const groups: number[][] = [];
  let current: number[] = [];
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const remainingGroups = groupCount - groups.length;
    if (remainingGroups > 1 && current.length > 0 && (acc >= target || i === n - remainingGroups)) {
      groups.push(current);
      current = [];
      acc = 0;
    }
    current.push(i);
    acc += contributions[i] ?? 0;
  }
  if (current.length > 0) groups.push(current);
  return groups.slice(0, groupCount);
}

export interface DeconP4ArcPromptInput {
  derived: string;
  blocks: readonly MaterialParagraphBlock[];
  arc: DeconArc;
  arcStat: DeconStatsPayload['arcs'][number] | null;
  chapterBlocks: readonly DeconP4ArcChapterBlock[];
  appearances: { lines: readonly string[]; droppedForCap: number };
  clusters: readonly DeconSceneClusterGroup[];
  sampleBlocks: ReadonlyArray<{ chapterIndex: number; blockIndex: number }>;
  chapterLabel: (chapterIndex: number) => string;
  spatialLadder?: SpatialLadderMetrics | null;
}

export function buildDeconP4ArcUserPrompt(input: DeconP4ArcPromptInput): {
  prompt: string;
  windows: readonly DeconP4AnchorWindow[];
} {
  const stat = input.arcStat;
  const statLines = [
    `- 章数 ${stat?.chapterCount ?? input.arc.chapterCount}、约 ${Math.round((stat?.charCount ?? input.arc.charCount) / 1000)}k 字`,
    `- 钩子 ${stat?.hookCount ?? 0} 次、转折 ${stat?.transitionCount ?? 0} 次、爽点段 ${stat?.highlightCount ?? 0} 处、情绪拍 ${stat?.emotionalBeatCount ?? 0} 拍`,
    `- 信息差标注 ${stat?.infoGapCount ?? 0} 处、伏笔埋点 ${stat?.foreshadowPlantedCount ?? 0} 处`,
    ...(stat !== null && Object.values(stat.plotPhaseCounts).some((v) => v > 0)
      ? [
          `- 章主导相位分布：${Object.entries(stat.plotPhaseCounts)
            .filter(([, v]) => v > 0)
            .map(([k, v]) => `${k}×${v}`)
            .join('、')}`,
        ]
      : []),
  ];
  const arcTitle = input.arc.title !== null ? `（${input.arc.title}）` : '';
  const sections: string[] = [
    `【本弧信息：弧 ${input.arc.index}${arcTitle}——${input.chapterLabel(input.arc.fromChapter)} 至 ${input.chapterLabel(input.arc.toChapter)}${input.chapterBlocks.length < input.arc.chapterCount ? `（本组含 ${input.chapterLabel(input.chapterBlocks[0]?.chapterIndex ?? input.arc.fromChapter)}–${input.chapterLabel(input.chapterBlocks.at(-1)?.chapterIndex ?? input.arc.toChapter)}，弧输入过大分组分析——跨组结论如有出入保留分歧如实写）` : ''}）】`,
    '【弧计量统计（纯代码算数——数字直接采信，不重算）】',
    ...statLines,
    '',
    '【出场退场表（纯代码聚合自事实层）】',
    ...(input.appearances.lines.length > 0 ? input.appearances.lines : ['（本弧无实体出场记录）']),
    ...(input.appearances.droppedForCap > 0
      ? [`（出场人物过多，其余 ${input.appearances.droppedForCap} 位略）`]
      : []),
    '',
    '【弧内各章概要与锚定引文（「@P段号」标记的引文段落区间 = 结论可引用的原文窗口）】',
    ...input.chapterBlocks.map((b) => b.text),
  ];
  if (input.spatialLadder && input.spatialLadder.totalUniquePlaces > 0) {
    sections.push(
      '',
      '【地图层级与换图跨度梯（纯代码统计自事实层地点实体——数字直接采信，不重算）】',
      formatSpatialLadderSummary(input.spatialLadder, input.chapterLabel),
    );
  }
  if (input.clusters.length > 0) {
    sections.push(
      '',
      '【同类场景聚类（纯代码候选——按人物阵容相似度归组；变奏判断归你）】',
      ...input.clusters.map(
        (g) =>
          `- 组：${joinDeconChapterShortLabels(g.chapters.map(input.chapterLabel))}（共同人物：${g.sharedEntities.join('、')}）`,
      ),
    );
  }
  const windows: DeconP4AnchorWindow[] = [];
  for (const b of input.chapterBlocks) windows.push(...b.windows);
  if (input.sampleBlocks.length > 0) {
    const lines: string[] = [];
    for (const s of input.sampleBlocks) {
      const block = input.blocks[s.blockIndex]!;
      lines.push(`【P${s.blockIndex}】${input.derived.slice(block.start, block.end)}`);
      windows.push({
        blockStart: s.blockIndex,
        blockEnd: s.blockIndex + 1,
        chapterIndex: s.chapterIndex,
      });
    }
    sections.push('', '【带段落号的原文抽样段（文本细读用）】', ...lines);
  }
  sections.push(
    '',
    '（结论的 paraRange 只能引用上述输入里带段落号标记的原文——各章概要与统计数字不是原文，不能当证据引用；「@P段号」标记的引文所在段落区间可引用）',
  );
  return { prompt: sections.join('\n'), windows };
}

// ── 锚定核验（无锚即丢——paraRange 落窗 + 引文子串双核验）──

/**
 * findings 逐条锚定核验（纯函数）：evidence 的 paraRange 须落在某个展示窗口内且引文是窗口
 * 文本子串（buildDeconAnchor + isQuoteInSpan——与 P1b/P3a 同双核验）。evidence 全灭的
 * finding 整条丢 + 计数（R7/R8 红线——无呼应证据的结论不出现）。
 */
export function verifyDeconFindings(
  response: DeconP4FindingsResponse,
  windows: readonly DeconP4AnchorWindow[],
  blocks: readonly MaterialParagraphBlock[],
  derived: string,
  anonymizeEntities?: readonly DeconNamedEntityRef[],
): {
  findings: DeconFindings['findings'];
  droppedFindings: number;
  droppedEvidence: number;
} {
  const out: DeconFindings['findings'] = [];
  let droppedFindings = 0;
  let droppedEvidence = 0;
  for (const f of response.findings) {
    const evidence: DeconFindings['findings'][number]['evidence'] = [];
    for (const ev of f.evidence) {
      const ok = windows.some((w) => {
        const span = buildDeconAnchor(
          ev.paraRange,
          { blockStart: w.blockStart, blockEnd: w.blockEnd },
          blocks,
          w.chapterIndex,
        );
        if (span === null) return false;
        const spanText = derived.slice(span.charStart, span.charEnd);
        return (
          isQuoteInSpan(ev.quote, spanText) &&
          verifyDeconExampleQuotes([ev.quote], spanText, 1).verifiedQuotes.length > 0
        );
      });
      if (ok) evidence.push({ paraRange: ev.paraRange, quote: ev.quote });
      else droppedEvidence += 1;
    }
    if (evidence.length === 0) {
      droppedFindings += 1;
      continue;
    }
    const insight = anonymizeEntities?.length
      ? anonymizeDeconCraftText(f.insight, anonymizeEntities).anonymizedText
      : f.insight;
    const elaboration = anonymizeEntities?.length
      ? anonymizeDeconCraftText(f.elaboration, anonymizeEntities).anonymizedText
      : f.elaboration;
    out.push({
      insight,
      elaboration,
      evidence,
      ...(f.craftHint !== null
        ? { craftHint: f.craftHint as DeconFindings['findings'][number]['craftHint'] }
        : { craftHint: null }),
    });
  }
  return { findings: out, droppedFindings, droppedEvidence };
}

// ── P4 编排（dim × unit 循环——断点/预算/锚定核验/同事务落库）──

export interface DeconP4CraftStats {
  dimensions: number;
  units: number;
  skipped: number;
  analyzed: number;
  droppedNoAnchorFindings: number;
  droppedEvidence: number;
  droppedMalformed: number;
  /** >80K 弧分组拆出的组数合计（未分组弧计 1）。 */
  arcGroups: number;
  /** 纯标记/空白章跳过数（CR-15 同款）。 */
  emptyUnits: number;
  /** 零可锚窗口弧跳过数（CR-16——无 facts/无抽样段的弧不烧 LLM）。 */
  emptyArcUnits: number;
}

export type DeconP4CraftResult =
  | { status: 'done'; stats: DeconP4CraftStats }
  | { status: 'paused'; stats: DeconP4CraftStats }
  | { status: 'cancelled'; stats: DeconP4CraftStats }
  | { status: 'capped'; message: string; stats: DeconP4CraftStats }
  | { status: 'failed'; message: string; stats: DeconP4CraftStats }
  | { status: 'stale'; message: string };

export interface DeconP4CraftDeps {
  generateText?: DeconGenerateText;
  /** 派生 .md 读取注入（缺省生产 readDeconDerivedTextFor；测试注入绕过 fs）。 */
  readDerivedText?: (material: Material) => string | null;
  /** 逐 unit running 进度事件注入（CR-8——runDeconPassSequence 传 stamped notify）。 */
  notify?: (event: DeconProgressEvent) => void;
  /** 材料读重试等待注入（C4-F12——测试零延迟；缺省 ~1s×10 实时钟）。 */
  waitMs?: (ms: number) => Promise<void>;
  now?: () => Date;
  acpByteBudget?: boolean;
}

function emptyStats(): DeconP4CraftStats {
  return {
    dimensions: 0,
    units: 0,
    skipped: 0,
    analyzed: 0,
    droppedNoAnchorFindings: 0,
    droppedEvidence: 0,
    droppedMalformed: 0,
    arcGroups: 0,
    emptyUnits: 0,
    emptyArcUnits: 0,
  };
}

/** 边界/门停走映射（CR-7——paused/cancelled/stale 如实，其余 failed）。 */
function boundaryToP4Result(stop: DeconBoundaryStop, stats: DeconP4CraftStats): DeconP4CraftResult {
  if (stop.status === 'paused') return { status: 'paused', stats };
  if (stop.status === 'cancelled') return { status: 'cancelled', stats };
  return { status: stop.status, message: stop.message, stats };
}

/** 章级 unit 集（design §3.1 粒度面——huoke 开篇子集）。 */
export function deconP4ChapterUnits(
  dimensionId: DeconCraftDimensionId,
  chapterCount: number,
): number[] {
  const window =
    dimensionId === 'huoke' ? Math.min(DECON_HUOKE_CHAPTER_WINDOW, chapterCount) : chapterCount;
  return Array.from({ length: Math.max(0, window) }, (_, i) => i);
}

/** 弧级抽样段（每弧首/中/尾各 1 段——design §3.2 文本细读维；块取章内最长块，确定性 tie-break 取先）。 */
export function deconP4ArcSampleBlocks(
  arc: Pick<DeconArc, 'fromChapter' | 'toChapter'>,
  chapters: ReadonlyArray<{ index: number; charStart: number; charEnd: number }>,
  blocks: readonly MaterialParagraphBlock[],
): Array<{ chapterIndex: number; blockIndex: number }> {
  const inArc = chapters.filter((c) => c.index >= arc.fromChapter && c.index <= arc.toChapter);
  if (inArc.length === 0) return [];
  const picks: Array<{ index: number; charStart: number; charEnd: number }> = [];
  picks.push(inArc[0]!);
  picks.push(inArc[Math.floor((inArc.length - 1) / 2)]!);
  picks.push(inArc[inArc.length - 1]!);
  const seen = new Set<number>();
  const out: Array<{ chapterIndex: number; blockIndex: number }> = [];
  for (const ch of picks) {
    if (seen.has(ch.index)) continue;
    seen.add(ch.index);
    let best = -1;
    let bestLen = -1;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      if (b.end > ch.charStart && b.start < ch.charEnd && b.end - b.start > bestLen) {
        bestLen = b.end - b.start;
        best = i;
      }
    }
    if (best >= 0) out.push({ chapterIndex: ch.index, blockIndex: best });
  }
  return out;
}

/** P4 跑手艺层（pass='p4:<dim>'）：断点重入→Prefix Cache→预算门→句界自适应二分→逐字锚定核验→落库。 */
export async function runDeconP4Craft(
  jobId: string,
  deps: DeconP4CraftDeps = {},
  dimensionId?: DeconCraftDimensionId,
): Promise<DeconP4CraftResult> {
  const now = deps.now ?? (() => new Date());
  const nowIso = (): string => now().toISOString();

  const gate = loadRunningDeconJob(jobId);
  if (!gate.ok) {
    if (gate.stop === 'paused') return { status: 'paused', stats: emptyStats() };
    if (gate.stop === 'cancelled' || gate.stop === 'not-found')
      return { status: 'cancelled', stats: emptyStats() };
    if (gate.stop === 'stale') return { status: 'stale', message: gate.message };
    return { status: 'failed', message: gate.message, stats: emptyStats() };
  }
  const job: DeconJob = gate.job;

  const dimensions =
    dimensionId !== undefined
      ? [dimensionId]
      : job.dimensions.filter((d): d is DeconCraftDimensionId => d !== 'style');
  for (const dim of dimensions) {
    if (DECON_P4_GRANULARITY[dim] === undefined) {
      const message = `维度 ${dim} 不在手艺粒度登记（DECON_P4_GRANULARITY）——job 维度子集与目录漂移`;
      transitionDeconJob(jobId, 'fail', message);
      return { status: 'failed', message, stats: emptyStats() };
    }
  }
  if (dimensions.length === 0) {
    return { status: 'done', stats: { ...emptyStats(), dimensions: 0 } }; // 零手艺维（coarse/coarse+style）——无 unit 直接 done
  }

  const loaded = await loadExtractableMaterial(extractMaterialId(job.materialRef), {
    waitMs: deps.waitMs,
  });
  if (!loaded.ok) {
    transitionDeconJob(jobId, 'fail', loaded.message);
    return { status: 'failed', message: loaded.message, stats: emptyStats() };
  }
  const material = loaded.material;
  const derived = (deps.readDerivedText ?? readDeconDerivedTextFor)(material);
  if (derived === null) {
    const message = '派生 .md 读取失败（缺失或车道不可解析）——无法锚定手艺层基面';
    transitionDeconJob(jobId, 'fail', message);
    return { status: 'failed', message, stats: emptyStats() };
  }
  if (sha256DeconContent(derived) !== job.derivedHash) {
    transitionDeconJob(jobId, 'stale', DECON_STALE_NOTE);
    return { status: 'stale', message: DECON_STALE_NOTE };
  }
  const blocks = splitParagraphBlocks(derived);
  const ranges = mapChaptersToBlockRanges(blocks, material.chapters);
  const rangeByChapter = new Map(material.chapters.map((c, i) => [c.index, ranges[i] ?? null]));
  if (blocks.length === 0) {
    const message = '材料无有效段落（派生 .md 全空白）——不可分析';
    transitionDeconJob(jobId, 'fail', message);
    return { status: 'failed', message, stats: emptyStats() };
  }

  // C5：chapterIndex → 真实章标行映射（弧信息头/出场退场/聚类/概要块的章号展示——F19）。
  const headings = buildDeconChapterHeadings(derived, material.chapters);
  const chShort = (chapterIndex: number): string =>
    deconChapterShortLabel(headings.get(chapterIndex), chapterIndex);
  const chFull = (chapterIndex: number): string =>
    deconChapterFullLabel(headings.get(chapterIndex), chapterIndex);

  // 惰性资源面（CR-10）：facts / labels / arcs / stats 只在首个消费 unit 前加载。
  let generate: DeconGenerateText | undefined;
  let factsLazy: ReadonlyMap<number, DeconFacts> | undefined;
  const requireFacts = (): ReadonlyMap<number, DeconFacts> => {
    if (factsLazy === undefined) {
      const map = new Map<number, DeconFacts>();
      for (const row of listDeconChapterFacts(job.materialRef, job.derivedHash))
        map.set(row.chapterIndex, row.facts);
      factsLazy = map;
    }
    return factsLazy;
  };
  let anonymizeEntitiesLazy: readonly DeconNamedEntityRef[] | undefined;
  const requireAnonymizeEntities = (): readonly DeconNamedEntityRef[] => {
    if (anonymizeEntitiesLazy === undefined) {
      const toKind = (t: string): DeconNamedEntityRef['kind'] | null =>
        t === 'person'
          ? 'character'
          : t === 'place'
            ? 'location'
            : t === 'organization'
              ? 'faction'
              : t === 'item'
                ? 'item'
                : null;
      const byName = new Map<string, DeconNamedEntityRef>();
      const add = (name: string, type: string) => {
        const k = toKind(type);
        if (k && name.trim().length >= 2 && !byName.has(name)) byName.set(name, { name, kind: k });
      };
      const dict = getDeconDictionary(job.materialRef, job.derivedHash);
      if (dict) for (const e of dict.entries) add(e.name, e.type);
      for (const f of requireFacts().values()) for (const e of f.entities) add(e.name, e.type);
      anonymizeEntitiesLazy = [...byName.values()];
    }
    return anonymizeEntitiesLazy;
  };
  let labelsLazy: ReadonlyMap<number, DeconChapterLabels> | undefined;
  const requireLabels = (): ReadonlyMap<number, DeconChapterLabels> => {
    if (labelsLazy === undefined) {
      const map = new Map<number, DeconChapterLabels>();
      for (const row of listDeconProducts(jobId, 'p3a')) {
        const parsed = deconChapterLabelsSchema.safeParse(row.payload);
        if (parsed.success) map.set(Number(row.unit), parsed.data);
      }
      labelsLazy = map;
    }
    return labelsLazy;
  };
  let arcsLazy: DeconArc[] | null | undefined;
  const requireArcs = (): DeconArc[] | null => {
    if (arcsLazy === undefined) {
      const product = getDeconProduct(jobId, 'p3b', 'arcs');
      const parsed = product === null ? null : deconArcsPayloadSchema.safeParse(product.payload);
      arcsLazy = parsed !== null && parsed.success ? parsed.data.arcs : null;
    }
    return arcsLazy;
  };
  let arcStatsLazy: ReadonlyMap<number, DeconStatsPayload['arcs'][number]> | undefined;
  const requireArcStats = (): ReadonlyMap<number, DeconStatsPayload['arcs'][number]> => {
    if (arcStatsLazy === undefined) {
      const map = new Map<number, DeconStatsPayload['arcs'][number]>();
      const product = getDeconProduct(jobId, 'p3b', 'stats');
      const parsed = product === null ? null : deconStatsPayloadSchema.safeParse(product.payload);
      if (parsed !== null && parsed.success) for (const a of parsed.data.arcs) map.set(a.index, a);
      arcStatsLazy = map;
    }
    return arcStatsLazy;
  };

  const stats: DeconP4CraftStats = { ...emptyStats(), dimensions: dimensions.length };
  let cost = job.cost;

  for (const dim of dimensions) {
    const pass = `p4:${dim}`;
    for (const face of DECON_P4_GRANULARITY[dim]!) {
      const systemPrompt = buildDeconP4SystemPrompt({ dimensionId: dim, granularity: face });

      // unit 集（章级 = 章号子集〔huoke 开篇窗口〕；弧级 = p3b 弧切分序）。
      type UnitPlan = { unit: string; chapterIndex: number } | { unit: string; arc: DeconArc };
      const unitPlans: UnitPlan[] = [];
      if (face === 'chapter') {
        const wanted = new Set(deconP4ChapterUnits(dim, material.chapters.length));
        for (const chapter of material.chapters) {
          if (wanted.has(chapter.index))
            unitPlans.push({ unit: `ch:${chapter.index}`, chapterIndex: chapter.index });
        }
      } else {
        const arcs = requireArcs();
        if (arcs === null) {
          const message = 'p3b 弧切分产物缺失（或形状坏）——弧级问题单无通读单元，请先跑完 p3b';
          failDeconUnit(jobId, pass, 'arc:0', message, nowIso());
          return { status: 'failed', message, stats };
        }
        for (const arc of arcs) unitPlans.push({ unit: `arc:${arc.index}`, arc });
      }

      for (const plan of unitPlans) {
        // 中断韧性（CR-7）：unit 边界如实判别 pause/cancel/外部翻态。
        const stop = checkDeconRunBoundary(jobId);
        if (stop !== null) return boundaryToP4Result(stop, stats);

        const unit = plan.unit;
        deps.notify?.({ jobId, status: 'running', pass, unit });
        stats.units += 1;

        const state = getDeconPassState(jobId, pass, unit);
        const product = getDeconProduct(jobId, pass, unit);
        const decision = decideDeconPassReentry(
          state,
          product === null ? null : hashDeconProductOutput(product.payload),
        );
        if (decision === 'skip') {
          stats.skipped += 1;
          continue;
        }

        const failUnit = (
          message: string,
        ): { status: 'failed'; message: string; stats: DeconP4CraftStats } => {
          failDeconUnit(jobId, pass, unit, message, nowIso());
          return { status: 'failed', message, stats };
        };

        if (generate === undefined) {
          generate = deps.generateText ?? getDeconLlmCore()?.generateText;
          if (generate === undefined) {
            return failUnit('拆解 LLM 内核未装配（deconLlmCore 未接线）——已挂起，装配后重试');
          }
        }

        // 输入装配（一次或分组多次 LLM 调用；**核验窗口按组随行**——CR-15：组 k 的 findings
        // 只对组 k 的窗口集核验，跨组窗口不进组核验池）。空章跳过在 state 写 running 之前
        // （CR-15——跳过章不落 running 残留行 / 不落 product 行）。
        let prompts: string[] = [];
        let promptWindows: DeconP4AnchorWindow[][] = [];
        if ('chapterIndex' in plan) {
          const chapter = material.chapters.find((c) => c.index === plan.chapterIndex)!;
          const range = rangeByChapter.get(chapter.index) ?? null;
          if (!range) {
            // CR-15 同款：纯标记/空白章跳过 + 计数，不 fail 整 pass。
            stats.emptyUnits += 1;
            getLogger().warn(
              { jobId, dimension: dim, chapterIndex: plan.chapterIndex },
              'decon p4: chapter has no analyzable blocks (marker-only or blank) - skipped without failing the pass',
            );
            continue;
          }
          const built = buildDeconP4ChapterUserPrompt({
            derived,
            blocks,
            chapterIndex: chapter.index,
            blockStart: range.first,
            blockEnd: range.last + 1,
            facts: requireFacts().get(chapter.index) ?? null,
            labels: requireLabels().get(chapter.index) ?? null,
          });
          prompts = [built.prompt];
          promptWindows = [[...built.windows]];
        } else {
          const arc = plan.arc;
          const facts = requireFacts();
          const arcChapters = material.chapters.filter(
            (c) => c.index >= arc.fromChapter && c.index <= arc.toChapter,
          );
          const chapterBlocks = arcChapters.map((c) =>
            buildDeconP4ArcChapterBlock(
              { index: c.index, title: c.title, facts: facts.get(c.index) ?? null },
              derived,
              chFull,
            ),
          );
          const appearances = buildDeconP4Appearances(arc, facts, chShort);
          const clusters =
            dim === 'duizhao'
              ? clusterDeconSameScenes(
                  arcChapters.map((c) => ({
                    index: c.index,
                    entities: facts.get(c.index)?.entities,
                  })),
                )
              : [];
          const sampleBlocks =
            dim === 'wenbi' ? deconP4ArcSampleBlocks(arc, material.chapters, blocks) : [];
          const arcSpatialLadder =
            dim === 'jiegou' || dim === 'shijieguan' ? computeSpatialLadderMetrics(facts) : null;
          const makeArcPrompt = (selectedBlocks: readonly DeconP4ArcChapterBlock[]) =>
            buildDeconP4ArcUserPrompt({
              derived,
              blocks,
              arc,
              arcStat: requireArcStats().get(arc.index) ?? null,
              chapterBlocks: selectedBlocks,
              appearances,
              clusters,
              sampleBlocks,
              chapterLabel: chShort,
              ...(arcSpatialLadder && arcSpatialLadder.totalUniquePlaces > 0
                ? { spatialLadder: arcSpatialLadder }
                : {}),
            });
          const acpMode = isDeconSlotAntigravityAcp('review-judge', deps.acpByteBudget);
          const fixedOverheadBytes = acpMode
            ? utf8ByteLength(systemPrompt) + utf8ByteLength(makeArcPrompt([]).prompt)
            : 0;
          const groups = acpMode
            ? splitDeconArcGroupsByUtf8Bytes(
                chapterBlocks.map((b) => utf8ByteLength(b.text)),
                Math.max(16_000, DECON_ACP_CHUNK_MAX_UTF8_BYTES - fixedOverheadBytes - 2_048),
              )
            : splitDeconArcGroups(chapterBlocks.map((b) => b.text.length));
          stats.arcGroups += groups.length;
          for (const group of groups) {
            const built = makeArcPrompt(group.map((i) => chapterBlocks[i]!));
            prompts.push(built.prompt);
            promptWindows.push([...built.windows]);
          }
        }

        // 空弧守卫：弧内零可锚窗口时跳过并计数，不 fail 整 pass。
        if (promptWindows.length > 0 && promptWindows.every((ws) => ws.length === 0)) {
          stats.emptyArcUnits += 1;
          getLogger().warn(
            { jobId, pass, unit },
            'decon p4: arc has no anchorable windows (no facts/sample blocks) - skipped without failing the pass',
          );
          continue;
        }

        writeDeconPassState(jobId, pass, unit, 'running', null, nowIso());

        const partEntries: Array<{
          output: DeconP4FindingsResponse;
          windows: DeconP4AnchorWindow[];
        }> = [];
        for (let gi = 0; gi < prompts.length; gi++) {
          const user = prompts[gi]!;
          const prefixPrompt = buildDeconStaticPrefixPrompt({
            subRole: 'craft-analyst',
            extraRubric: systemPrompt,
            selection: {
              start: 0,
              end: user.length,
              sourceLength: user.length,
              part: user,
              depth: 0,
            },
          });
          const call = await runDeconLlmCall({
            jobId,
            pass,
            unit,
            slot: 'review-judge',
            system: prefixPrompt.staticPrefix,
            user,
            maxTokens: DECON_P4_FINDINGS_MAX_TOKENS,
            budget: job.budget,
            cost,
            job,
            generate,
            notify: deps.notify,
            nowIso,
            label: `${pass} ${unit} 问题单`,
          });
          let groupTexts: string[];
          if (!call.ok) {
            if (call.kind === 'budget-capped') {
              capDeconUnit(jobId, pass, unit, call.note, nowIso());
              return { status: 'capped', message: call.note, stats };
            }
            if (shouldTriggerDeconAdaptiveSplit(call)) {
              const bisect = await runDeconP4AdaptiveBisect({
                source: user,
                systemPrompt,
                acpMode: isDeconSlotAntigravityAcp('review-judge', deps.acpByteBudget),
                invokeSub: async (system, subUser) => {
                  const sub = await runDeconLlmCall({
                    jobId,
                    pass,
                    unit,
                    slot: 'review-judge',
                    system,
                    user: subUser,
                    maxTokens: DECON_P4_FINDINGS_MAX_TOKENS,
                    budget: job.budget,
                    cost,
                    job,
                    generate: generate!,
                    notify: deps.notify,
                    nowIso,
                    label: `${pass} ${unit} 自适应二分`,
                  });
                  if (sub.ok) cost = sub.cost;
                  return sub;
                },
              });
              if (!bisect.ok) {
                if (bisect.cappedNote !== null) {
                  capDeconUnit(jobId, pass, unit, bisect.cappedNote, nowIso());
                  return { status: 'capped', message: bisect.cappedNote, stats };
                }
                const detail = bisect.errorMessage ? `（二分回退：${bisect.errorMessage}）` : '';
                return failUnit(`${call.note}${detail}——已挂起（不落半程产物）`);
              }
              groupTexts = bisect.texts;
            } else {
              return failUnit(call.note);
            }
          } else {
            cost = call.cost;
            groupTexts = [call.text];
          }
          for (const text of groupTexts) {
            const parsed = parseDeconFindingsResponse(text);
            if (parsed === null)
              return failUnit(
                `${pass} ${unit} 问题单输出不可解析为 JSON 对象——整体拒收（不硬给 findings）`,
              );
            stats.droppedMalformed += parsed.droppedMalformed;
            if (parsed.itemCount > DECON_P4_MAX_FINDINGS_PER_UNIT) {
              return failUnit(
                `${pass} ${unit} findings 条数 ${parsed.itemCount} 超过上限 ${DECON_P4_MAX_FINDINGS_PER_UNIT}——为避免静默截断已挂起（材料或输出契约异常，请人工检查）`,
              );
            }
            partEntries.push({ output: parsed.output, windows: promptWindows[gi]! });
          }
        }
        const mergedCount = partEntries.reduce((sum, p) => sum + p.output.findings.length, 0);
        if (mergedCount > DECON_P4_MAX_FINDINGS_PER_UNIT) {
          return failUnit(
            `${pass} ${unit} 分组 findings 合计 ${mergedCount} 条超过上限 ${DECON_P4_MAX_FINDINGS_PER_UNIT}——为避免静默截断已挂起`,
          );
        }
        const anonymizeEntities = requireAnonymizeEntities();
        const mergedFindings: DeconFindings['findings'] = [];
        const synthesisParts: string[] = [];
        let droppedFindings = 0;
        let droppedEvidence = 0;
        for (const entry of partEntries) {
          const verified = verifyDeconFindings(
            entry.output,
            entry.windows,
            blocks,
            derived,
            anonymizeEntities,
          );
          mergedFindings.push(...verified.findings);
          droppedFindings += verified.droppedFindings;
          droppedEvidence += verified.droppedEvidence;
          if (entry.output.synthesis.length > 0) synthesisParts.push(entry.output.synthesis);
        }
        stats.droppedNoAnchorFindings += droppedFindings;
        stats.droppedEvidence += droppedEvidence;
        if (droppedFindings > 0) {
          getLogger().warn(
            { jobId, pass, unit, dropped: droppedFindings, droppedEvidence },
            'decon p4: findings dropped for missing anchor (fabricated paraRange or quote) - no-anchor-no-keep discipline',
          );
        }
        const candidate: DeconFindings = {
          findings: mergedFindings,
          synthesis: synthesisParts.join('\n\n'),
        };
        if (!deconFindingsSchema.safeParse(candidate).success) {
          return failUnit(
            `${pass} ${unit} findings 未过契约校验（内部错误——核验与契约漂移，请报告）`,
          );
        }
        const outputHash = hashDeconProductOutput(candidate);

        const wrote = getDb().transaction(() => {
          const ok = upsertDeconProduct({
            jobId,
            pass,
            unit,
            payload: candidate,
            updatedAt: nowIso(),
          });
          if (ok) {
            writeDeconPassState(
              jobId,
              pass,
              unit,
              'done',
              { outputRef: `product:${pass}:${unit}`, outputHash },
              nowIso(),
            );
          }
          return ok;
        })();
        if (!wrote) {
          return failUnit(
            `${pass} ${unit} findings 落库被写侧门拒收（内部错误——payload 与契约漂移，请报告）`,
          );
        }
        stats.analyzed += 1;
      }
    }
  }

  if (dimensions.some((d) => d === 'jiegou' || d === 'shijieguan') && stats.analyzed > 0) {
    try {
      const ladder = computeSpatialLadderMetrics(requireFacts());
      if (ladder.totalUniquePlaces > 0) {
        const provRec = material.provenance as unknown as Record<string, unknown>;
        const inferredRatingScope = normalizeCraftRatingScope(
          provRec?.rating_scope ?? provRec?.ratingScope,
        );
        await persistSpatialLadderCraftCard({
          jobId,
          materialId: extractMaterialId(job.materialRef),
          bookTitle: material.name,
          metrics: ladder,
          ratingScope: inferredRatingScope,
          chapterLabel: chShort,
        });
      }
    } catch (err) {
      getLogger().warn(
        { jobId, err: err instanceof Error ? err.message : String(err) },
        'decon p4: spatial_ladder craft card landing skipped (best-effort)',
      );
    }
  }

  return { status: 'done', stats };
}

// ── Wave 8B.2 + Wave 10：地图层级与换图跨度梯手艺卡沉淀（规范 craft_type: 'pattern' + 完整 frontmatter）──

export const SPATIAL_LADDER_LEGACY_TAG = 'spatial_ladder' as const;
export const SPATIAL_LADDER_CRAFT_TYPE = normalizeCraftDocType(SPATIAL_LADDER_LEGACY_TAG);

export interface SpatialLadderCraftCardInput {
  jobId: string;
  materialId: string;
  bookTitle: string;
  metrics: SpatialLadderMetrics;
  /** 可选：来自 P4/P5 书级读法「换地图逻辑」或弧级发现的补充观察。 */
  synthesisNote?: string | null;
  /** 可选：额外自由标签。 */
  extraTags?: readonly string[];
  /** 可选：双轨分域标记（默认 'general'；R18 材料自动标 'adult_only'）。 */
  ratingScope?: CraftKbRatingScope;
  chapterLabel?: (chapterIndex: number) => string;
}

export interface SpatialLadderCraftCardDocument {
  craftId: string;
  craftType: string;
  ratingScope: CraftKbRatingScope;
  title: string;
  tags: string[];
  summary: string;
  markdown: string;
}

function sanitizeSpatialLadderSlug(materialId: string): string {
  const clean = materialId
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return clean || 'unknown';
}

/**
 * 纯函数构建规范化 `craft_type: 'pattern'`（保留 `spatial_ladder` 标签）全局手艺库文档。
 */
export function buildSpatialLadderCraftCardDocument(
  input: SpatialLadderCraftCardInput,
): SpatialLadderCraftCardDocument {
  const safeMat = sanitizeSpatialLadderSlug(input.materialId);
  const craftId = `spatial-ladder-${safeMat}`;
  const title = `《${input.bookTitle}》地图层级与换图跨度梯`;
  const chapterLabel = input.chapterLabel ?? ((ci: number) => `第${ci + 1}章`);
  const m = input.metrics;
  const craftType = normalizeCraftDocType(SPATIAL_LADDER_CRAFT_TYPE);
  const ratingScope = normalizeCraftRatingScope(input.ratingScope);

  const summary =
    m.totalUniquePlaces > 0
      ? `《${input.bookTitle}》共 ${m.stages.length} 段聚落舞台（新开 ${m.newMapSwitchCount} 次地图），平均换图章距 ${m.avgMapSwitchChapters} 章，新图前兆窗口均值 ${m.avgPrecursorWindowChapters} 章，旧图回访率 ${Math.round(m.oldMapRevisitRate * 100)}%。`
      : `《${input.bookTitle}》暂无足够地点实体构建换图跨度梯。`;

  const topPlaceTags = m.stages
    .filter((s) => !s.isRevisit)
    .slice(0, 5)
    .map((s) => s.primaryPlace);
  const tags = Array.from(
    new Set([
      SPATIAL_LADDER_LEGACY_TAG,
      '换图跨度梯',
      '地图层级',
      '换地图节奏',
      ...topPlaceTags,
      ...(input.extraTags ?? []),
    ]),
  ).filter((t) => t.trim().length > 0);

  const frontmatter = {
    id: craftId,
    title,
    craft_type: craftType,
    rating_scope: ratingScope,
    tags,
    source: `decon:${input.jobId} | material:${input.materialId}`,
    summary,
  };

  const bodyLines: string[] = [
    `# ${title}`,
    '',
    '## 核心计量指标',
    formatSpatialLadderSummary(m, chapterLabel),
  ];

  if (m.places.length > 0) {
    bodyLines.push('', '## 主要地点活跃跨度');
    for (const p of m.places.slice(0, 12)) {
      const precursorNote =
        p.precursorFirstChapter !== undefined
          ? `｜前兆首现 ${chapterLabel(p.precursorFirstChapter)}`
          : '';
      bodyLines.push(
        `- **${p.placeName}**：${chapterLabel(p.firstChapter)}–${chapterLabel(p.lastChapter)}（跨度 ${p.activeChapterSpan} 章，覆盖 ${p.chapterCount} 章，提及 ${p.totalMentions} 次${precursorNote}）`,
      );
    }
  }

  if (m.revisitEvents.length > 0) {
    bodyLines.push('', '## 旧图回访轨迹');
    for (const rev of m.revisitEvents.slice(0, 8)) {
      bodyLines.push(
        `- **${rev.placeName}**：原舞台止于 ${chapterLabel(rev.originalEndChapter)}，后续回访 ${rev.revisitChapters.slice(0, 6).map(chapterLabel).join('、')}`,
      );
    }
  }

  const trimmedNote = input.synthesisNote?.trim();
  if (trimmedNote) {
    bodyLines.push('', '## 拆书换图逻辑摘录', trimmedNote);
  }

  const markdown = `---\n${yaml.stringify(frontmatter, { lineWidth: 0 }).trimEnd()}\n---\n${bodyLines.join('\n')}\n`;
  return {
    craftId,
    craftType,
    ratingScope,
    title,
    tags,
    summary,
    markdown,
  };
}

/** 地图层级与换图跨度梯手艺卡落盘并触发 reindexCraftDoc。 */
export async function persistSpatialLadderCraftCard(
  input: SpatialLadderCraftCardInput & { reindex?: boolean; craftKbUserDir?: string },
): Promise<
  { ok: true; craftId: string; filePath: string; indexed: boolean } | { ok: false; error: string }
> {
  const doc = buildSpatialLadderCraftCardDocument(input);
  const rootDir = input.craftKbUserDir ?? getCraftKbUserDir();
  const targetDir = path.join(rootDir, 'decon');
  const filePath = path.join(targetDir, `${doc.craftId}.md`);
  if (!isSafePath(rootDir, filePath))
    return { ok: false, error: 'invalid spatial_ladder craft card path' };
  try {
    mkdirSync(targetDir, { recursive: true });
    atomicWriteFileSync(filePath, doc.markdown, 'utf-8');
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  let indexed = false;
  if (input.reindex !== false) {
    try {
      await reindexCraftDoc(filePath, 'user', {
        resolveModel: () => null,
        resolveSummaryModel: () => null,
        force: true,
      });
      indexed = true;
    } catch (err) {
      getLogger().warn(
        { craftId: doc.craftId, filePath, err: err instanceof Error ? err.message : String(err) },
        'decon spatial_ladder: reindexCraftDoc degraded (file persisted)',
      );
    }
  }
  return { ok: true, craftId: doc.craftId, filePath, indexed };
}
