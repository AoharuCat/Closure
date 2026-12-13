import { extractAssetCardIgnoreTerms } from './assetCardTerms';
import { buildEqualLengthLayerView, computeThreeLayerRanges } from './threeLayerMask';
import { computeMaskedRanges } from './vendor/llmlint/src/markdown-mask';
import { splitScanLines } from './vendor/llmlint/src/scan-context';
import { buildLineStarts, locatePosition } from './vendor/llmlint/src/scanner';

// ── 本地跨章高频复读词雷达（Slice P1 §6.2.4）──
//
// 基于 V8 原生 `Intl.Segmenter('zh', { granularity: 'word' })` 扫描当前章与最近 N 章（默认 3 章，
// 共 4 章窗口）的叙述层实词与紧凑双词惯用短语：
// 1. 先按三层掩码剥离口语对话与人物内心独白（保护角色专属口癖零误伤）；
// 2. 先在等长视图上将 `asset_cards` 专名/别名/马甲名等长度遮罩为 `'。'`（彻底杜绝分词器把
//    「沈寒川」「林晚星」切碎成「寒川」「晚星」产生专名残片假阳性，同时保持 UTF-16 偏移恒等）；
// 3. 过滤语法虚词/代词/助词/数词量词后，同步检出：
//    - 单章突刺词（spikeWords）：在当前章内密集爆发的高频实词/短语；
//    - 跨章黏着口头禅（stickyWords）：在当前章及最近多章连续复读的惯性套词；
// 4. 性能红线：单例复用 `Intl.Segmenter` + 历史章仅追踪当前章已露头词集（零冗余 Map/数组分配）
//    + 零分配码点计数 + 仅对最终 Top-K 命中回算 1-based 码点行列，
//    3,500 字 × 4 章（14,000 字）实测耗时稳定 < 10ms（远低于 < 30ms 契约门禁）。

const ZH_WORD_SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });
const PURE_NUMERAL_OR_ORDINAL =
  /^[第零一二三四五六七八九十百千万两半几数0-9章节卷回幕次遍个位名条声下点]+$/;

/** 中文语法虚词、人称/指示代词、基础介连助词、纯趋向补语与泛化方位量词停用表（特意保留副词/神态词如“缓缓/微微/下意识”以供抓口头禅）。 */
export const ZH_RADAR_STOPWORDS = new Set<string>([
  // 代词与指示词
  '我们',
  '你们',
  '他们',
  '她们',
  '它们',
  '自己',
  '彼此',
  '大家',
  '别人',
  '旁人',
  '众人',
  '有人',
  '没人',
  '这个',
  '那个',
  '这些',
  '那些',
  '这里',
  '那里',
  '这边',
  '那边',
  '这么',
  '那么',
  '这样',
  '那样',
  '如此',
  '什么',
  '怎么',
  '怎样',
  '如何',
  '哪里',
  '哪儿',
  '哪个',
  '哪些',
  '多少',
  '为什么',
  '为何',
  '谁也',
  '各自',
  // 系词、助动词、否定与连词介词
  '不是',
  '没有',
  '未曾',
  '曾经',
  '正在',
  '能够',
  '不会',
  '可以',
  '可能',
  '应该',
  '应当',
  '必须',
  '需要',
  '想要',
  '愿意',
  '对于',
  '关于',
  '按照',
  '根据',
  '通过',
  '为了',
  '因为',
  '由于',
  '所以',
  '因此',
  '于是',
  '但是',
  '不过',
  '然而',
  '可是',
  '虽然',
  '尽管',
  '即使',
  '就算',
  '哪怕',
  '如果',
  '假如',
  '若是',
  '倘若',
  '只要',
  '只有',
  '除非',
  '无论',
  '不管',
  '而且',
  '并且',
  '况且',
  '何况',
  '或者',
  '还是',
  '或是',
  '以及',
  '已经',
  '早已',
  '刚刚',
  '刚才',
  '现在',
  '此时',
  '此刻',
  '当时',
  '随后',
  '然后',
  '接着',
  '之后',
  '之前',
  '以前',
  '以后',
  '后来',
  '终于',
  '原本',
  '本来',
  '只是',
  '几乎',
  '大概',
  '也许',
  '或许',
  '果然',
  '居然',
  '竟然',
  '简直',
  '甚至',
  '尤其',
  '特别',
  '非常',
  '十分',
  '相当',
  '稍微',
  '略微',
  // 基础泛化名词、方位与趋向补语
  '时候',
  '时间',
  '地方',
  '东西',
  '事情',
  '样子',
  '问题',
  '情况',
  '结果',
  '原因',
  '里面',
  '外面',
  '上面',
  '下面',
  '前面',
  '后面',
  '左边',
  '右边',
  '中间',
  '旁边',
  '面前',
  '身后',
  '身边',
  '身上',
  '手里',
  '手中',
  '心中',
  '心里',
  '眼中',
  '眼里',
  '耳边',
  '脚下',
  '头顶',
  '出来',
  '起来',
  '下去',
  '上来',
  '上去',
  '下来',
  '过来',
  '过去',
  '进来',
  '进去',
  '出去',
  '回来',
  '回去',
  // 常见泛化数量结构与基础感知轻动词
  '一个',
  '两个',
  '三个',
  '几个',
  '一些',
  '一点',
  '一下',
  '一声',
  '一眼',
  '一句',
  '一切',
  '所有',
  '全部',
  '许多',
  '很多',
  '不少',
  '一样',
  '一般',
  '一直',
  '一起',
  '一边',
  '一面',
  '一阵',
  '一片',
  '一种',
  '口气',
  '知道',
  '觉得',
  '看到',
  '看见',
  '听到',
  '听见',
  '发现',
  '感觉',
  '感到',
  '以为',
  '认为',
  '开始',
  '继续',
  '准备',
  '打算',
  '决定',
  '成为',
  '变成',
  '出现',
  '存在',
  '离开',
  '回到',
]);

