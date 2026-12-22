import {
  DECON_EMOTIONAL_BEATS,
  DECON_HOOK_TYPES,
  DECON_PLOT_PHASES,
  DECON_TRANSITION_TYPES,
  deconChapterLabelsSchema,
  deconFactsSchema,
  type DeconChapterLabels,
  type DeconDictionaryEntry,
  type DeconEmotionalBeat,
  type DeconFacts,
  type DeconGranularity,
  type DeconHookType,
  type DeconPlotPhase,
  type DeconSpan,
  type DeconTransitionType,
} from '@closure/shared-contracts';

export interface DeconBatchPolicy {
  readonly granularity: DeconGranularity;
  readonly batched: boolean;
  readonly mergeP1bP3a: boolean;
  readonly targetChars: number;
  readonly maxChaptersPerBatch: number;
  readonly reviewGrouped: boolean;
  readonly reviewTargetChapters: number;
  readonly reviewMaxChapters: number;
}

const makePolicy = (
  granularity: DeconGranularity,
  batched: boolean,
  mergeP1bP3a: boolean,
  targetChars: number,
  maxChaptersPerBatch: number,
  reviewGrouped: boolean,
  reviewTargetChapters: number,
  reviewMaxChapters: number,
): DeconBatchPolicy => ({
  granularity,
  batched,
  mergeP1bP3a,
  targetChars,
  maxChaptersPerBatch,
  reviewGrouped,
  reviewTargetChapters,
  reviewMaxChapters,
});

/** Resolve batching policy (`'auto'` keeps `<= 20` chapters single-chapter for precision). */
export function resolveDeconBatchPolicy(
  chapterCount: number,
  granularity?: DeconGranularity,
): DeconBatchPolicy {
  const mode: DeconGranularity = granularity ?? 'auto';
  if (mode === 'chapter') return makePolicy('chapter', false, false, 18_000, 1, false, 1, 1);
  if (mode === 'batched')
    return makePolicy('batched', chapterCount > 1, true, 22_000, 8, chapterCount > 1, 8, 10);
  if (chapterCount <= 20) return makePolicy('auto', false, false, 18_000, 1, false, 1, 1);
  if (chapterCount <= 150)
    return makePolicy('auto', true, true, 15_000, 5, chapterCount > 80, 6, 10);
  return makePolicy('auto', true, true, 22_000, 8, true, 8, 10);
}

/** Contiguous chapter bin-packing; a single chapter over `targetChars` is emitted alone intact. */
export function buildDeconChapterBatches<
  T extends { index: number; charStart: number; charEnd: number },
