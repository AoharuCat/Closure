export const CHINESE_ANTI_AI_CRITERIA_IDS = [
  'tricolon_parallelism',
  'abstract_emotion_telling',
  'translationese_connectors',
  'template_micro_actions',
  'preachy_ending_elevation',
  'over_symmetric_similes',
  'pseudo_deep_monologue',
  'omniscient_motive_explaining',
  'modifier_overload',
  'mechanical_scene_transition',
  'uniform_sentence_rhythm_cv',
] as const;

export type ChineseAntiAiCriterionId = (typeof CHINESE_ANTI_AI_CRITERIA_IDS)[number];

export interface ChineseAntiAiCriterionFinding {
  readonly criterionId: ChineseAntiAiCriterionId;
  readonly criterionIndex: number;
  readonly title: string;
  readonly paragraphId: string;
  readonly evidenceSentence: string;
  readonly rewriteSuggestion: string;
}

export interface ChineseClauseRhythmMetrics {
  readonly clauseCount: number;
  readonly meanLength: number;
  readonly stdDev: number;
  readonly cv: number;
  readonly uniformRhythmFlagged: boolean;
}

export interface ChineseAntiAiElevenCriteriaReport {
  readonly checked: boolean;
  readonly skipped: boolean;
  readonly skipReason?: 'empty' | 'non_chinese' | 'literary_freeform';
  readonly chapterId?: string;
  readonly findings: readonly ChineseAntiAiCriterionFinding[];
  readonly matchedCriteriaCount: number;
  readonly clauseRhythm: ChineseClauseRhythmMetrics;
}

export interface DetectChineseAntiAiElevenCriteriaOptions {
  readonly chapterId?: string;
  readonly literaryFreeform?: boolean;
  readonly structureStrictness?: string;
  readonly ignoreTerms?: readonly string[];
}

type Spec = readonly [
  Exclude<ChineseAntiAiCriterionId, 'uniform_sentence_rhythm_cv'>,
  string,
  RegExp,
  number,
  string,
];

