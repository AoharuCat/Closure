import type {
  DeconArc,
  DeconChapterLabels,
  DeconJob,
  DeconProgressEvent,
  DeconSpan,
  DeconStatsPayload,
  DeconStylePayload,
  Material,
} from '@closure/shared-contracts';
import {
  deconArcsPayloadSchema,
  deconChapterLabelsSchema,
  deconStylePayloadSchema,
  deconStatsPayloadSchema,
  isDeconStyleOnlyJob,
} from '@closure/shared-contracts';
import { getDb } from '../db/index';
import {
  getDeconPassState,
  getDeconProduct,
  listDeconProducts,
  upsertDeconProduct,
  upsertDeconReport,
} from '../db/closure-decon';
import { listDeconCanonEntries } from '../db/closure-canon';
import { getMaterialRow } from '../db/materialIndexer';
import { getLogger } from '../logger';
import {
  findIntersectingBlockRange,
  mapChaptersToBlockRanges,
  type BlockRange,
} from '../ipc/toolHandlers/materialParagraphMap';
import {
  splitParagraphBlocks,
  type MaterialParagraphBlock,
} from '../ipc/toolHandlers/materialIngest';
import {
  DECON_STALE_NOTE,
  capDeconUnit,
  checkDeconRunBoundary,
  failDeconUnit,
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
} from '../db/chapterHeadings';
import { getDeconLlmCore, parseJsonObjectSlice, type DeconGenerateText } from './deconLlmCore';
import { decideDeconPassReentry, extractMaterialId, transitionDeconJob } from './deconJob';
import { hashDeconProductOutput } from './p3Label';
import {
  EXEMPLAR_WINDOW_MIN_CHARS,
  buildStyleOnlyFallbackPayloadParts,
  pickStyleExemplarsWithLlm,
} from './p4StyleExemplars';
import type { DeconStyleSectionKey } from '@closure/shared-contracts';

// E10.3b W3b: P4 style pass (`p4:style`, `unit='all'`), full 14-section & `style_only` modes.
export const DECON_P4_STYLE_MAX_TOKENS = 10_240;
export const DECON_P4_STYLE_SAMPLE_CHAR_CAP = 1_200;
export const DECON_P4_STYLE_SAMPLES_TOTAL_CAP = 15_000;
export const DECON_P4_STYLE_EXCERPT_MIN_CHARS = 800;
export const DECON_P4_STYLE_EXCERPT_MAX_CHARS = 2_000;

export const DECON_STYLE_SECTION_HEADINGS: Readonly<Record<DeconStyleSectionKey, string>> = {
  voice: '## ① 声音画像',
  stats: '## ② 机械统计',
  syntax: '## ③ 句法与文字节奏',
  narrative: '## ④ 叙事节奏',
  dialogue: '## ⑤ 对话',
  description: '## ⑥ 描写的取舍',
  imagery: '## ⑦ 意象与比喻思维',
  emotion: '## ⑧ 情绪手法',
  info: '## ⑨ 信息处理',
  character: '## ⑩ 人物呈现法',
  expectation: '## ⑪ 期待管理',
  prohibitions: '## ⑫ 禁则',
  excerpt: '## ⑬ 节选（few-shot）',
  appendix: '## ⑭ 原文附录',
};

// ── ② 机械统计渲染 ──
function fmtDist(
  label: string,
  d: { count: number; min: number; avg: number; max: number; sigma: number },
): string {
  return `- ${label}：均值 ${d.avg.toFixed(1)} 字（最短 ${d.min} / 最长 ${d.max}，离散度 ${d.sigma.toFixed(1)}，样本数 ${d.count}）`;
}
/** style_stats → 文本（prompt 注入与 ② 节单源）。 */
export function renderDeconStyleStats(stats: DeconStatsPayload['styleStats']): string {
  return [
    fmtDist('句子长度', stats.sentenceChars),
    fmtDist('段落长度', stats.paragraphChars),
    `- 对话行占比：${(stats.dialogueLineRatio * 100).toFixed(1)}%`,
  ].join('\n');
}
export interface DeconStyleSample {
  label: string;
  text: string;
}
function longestBlockInChapter(
  chapter: { charStart: number; charEnd: number },
  blocks: readonly MaterialParagraphBlock[],
  range: BlockRange | null = findIntersectingBlockRange(blocks, chapter.charStart, chapter.charEnd),
): number {
  if (!range) return -1;
  let best = -1;
  let bestLen = -1;
  for (let i = range.first; i <= range.last; i++) {
    const b = blocks[i]!;
    if (b.end > chapter.charStart && b.start < chapter.charEnd && b.end - b.start > bestLen) {
      bestLen = b.end - b.start;
      best = i;
    }
  }
  return best;
}