>(
  chapters: readonly T[],
  policy: Pick<DeconBatchPolicy, 'targetChars' | 'maxChaptersPerBatch'>,
): T[][] {
  if (chapters.length === 0) return [];
  const maxChapters = Math.max(1, Math.trunc(policy.maxChaptersPerBatch));
  const targetChars = Math.max(0, policy.targetChars);
  const batches: T[][] = [];
  let current: T[] = [];
  let currentChars = 0;
  for (const ch of chapters) {
    const chChars = Math.max(0, ch.charEnd - ch.charStart);
    if (
      current.length > 0 &&
      (current.length >= maxChapters || currentChars + chChars > targetChars)
    ) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(ch);
    currentChars += chChars;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** Format chapter indexes as `'ch:5'` (single) or `'ch:5-8'` (min/max range). */
export function formatDeconChapterRangeUnit(chapterIndexes: readonly number[]): string {
  if (chapterIndexes.length === 0) return 'ch:0';
  let min = chapterIndexes[0]!;
  let max = min;
  for (let i = 1; i < chapterIndexes.length; i += 1) {
    const v = chapterIndexes[i]!;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return min === max ? `ch:${min}` : `ch:${min}-${max}`;
}

export const DECON_P1B_P3A_BATCH_MAX_TOKENS = 16_384;
export const BATCH_PREV_SYNOPSIS_WINDOW = 3;
const BATCH_P3A_MAX_ITEMS = 300;
const HOOK_SET: ReadonlySet<string> = new Set([...DECON_HOOK_TYPES, 'other']);
const TRANS_SET: ReadonlySet<string> = new Set([...DECON_TRANSITION_TYPES, 'other']);
const BEAT_SET: ReadonlySet<string> = new Set(DECON_EMOTIONAL_BEATS);
const PHASE_SET: ReadonlySet<string> = new Set(DECON_PLOT_PHASES);

export const DECON_P1B_P3A_BATCH_SYSTEM_PROMPT = [
  '你是小说拆解的事实层+打标层单遍提取器，一次读取连续多章正文，同时输出每章的 facts 与 labels。',
  '仅基于给定正文作答，不要调用任何工具，禁止编造正文中不存在的内容。',
  '请高信号精简输出：保留完整 1-3 句 synopsis、核心事件/关系/伏笔/信息差与关键钩子/转折/情绪拍/爽点/设定段/弧界候选，勿铺陈低价值细碎引文以防截断。',
  '输出纯 JSON 对象：{"chapters":[{"chapterIndex":章号整数,"facts":{"synopsis":"1-3句","entities":[{"name","type","paraRange","quote"}],"events":[{"what","paraRange","quote","kernel?"}],"relationshipEdges":[{"from","to","kind","paraRange","quote"}],"foreshadowPlanted":[{"hint","paraRange","quote"}],"infoGap":[{"type","paraRange","quote"}]},"labels":{"hooks":[{"type","paraRange","quote"}],"transitions":[{"type","paraRange","quote"}],"emotionalBeats":[{"beat","paraRange","quote"}],"plotPhase":"拉仇恨|积蓄|释放|落袋为安|null","highlightSpans":[{"paraRange","quote"}],"expositionSpans":[{"paraRange","quote"}],"arcBoundary":{"isCandidate":true,"confidence":0.8,"signal":"简短理由"}|null}}]}',
  '- entities.type ∈ person/place/item/organization/concept；infoGap.type ∈ 爽感预期/信息前置/悬疑未知/方法预期/全知巧合/主观误导；',
  '- hooks.type ∈ 被迫压力钩/排行贪欲钩/人物情感钩/人前显圣钩/全村希望钩/解决能力钩/外挂神器钩/未知悬疑钩/方法掌控钩/信息前置钩/信息预期钩/other；',
  '- transitions.type ∈ 阻碍转折/方法转折/误导转折/偏差转折/反差转折/规则转折/目的转折/人物转折/动态转折/other；emotionalBeats.beat ∈ 拉扯/推动/上行/下行/起伏/持续动态/层层递进。',
  '- paraRange={"start":段号,"end":段号}（半开区间），只能引用该章对应全局段号；quote 为逐字原文。chapters 必须覆盖全部输入 chapterIndex。',
].join('\n');

export function buildBatchPrevWindow(
  synopses: ReadonlyMap<number, string>,
  firstIdx: number,
  chLabel: (idx: number) => string,
): string[] {
  const out: string[] = [];
  for (let i = Math.max(0, firstIdx - BATCH_PREV_SYNOPSIS_WINDOW); i < firstIdx; i += 1) {
    const s = synopses.get(i);
    if (s !== undefined) out.push(`${chLabel(i)}：${s}`);
  }
  return out;
}

export interface BatchPromptChapterSlice {
  chapterIndex: number;
  blockStart: number;
  blockEnd: number;
}

export function buildP1bP3aBatchUserPrompt(
  batch: readonly BatchPromptChapterSlice[],
  dict: readonly DeconDictionaryEntry[],
  prevSynopses: readonly string[],
  derived: string,
  blocks: ReadonlyArray<{ start: number; end: number }>,
  chLabel: (idx: number) => string,
): string {
  const sections: string[] =
    dict.length > 0
      ? [
          '【实体词典（name | type）——优先使用词典内名字写法】',
          ...dict.map((e) => `${e.name} | ${e.type}`),
          '',
        ]
      : ['【实体词典为空——照常提取实体】', ''];
  if (prevSynopses.length > 0) {
    sections.push('【前情概要（仅供上下文理解，不要重复输出）】', ...prevSynopses, '');
  }
  sections.push(
    `【本批待提取章节（共 ${batch.length} 章；chapterIndex=${batch.map((b) => b.chapterIndex).join(',')}）】`,
  );
  for (const item of batch) {
    const numbered: string[] = [];
    for (let bi = item.blockStart; bi < item.blockEnd; bi += 1) {
      numbered.push(`【P${bi}】${derived.slice(blocks[bi]!.start, blocks[bi]!.end)}`);
    }
    sections.push(
      `=== chapterIndex=${item.chapterIndex} | ${chLabel(item.chapterIndex)} | 段号范围 P${item.blockStart}–P${item.blockEnd - 1} ===`,
      numbered.join('\n\n'),
      '',
    );
  }
  return sections.join('\n');
}

function takeStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v : null;
}

function takeAnchored(
  v: unknown,
): { paraRange: { start: number; end: number }; quote: string } | null {
  if (v === null || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  const pr = r.paraRange as Record<string, unknown> | null | undefined;
  const quote = takeStr(r.quote);
  if (!pr || typeof pr !== 'object' || quote === null) return null;
  if (
    typeof pr.start !== 'number' ||
    !Number.isInteger(pr.start) ||
    pr.start < 0 ||
    typeof pr.end !== 'number' ||
    !Number.isInteger(pr.end) ||
    pr.end < 0
  ) {
    return null;
  }
  return { paraRange: { start: pr.start, end: pr.end }, quote };
}

type VerifySpanFn = (pr: { start: number; end: number }, quote: string) => DeconSpan | null;

function verifyTypedItems<T extends string>(
  rawList: unknown,
  field: string,
  allowed: ReadonlySet<string>,
  verify: VerifySpanFn,
  onMalformed: () => void,
  onItem: () => void,
): Array<{ value: T; span: DeconSpan }> {
  const out: Array<{ value: T; span: DeconSpan }> = [];
  if (!Array.isArray(rawList)) return out;
  for (const el of rawList) {
    const r = el && typeof el === 'object' ? (el as Record<string, unknown>) : null;
    const a = r ? takeAnchored(r) : null;
    const v = r ? takeStr(r[field]) : null;
    if (!a || !v || !allowed.has(v)) {
      onMalformed();
      continue;
    }
    onItem();
    const span = verify(a.paraRange, a.quote);
    if (span) out.push({ value: v as T, span });
  }
  return out;
}

function verifyPlainSpans(
  rawList: unknown,
  verify: VerifySpanFn,
  onMalformed: () => void,
  onItem: () => void,
): DeconSpan[] {
  const out: DeconSpan[] = [];
  if (!Array.isArray(rawList)) return out;
  for (const el of rawList) {
    const a = takeAnchored(el);
    if (!a) {
      onMalformed();
      continue;
    }
    onItem();
    const span = verify(a.paraRange, a.quote);
    if (span) out.push(span);
  }
  return out;
}

export function verifyBatchChapterLabels(
  raw: unknown,
  verify: VerifySpanFn,
): { labels: DeconChapterLabels; droppedMalformed: number } | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const keys = [
    'hooks',
    'transitions',
    'emotionalBeats',
    'plotPhase',
    'highlightSpans',
    'expositionSpans',
    'arcBoundary',
  ];
  if (!keys.some((k) => k in o)) return null;
  let droppedMalformed = 0;
  let count = 0;
  const bad = () => {
    droppedMalformed += 1;
  };
  const inc = () => {
    count += 1;
  };
  const hooks = verifyTypedItems<DeconHookType | 'other'>(
    o.hooks,
    'type',
    HOOK_SET,
    verify,
    bad,
    inc,
  ).map((x) => ({ type: x.value, span: x.span }));
  const transitions = verifyTypedItems<DeconTransitionType | 'other'>(
    o.transitions,
    'type',
    TRANS_SET,
    verify,
    bad,
    inc,
  ).map((x) => ({ type: x.value, span: x.span }));
  const emotionalBeats = verifyTypedItems<DeconEmotionalBeat>(
    o.emotionalBeats,
    'beat',
    BEAT_SET,
    verify,
    bad,
    inc,
  ).map((x) => ({ beat: x.value, span: x.span }));
  const highlightSpans = verifyPlainSpans(o.highlightSpans, verify, bad, inc);
  const expositionSpans = verifyPlainSpans(o.expositionSpans, verify, bad, inc);
  if (count > BATCH_P3A_MAX_ITEMS) return null;

  let plotPhase: DeconPlotPhase | null = null;
  if ('plotPhase' in o && o.plotPhase !== null) {
    const p = takeStr(o.plotPhase);
    if (p && PHASE_SET.has(p)) plotPhase = p as DeconPlotPhase;
    else droppedMalformed += 1;
  }
  let arcBoundary: DeconChapterLabels['arcBoundary'] = null;
  if ('arcBoundary' in o && o.arcBoundary !== null) {
    const ab =
      o.arcBoundary && typeof o.arcBoundary === 'object'
        ? (o.arcBoundary as Record<string, unknown>)
        : null;
    if (
      !ab ||
      typeof ab.isCandidate !== 'boolean' ||
      typeof ab.confidence !== 'number' ||
      ab.confidence < 0 ||
      ab.confidence > 1
    ) {
      droppedMalformed += 1;
    } else {
      const signal = takeStr(ab.signal);
      arcBoundary = {
        isCandidate: ab.isCandidate,
        confidence: ab.confidence,
        ...(signal ? { signal } : {}),
      };
    }
  }
  const candidate: DeconChapterLabels = {
    hooks,
    transitions,
    emotionalBeats,
    plotPhase,
    highlightSpans,
    expositionSpans,
    arcBoundary,
  };
  return deconChapterLabelsSchema.safeParse(candidate).success
    ? { labels: candidate, droppedMalformed }
    : null;
}

export interface ParsedFactsSegmentLike {
  output: {
    synopsis: string;
    entities: Array<{
      name: string;
      type: DeconFacts['entities'][number]['type'];
      paraRange: { start: number; end: number };
      quote: string;
    }>;
    events: Array<{
      what: string;
      kernel?: boolean;
      paraRange: { start: number; end: number };
      quote: string;
    }>;
    relationshipEdges: Array<{
      from: string;
      to: string;
      kind: string;
      paraRange: { start: number; end: number };
      quote: string;
    }>;
    foreshadowPlanted: Array<{
      hint: string;
      paraRange: { start: number; end: number };
      quote: string;
    }>;
    infoGap: Array<{
      type: DeconFacts['infoGap'][number]['type'];
      paraRange: { start: number; end: number };
      quote: string;
    }>;
  };
  droppedMalformed: number;
  itemCount: number;
}

export function verifyBatchChapterFacts(
  parsed: ParsedFactsSegmentLike,
  capSynopsis: (parts: readonly string[]) => { synopsis: string; droppedSentences: number },
  verify: VerifySpanFn,
): { facts: DeconFacts; synopsisSentencesDropped: number } | null {
  const mapList = <T extends { paraRange: { start: number; end: number }; quote: string }, R>(
    list: readonly T[],
    fn: (el: T, span: DeconSpan) => R,
  ): R[] => {
    const out: R[] = [];
    for (const el of list) {
      const span = verify(el.paraRange, el.quote);
      if (span) out.push(fn(el, span));
    }
    return out;
  };
  const syn = capSynopsis([parsed.output.synopsis]);
  const ok = deconFactsSchema.safeParse({
    synopsis: syn.synopsis,
    entities: mapList(parsed.output.entities, (e, span) => ({ name: e.name, type: e.type, span })),
    events: mapList(parsed.output.events, (e, span) => ({
      what: e.what,
      ...(e.kernel === true ? { kernel: true } : {}),
      span,
    })),
    relationshipEdges: mapList(parsed.output.relationshipEdges, (e, span) => ({
      from: e.from,
      to: e.to,
      kind: e.kind,
      span,
    })),
    foreshadowPlanted: mapList(parsed.output.foreshadowPlanted, (e, span) => ({
      hint: e.hint,
      span,
    })),
    infoGap: mapList(parsed.output.infoGap, (e, span) => ({ type: e.type, span })),
  });
  return ok.success ? { facts: ok.data, synopsisSentencesDropped: syn.droppedSentences } : null;
}

export interface BatchPairStatsDelta {
  extracted: number;
  droppedNoAnchor: number;
  droppedMalformed: number;
  synopsisSentencesDropped: number;
}

/** Parse, anchor-verify, and schema-validate one chapter's `{ facts, labels }` batch entry. */
export function verifyBatchChapterPair(
  chapterIndex: number,
  blockStart: number,
  blockEnd: number,
  rawFacts: unknown,
  rawLabels: unknown,
  derived: string,
  blocks: ReadonlyArray<{ start: number; end: number }>,
  hooks: {
    maxItemsPerSegment: number;
    parseSegmentResponse: (raw: string) => ParsedFactsSegmentLike | null;
    capSynopsis: (parts: readonly string[]) => { synopsis: string; droppedSentences: number };
    buildAnchor: (
      pr: { start: number; end: number },
      seg: { blockStart: number; blockEnd: number },
      blocks: ReadonlyArray<{ start: number; end: number }>,
      chapterIndex: number,
    ) => DeconSpan | null;
    isQuoteInSpan: (quote: string, spanText: string) => boolean;
  },
): { facts: DeconFacts; labels: DeconChapterLabels; d: BatchPairStatsDelta } | null {
  if (!rawFacts || typeof rawFacts !== 'object') return null;
  const parsedFacts = hooks.parseSegmentResponse(JSON.stringify(rawFacts));
  if (!parsedFacts || parsedFacts.itemCount > hooks.maxItemsPerSegment) return null;
  const seg = { blockStart, blockEnd };
  let droppedNoAnchor = 0;
  const verify: VerifySpanFn = (pr, quote) => {
    const span = hooks.buildAnchor(pr, seg, blocks, chapterIndex);
    if (!span || !hooks.isQuoteInSpan(quote, derived.slice(span.charStart, span.charEnd))) {
      droppedNoAnchor += 1;
      return null;
    }
    return span;
  };
  const factsRes = verifyBatchChapterFacts(parsedFacts, hooks.capSynopsis, verify);
  const labelsRes = factsRes ? verifyBatchChapterLabels(rawLabels, verify) : null;
  if (!factsRes || !labelsRes) return null;
  return {
    facts: factsRes.facts,
    labels: labelsRes.labels,
    d: {
      extracted: 1,
      droppedNoAnchor,
      droppedMalformed: parsedFacts.droppedMalformed + labelsRes.droppedMalformed,
      synopsisSentencesDropped: factsRes.synopsisSentencesDropped,
    },
  };
}