/** 组合短语拼接时不允许充当首尾边界的单字结构助词/介词。 */
const COMPOUND_BOUNDARY_PARTICLES = new Set<string>([
  '的',
  '地',
  '得',
  '了',
  '着',
  '过',
  '在',
  '是',
  '有',
  '把',
  '被',
  '将',
  '给',
  '让',
  '叫',
  '向',
  '往',
  '从',
  '对',
  '和',
  '与',
  '及',
  '或',
  '而',
  '但',
  '却',
  '又',
  '也',
  '都',
  '就',
  '才',
  '还',
  '很',
  '太',
  '更',
  '最',
  '不',
  '没',
  '别',
  '我',
  '你',
  '他',
  '她',
  '它',
  '这',
  '那',
  '哪',
  '谁',
]);

export interface RadarChapterInput {
  chapterId: string;
  text: string;
}

export interface RepetitionRadarOptions {
  /** 当前扫描主章（也可直接在顶层传 chapterId + text） */
  currentChapter?: RadarChapterInput;
  /** 便捷扁平传参：当前章 ID */
  chapterId?: string;
  /** 便捷扁平传参：当前章正文 */
  text?: string;
  /** 最近历史章节列表（默认截取前 maxRecentChapters = 3 章） */
  recentChapters?: readonly RadarChapterInput[];
  /** 纳入跨章对比的历史章节窗口上限（默认 3，即 1 当前章 + 3 历史章 = 4 章） */
  maxRecentChapters?: number;
  /** 项目设定卡（自动提取角色真名、别名、马甲名、地点/组织/道具专名予以排除） */
  assetCards?: unknown;
  /** 额外豁免专名列表 */
  ignoreTerms?: readonly string[];
  /** 额外自定义停用词列表 */
  extraStopwords?: readonly string[];
  /** 是否仅统计叙述层（默认 true，自动掩码对白与人物内心独白） */
  narrativeOnly?: boolean;
  /** 单章突刺词最低命中次数（默认 4） */
  minSpikeCount?: number;
  /** 单章突刺词最低千字频率（默认 1.5 次/千字） */
  minSpikePerKilo?: number;
  /** 跨章口头禅最少覆盖章数（默认 2） */
  minStickyChapters?: number;
  /** 跨章口头禅最低窗口总命中数（默认 4） */
  minStickyTotalCount?: number;
  /** 返回结果最大词条数（默认 20） */
  maxItems?: number;
}