/** 风格抽样段（每弧首/中/尾 + 高潮段对照）。 */
export function collectDeconStyleSamples(
  derived: string,
  blocks: readonly MaterialParagraphBlock[],
  chapters: ReadonlyArray<{ index: number; charStart: number; charEnd: number }>,
  arcs: readonly DeconArc[],
  labelsByChapter: ReadonlyMap<number, DeconChapterLabels>,
  chapterLabel: (chapterIndex: number) => string,
): { samples: DeconStyleSample[]; droppedForCap: number } {
  const scope: ReadonlyArray<Pick<DeconArc, 'fromChapter' | 'toChapter'>> =
    arcs.length > 0
      ? arcs
      : [{ fromChapter: chapters[0]?.index ?? 0, toChapter: chapters.at(-1)?.index ?? 0 }];
  const picked: DeconStyleSample[] = [];
  let droppedForCap = 0;
  let total = 0;
  const push = (label: string, text: string): void => {
    const clipped = text.slice(0, DECON_P4_STYLE_SAMPLE_CHAR_CAP);
    if (total + clipped.length > DECON_P4_STYLE_SAMPLES_TOTAL_CAP) {
      droppedForCap += 1; // 超总上限弃段计数留痕（不静默）
      return;
    }
    total += clipped.length;
    picked.push({ label, text: clipped });
  };
  const ranges = mapChaptersToBlockRanges(blocks, chapters);
  const rangeByCh = new Map(chapters.map((c, i) => [c.index, ranges[i] ?? null]));
  for (const arc of scope) {
    const inArc = chapters.filter((c) => c.index >= arc.fromChapter && c.index <= arc.toChapter);
    if (inArc.length === 0) continue;
    const picks = [inArc[0]!, inArc[Math.floor((inArc.length - 1) / 2)]!, inArc[inArc.length - 1]!];
    const seen = new Set<number>();
    for (const ch of picks) {
      if (seen.has(ch.index)) continue;
      seen.add(ch.index);
      const bi = longestBlockInChapter(ch, blocks, rangeByCh.get(ch.index) ?? null);
      if (bi < 0) continue;
      push(
        `弧 ${arc.fromChapter}-${arc.toChapter} 章 · ${chapterLabel(ch.index)}（${ch === inArc[0] ? '弧首' : ch === inArc.at(-1) ? '弧尾' : '弧中'}）`,
        derived.slice(blocks[bi]!.start, blocks[bi]!.end),
      );
    }
  }
  // 高潮对照段：爽点段数峰值章（峰值须非零）。
  let climaxChapter = -1;
  let climaxCount = -1;
  for (const [chapterIndex, labels] of labelsByChapter) {
    if (labels.highlightSpans.length > climaxCount) {
      climaxCount = labels.highlightSpans.length;
      climaxChapter = chapterIndex;
    }
  }
  if (climaxChapter >= 0 && climaxCount > 0) {
    const spans = labelsByChapter.get(climaxChapter)!.highlightSpans;
    const longest = spans.reduce((a, b) =>
      b.charEnd - b.charStart > a.charEnd - a.charStart ? b : a,
    );
    push(
      `高潮对照 · ${chapterLabel(climaxChapter)}（爽点段峰值章）`,
      derived.slice(longest.charStart, longest.charEnd),
    );
  }
  return { samples: picked, droppedForCap };
}

// ── ⑬ 节选（纯代码选段——800-2000 字连续原文）──

export interface DeconStyleExcerpt {
  text: string;
  anchor: DeconSpan;
}

