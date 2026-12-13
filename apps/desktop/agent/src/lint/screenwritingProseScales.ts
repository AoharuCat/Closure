/**
 * Wave 19B + Wave 21A: L1 Deterministic Screenwriting Prose Scales (0-LLM, Non-Judgmental)
 *
 * Wave 19B 5 metrics (EP3–EP5):
 *  1. `povPronounPullbackRate`      — Repeated name/3rd-person pronoun re-triggers inside close-POV paragraphs
 *  2. `dialogueDescriptionTugCount` — Rapid micro-alternation between close-up dialogue & detached description
 *  3. `staticExpositionStallRatio`  — Contiguous zero-action zero-dialogue exposition proportion
 *  4. `triadUniformityScore` + `uniformCadenceWarning` — Mechanical ~1:1:1 split of dialogue/description/interiority
 *  5. `lightSourceProfile`          — Stage 1 non-judgmental 4-axis objective projection
 *
 * Wave 21A additions (EP18 + EP22):
 *  - `formatTextAsTypographicSkeleton` — Pure 0-LLM「脱字看形」placeholder transformer
 *  - `dialogueDescClusterScore` / `dialogueDescClusterProfile` — Intentional clustering vs 1:1 ping-pong
 *  - `dialogueLengthAsymmetryShift` — Two-speaker turn-length asymmetry shift signal
 *  - `clauseNodeWaveProfile` — Intra-sentence clause nodes (`、，；`) wave & 0–2 node anaerobic closeup
 *  - `emotionalPunctuationDensity` — 5 emotional punctuation marks (`、……！？——`) with `steady_cool` exemption
 *  - `alignExcerptToCompleteRhythmUnit` — EP22 complete 3-sense unit (`开始感→进展感→结束感`) review window
 */

import { formatTextAsTypographicSkeleton } from '@closure/shared-contracts';
import { splitNumberedParagraphs, type AiSlopParagraphSpan } from './aiSlopSixDimDetector';

export { formatTextAsTypographicSkeleton };

export type LightSourceDistribution = 'uniform' | 'clustered' | 'dialogue_heavy' | 'action_heavy';
export type LightSourceIntensity = 'restrained' | 'moderate' | 'surging';
export type LightSourceParagraphEndingTendency =
  | 'interior'
  | 'external_action'
  | 'dialogue'
  | 'mixed';
export type LightSourcePrimaryOrientation =
  | 'information'
  | 'emotion'
  | 'dramatic_performance'
  | 'mixed';

export interface LightSourceProjectionProfile {
  distribution: LightSourceDistribution;
  intensity: LightSourceIntensity;
  paragraphEndingTendency: LightSourceParagraphEndingTendency;
  primaryOrientation: LightSourcePrimaryOrientation;
  projectedImpression: string;
}

export interface TriadBalanceShares {
  dialogue: number;
  description: number;
  interiority: number;
}

export interface DialogueDescClusterProfile {
  score: number;
  alternationRate: number;
  clusterCount: number;
  singleLineEmphasisCount: number;
  pattern: 'clustered' | 'ping_pong' | 'mixed' | 'single_dominant';
}

export interface DialogueLengthAsymmetryShiftMetrics {
  detected: boolean;
  maxLengthRatio: number;
  shiftParagraphIds: string[];
  summary: string;
}

export interface ClauseNodeWaveProfile {
  clauseNodeAvg: number;
  anaerobicCloseupCount: number;
  denseShortBurstCount: number;
  hasWaveContrast: boolean;
  anaerobicParagraphIds: string[];
  denseBurstParagraphIds: string[];
}

export interface EmotionalPunctuationDensityMetrics {
  perKilo: number;
  totalHits: number;
  counts: {
    dunhao: number;
    ellipsis: number;
    exclamation: number;
    question: number;
    emDash: number;
  };
  restrainedStyleExempt: boolean;
  alert: boolean;
  note?: string;
}

export interface AlignedRhythmUnitExcerpt {
  excerpt: string;
  startOffset: number;
  endOffset: number;
  expandedToUnitBoundary: boolean;
}

export interface ScreenwritingProseScalesReport {
  povPronounPullbackRate: number;
  povPullbackHits: number;
  subjectiveParagraphCount: number;
  povPullbackParagraphIds: string[];
  povPullbackSamples: string[];
  dialogueDescriptionTugCount: number;
  dialogueDescriptionTugParagraphIds: string[];
  staticExpositionStallRatio: number;
  staticExpositionChars: number;
  longestStaticRunChars: number;
  staticStallParagraphIds: string[];
  triadUniformityScore: number;
  uniformCadenceWarning: boolean;
  triadShares: TriadBalanceShares;
  lightSourceProfile: LightSourceProjectionProfile;
  /** EP18 书面条理 1: Dialogue vs description intentional clustering score (0..1; low = 1:1 ping-pong). */
  dialogueDescClusterScore?: number;
  dialogueDescClusterProfile?: DialogueDescClusterProfile;
  /** EP18 书面条理 2: Two-speaker turn-length abrupt asymmetry shift (emotion turning point signal). */
  dialogueLengthAsymmetryShift?: DialogueLengthAsymmetryShiftMetrics;
  /** EP18 书面条理 3: Intra-sentence clause-node (`、，；`) 5-beat wave & 0–2 node anaerobic closeup. */
  clauseNodeWaveProfile?: ClauseNodeWaveProfile;
  /** EP18 书面条理 4: 5 emotional punctuation marks (`、……！？——`) density with `steady_cool` exemption. */
  emotionalPunctuationDensity?: EmotionalPunctuationDensityMetrics;
}