const CJK_RE = /[\u4e00-\u9fff]/g;
const SPECS: readonly Spec[] = [
  [
    'tricolon_parallelism',
    '三段式排比泛滥',
    /(?:不是[^，。！？；\n]{1,18}[，,]?而是[^，。！？；\n]{1,18}(?:[，,；;][^，。！？；\n]{0,12}不是[^，。！？；\n]{1,18}[，,]?而是|[，,；;]?甚至)|既[^，。！？；\n]{1,14}[，,]?又[^，。！？；\n]{1,14}[，,]?(?:甚至|也|更)[^，。！？；\n]{1,16}|(?:不再|没有|只有)[^，。！？；\n]{2,12}[，,；](?:不再|没有|只有)[^，。！？；\n]{2,12}[，,；](?:不再|没有|只有)[^，。！？；\n]{2,12})/gu,
    1,
    '删去同构排比中的空转层，改用人物先后落下的具体动作或感官次序自然拉开。',
  ],
  [
    'abstract_emotion_telling',
    '情绪直译与抽象总括',
    /(?:一股难以言喻的复杂情绪涌上心头|空气仿佛(?:瞬间)?凝固了?|(?:复杂|难以名状|莫名)的情绪(?:在心底|涌上|蔓延)|内心掀起了?惊涛骇浪)/gu,
    1,
    '删去笼统情绪贴签，复用场景既有器物、视线停顿或动作阻滞呈现人物处境。',
  ],
  [
    'translationese_connectors',
    '翻译腔与冗余连接副词',
    /(?:与此同时|然而[，,]?值得注意的是|不可否认的是|在?某种程度上|显而易见的是)/gu,
    2,
    '删去议论文式逻辑垫词，直接以主语切换、动作承接或时间锚点推进叙事。',
  ],
  [
    'template_micro_actions',
    '模板化微动作复读',
    /(?:指节发白|瞳孔骤缩|嘴角勾起一抹[^，。！？\n]{0,8}弧度|喉结(?:微不可察地|上下)?滚动|眸色一沉)/gu,
    2,
    '改写为人物手头正在触碰的物件、视线落点或发声停顿，避免千人一面套语。',
  ],
  [
    'preachy_ending_elevation',
    '句尾升华与说教式收束',
    /(?:这一刻[，,]?[他她我]终于明白了[^。！？\n]{1,24}的真谛|命运的齿轮(?:悄然|就此)?开始转动|或许这就是[^。！？\n]{1,18}的意义|从这一刻起[，,]?一切都(?:彻底)?改变了)/gu,
    1,
    '删去段尾拔高格言，把镜头停在最后一件具体感官残留或未完成的动作上。',
  ],
  [
    'over_symmetric_similes',
    '过度对称修辞与强造意象',
    /(?:像一把无形的刀|宛如[^，。！？\n]{2,14}一般|犹如[^，。！？\n]{2,14}利刃|仿佛一头[^，。！？\n]{2,12}野兽)/gu,
    2,
    '削减堆叠的空泛明喻，直写当前空间的声响、温差、光线或触感本身。',
  ],
  [
    'pseudo_deep_monologue',
    '伪深度反思独白',
    /(?:冷静地分析着(?:当前|眼前)?的?局势|条理清晰地(?:反思|审视|剖析)|迅速梳理着(?:其中|眼前)?的?利弊|陷入了深深的自我剖析)/gu,
    1,
    '贴合临场节拍收紧为瞬时判断、顾忌或漏算的半句念头，把长梳理留给安全过场。',
  ],
  [
    'omniscient_motive_explaining',
    '全知视角过度解释动机',
    /(?:因为[他她]深知|这正是[他她]想要的|[他她]之所以这么做[，,]?是为了|目的正是为了让)/gu,
    1,
    '若动作与台词已传达意图，删去说破潜台词的旁白解说，保留人物试探留白。',
  ],
  [
    'modifier_overload',
    '修饰语堆叠（形容词/副词过载）',
    /(?:(?:[^，。！？；：\n]{1,8}的){3,}[^，。！？；：\n]{1,8}|[^，。！？；：\n]{1,6}而[^，。！？；：\n]{1,6}且带着一丝[^，。！？；：\n]{1,10}的)/gu,
    1,
    '剔除空转抽象定语，只保留能直接改变动作选择或感官焦点的那一处具体修饰。',
  ],
  [
    'mechanical_scene_transition',
    '机械场景过渡句',
    /(?:时间一分一秒(?:地)?过去|夜幕悄然降临|不知过了多久|随着时间的推移)/gu,
    1,
    '删去惰性转场句，直接切入时间流逝后的实景变化（茶凉、光影移位、脚步声）。',
  ],
];

const EMPTY_RHYTHM: ChineseClauseRhythmMetrics = {
  clauseCount: 0,
  meanLength: 0,
  stdDev: 0,
  cv: 0,
  uniformRhythmFlagged: false,
};