/** 代表性节选（种子向两侧扩展至 ≥800 字，封顶 2000 硬截）。 */
export function selectDeconStyleExcerpt(
  derived: string,
  blocks: readonly MaterialParagraphBlock[],
  chapters: ReadonlyArray<{ index: number; charStart: number; charEnd: number }>,
  labelsByChapter: ReadonlyMap<number, DeconChapterLabels>,
): DeconStyleExcerpt | null {
  // 种子定位：峰值章（爽点字符覆盖合计，tie 取先）→ 该章最长爽点段；回退 = 中位章最长块。
  let seedChapterIndex = -1;
  let seedCover = -1;
  for (const [chapterIndex, labels] of labelsByChapter) {
    const cover = labels.highlightSpans.reduce((s, x) => s + (x.charEnd - x.charStart), 0);
    if (cover > seedCover) {
      seedCover = cover;
      seedChapterIndex = chapterIndex;
    }
  }
  let seedCharStart: number | null = null;
  let seedCharEnd: number | null = null;
  let chapter = chapters.find((c) => c.index === seedChapterIndex);
  if (
    chapter !== undefined &&
    (labelsByChapter.get(chapter.index)?.highlightSpans.length ?? 0) > 0
  ) {
    const longest = labelsByChapter
      .get(chapter.index)!
      .highlightSpans.reduce((a, b) => (b.charEnd - b.charStart > a.charEnd - a.charStart ? b : a));
    seedCharStart = longest.charStart;
    seedCharEnd = longest.charEnd;
  } else {
    chapter = chapters[Math.floor((chapters.length - 1) / 2)];
    if (chapter === undefined) return null;
    const bi = longestBlockInChapter(chapter, blocks);
    if (bi < 0) return null;
    seedCharStart = blocks[bi]!.start;
    seedCharEnd = blocks[bi]!.end;
  }
  // 覆盖种子的连续块区间 [i, j]，向两侧整块扩展至 ≥800，封顶 2000 硬截。
  let i = -1;
  let j = -1;
  for (let k = 0; k < blocks.length; k++) {
    const b = blocks[k]!;
    if (b.end > seedCharStart! && b.start < seedCharEnd!) {
      if (i === -1) i = k;
      j = k;
    }
  }
  if (i === -1) return null;
  const chapterOfBlock = (k: number): number => {
    const owner = chapters.find(
      (c) => blocks[k]!.end > c.charStart && blocks[k]!.start < c.charEnd,
    );
    return owner?.index ?? seedChapterIndex;
  };
  const chapterIndex = chapterOfBlock(i);
  while (
    derived.slice(blocks[i]!.start, blocks[j]!.end).length < DECON_P4_STYLE_EXCERPT_MIN_CHARS
  ) {
    const leftCandidate =
      i - 1 >= 0 && chapterOfBlock(i - 1) === chapterIndex ? blocks[i - 1]!.start : null;
    const rightCandidate =
      j + 1 < blocks.length && chapterOfBlock(j + 1) === chapterIndex ? blocks[j + 1]!.end : null;
    if (leftCandidate === null && rightCandidate === null) break;
    // 两侧都可扩时取增量小侧（贴近种子的代表性优先）。
    const leftGain =
      leftCandidate !== null ? blocks[i]!.start - leftCandidate : Number.POSITIVE_INFINITY;
    const rightGain =
      rightCandidate !== null ? rightCandidate - blocks[j]!.end : Number.POSITIVE_INFINITY;
    if (rightGain <= leftGain && rightCandidate !== null) j += 1;
    else i -= 1;
  }
  const start = blocks[i]!.start;
  const rawEnd = blocks[j]!.end;
  const end = Math.min(rawEnd, start + DECON_P4_STYLE_EXCERPT_MAX_CHARS);
  const text = derived.slice(start, end);
  if (text.trim().length === 0) return null;
  return {
    text,
    anchor: { chapterIndex, charStart: start, charEnd: end, paraStart: i, paraEnd: j + 1 },
  };
}

// ── LLM 输出契约解析（11 节 JSON——键受控）──

const DECON_STYLE_LLM_KEY_SET: ReadonlySet<string> = new Set<string>([
  'voice',
  'syntax',
  'narrative',
  'dialogue',
  'description',
  'imagery',
  'emotion',
  'info',
  'character',
  'expectation',
  'prohibitions',
]);