export interface ScreenwritingProseScalesOptions {
  knownCharacterNames?: readonly string[];
  language?: 'zh' | 'en';
  expressionLight?:
    | 'popular_clarity'
    | 'dramatic_immersion'
    | 'literary_resonance'
    | 'steady_cool'
    | 'custom';
  cadenceProjection?: 'steady_cool' | 'dynamic_surge';
}

const DIALOGUE_QUOTE_RE = /“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|"[^"\n]{2,}"/g;

const SUBJECTIVE_POV_CUE_RE =
  /(?:心想|暗想|心头|心底|心里|觉得|感到|意识到|想起|恍然|明白|视线|目光|眼神|耳边|喉咙|胸口|心跳|呼吸|眼前|脑海|忍不住|暗自|不由得|仿佛|似乎|偏偏|难道|居然|竟然)|\b(?:thought|felt|realized|noticed|wondered|knew|remembered|stared|sensed|heart|breath)\b/i;

const INTERIOR_SENTENCE_RE =
  /(?:心想|暗想|心头|心底|心里|觉得|感到|意识到|想起|明白|思忖|盘算|暗道|暗自|猜测|怀疑|犹豫|后悔|愧疚|慌乱|焦躁|庆幸|心虚|脑海里|仿佛|似乎|难道|毕竟|其实|只怕|恐怕)|\b(?:thought|felt|wondered|realized|knew|feared|hoped|remembered|doubted|silently|inside)\b/i;

const EXPOSITION_CUE_RE =
  /(?:因为|所以|其实|事实上|所谓|原本|一直以来|众所周知|换句话说|也就是说|要知道|毕竟|本质上|历来|自古以来|通常情况下|简单来说|不仅如此|除此之外|归根结底|总而言之|正因如此|根据规定|按照惯例)|\b(?:because|actually|in fact|historically|essentially|traditionally|meanwhile|furthermore|therefore|moreover|in other words)\b/i;

// Unambiguous concrete physical actions (avoids abstract compounds like 按照/划归/观点/联系)
const CONCRETE_ACTION_VERB_RE =
  /(?:推开|推过去|合上|关上|打开|起身|转身|迈步|点头|摇头|挥手|举杯|合拢|按住|摁住|放下|拉起|抽出|拔出|踢开|踹开|摔在|砸在|拍在|敲响|拧紧|折断|撕碎|扯下|掀开|踩住|跨过|跨进|弯腰|伸手|缩回|摸出|掏出|擦去|扣上|扣住|扣在|锁上|解开|披上|脱下|摘下|塞进|扔进|捡起|扛起|扶住|拨亮|拨旺|挂在|冲向|冲出|往后门冲|跃起|扑过去|退后|挡在|刺向|劈开|握紧|捏紧|攥紧|抓住|拎起|端起|倒满|泼出|咬紧|吐出|盯住|瞪着|望向|跑开|走近|坐下|站起|抬手|低头|拍桌|摔门)|\b(?:walked|ran|stood|sat|grabbed|held|pushed|pulled|lifted|turned|stared|slammed|knocked|pressed|cut|stepped|dropped|picked|reached|wiped|locked|opened|closed|threw|caught|struck|shook|bent|leaned|slid|cracked|snapped|kicked|ripped|tossed)\b/gi;

const HIGH_INTENSITY_CUE_RE =
  /(?:猛地|骤然|轰然|炸裂|嘶吼|咆哮|暴喝|厉声|狠狠|死死|疯狂|剧烈|瞬间|鲜血|碎裂|撞碎|震耳欲聋|颤抖|尖叫|撕裂|爆发|翻涌|沸腾|惊涛|崩塌)|[！!]+|\b(?:slammed|shattered|screamed|roared|exploded|violently|furiously|desperately|blood|trembled|burst)\b/gi;

const RESTRAINED_INTENSITY_CUE_RE =
  /(?:轻轻|缓缓|微微|平静|淡然|安静|沉默|默然|低声|克制|冷静|简短|停顿|不动声色|毫无波澜)|\b(?:quietly|calmly|softly|still|flatly|silently|paused|steady)\b/gi;

const PANORAMIC_DESCRIPTION_CUE_RE =
  /(?:远处|天空|云层|空气|阳光|月光|风吹|微风|街道|人群|屋檐|影子|灯光|夕阳|黄昏|夜色|四周|周围|整个|仿佛|宛如|犹如|弥漫|笼罩|矗立|延展|苍茫|寂静|斑驳|映照)|\b(?:distant|sky|clouds|sunlight|moonlight|street|shadows|horizon|air|silence|stretched|towered|glowed)\b/i;

// Note: `\b` applies ONLY to Latin pronouns, NEVER after CJK characters
const PRONOUN_START_RE = /^(?:(?:他|她|这人|那人|少年|少女|男子|女子)(?:们)?|(?:he|she)\b)/i;

const round3 = (v: number): number => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0);
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stripDialogue = (text: string): string => text.replace(DIALOGUE_QUOTE_RE, ' ');
const countActionVerbs = (text: string): number =>
  (text.match(CONCRETE_ACTION_VERB_RE) ?? []).length;

/** True when text contains at least one concrete physical action verb (single-source reuse for EP20 priming). */
export function hasConcretePhysicalAction(text: string): boolean {
  return countActionVerbs(text) > 0;
}