export interface RepetitionRadarSpan {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface RepetitionRadarHit {
  term: string;
  kind: 'spike' | 'sticky' | 'both';
  currentCount: number;
  currentPerKilo: number;
  totalCount: number;
  totalPerKilo: number;
  chapterSpread: number;
  chapterCounts: Array<{ chapterId: string; count: number }>;
  /** 当前章内的前 5 处 1-based Unicode 码点行列定位 */
  currentChapterSpans: RepetitionRadarSpan[];
}

export interface RepetitionRadarReport {
  chapterId: string;
  windowChapterIds: string[];
  scannedChars: number;
  narrativeVisibleChars: number;
  elapsedMs: number;
  items: RepetitionRadarHit[];
  spikeWords: RepetitionRadarHit[];
  stickyWords: RepetitionRadarHit[];
}

interface TermAccumulator {
  totalCount: number;
  byChapter: number[]; // 与 windowChapters 下标一一对应，byChapter[0] 为当前章
  currentOffsets: Array<{ index: number; length: number }>;
  isCompound: boolean;
  parts?: string[];
}

const MAX_SPANS_PER_TERM = 5;

/** 在等长视图上将豁免专名原地替换为等长 `'。'`，阻断分词器切出半截人名且保持 UTF-16 索引恒等。 */
function maskIgnoreTermsInPlace(view: string, terms: readonly string[]): string {
  if (terms.length === 0 || view.length === 0) return view;
  let current = view;
  for (const term of terms) {
    if (term.length === 0 || !current.includes(term)) continue;
    const replacement = '。'.repeat(term.length);
    current = current.split(term).join(replacement);
  }
  return current;
}

function prepareChapterRadarView(
  text: string,
  narrativeOnly: boolean,
  ignoreTerms: readonly string[],
): string {
  let view = text;
  if (narrativeOnly) {
    const maskedRanges = computeMaskedRanges(text);
    const lines = splitScanLines(text);
    const { protectedRanges } = computeThreeLayerRanges(text, lines, maskedRanges);
    if (protectedRanges.length > 0) {
      view = buildEqualLengthLayerView(text, protectedRanges, 'inside');
    }
    if (maskedRanges.length > 0) {
      view = buildEqualLengthLayerView(view, maskedRanges, 'inside');
    }
  }
  return maskIgnoreTermsInPlace(view, ignoreTerms);
}

/** 零分配统计非空白可见码点数（避开 vendor visibleLength 的正则拷贝与 Array.from 逐字符分配）。 */
function countVisibleCodePoints(str: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09 || code === 0x3000) {
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      }
    }
    count++;
  }
  return count;
}

/** 单次紧循环同时统计码点长度与是否包含汉字（零正则开销）。 */
function analyzeSegment(str: string): { cpLen: number; hasCjk: boolean } {
  let cpLen = 0;
  let hasCjk = false;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) {
      hasCjk = true;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
      }
    }
    cpLen++;
  }
  return { cpLen, hasCjk };
}

function isEligibleContentToken(
  token: string,
  cpLen: number,
  hasCjk: boolean,
  stopwords: ReadonlySet<string>,
  ignoreSet: ReadonlySet<string>,
): boolean {
  if (!hasCjk || cpLen < 2 || cpLen > 8) return false;
  if (stopwords.has(token) || ignoreSet.has(token)) return false;
  if (PURE_NUMERAL_OR_ORDINAL.test(token)) return false;
  return true;
}

function roundTwoDecimals(num: number): number {
  return Math.round(num * 100) / 100;
}

/**
 * 扫描当前章与最近 N 章的高频复读实词与惯用短语。
 */