/** 解析风格节响应（坏节丢弃计数，零可用节返 null）。 */
export function parseDeconStyleSectionsResponse(
  raw: string,
): { sections: Partial<Record<DeconStyleSectionKey, string>>; dropped: number } | null {
  const obj = parseJsonObjectSlice(raw);
  if (obj === null) return null;
  const sectionsRaw = obj.sections;
  if (sectionsRaw === null || typeof sectionsRaw !== 'object') return null;
  let dropped = 0;
  const sections: Partial<Record<DeconStyleSectionKey, string>> = {};
  for (const [key, value] of Object.entries(sectionsRaw as Record<string, unknown>)) {
    if (
      !(DECON_STYLE_LLM_KEY_SET as ReadonlySet<string>).has(key) ||
      typeof value !== 'string' ||
      value.trim().length === 0
    ) {
      dropped += 1;
      continue;
    }
    sections[key as DeconStyleSectionKey] = value;
  }
  if (Object.keys(sections).length === 0) return null;
  return { sections, dropped };
}

// ── md 渲染（report 表 kind='style_report' 的内容面）──

/** 风格报告 md（标准 14 节标题序渲染——存在的节才出；export/阅读共用形态）。 */
export function renderDeconStyleReportMd(bookTitle: string, payload: DeconStylePayload): string {
  const keys = Object.keys(DECON_STYLE_SECTION_HEADINGS) as DeconStyleSectionKey[];
  const parts: string[] = [`# 《${bookTitle}》风格拆解报告`];
  for (const key of keys) {
    const content = payload.sections[key];
    if (content === undefined) continue;
    parts.push(DECON_STYLE_SECTION_HEADINGS[key], '', content, '');
  }
  return parts.join('\n').trim() + '\n';
}

// ── system prompt（网文语境——平实白话）──

export const DECON_P4_STYLE_SYSTEM_PROMPT = [
  '你是小说拆解的风格分析师，为这本书提炼一份「风格画像」——给想模仿这本书文风的写手当范本说明。',
  '输入里给你三样东西：机械统计（代码算好的数字，直接采信，别重算）、基调参考（来自设定整理）、以及原文抽样段（覆盖弧首/弧中/弧尾与高潮段的写法）。',
  '输出纯 JSON 对象，不要任何解释或前后缀：',
  '{"sections":{"voice":"…","syntax":"…","narrative":"…","dialogue":"…","description":"…","imagery":"…","emotion":"…","info":"…","character":"…","expectation":"…","prohibitions":"…"}}',
  '各节写什么（键固定，证据不足的节整节省略，宁缺毋滥）：',
  '- voice 声音画像：叙述者的口吻人格——对笔下人物什么态度、对读者什么姿态，一两句定调加展开（此节以材料为据尽量产出）；',
  '- syntax 句法与文字节奏：句子长短怎么配、标点习惯、句子节奏跟情绪怎么配合（用机械统计佐证）；',
  '- narrative 叙事节奏：快慢怎么换挡、哪里铺陈哪里一笔带过；',
  '- dialogue 对话：对白什么味道——长短、口癖、潜台词密度、交锋感；',
  '- description 描写的取舍：选什么写、跳过什么，外貌/环境/动作各给多长、出现在什么时机；',
  '- imagery 意象与比喻思维：比喻密度、喻体从哪类东西里取、取喻的逻辑；',
  '- emotion 情绪手法：情绪怎么给——直陈、身体反应、行为暗示各占多少，落点放哪；',
  '- info 信息处理：信息什么时候给、给多少，留白用在哪；',
  '- character 人物呈现法：人物靠什么立起来（行动/心理/对话/他人侧写），出场怎么写；',
  '- expectation 期待管理：章头章尾怎么勾人、承诺兑现的节奏；',
  '- prohibitions 禁则：学这个声音不该做什么——从正面观察反推（他从不用的手法、从不出现的句式）；',
  '每节两到六句，写手视角口吻（「多用…」「在…时机做…」「避免…」），观察要引抽样段原文作依据；只依据给定材料，不编造原文里没有的内容。',
  '仅基于提供的文本作答；不要使用任何工具（联网搜索、命令执行、浏览器等）——本环境不提供工具，调用工具会导致失败。',
  '机械统计、节选、附录三节由系统生成，你不要输出。',
].join('\n');