function maskTerms(text: string, ignoreTerms?: readonly string[]): string {
  if (!ignoreTerms?.length) return text;
  let out = text;
  const terms = [...new Set(ignoreTerms.map((t) => t.trim()).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );
  for (const t of terms) out = out.split(t).join('□'.repeat(t.length));
  return out;
}

function sentenceAt(p: string, idx: number): string {
  const s =
    Math.max(p.lastIndexOf('。', idx), p.lastIndexOf('！', idx), p.lastIndexOf('？', idx)) + 1;
  const e = p.slice(idx).search(/[。！？\n]/);
  return p
    .slice(s, e >= 0 ? idx + e + 1 : p.length)
    .trim()
    .slice(0, 120);
}

function computeClauseRhythm(text: string) {
  const clauses: string[] = [];
  const lens: number[] = [];
  for (const part of text.split(/[，。！？；：…\n]+/)) {
    const c = part.trim();
    const len = c.match(CJK_RE)?.length ?? 0;
    if (len < 2) continue;
    clauses.push(c);
    lens.push(len);
  }
  if (lens.length < 8)
    return { metrics: { ...EMPTY_RHYTHM, clauseCount: lens.length }, sample: '' };
  const mean = lens.reduce((a, b) => a + b, 0) / lens.length;
  const stdDev = Math.sqrt(lens.reduce((s, n) => s + (n - mean) ** 2, 0) / lens.length);
  const cv = mean > 0 ? stdDev / mean : 0;
  return {
    metrics: {
      clauseCount: lens.length,
      meanLength: Number(mean.toFixed(2)),
      stdDev: Number(stdDev.toFixed(2)),
      cv: Number(cv.toFixed(3)),
      uniformRhythmFlagged: cv < 0.28,
    },
    sample: clauses.slice(0, 3).join('，').slice(0, 120),
  };
}

export function isLiteraryFreeformArtifacts(a?: Readonly<Record<string, unknown>>): boolean {
  if (!a) return false;
  if (a['literary_freeform'] === true || a['literaryFreeform'] === true) return true;
  for (const key of ['creative_brief', 'chapter_brief', 'chapter_brief_input'] as const) {
    const o = a[key] as Record<string, unknown> | undefined;
    const mode = o?.structureStrictness ?? o?.structure_strictness ?? o?.openingMode;
    if (o && typeof o === 'object' && (o.literaryFreeform === true || mode === 'literary_freeform'))
      return true;
  }
  return false;
}

export function detectChineseAntiAiElevenCriteria(
  text: string,
  options: DetectChineseAntiAiElevenCriteriaOptions = {},
): ChineseAntiAiElevenCriteriaReport {
  const trimmed = (text ?? '').trim();
  const base = {
    chapterId: options.chapterId,
    findings: [] as ChineseAntiAiCriterionFinding[],
    matchedCriteriaCount: 0,
    clauseRhythm: EMPTY_RHYTHM,
  };
  if (!trimmed) return { checked: false, skipped: true, skipReason: 'empty', ...base };
  if (options.literaryFreeform || options.structureStrictness === 'literary_freeform')
    return { checked: false, skipped: true, skipReason: 'literary_freeform', ...base };
  const cjk = trimmed.match(CJK_RE)?.length ?? 0;
  const nonWs = trimmed.replace(/\s+/g, '').length;
  if (cjk < 20 || (nonWs > 0 && cjk / nonWs < 0.15))
    return { checked: false, skipped: true, skipReason: 'non_chinese', ...base };

  const paras = trimmed
    .split(/\r?\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const masked = paras.map((p) => maskTerms(p, options.ignoreTerms));
  const findings: ChineseAntiAiCriterionFinding[] = [];
  for (let sIdx = 0; sIdx < SPECS.length; sIdx += 1) {
    const [criterionId, title, re, minHits, rewriteSuggestion] = SPECS[sIdx]!;
    const tailOnly = criterionId === 'preachy_ending_elevation';
    let hits = 0;
    let first: { paragraphId: string; evidenceSentence: string } | null = null;
    for (let i = 0; i < masked.length; i += 1) {
      re.lastIndex = 0;
      for (let m = re.exec(masked[i]!); m !== null; m = re.exec(masked[i]!)) {
        if (tailOnly && m.index < Math.floor(masked[i]!.length * 0.45)) continue;
        hits += 1;
        first ??= { paragraphId: `P${i + 1}`, evidenceSentence: sentenceAt(paras[i]!, m.index) };
      }
    }
    if (hits >= minHits && first)
      findings.push({ criterionId, criterionIndex: sIdx + 1, title, ...first, rewriteSuggestion });
  }
  const { metrics: clauseRhythm, sample } = computeClauseRhythm(trimmed);
  if (clauseRhythm.uniformRhythmFlagged && sample)
    findings.push({
      criterionId: 'uniform_sentence_rhythm_cv',
      criterionIndex: 11,
      title: '均质化句长与节奏失衡',
      paragraphId: 'P1',
      evidenceSentence: sample,
      rewriteSuggestion: `当前中文分句长度变异系数 CV=${clauseRhythm.cv}（均长 ${clauseRhythm.meanLength} 字）偏齐整，建议按场景急缓揉开长短句节奏与动作停顿。`,
    });
  return {
    checked: true,
    skipped: false,
    chapterId: options.chapterId,
    findings,
    matchedCriteriaCount: findings.length,
    clauseRhythm,
  };
}