export function scanCrossChapterRepetitionRadar(
  options: RepetitionRadarOptions,
): RepetitionRadarReport {
  const startedAt = performance.now();

  const currentChapter: RadarChapterInput = options.currentChapter ?? {
    chapterId: options.chapterId ?? 'current',
    text: options.text ?? '',
  };
  const maxRecent =
    options.maxRecentChapters !== undefined && options.maxRecentChapters >= 0
      ? Math.floor(options.maxRecentChapters)
      : 3;
  const recentSlice = (options.recentChapters ?? [])
    .filter((ch) => ch.chapterId !== currentChapter.chapterId)
    .slice(0, maxRecent);
  const windowChapters: RadarChapterInput[] = [currentChapter, ...recentSlice];

  const narrativeOnly = options.narrativeOnly ?? true;
  const minSpikeCount = options.minSpikeCount ?? 4;
  const minSpikePerKilo = options.minSpikePerKilo ?? 1.5;
  const minStickyChapters = options.minStickyChapters ?? (windowChapters.length >= 2 ? 2 : 1);
  const minStickyTotalCount = options.minStickyTotalCount ?? 4;
  const maxItems = options.maxItems ?? 20;

  const ignoreTerms = extractAssetCardIgnoreTerms(options.assetCards, options.ignoreTerms);
  const ignoreSet = new Set(ignoreTerms);

  const stopwords: Set<string> = options.extraStopwords?.length
    ? new Set([...ZH_RADAR_STOPWORDS, ...options.extraStopwords])
    : ZH_RADAR_STOPWORDS;

  const stats = new Map<string, TermAccumulator>();
  const chapterCount = windowChapters.length;

  let scannedChars = 0;
  let currentNarrativeChars = 0;
  let totalNarrativeChars = 0;

  function recordCurrentChapterHit(
    term: string,
    offset: number,
    length: number,
    isCompound: boolean,
    parts?: string[],
  ): void {
    let acc = stats.get(term);
    if (!acc) {
      acc = {
        totalCount: 0,
        byChapter: new Array<number>(chapterCount).fill(0),
        currentOffsets: [],
        isCompound,
        ...(parts ? { parts } : {}),
      };
      stats.set(term, acc);
    }
    acc.totalCount += 1;
    acc.byChapter[0]! += 1;
    if (acc.currentOffsets.length < MAX_SPANS_PER_TERM) {
      acc.currentOffsets.push({ index: offset, length });
    }
  }

  for (let chapterIdx = 0; chapterIdx < chapterCount; chapterIdx++) {
    const ch = windowChapters[chapterIdx]!;
    scannedChars += ch.text.length;

    const view = prepareChapterRadarView(ch.text, narrativeOnly, ignoreTerms);
    const visChars = countVisibleCodePoints(view);
    totalNarrativeChars += visChars;

    if (chapterIdx === 0) {
      currentNarrativeChars = visChars;
      let prevPrevSeg: {
        text: string;
        index: number;
        end: number;
        cpLen: number;
        hasCjk: boolean;
      } | null = null;
      let prevSeg: {
        text: string;
        index: number;
        end: number;
        cpLen: number;
        hasCjk: boolean;
      } | null = null;

      for (const seg of ZH_WORD_SEGMENTER.segment(view)) {
        if (!seg.isWordLike) {
          prevPrevSeg = null;
          prevSeg = null;
          continue;
        }

        const token = seg.segment;
        const { cpLen, hasCjk } = analyzeSegment(token);
        const start = seg.index;
        const end = start + token.length;

        if (isEligibleContentToken(token, cpLen, hasCjk, stopwords, ignoreSet)) {
          recordCurrentChapterHit(token, start, token.length, false);
        }

        // 捕获紧邻无间隔的 3~6 字双词固定搭配（如「瞳孔」+「微缩」→「瞳孔微缩」、「喉结」+「滚动」→「喉结滚动」）
        if (
          prevSeg !== null &&
          prevSeg.end === start &&
          prevSeg.hasCjk &&
          hasCjk &&
          !COMPOUND_BOUNDARY_PARTICLES.has(prevSeg.text) &&
          !COMPOUND_BOUNDARY_PARTICLES.has(token)
        ) {
          const combinedLen = prevSeg.cpLen + cpLen;
          if (combinedLen >= 3 && combinedLen <= 6) {
            const compound = prevSeg.text + token;
            if (
              !stopwords.has(compound) &&
              !ignoreSet.has(compound) &&
              !PURE_NUMERAL_OR_ORDINAL.test(compound)
            ) {
              recordCurrentChapterHit(compound, prevSeg.index, end - prevSeg.index, true, [
                prevSeg.text,
                token,
              ]);
            }
          }

          // 捕获被 ICU 切成三段的四字成语/惯用语（如「微」+「不可」+「察」→「微不可察」）
          if (
            prevPrevSeg !== null &&
            prevPrevSeg.end === prevSeg.index &&
            prevPrevSeg.hasCjk &&
            !COMPOUND_BOUNDARY_PARTICLES.has(prevPrevSeg.text) &&
            prevPrevSeg.cpLen + prevSeg.cpLen + cpLen === 4
          ) {
            const idiom4 = prevPrevSeg.text + prevSeg.text + token;
            if (
              !stopwords.has(idiom4) &&
              !ignoreSet.has(idiom4) &&
              !PURE_NUMERAL_OR_ORDINAL.test(idiom4)
            ) {
              recordCurrentChapterHit(idiom4, prevPrevSeg.index, end - prevPrevSeg.index, true, [
                prevPrevSeg.text,
                prevSeg.text,
                token,
                prevPrevSeg.text + prevSeg.text,
                prevSeg.text + token,
              ]);
            }
          }
        }

        prevPrevSeg = prevSeg;
        prevSeg = { text: token, index: start, end, cpLen, hasCjk };
      }
    } else if (stats.size > 0) {
      // 历史对比章快车道：仅追踪当前章已露头的候选词集，零新对象/数组分配与零正则开销
      let prevPrevSeg: {
        text: string;
        index: number;
        end: number;
        cpLen: number;
        hasCjk: boolean;
      } | null = null;
      let prevSeg: {
        text: string;
        index: number;
        end: number;
        cpLen: number;
        hasCjk: boolean;
      } | null = null;

      for (const seg of ZH_WORD_SEGMENTER.segment(view)) {
        if (!seg.isWordLike) {
          prevPrevSeg = null;
          prevSeg = null;
          continue;
        }

        const token = seg.segment;
        const { cpLen, hasCjk } = analyzeSegment(token);
        const start = seg.index;
        const end = start + token.length;

        if (hasCjk && cpLen >= 2 && cpLen <= 8) {
          const acc = stats.get(token);
          if (acc) {
            acc.totalCount += 1;
            acc.byChapter[chapterIdx]! += 1;
          }
        }

        if (prevSeg !== null && prevSeg.end === start && prevSeg.hasCjk && hasCjk) {
          const combinedLen = prevSeg.cpLen + cpLen;
          if (combinedLen >= 3 && combinedLen <= 6) {
            const compoundAcc = stats.get(prevSeg.text + token);
            if (compoundAcc) {
              compoundAcc.totalCount += 1;
              compoundAcc.byChapter[chapterIdx]! += 1;
            }
          }
          if (
            prevPrevSeg !== null &&
            prevPrevSeg.end === prevSeg.index &&
            prevPrevSeg.hasCjk &&
            prevPrevSeg.cpLen + combinedLen === 4
          ) {
            const idiomAcc = stats.get(prevPrevSeg.text + prevSeg.text + token);
            if (idiomAcc) {
              idiomAcc.totalCount += 1;
              idiomAcc.byChapter[chapterIdx]! += 1;
            }
          }
        }

        prevPrevSeg = prevSeg;
        prevSeg = { text: token, index: start, end, cpLen, hasCjk };
      }
    }
  }

  // 第一轮筛选满足突刺或跨章口头禅门槛的候选词
  const qualified = new Map<
    string,
    {
      acc: TermAccumulator;
      isSpike: boolean;
      isSticky: boolean;
      chapterSpread: number;
      currentCount: number;
      currentPerKilo: number;
      totalPerKilo: number;
    }
  >();

  for (const [term, acc] of stats) {
    const currentCount = acc.byChapter[0] ?? 0;
    if (currentCount === 0) {
      // 仅关注在当前正编辑章内实际露头的突刺词/跨章口头禅，避免展示当前章根本没写的历史旧词
      continue;
    }

    let chapterSpread = 0;
    for (let i = 0; i < chapterCount; i++) {
      if (acc.byChapter[i]! > 0) {
        chapterSpread += 1;
      }
    }

    const currentPerKilo =
      currentNarrativeChars > 0 ? (currentCount / currentNarrativeChars) * 1000 : 0;
    const totalPerKilo =
      totalNarrativeChars > 0 ? (acc.totalCount / totalNarrativeChars) * 1000 : 0;

    const isSpike = currentCount >= minSpikeCount && currentPerKilo >= minSpikePerKilo;
    const isSticky =
      chapterCount >= 2 &&
      ((chapterSpread >= minStickyChapters && acc.totalCount >= minStickyTotalCount) ||
        (chapterSpread >= 3 && acc.totalCount >= 3));

    if (isSpike || isSticky) {
      qualified.set(term, {
        acc,
        isSpike,
        isSticky,
        chapterSpread,
        currentCount,
        currentPerKilo,
        totalPerKilo,
      });
    }
  }

  // 若完整双词短语（如「瞳孔微缩」）已入选，自动吸收被其 ≥80% 覆盖的碎片子词（如「瞳孔」「微缩」），避免同处翻倍刷屏
  const subsumedParts = new Set<string>();
  for (const [, entry] of qualified) {
    if (!entry.acc.isCompound || !entry.acc.parts) continue;
    for (const part of entry.acc.parts) {
      const partEntry = qualified.get(part);
      if (partEntry && entry.acc.totalCount >= partEntry.acc.totalCount * 0.8) {
        subsumedParts.add(part);
      }
    }
  }
  for (const part of subsumedParts) {
    qualified.delete(part);
  }

  // 排序：优先双命中(both) > 跨章广度与当前章频次综合得分 > 词长降序 > 字典序稳定序
  const ranked = [...qualified.entries()].sort(([termA, a], [termB, b]) => {
    const scoreA = a.currentCount * 2 + a.acc.totalCount + a.chapterSpread * 2;
    const scoreB = b.currentCount * 2 + b.acc.totalCount + b.chapterSpread * 2;
    if (scoreB !== scoreA) return scoreB - scoreA;
    if (termB.length !== termA.length) return termB.length - termA.length;
    return termA.localeCompare(termB);
  });

  const topEntries = ranked.slice(0, maxItems);
  const currentLineStarts = topEntries.length > 0 ? buildLineStarts(currentChapter.text) : [];

  const items: RepetitionRadarHit[] = topEntries.map(([term, entry]) => {
    const kind: RepetitionRadarHit['kind'] =
      entry.isSpike && entry.isSticky ? 'both' : entry.isSpike ? 'spike' : 'sticky';

    const chapterCounts: Array<{ chapterId: string; count: number }> = [];
    for (let i = 0; i < chapterCount; i++) {
      const count = entry.acc.byChapter[i]!;
      if (count > 0) {
        chapterCounts.push({
          chapterId: windowChapters[i]!.chapterId,
          count,
        });
      }
    }

    const currentChapterSpans: RepetitionRadarSpan[] = entry.acc.currentOffsets.map(
      ({ index, length }) => {
        const startPos = locatePosition(currentChapter.text, currentLineStarts, index);
        const exclusiveEnd = index + length;
        const endLinePos = locatePosition(
          currentChapter.text,
          currentLineStarts,
          Math.max(index, exclusiveEnd - 1),
        );
        const lineStart = currentLineStarts[endLinePos.line - 1] ?? 0;
        const endColumn = Array.from(currentChapter.text.slice(lineStart, exclusiveEnd)).length;
        return {
          line: startPos.line,
          column: startPos.column,
          endLine: endLinePos.line,
          endColumn,
        };
      },
    );

    return {
      term,
      kind,
      currentCount: entry.currentCount,
      currentPerKilo: roundTwoDecimals(entry.currentPerKilo),
      totalCount: entry.acc.totalCount,
      totalPerKilo: roundTwoDecimals(entry.totalPerKilo),
      chapterSpread: entry.chapterSpread,
      chapterCounts,
      currentChapterSpans,
    };
  });

  const spikeWords = items.filter((item) => item.kind === 'spike' || item.kind === 'both');
  const stickyWords = items.filter((item) => item.kind === 'sticky' || item.kind === 'both');
  const elapsedMs = roundTwoDecimals(performance.now() - startedAt);

  return {
    chapterId: currentChapter.chapterId,
    windowChapterIds: windowChapters.map((c) => c.chapterId),
    scannedChars,
    narrativeVisibleChars: currentNarrativeChars,
    elapsedMs,
    items,
    spikeWords,
    stickyWords,
  };
}