// ── P4 风格维编排（unit='all' 单发——product + report 双落同事务）──

export interface DeconP4StyleStats {
  llmSections: number;
  droppedSections: number;
  excerptChars: number;
  samples: number;
  droppedSamples: number;
}

export type DeconP4StyleResult =
  | { status: 'done'; stats: DeconP4StyleStats }
  | { status: 'paused'; stats: DeconP4StyleStats }
  | { status: 'cancelled'; stats: DeconP4StyleStats }
  | { status: 'capped'; message: string; stats: DeconP4StyleStats }
  | { status: 'failed'; message: string; stats: DeconP4StyleStats }
  | { status: 'stale'; message: string };

export interface DeconP4StyleDeps {
  generateText?: DeconGenerateText;
  /** 派生 .md 读取注入（缺省生产 readDeconDerivedTextFor；测试注入绕过 fs）。 */
  readDerivedText?: (material: Material) => string | null;
  notify?: (event: DeconProgressEvent) => void;
  now?: () => Date;
}

function emptyStats(): DeconP4StyleStats {
  return { llmSections: 0, droppedSections: 0, excerptChars: 0, samples: 0, droppedSamples: 0 };
}

/** 边界/门停走映射（CR-7——paused/cancelled/stale 如实，其余 failed）。 */
function boundaryToP4StyleResult(
  stop: DeconBoundaryStop,
  stats: DeconP4StyleStats,
): DeconP4StyleResult {
  if (stop.status === 'paused') return { status: 'paused', stats };
  if (stop.status === 'cancelled') return { status: 'cancelled', stats };
  return { status: stop.status, message: stop.message, stats };
}