function extractDialogueChars(text: string): number {
  let total = 0;
  const re = new RegExp(DIALOGUE_QUOTE_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    total += m[0]!.replace(/[\s“”「」『』"]/g, '').length;
  }
  return total;
}

function splitParagraphSentences(text: string): string[] {
  return text
    .split(/(?:[。！？!?…]+|\.(?=\s|["”’')\]]|$))/)
    .map((s) => s.trim())
    .filter((s) => s.replace(/[\s“”「」『』"‘’'（）()【】\[\]，,、；;：:]/g, '').length >= 2);
}

function detectLanguage(text: string, hint?: 'zh' | 'en'): 'zh' | 'en' {
  if (hint) return hint;
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[A-Za-z]+/g) ?? []).length;
  return latin > cjk * 1.5 ? 'en' : 'zh';
}

function inferLeadingCharacterNames(paragraphs: readonly AiSlopParagraphSpan[]): string[] {
  const counts = new Map<string, number>();
  const re =
    /^([\u4e00-\u9fff]{2,3})(?:看|盯|想|觉得|感到|意识|听|走|站|坐|抬|低|捏|握|摸|笑|叹|皱|回|转|深吸|闭上|睁开|心中|心里|心头|眉头|嘴角|眼底|目光|视线|慢慢|缓缓|轻轻|没有|并不|忽然|突然|只是)/;
  const stop = new Set([
    '但是',
    '然而',
    '可是',
    '因为',
    '所以',
    '如果',
    '虽然',
    '不过',
    '而且',
    '或者',
    '这时',
    '此时',
    '此刻',
    '那一',
    '这一',
    '这里',
    '那里',
    '周围',
    '远处',
    '空气',
    '时间',
    '人们',
    '众人',
    '大家',
    '他们',
    '她们',
    '我们',
    '自己',
    '什么',
    '怎么',
  ]);
  for (const para of paragraphs) {
    for (const sentence of splitParagraphSentences(stripDialogue(para.text))) {
      const m = re.exec(sentence);
      if (m?.[1] && !stop.has(m[1])) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([n]) => n);
}

function measurePovPullback(
  paragraphs: readonly AiSlopParagraphSpan[],
  knownCharacterNames: readonly string[],
) {
  const names = (
    knownCharacterNames.length > 0 ? knownCharacterNames : inferLeadingCharacterNames(paragraphs)
  )
    .map((n) => n.trim())
    .filter((n) => n.length >= 2 && n.length <= 16)
    .sort((a, b) => b.length - a.length);
  const nameRe = names.length > 0 ? new RegExp(`^(?:${names.map(escapeRegExp).join('|')})`) : null;

  let subjectiveParagraphCount = 0;
  let eligibleFollowUp = 0;
  let hits = 0;
  const paragraphIds: string[] = [];
  const samples: string[] = [];

  for (const para of paragraphs) {
    const narrative = stripDialogue(para.text).trim();
    if (narrative.length < 16 || !SUBJECTIVE_POV_CUE_RE.test(narrative)) continue;
    const sentences = splitParagraphSentences(narrative);
    if (sentences.length < 2) continue;

    subjectiveParagraphCount += 1;
    let paraHit = false;
    for (let i = 1; i < sentences.length; i += 1) {
      const sent = sentences[i]!.replace(/^[，,、；;：:\s]+/, '');
      eligibleFollowUp += 1;
      const hitStart = PRONOUN_START_RE.test(sent) || (nameRe ? nameRe.test(sent) : false);
      const clauseHits = (sent.match(/[，,；;]\s*(?:他|她)(?=[^们])/g) ?? []).length;
      if (hitStart || clauseHits > 0) {
        hits += (hitStart ? 1 : 0) + clauseHits;
        paraHit = true;
        if (samples.length < 5) samples.push(sent.length > 34 ? `${sent.slice(0, 34)}…` : sent);
      }
    }
    if (paraHit) paragraphIds.push(para.paragraphId);
  }

  return {
    rate: round3(eligibleFollowUp > 0 ? Math.min(1, hits / eligibleFollowUp) : 0),
    hits,
    subjectiveParagraphCount,
    paragraphIds,
    samples,
  };
}

function isDetachedPanoramicSpan(text: string): boolean {
  const cleanLen = text.replace(/\s+/g, '').length;
  if (cleanLen < 16) return false;
  const verbs = countActionVerbs(text);
  return (
    (PANORAMIC_DESCRIPTION_CUE_RE.test(text) || EXPOSITION_CUE_RE.test(text)) &&
    verbs <= Math.max(1, Math.floor(cleanLen / 45))
  );
}

function measureDialogueDescriptionTug(paragraphs: readonly AiSlopParagraphSpan[]) {
  let count = 0;
  const flagged = new Set<string>();

  for (const para of paragraphs) {
    const quotes = para.text.match(DIALOGUE_QUOTE_RE) ?? [];
    if (quotes.length >= 2) {
      const detached = para.text
        .split(DIALOGUE_QUOTE_RE)
        .filter((p) => p.trim().length > 0 && isDetachedPanoramicSpan(p));
      if (detached.length >= 2) {
        count += detached.length - 1;
        flagged.add(para.paragraphId);
      }
    }
  }

  const kinds = paragraphs.map((p) => {
    const vis = p.text.replace(/\s+/g, '').length;
    const dlg = extractDialogueChars(p.text);
    if (vis > 0 && dlg / vis >= 0.42) return { id: p.paragraphId, kind: 'dialogue' as const };
    if (dlg === 0 && isDetachedPanoramicSpan(p.text))
      return { id: p.paragraphId, kind: 'detached_desc' as const };
    return { id: p.paragraphId, kind: 'other' as const };
  });

  let run = 0;
  for (let i = 1; i < kinds.length; i += 1) {
    const prev = kinds[i - 1]!;
    const curr = kinds[i]!;
    if (
      (prev.kind === 'dialogue' && curr.kind === 'detached_desc') ||
      (prev.kind === 'detached_desc' && curr.kind === 'dialogue')
    ) {
      run += 1;
      if (run >= 2) {
        count += 1;
        flagged.add(prev.id);
        flagged.add(curr.id);
      }
    } else {
      run = 0;
    }
  }
  return { count, paragraphIds: [...flagged] };
}

function measureStaticExpositionStall(
  paragraphs: readonly AiSlopParagraphSpan[],
  visibleChars: number,
) {
  let staticChars = 0;
  let currentRun = 0;
  let longestRun = 0;
  const paragraphIds: string[] = [];

  for (const para of paragraphs) {
    const cleanLen = para.text.replace(/\s+/g, '').length;
    if (cleanLen === 0) continue;
    const dlgChars = extractDialogueChars(para.text);
    const verbs = countActionVerbs(para.text);
    const isStatic =
      dlgChars === 0 &&
      ((verbs === 0 && cleanLen >= 35) ||
        (EXPOSITION_CUE_RE.test(para.text) && verbs <= 1 && cleanLen >= 50));
    if (isStatic) {
      staticChars += cleanLen;
      currentRun += cleanLen;
      if (currentRun > longestRun) longestRun = currentRun;
      paragraphIds.push(para.paragraphId);
    } else {
      currentRun = 0;
    }
  }

  return {
    ratio: round3(visibleChars > 0 ? Math.min(1, staticChars / visibleChars) : 0),
    chars: staticChars,
    longestRunChars: longestRun,
    paragraphIds,
  };
}

function buildObjectiveImpression(
  axes: Omit<LightSourceProjectionProfile, 'projectedImpression'>,
  lang: 'zh' | 'en',
): string {
  if (lang === 'en') {
    return `Objective projection: ${axes.primaryOrientation} orientation, ${axes.distribution} distribution, ${axes.intensity} intensity, ${axes.paragraphEndingTendency} paragraph endings.`;
  }
  const distMap: Record<LightSourceDistribution, string> = {
    uniform: '三元均分（近匀速分布）',
    clustered: '分块聚集（疏密成组）',
    dialogue_heavy: '高密度对白主导',
    action_heavy: '高密度动作推进',
  };
  const intMap: Record<LightSourceIntensity, string> = {
    restrained: '用词克制平稳',
    moderate: '用词力度适中',
    surging: '用词强冲汹涌',
  };
  const endMap: Record<LightSourceParagraphEndingTendency, string> = {
    interior: '段尾多落于内心独白',
    external_action: '段尾多落于外部动作',
    dialogue: '段尾多落于人物台词',
    mixed: '段尾落点交替混合',
  };
  const oriMap: Record<LightSourcePrimaryOrientation, string> = {
    information: '信息传递导向',
    emotion: '情绪渲染导向',
    dramatic_performance: '演剧表演导向',
    mixed: '综合叙事导向',
  };

  let tail = '整体读感均衡平实，需对照本书表达起点判断取舍';
  if (axes.primaryOrientation === 'information' && axes.intensity === 'restrained') {
    tail =
      axes.paragraphEndingTendency === 'interior'
        ? '整体投射出冷静、疏离或理性分析感'
        : '整体投射出清晰交代、稳健平实的通俗说书感';
  } else if (axes.primaryOrientation === 'dramatic_performance') {
    tail = '整体投射出强临场感与镜头演出张力';
  } else if (axes.primaryOrientation === 'emotion' && axes.intensity === 'surging') {
    tail = '整体投射出强情绪冲击与高密度主观沉浸感';
  } else if (axes.distribution === 'uniform') {
    tail = '整体呈匀速推进感，若意在波澜起伏则可适当拉开疏密反差';
  }
  return `客观投射画像：${oriMap[axes.primaryOrientation]}、${distMap[axes.distribution]}、${intMap[axes.intensity]}、${endMap[axes.paragraphEndingTendency]}——${tail}。`;
}

function measureTriadAndLightSource(
  text: string,
  paragraphs: readonly AiSlopParagraphSpan[],
  visibleChars: number,
  staticRatio: number,
  lang: 'zh' | 'en',
) {
  let dlgWeight = 0;
  let intWeight = 0;
  let descWeight = 0;
  let totalVerbs = 0;
  let totalExpositionHits = 0;
  let endInterior = 0;
  let endAction = 0;
  let endDialogue = 0;

  for (const para of paragraphs) {
    dlgWeight += extractDialogueChars(para.text);
    const sentences = splitParagraphSentences(stripDialogue(para.text));
    for (const s of sentences) {
      const len = s.replace(/\s+/g, '').length;
      const verbs = countActionVerbs(s);
      totalVerbs += verbs;
      if (EXPOSITION_CUE_RE.test(s)) totalExpositionHits += 1;
      if (INTERIOR_SENTENCE_RE.test(s) && verbs === 0) intWeight += len;
      else descWeight += len;
    }

    const trimmed = para.text.trim();
    if (/[”」』"]$/.test(trimmed)) {
      endDialogue += 1;
    } else {
      const lastSent = sentences[sentences.length - 1] ?? '';
      if (INTERIOR_SENTENCE_RE.test(lastSent) && countActionVerbs(lastSent) === 0) endInterior += 1;
      else if (countActionVerbs(lastSent) >= 1) endAction += 1;
    }
  }

  const totalW = Math.max(1, dlgWeight + intWeight + descWeight);
  const triadShares: TriadBalanceShares = {
    dialogue: round3(dlgWeight / totalW),
    description: round3(descWeight / totalW),
    interiority: round3(intWeight / totalW),
  };

  const l1Dist =
    Math.abs(triadShares.dialogue - 1 / 3) +
    Math.abs(triadShares.description - 1 / 3) +
    Math.abs(triadShares.interiority - 1 / 3);
  const triadUniformityScore = round3(Math.max(0, Math.min(1, 1 - l1Dist / (4 / 3))));
  const minShare = Math.min(triadShares.dialogue, triadShares.description, triadShares.interiority);
  const uniformCadenceWarning =
    visibleChars >= 120 &&
    paragraphs.length >= 3 &&
    triadUniformityScore >= 0.76 &&
    minShare >= 0.18;

  const kilo = Math.max(0.2, visibleChars / 1000);
  const verbsPerKilo = totalVerbs / kilo;
  const highIntensityPerKilo = (text.match(HIGH_INTENSITY_CUE_RE) ?? []).length / kilo;
  const restrainedPerKilo = (text.match(RESTRAINED_INTENSITY_CUE_RE) ?? []).length / kilo;

  let distribution: LightSourceDistribution = 'clustered';
  if (uniformCadenceWarning) distribution = 'uniform';
  else if (triadShares.dialogue >= 0.48) distribution = 'dialogue_heavy';
  else if (verbsPerKilo >= 14 && triadShares.description >= 0.45) distribution = 'action_heavy';

  let intensity: LightSourceIntensity = 'moderate';
  if (highIntensityPerKilo >= 8) intensity = 'surging';
  else if (highIntensityPerKilo <= 2.5 && (restrainedPerKilo >= 2 || highIntensityPerKilo <= 1.2))
    intensity = 'restrained';

  const totalEnds = Math.max(1, paragraphs.length);
  let paragraphEndingTendency: LightSourceParagraphEndingTendency = 'mixed';
  if (endInterior / totalEnds >= 0.45 && endInterior >= endAction && endInterior >= endDialogue)
    paragraphEndingTendency = 'interior';
  else if (endDialogue / totalEnds >= 0.45 && endDialogue >= endAction)
    paragraphEndingTendency = 'dialogue';
  else if (endAction / totalEnds >= 0.45) paragraphEndingTendency = 'external_action';

  let primaryOrientation: LightSourcePrimaryOrientation = 'mixed';
  if (
    staticRatio >= 0.35 ||
    (totalExpositionHits >= 2 && verbsPerKilo < 10 && triadShares.dialogue < 0.25)
  ) {
    primaryOrientation = 'information';
  } else if (
    triadShares.dialogue >= 0.38 ||
    (verbsPerKilo >= 14 && triadShares.interiority < 0.35)
  ) {
    primaryOrientation = 'dramatic_performance';
  } else if (triadShares.interiority >= 0.34 || highIntensityPerKilo >= 7) {
    primaryOrientation = 'emotion';
  }

  return {
    triadUniformityScore,
    uniformCadenceWarning,
    triadShares,
    lightSourceProfile: {
      distribution,
      intensity,
      paragraphEndingTendency,
      primaryOrientation,
      projectedImpression: buildObjectiveImpression(
        { distribution, intensity, paragraphEndingTendency, primaryOrientation },
        lang,
      ),
    },
  };
}

const SCENE_BREAK_LINE_RE = /^(?:\*{3,}|-{3,}|={3,}|#{1,6}\s|—{3,}|·{3,})$/;
const CONTINUATION_START_RE =
  /^(?:接着|于是|随后|但是|不过|可是|然而|同时|说完|听完|话音未落|此时|这时|不仅如此|除此之外|可|但)/;
const NEW_UNIT_OPEN_SHIFT_RE =
  /^(?:次日|第二天|翌日|转眼|半个时辰后|片刻后|回到|另一边|与此同时|入夜|天明|清晨|傍晚|午后)/;
const CLOSING_SENSE_CUE_RE =
  /(?:转身|关上门|合上门|推门而出|离开了|走了|沉默下来|再没开口|闭上嘴|冷笑一声|罢了|算了|就这么办|成交|行，|好。|散了|结束了)[。！”」』"]?$/;

function measureDialogueDescClustering(
  paragraphs: readonly AiSlopParagraphSpan[],
): DialogueDescClusterProfile {
  const classified: Array<'dialogue' | 'desc'> = [];
  for (const para of paragraphs) {
    const vis = para.text.replace(/\s+/g, '').length;
    if (vis < 2) continue;
    const dlg = extractDialogueChars(para.text);
    if (dlg > 0 && dlg / vis >= 0.4) classified.push('dialogue');
    else if (vis >= 6) classified.push('desc');
  }
  if (classified.length < 2) {
    return {
      score: 1,
      alternationRate: 0,
      clusterCount: classified.length > 0 ? 1 : 0,
      singleLineEmphasisCount: 0,
      pattern: 'single_dominant',
    };
  }
  const runs: Array<{ kind: 'dialogue' | 'desc'; count: number }> = [];
  for (const kind of classified) {
    const last = runs[runs.length - 1];
    if (last && last.kind === kind) last.count += 1;
    else runs.push({ kind, count: 1 });
  }
  if (runs.length === 1)
    return {
      score: 1,
      alternationRate: 0,
      clusterCount: 1,
      singleLineEmphasisCount: 0,
      pattern: 'single_dominant',
    };

  const transitions = runs.length - 1;
  const alternationRate = round3(transitions / (classified.length - 1));
  const clusterCount = runs.filter((r) => r.count >= 2).length;
  let singleLineEmphasisCount = 0;
  let pingPongPairs = 0;
  for (let i = 0; i < runs.length; i += 1) {
    if (
      i > 0 &&
      i < runs.length - 1 &&
      runs[i]!.count === 1 &&
      runs[i - 1]!.count >= 2 &&
      runs[i + 1]!.count >= 2
    ) {
      singleLineEmphasisCount += 1;
    }
    if (i < runs.length - 1 && runs[i]!.count === 1 && runs[i + 1]!.count === 1) pingPongPairs += 1;
  }
  const pingPongRatio = transitions > 0 ? pingPongPairs / transitions : 0;
  const clusteredLines = runs.reduce((sum, r) => sum + (r.count >= 2 ? r.count : 0), 0);
  const clusteredWeight = Math.min(
    1,
    (clusteredLines + singleLineEmphasisCount) / classified.length,
  );
  const score = round3(Math.max(0, Math.min(1, clusteredWeight * 0.7 + (1 - pingPongRatio) * 0.3)));
  const pattern: DialogueDescClusterProfile['pattern'] =
    pingPongRatio >= 0.65 && clusterCount === 0
      ? 'ping_pong'
      : score >= 0.72
        ? 'clustered'
        : 'mixed';
  return { score, alternationRate, clusterCount, singleLineEmphasisCount, pattern };
}

function measureDialogueLengthAsymmetryShift(
  paragraphs: readonly AiSlopParagraphSpan[],
): DialogueLengthAsymmetryShiftMetrics {
  const runs: Array<Array<{ paragraphId: string; len: number }>> = [];
  let current: Array<{ paragraphId: string; len: number }> = [];
  for (const para of paragraphs) {
    const dlgLen = extractDialogueChars(para.text);
    if (dlgLen >= 2) current.push({ paragraphId: para.paragraphId, len: dlgLen });
    else if (current.length > 0) {
      runs.push(current);
      current = [];
    }
  }
  if (current.length > 0) runs.push(current);

  let maxLengthRatio = 1;
  const shiftIds: string[] = [];
  const seen = new Set<string>();
  for (const run of runs) {
    if (run.length < 4) continue;
    for (let i = 2; i < run.length; i += 1) {
      const curr = run[i]!.len,
        prevSame = run[i - 2]!.len;
      const other = run[i - 1]!.len,
        prevOther = i >= 3 ? run[i - 3]!.len : other;
      const selfRatio = Math.max(curr, prevSame) / Math.max(2, Math.min(curr, prevSame));
      const otherRatio = Math.max(other, prevOther) / Math.max(2, Math.min(other, prevOther));
      const crossRatio = Math.max(curr, other) / Math.max(2, Math.min(curr, other));
      if (
        selfRatio >= 2.5 &&
        Math.abs(curr - prevSame) >= 14 &&
        (otherRatio < 1.8 || crossRatio >= 2.5)
      ) {
        if (selfRatio > maxLengthRatio) maxLengthRatio = selfRatio;
        const pid = run[i]!.paragraphId;
        if (!seen.has(pid)) {
          seen.add(pid);
          shiftIds.push(pid);
        }
      }
    }
  }
  const detected = shiftIds.length > 0;
  return {
    detected,
    maxLengthRatio: round3(maxLengthRatio),
    shiftParagraphIds: shiftIds,
    summary: detected
      ? `检测到 ${shiftIds.length} 处双人对白不对称长短反转（最大倍率 ${round3(maxLengthRatio)}x，段落 ${shiftIds.join('/')}），标志情绪先转折信号。`
      : '双人对白长度保持均衡，未触发不对称长短反转。',
  };
}

function measureClauseNodeWaveProfile(
  paragraphs: readonly AiSlopParagraphSpan[],
  lang: 'zh' | 'en',
): ClauseNodeWaveProfile {
  const nodeCounts: number[] = [];
  let anaerobicCloseupCount = 0,
    denseShortBurstCount = 0;
  const anaerobicParagraphIds: string[] = [],
    denseBurstParagraphIds: string[] = [];
  const seenAnaerobic = new Set<string>(),
    seenBurst = new Set<string>();

  for (const para of paragraphs) {
    for (const sent of splitParagraphSentences(para.text)) {
      const cleanBody = sent.replace(/[\s“”「」『』"'（）()【】\[\]，,、；;：:。！？!?…—\-]/g, '');
      const unitLen = lang === 'en' ? (sent.match(/[A-Za-z]+/g) ?? []).length : cleanBody.length;
      if (unitLen < 6) continue;
      const nodes = (sent.match(/[，,、；;]/g) ?? []).length;
      nodeCounts.push(nodes);
      if (nodes <= 2 && unitLen >= (lang === 'en' ? 18 : 26)) {
        anaerobicCloseupCount += 1;
        if (!seenAnaerobic.has(para.paragraphId)) {
          seenAnaerobic.add(para.paragraphId);
          anaerobicParagraphIds.push(para.paragraphId);
        }
      }
      const clauses = sent
        .split(/[，,、；;]/)
        .map((c) => c.trim())
        .filter(Boolean);
      const avgClauseLen = clauses.length > 0 ? unitLen / clauses.length : unitLen;
      if (nodes >= 3 && avgClauseLen <= (lang === 'en' ? 6 : 9)) {
        denseShortBurstCount += 1;
        if (!seenBurst.has(para.paragraphId)) {
          seenBurst.add(para.paragraphId);
          denseBurstParagraphIds.push(para.paragraphId);
        }
      }
    }
  }
  if (nodeCounts.length === 0) {
    return {
      clauseNodeAvg: 0,
      anaerobicCloseupCount: 0,
      denseShortBurstCount: 0,
      hasWaveContrast: false,
      anaerobicParagraphIds: [],
      denseBurstParagraphIds: [],
    };
  }
  const mean = nodeCounts.reduce((s, n) => s + n, 0) / nodeCounts.length;
  const stdDev = Math.sqrt(nodeCounts.reduce((s, n) => s + (n - mean) ** 2, 0) / nodeCounts.length);
  const spread = Math.max(...nodeCounts) - Math.min(...nodeCounts);
  const hasWaveContrast =
    nodeCounts.length >= 3 &&
    ((anaerobicCloseupCount >= 1 && denseShortBurstCount >= 1) || (stdDev >= 1.1 && spread >= 3));
  return {
    clauseNodeAvg: round3(mean),
    anaerobicCloseupCount,
    denseShortBurstCount,
    hasWaveContrast,
    anaerobicParagraphIds,
    denseBurstParagraphIds,
  };
}

function measureEmotionalPunctuationDensity(
  text: string,
  visibleChars: number,
  lightSourceProfile: LightSourceProjectionProfile,
  options: ScreenwritingProseScalesOptions,
): EmotionalPunctuationDensityMetrics {
  const dunhao = (text.match(/、/g) ?? []).length;
  const ellipsis = (text.match(/……|\.{3,}|…/g) ?? []).length;
  const exclamation = (text.match(/[！!]/g) ?? []).length;
  const question = (text.match(/[？?]/g) ?? []).length;
  const emDash = (text.match(/——|--|—{2,}/g) ?? []).length;
  const totalHits = dunhao + ellipsis + exclamation + question + emDash;
  const perKilo = round3(totalHits / Math.max(0.2, visibleChars / 1000));
  const explicitSteadyCool =
    options.expressionLight === 'steady_cool' || options.cadenceProjection === 'steady_cool';
  const restrainedStyleExempt =
    explicitSteadyCool || (lightSourceProfile.intensity === 'restrained' && perKilo < 45);
  const alert = !restrainedStyleExempt && perKilo >= 45 && totalHits >= 6;
  return {
    perKilo,
    totalHits,
    counts: { dunhao, ellipsis, exclamation, question, emDash },
    restrainedStyleExempt,
    alert,
    ...(restrainedStyleExempt
      ? { note: '冷静克制（steady_cool）风格豁免：低/平稳情绪标点密度属刻意留白，不作误罚。' }
      : alert
        ? { note: `五大情绪标点密度偏高（${perKilo}/千字），注意避免连续高强情绪疲劳。` }
        : {}),
  };
}

/** EP22 Complete 3-Sense Unit Review Window (`开始感 → 进展感 → 结束感`), respecting scene breaks & `maxChars`. */
export function alignExcerptToCompleteRhythmUnit(
  fullText: string,
  startOffset: number,
  endOffset: number,
  maxChars = 2400,
): AlignedRhythmUnitExcerpt {
  if (!fullText)
    return { excerpt: '', startOffset: 0, endOffset: 0, expandedToUnitBoundary: false };
  const len = fullText.length;
  const rawStart = Math.max(
    0,
    Math.min(len, Number.isFinite(startOffset) ? Math.floor(startOffset) : 0),
  );
  const rawEnd = Math.max(
    0,
    Math.min(len, Number.isFinite(endOffset) ? Math.floor(endOffset) : len),
  );
  const clampedStart = Math.min(rawStart, rawEnd),
    clampedEnd = Math.max(rawStart, rawEnd);

  const paragraphs: Array<{
    start: number;
    end: number;
    text: string;
    sceneBlockId: number;
    isDialogue: boolean;
  }> = [];
  let cursor = 0,
    sceneBlockId = 0,
    blankRun = 0;
  while (cursor <= len) {
    const nl = fullText.indexOf('\n', cursor);
    const lineEnd = nl === -1 ? len : nl;
    const contentEnd = lineEnd > cursor && fullText[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
    const rawLine = fullText.slice(cursor, contentEnd);
    const trimmed = rawLine.trim();
    if (!trimmed) {
      blankRun += 1;
      if (blankRun >= 2 && paragraphs.length > 0) sceneBlockId += 1;
    } else if (SCENE_BREAK_LINE_RE.test(trimmed)) {
      if (paragraphs.length > 0) sceneBlockId += 1;
      blankRun = 0;
    } else {
      blankRun = 0;
      const dlg = extractDialogueChars(rawLine);
      paragraphs.push({
        start: cursor,
        end: contentEnd,
        text: rawLine,
        sceneBlockId,
        isDialogue: dlg > 0 && dlg / Math.max(1, trimmed.length) >= 0.4,
      });
    }
    if (nl === -1) break;
    cursor = nl + 1;
  }
  if (paragraphs.length === 0)
    return {
      excerpt: fullText.slice(clampedStart, clampedEnd),
      startOffset: clampedStart,
      endOffset: clampedEnd,
      expandedToUnitBoundary: false,
    };

  let firstIdx = paragraphs.findIndex((p) => p.end > clampedStart);
  if (firstIdx < 0) firstIdx = paragraphs.length - 1;
  let lastIdx = firstIdx;
  for (let i = firstIdx; i < paragraphs.length; i += 1) {
    if (paragraphs[i]!.start < clampedEnd) lastIdx = i;
    else break;
  }
  const effectiveMax = maxChars > 0 ? maxChars : 2400;
  const startBlock = paragraphs[firstIdx]!.sceneBlockId,
    endBlock = paragraphs[lastIdx]!.sceneBlockId;
  const isContinuation = (idx: number): boolean => {
    const p = paragraphs[idx]!;
    return (
      CONTINUATION_START_RE.test(p.text.trim()) ||
      (p.isDialogue &&
        idx > 0 &&
        paragraphs[idx - 1]!.sceneBlockId === p.sceneBlockId &&
        paragraphs[idx - 1]!.isDialogue)
    );
  };
  const hasClosingSense = (idx: number): boolean => {
    const p = paragraphs[idx]!,
      trimmed = p.text.trim();
    if (/[？?…][”」』"']?$/.test(trimmed) || /——[”」』"']?$/.test(trimmed)) return false;
    if (CLOSING_SENSE_CUE_RE.test(trimmed)) return true;
    if (
      p.isDialogue &&
      idx + 1 < paragraphs.length &&
      paragraphs[idx + 1]!.sceneBlockId === p.sceneBlockId &&
      paragraphs[idx + 1]!.isDialogue
    )
      return false;
    return /[。！”」』"]$/.test(trimmed);
  };

  let lo = firstIdx,
    hi = lastIdx;
  for (
    let back = 0;
    back < 2 && lo > 0 && paragraphs[lo - 1]!.sceneBlockId === startBlock;
    back += 1
  ) {
    if (!(hi - lo + 1 < 3 || isContinuation(lo))) break;
    if (paragraphs[hi]!.end - paragraphs[lo - 1]!.start > effectiveMax) break;
    lo -= 1;
    if (!isContinuation(lo) && hi - lo + 1 >= 3) break;
  }
  for (
    let fwd = 0;
    fwd < 2 && hi + 1 < paragraphs.length && paragraphs[hi + 1]!.sceneBlockId === endBlock;
    fwd += 1
  ) {
    if (NEW_UNIT_OPEN_SHIFT_RE.test(paragraphs[hi + 1]!.text.trim())) break;
    if (!(hi - lo + 1 < 3 || !hasClosingSense(hi))) break;
    if (paragraphs[hi + 1]!.end - paragraphs[lo]!.start > effectiveMax) break;
    hi += 1;
    if (hasClosingSense(hi) && hi - lo + 1 >= 3) break;
  }
  const finalStart = paragraphs[lo]!.start;
  let finalEnd = paragraphs[hi]!.end;
  if (finalEnd - finalStart > effectiveMax) {
    const cappedSlice = fullText.slice(finalStart, finalStart + effectiveMax);
    let snappedLen = 0;
    const sentEndRe = /(?:[。！？!?][”」』"']?|\.(?=\s|$)|\n)/g;
    for (let m = sentEndRe.exec(cappedSlice); m !== null; m = sentEndRe.exec(cappedSlice)) {
      const candidateEnd = m.index + m[0]!.length;
      if (candidateEnd <= effectiveMax) snappedLen = candidateEnd;
    }
    finalEnd = finalStart + (snappedLen >= Math.min(20, effectiveMax) ? snappedLen : effectiveMax);
  }
  return {
    excerpt: fullText.slice(finalStart, finalEnd),
    startOffset: finalStart,
    endOffset: finalEnd,
    expandedToUnitBoundary: finalStart !== clampedStart || finalEnd !== clampedEnd,
  };
}

/** Pure deterministic 0-LLM screenwriting prose scale analyzer (Wave 19B + Wave 21A). */
export function computeScreenwritingProseScales(
  text: string,
  options: ScreenwritingProseScalesOptions = {},
): ScreenwritingProseScalesReport {
  const paragraphs = splitNumberedParagraphs(text);
  const visibleChars = text.replace(/\s+/g, '').length;
  const lang = detectLanguage(text, options.language);
  const pov = measurePovPullback(paragraphs, options.knownCharacterNames ?? []);
  const tug = measureDialogueDescriptionTug(paragraphs);
  const stall = measureStaticExpositionStall(paragraphs, visibleChars);
  const triad = measureTriadAndLightSource(text, paragraphs, visibleChars, stall.ratio, lang);
  const cluster = measureDialogueDescClustering(paragraphs);
  const asymmetry = measureDialogueLengthAsymmetryShift(paragraphs);
  const clauseWave = measureClauseNodeWaveProfile(paragraphs, lang);
  const emoPunct = measureEmotionalPunctuationDensity(
    text,
    visibleChars,
    triad.lightSourceProfile,
    options,
  );
  return {
    povPronounPullbackRate: pov.rate,
    povPullbackHits: pov.hits,
    subjectiveParagraphCount: pov.subjectiveParagraphCount,
    povPullbackParagraphIds: pov.paragraphIds,
    povPullbackSamples: pov.samples,
    dialogueDescriptionTugCount: tug.count,
    dialogueDescriptionTugParagraphIds: tug.paragraphIds,
    staticExpositionStallRatio: stall.ratio,
    staticExpositionChars: stall.chars,
    longestStaticRunChars: stall.longestRunChars,
    staticStallParagraphIds: stall.paragraphIds,
    triadUniformityScore: triad.triadUniformityScore,
    uniformCadenceWarning: triad.uniformCadenceWarning,
    triadShares: triad.triadShares,
    lightSourceProfile: triad.lightSourceProfile,
    dialogueDescClusterScore: cluster.score,
    dialogueDescClusterProfile: cluster,
    dialogueLengthAsymmetryShift: asymmetry,
    clauseNodeWaveProfile: clauseWave,
    emotionalPunctuationDensity: emoPunct,
  };
}