/** 跑 P4 风格维（`p4:style`, `unit='all'`），兼容完整与轻模式。 */
export async function runDeconP4Style(
  jobId: string,
  deps: DeconP4StyleDeps = {},
): Promise<DeconP4StyleResult> {
  const now = deps.now ?? (() => new Date());
  const nowIso = (): string => now().toISOString();
  const pass = 'p4:style';
  const unit = 'all';
  const failUnit = (
    message: string,
  ): { status: 'failed'; message: string; stats: DeconP4StyleStats } => {
    failDeconUnit(jobId, pass, unit, message, nowIso());
    return { status: 'failed', message, stats: emptyStats() };
  };

  const gate = loadRunningDeconJob(jobId);
  if (!gate.ok) {
    if (gate.stop === 'paused') return { status: 'paused', stats: emptyStats() };
    if (gate.stop === 'cancelled' || gate.stop === 'not-found')
      return { status: 'cancelled', stats: emptyStats() };
    if (gate.stop === 'stale') return { status: 'stale', message: gate.message };
    return { status: 'failed', message: gate.message, stats: emptyStats() };
  }
  const job: DeconJob = gate.job;

  const stop = checkDeconRunBoundary(jobId);
  if (stop !== null) return boundaryToP4StyleResult(stop, emptyStats());
  deps.notify?.({ jobId, status: 'running', pass, unit });

  const state = getDeconPassState(jobId, pass, unit);
  const product = getDeconProduct(jobId, pass, unit);
  const decision = decideDeconPassReentry(
    state,
    product === null ? null : hashDeconProductOutput(product.payload),
  );
  if (decision === 'skip') {
    return { status: 'done', stats: emptyStats() }; // 重入零重付
  }

  const material = getMaterialRow(extractMaterialId(job.materialRef));
  if (material === null) {
    return failUnit(`材料 ${job.materialRef} 不存在——风格维无分析基面`);
  }
  const derived = (deps.readDerivedText ?? readDeconDerivedTextFor)(material);
  if (derived === null) {
    return failUnit('派生 .md 读取失败（缺失或车道不可解析）——无法锚定风格基面');
  }
  if (sha256DeconContent(derived) !== job.derivedHash) {
    transitionDeconJob(jobId, 'stale', DECON_STALE_NOTE);
    return { status: 'stale', message: DECON_STALE_NOTE };
  }
  const blocks = splitParagraphBlocks(derived);
  if (blocks.length === 0) {
    return failUnit('材料无有效段落（派生 .md 全空白）——不可分析');
  }

  // C5：chapterIndex → 真实章标行映射（抽样段标签章号——F19）。
  const headings = buildDeconChapterHeadings(derived, material.chapters);
  const chShort = (chapterIndex: number): string =>
    deconChapterShortLabel(headings.get(chapterIndex), chapterIndex);

  // style_stats 原料（p3b 先行——缺失诚实挂起，不编数字）。
  const statsProduct = getDeconProduct(jobId, 'p3b', 'stats');
  const statsParsed =
    statsProduct === null ? null : deconStatsPayloadSchema.safeParse(statsProduct.payload);
  if (statsParsed === null || !statsParsed.success) {
    return failUnit('p3b 统计族产物缺失（或形状坏）——风格维的机械统计原料依赖 p3b 先行');
  }
  const styleStatsText = renderDeconStyleStats(statsParsed.data.styleStats);

  // 抽样段（弧切分可用时按弧；缺失退全书单段）+ tone 域条目。
  const arcsProduct = getDeconProduct(jobId, 'p3b', 'arcs');
  const arcsParsed =
    arcsProduct === null ? null : deconArcsPayloadSchema.safeParse(arcsProduct.payload);
  const arcs = arcsParsed !== null && arcsParsed.success ? arcsParsed.data.arcs : [];
  const labelsByChapter = new Map<number, DeconChapterLabels>();
  for (const row of listDeconProducts(jobId, 'p3a')) {
    const parsed = deconChapterLabelsSchema.safeParse(row.payload);
    if (parsed.success) labelsByChapter.set(Number(row.unit), parsed.data);
  }
  const collected = collectDeconStyleSamples(
    derived,
    blocks,
    material.chapters,
    arcs,
    labelsByChapter,
    chShort,
  );
  const toneEntries = listDeconCanonEntries(jobId, 'tone');
  const toneLines =
    toneEntries.length > 0
      ? toneEntries.map((e) =>
          `- ${e.name}：${String((e.payload as Record<string, unknown>).baseline ?? '')}`.trimEnd(),
        )
      : ['（无基调条目——照常分析，仅参考抽样段）'];

  const generate = deps.generateText ?? getDeconLlmCore()?.generateText;
  if (generate === undefined) {
    return failUnit('拆解 LLM 内核未装配（deconLlmCore 未接线）——已挂起，装配后重试');
  }

  writeDeconPassState(jobId, pass, unit, 'running', null, nowIso());
  const styleOnly = isDeconStyleOnlyJob(job);
  const materialRef = job.materialRef;
  const materialId = extractMaterialId(materialRef);
  const stats: DeconP4StyleStats = {
    ...emptyStats(),
    samples: collected.samples.length,
    droppedSamples: collected.droppedForCap,
  };
  const pickPack = (mode: 'style_only' | 'full_decon', useLlm: boolean) =>
    pickStyleExemplarsWithLlm({
      mode,
      jobId,
      material,
      materialRef,
      derivedHash: job.derivedHash,
      derived,
      blocks,
      labelsByChapter,
      nowIso: nowIso(),
      pass,
      unit,
      job,
      generate,
      notify: deps.notify,
      nowIsoFn: nowIso,
      useLlm,
    });
  let sections: DeconStylePayload['sections'];
  let excerptAnchor: DeconSpan;
  let exemplarPack: DeconStylePayload['exemplarPack'];
  if (styleOnly) {
    const picked = await pickPack('style_only', true);
    if (picked.cappedMessage) return { status: 'capped', message: picked.cappedMessage, stats };
    exemplarPack = picked.pack;
    if (!exemplarPack || exemplarPack.exemplars.length === 0)
      return failUnit('轻量文风范段提取失败（未选出有效范段）');
    const built = buildStyleOnlyFallbackPayloadParts(
      material.name,
      materialId,
      styleStatsText,
      statsParsed.data.styleStats.sentenceChars.avg,
      statsParsed.data.styleStats.dialogueLineRatio,
      exemplarPack,
    );
    sections = built.sections as DeconStylePayload['sections'];
    excerptAnchor = built.excerptAnchor;
    stats.excerptChars = built.primaryLength;
    stats.llmSections = 1;
  } else {
    const user = [
      '【机械统计（代码预计算——客观数字直接采信）】',
      styleStatsText,
      '',
      '【基调参考（来自设定整理）】',
      ...toneLines,
      '',
      '【原文抽样段（覆盖弧首/弧中/弧尾与高潮段——风格证据的来源）】',
      ...collected.samples.map((s) => `〔${s.label}〕${s.text}`),
      ...(collected.droppedForCap > 0
        ? [`（抽样段超体量上限，其余 ${collected.droppedForCap} 段略）`]
        : []),
    ].join('\n');
    const call = await runDeconLlmCall({
      jobId,
      pass,
      unit,
      slot: 'writer-draft',
      system: DECON_P4_STYLE_SYSTEM_PROMPT,
      user,
      maxTokens: DECON_P4_STYLE_MAX_TOKENS,
      budget: job.budget,
      cost: job.cost,
      job,
      generate,
      notify: deps.notify,
      nowIso,
      label: '风格分析',
    });
    if (!call.ok) {
      if (call.kind === 'budget-capped') {
        capDeconUnit(jobId, pass, unit, call.note, nowIso());
        return { status: 'capped', message: call.note, stats };
      }
      return failUnit(call.kind === 'length' ? `${call.note}——已挂起（不落半程产物）` : call.note);
    }
    const parsedSections = parseDeconStyleSectionsResponse(call.text);
    if (parsedSections === null)
      return failUnit('风格分析输出不可解析为可用节 JSON——整体拒收（不硬给风格卡）');
    stats.llmSections = Object.keys(parsedSections.sections).length;
    stats.droppedSections = parsedSections.dropped;
    const excerpt = selectDeconStyleExcerpt(derived, blocks, material.chapters, labelsByChapter);
    if (excerpt === null)
      return failUnit('节选选段失败（材料无可用原文段）——风格卡无 few-shot 范本，不产空壳卡');
    stats.excerptChars = excerpt.text.length;
    excerptAnchor = excerpt.anchor;
    sections = {
      ...parsedSections.sections,
      stats: styleStatsText,
      excerpt: ['```text', excerpt.text, '```'].join('\n'),
      appendix: `来源：《${material.name}》（材料 ${materialId}）。本报告为本地拆书私用的节选级引用，不复制全文。`,
    };
    const picked = await pickPack('full_decon', derived.length >= EXEMPLAR_WINDOW_MIN_CHARS);
    if (picked.cappedMessage) return { status: 'capped', message: picked.cappedMessage, stats };
    exemplarPack = picked.pack;
  }

  const payload: DeconStylePayload = {
    sections,
    excerptAnchors: [excerptAnchor],
    bookTitle: material.name,
    materialId,
    ...(exemplarPack ? { exemplarPack } : {}),
  };
  if (!deconStylePayloadSchema.safeParse(payload).success) {
    return failUnit('风格 payload 未过契约校验（内部错误——装配与契约漂移，请报告）');
  }
  const outputHash = hashDeconProductOutput(payload);
  const reportMd = renderDeconStyleReportMd(material.name, payload);

  const wrote = getDb().transaction(() => {
    const ok = upsertDeconProduct({ jobId, pass, unit, payload, updatedAt: nowIso() });
    if (!ok) return false;
    const reportOk = upsertDeconReport({
      jobId,
      kind: 'style_report',
      unit: 'all',
      contentMd: reportMd,
      anchors: [excerptAnchor],
      dimension: 'style',
      updatedAt: nowIso(),
    });
    if (!reportOk) return false;
    writeDeconPassState(
      jobId,
      pass,
      unit,
      'done',
      { outputRef: `product:${pass}:${unit}`, outputHash },
      nowIso(),
    );
    return true;
  })();
  if (!wrote) {
    return failUnit('风格产物落库被写侧门拒收（内部错误——payload/report 与契约漂移，请报告）');
  }
  if (stats.droppedSections > 0 || stats.droppedSamples > 0) {
    getLogger().warn(
      { jobId, droppedSections: stats.droppedSections, droppedSamples: stats.droppedSamples },
      'decon p4 style: dropped malformed sections / over-cap samples (counted, not silent)',
    );
  }
  return { status: 'done', stats };
}
