/**
 * Wave 19A: L1 Deterministic Computational Stylometrics Probe (0-LLM, Zero Model Bias)
 * (`literaryStylometrics.ts`)
 *
 * Extracted cleanly from `aiSlopSixDimDetector.ts` to keep every module compact (<= 750L):
 *  1. Sentence Burstiness (mean, stdDev, CV, mean adjacent jump, uniform medium runs)
 *  2. Bilingual MTLD Lexical Diversity (ZH + EN via `Intl.Segmenter` bidirectional pass)
 *  3. Verb vs Modifier (Adj + Adv) Load Ratio & Purple Prose Stacking Alert
 *  4. Paragraph-Tail Abstract Summary / Moralizing Elevation Density (ZH + EN)
 *  5. Direct Emotion Label Density (Tell-not-Show) & AI Cliché Density
 */

import { splitNumberedParagraphs, type AiSlopParagraphSpan } from './aiSlopSixDimDetector';
import {
  computeScreenwritingProseScales,
  type LightSourceDistribution,
  type LightSourceIntensity,
  type LightSourceParagraphEndingTendency,
  type LightSourcePrimaryOrientation,
  type LightSourceProjectionProfile,
  type ScreenwritingProseScalesOptions,
  type ScreenwritingProseScalesReport,
  type TriadBalanceShares,
} from './screenwritingProseScales';

export {
  computeScreenwritingProseScales,
  type LightSourceDistribution,
  type LightSourceIntensity,
  type LightSourceParagraphEndingTendency,
  type LightSourcePrimaryOrientation,
  type LightSourceProjectionProfile,
  type ScreenwritingProseScalesOptions,
  type ScreenwritingProseScalesReport,
  type TriadBalanceShares,
};

export interface SentenceBurstinessMetrics {
  sentenceCount: number;
  meanLength: number;
  stdDev: number;
  /** Coefficient of variation (stdDev / meanLength). Healthy literary prose typically >= 0.38. */
  cv: number;
  /** Mean absolute length jump between adjacent sentences. */
  meanAdjacentJump: number;
  maxJump: number;
  shortSentenceRatio: number;
  longSentenceRatio: number;
  uniformMediumRunCount: number;
}

export interface LexicalDiversityMetrics {
  /** Bidirectional Measure of Textual Lexical Diversity (length-invariant, ZH + EN). */
  mtld: number;
  mtldForward: number;
  mtldBackward: number;
  ttr: number;
  tokenCount: number;
  uniqueTokenCount: number;
  languageProfile: 'zh' | 'en' | 'mixed';
}

export interface ModifierLoadMetrics {
  verbCount: number;
  modifierCount: number;
  modifierToVerbRatio: number;
  purpleModifierStackHits: number;
  purpleModifierSamples: string[];
  /** 0..100 deterministic risk score for purple prose / ornate modifier piling. */
  purpleProseRiskScore: number;
}

export interface ParagraphTailSummaryMetrics {
  paragraphCount: number;
  summaryTailHits: number;
  summaryTailRatio: number;
  samples: string[];
  paragraphIds: string[];
}

export interface DirectEmotionLabelMetrics {
  hits: number;
  perKilo: number;
  samples: string[];
  paragraphIds: string[];
}

export type LiteraryArchetypeHint =
  | 'precise_literary'
  | 'vivid_commercial'
  | 'plain_neutral'
  | 'ai_fluent_flat'
  | 'purple_prose_trap';

export interface LiteraryStylometricsReport {
  visibleChars: number;
  burstiness: SentenceBurstinessMetrics;
  lexicalDiversity: LexicalDiversityMetrics;
  modifierLoad: ModifierLoadMetrics;
  paragraphTailSummary: ParagraphTailSummaryMetrics;
  directEmotionLabels: DirectEmotionLabelMetrics;
  clicheDensityPerKilo: number;
  /** 0..45 deterministic penalty fusing flatness, cliché, emotion-telling, summary tails & purple prose. */
  aiSlopCompositePenalty: number;
  /** 0..30 dedicated penalty suppressing ornate purple-prose traps. */
  purpleProsePenalty: number;
  archetypeHint: LiteraryArchetypeHint;
  signals: string[];
  /** Wave 19B: 5 deterministic screenwriting prose scales + non-judgmental light-source projection. */
  screenwritingScales: ScreenwritingProseScalesReport;
}

export interface LiteraryStylometricsOptions {
  ignoreTerms?: readonly string[];
  /** Skip quoted dialogue for narrative-scoped modifier/cliché checks (default true). */
  respectDialogueMask?: boolean;
  /** Optional known character names for close-POV pronoun/name pullback detection. */
  knownCharacterNames?: readonly string[];
  /** Optional author-declared expression light (forwards `steady_cool` exemption to EP18 metrics). */
  expressionLight?: ScreenwritingProseScalesOptions['expressionLight'];
  /** Optional target cadence projection (forwards `steady_cool` exemption to EP18 metrics). */
  cadenceProjection?: ScreenwritingProseScalesOptions['cadenceProjection'];
}

const PURPLE_ORNATE_PATTERNS: readonly RegExp[] = [
  /璀璨夺目|流光溢彩|美轮美奂|如梦似幻|恍若隔世|金碧辉煌|气势磅礴|荡气回肠/g,
  /波澜壮阔|光影交错|斑驳陆离|星河倾泻|命运交织|灵魂深处|血脉偾张|刻骨铭心/g,
  /痛彻心扉|肝肠寸断|撕心裂肺|如痴如醉|倾国倾城|绝世无双|惊艳绝伦|鬼斧神工/g,
  /氤氲缭绕|熠熠生辉|浩瀚无垠|幽深静谧|缥缈虚无|绚丽多彩|凄美动人|沧桑厚重/g,
  /璀璨星河|无尽深渊|沧海桑田|风起云涌|宛如星辰|仿佛天籁|史诗般|宿命般|交响曲般|诗意般/g,
  /华丽而(?:凄美|哀伤|冰冷|宏大|繁复)|瑰丽而(?:诡谲|虚幻|壮阔|绝望)/g,
  /\b(?:ethereal|luminous|resplendent|cacophony|symphony|tapestry|kaleidoscope|labyrinthine|ineffable|mellifluous|shimmering|gossamer|glistening|iridescent|opalescent|transcendent|halcyon|gilded|velvety|ephemeral|melancholic|phantasmagoria)\b/gi,
];

const ZH_MODIFIER_STACK_PATTERN =
  /(?:[\u4e00-\u9fff]{2,5}的){2,}|(?:[\u4e00-\u9fff]{2,4}地){2,}|[\u4e00-\u9fff]{2,4}的[\u4e00-\u9fff]{1,4}而[\u4e00-\u9fff]{2,4}的/g;

const ZH_SINGLE_MODIFIER_PATTERN = /[\u4e00-\u9fff]{2,4}[的地]/g;

const EN_MODIFIER_PATTERN =
  /\b(?:[a-z]{4,}ly|very|utterly|deeply|profoundly|incredibly|remarkably|extraordinarily|breathtakingly|exquisitely|hauntingly|magnificently|dramatically|overwhelmingly|unbearably|vividly|endlessly|eternally)\b/gi;

const ZH_CONCRETE_VERB_PATTERN =
  /(?:走|跑|站|坐|躺|抓|握|捏|推|拉|拽|抬|低|转|看|盯|望|扫|听|闻|咬|吞|吐|喝|吃|倒|泼|摔|砸|敲|拍|按|点|划|割|劈|刺|挡|退|冲|跃|落|停|收|放|递|接|掏|摸|擦|拧|折|撕|扯|掀|推开|合上|关上|打开|踩|踏|迈|弯|伸|缩|抽|拔|扣|锁|解|系|披|脱|穿|塞|扔|抛|捡|举|扛|背|抱|扶|按住|摁|甩|拨|翻|写|画|刻|烧|熄|亮|响|震|颤|滴|流|涌|落|飘|吹|刮|淋|浸|沉|浮|裂|碎|断|折断|卡住|滑落)/g;

const EN_ACTION_VERB_PATTERN =
  /\b(?:walked|ran|stood|sat|grabbed|held|pushed|pulled|lifted|turned|looked|stared|watched|heard|bit|drank|poured|slammed|knocked|pressed|cut|stepped|dropped|stopped|picked|reached|wiped|locked|opened|closed|threw|caught|struck|shook|bent|leaned|slid|cracked|snapped|walk|run|stand|sit|grab|hold|push|pull|lift|turn|look|stare|watch|hear|bite|drink|pour|slam|knock|press|cut|step|drop|stop|pick|reach|wipe|lock|open|close|throw|catch|strike|shake|bend|lean|slide|crack|snap)\b/gi;

const TAIL_SUMMARY_PATTERNS: readonly RegExp[] = [
  /(?:然而|但是|可是)?[^。！？\n]{0,20}(?:一切才刚刚开始|真正的考验才刚刚开始|风暴才刚刚拉开序幕|序幕才刚刚拉开)[。！]?$/,
  /(?:他|她|他们|众人)并不知道[，,][^。！？\n]{4,40}[。！]?$/,
  /(?:殊不知|却不知)[，,][^。！？\n]{4,40}[。！]?$/,
  /(?:也许|或许|原来)[，,]?(?:这就是|这正是)[^。！？\n]{4,36}(?:代价|命运|成长|意义|真相)[。！]?$/,
  /这一刻[^。！？\n]{2,32}(?:彻底明白|终于懂得|注定改变)[。！]?$/,
  /属于[^。！？\n]{1,16}的(?:时代|篇章|故事|命运)[^。！？\n]{0,16}(?:开始了|落下了帷幕|就此改写)[。！]?$/,
  /(?:总而言之|归根结底|说到底|换句话说)[，,][^。！？\n]{3,48}[。！]?$/,
  /(?:没有人|谁也无法|无人)(?:知道|预料|明白)[^。！？\n]{2,40}(?:未来|代价|明天|风暴|结局|命运)[。！]?$/,
  /(?:时间|历史|岁月)(?:会证明|的车轮|终将)[^。！？\n]{2,36}[。！]?$/,
  /在那一(?:刻|瞬间)[，,]?[^。！？\n]{2,36}(?:永恒|铭刻|注定|改变|醒悟|明白)[。！]?$/,
  /(?:这就是|这正是|或许这便是)[^。！？\n]{2,36}(?:真谛|宿命|铁律|残酷|答案|起点|终点)[。！]?$/,
  /(?:命运的齿轮|时代的风暴|漫长的长夜)[^。！？\n]{0,28}(?:悄然|缓缓|正式)?(?:转动|拉开|降临|开始)[。！]?$/,
  /(?:little did (?:he|she|they) know|in that moment[,\s]+(?:he|she|they) (?:realized|understood)|perhaps this was (?:the true meaning|what it meant)|the gears of (?:fate|destiny)|it was only the beginning|a stark reminder that|a testament to|would never be the same)[^.!?\n]{0,60}[.!?]?$/i,
];

const DIRECT_EMOTION_LABEL_PATTERNS: readonly RegExp[] = [
  /(?:感到|觉得|心头涌起|涌上心头|油然而生|充斥着|弥漫着|笼罩着|蔓延开来)[^，。！？\n]{0,12}(?:悲伤|恐惧|愤怒|绝望|喜悦|孤独|空虚|愧疚|震惊|不安|焦虑|委屈|痛苦|恨意|感动|欣慰|失落|无力|迷茫|哀愁)/g,
  /(?:一阵|一股|一种)(?:难以言喻的|无法形容的|莫名的|强烈的|深沉的|冰冷的|无名的|奇异的)?(?:悲伤|恐惧|愤怒|绝望|喜悦|孤独|空虚|愧疚|震惊|不安|焦虑|痛苦|寒意|暖流|无力感|窒息感|失落感|压迫感)/g,
  /内心(?:充满|涌起|泛起|翻涌着|五味杂陈|百感交集|波澜起伏|无比复杂|掀起)/g,
  /心里(?:一阵|涌起|泛起|满是|十分|格外)(?:发酸|发寒|发紧|悲凉|慌乱|害怕|愤怒|委屈|失落|空落落)/g,
  /\b(?:felt a (?:wave|surge|pang|rush|sense) of (?:[a-z]+\s+){0,2}(?:sadness|fear|anger|dread|despair|grief|loneliness|guilt|relief|joy|melancholy)|overwhelmed by (?:[a-z]+\s+){0,2}(?:emotion|grief|fear|sadness|despair)|an? (?:indescribable|ineffable|unspoken|overwhelming) (?:sense of )?(?:sadness|dread|fear|melancholy|loneliness))\b/gi,
];

const CLICHE_AND_PARALLEL_PATTERNS: readonly RegExp[] = [
  /空气仿佛凝固|时间仿佛静止|死一般的寂静|眼中闪过一丝|眼底闪过一抹|唇角勾起一抹|嘴角勾起一抹|瞳孔猛地一缩|倒吸一口凉气|如遭雷击|五味杂陈|百感交集|掀起了惊涛骇浪|命运的齿轮|空气中弥漫着|一阵寒意从脚底|不由自主地|仿佛在诉说着|无声地诉说着|这一刻，/g,
  /不是[^，。！？\n]{1,24}，而是[^，。！？\n]{1,24}/g,
  /既[^，。！？\n]{1,18}，又[^，。！？\n]{1,18}，(?:更|还)[^，。！？\n]{1,18}/g,
  /没有[^，。！？\n]{1,14}，没有[^，。！？\n]{1,14}，(?:只有|也没有)[^，。！？\n]{1,18}/g,
  /仿佛[^，。！？\n]{1,16}，又仿佛[^，。！？\n]{1,16}/g,
  /\b(?:a testament to|tapestry of|symphony of|dance of shadows|time seemed to (?:freeze|stand still)|air grew (?:thick|heavy)|shiver down (?:his|her|their) spine|weight of the world|unspoken truth|deafening silence|delicate balance)\b/gi,
];

function stripDialogueQuotesForNarrative(text: string): string {
  return text
    .replace(/“[^”\n]*”/g, (m) => ' '.repeat(m.length))
    .replace(/「[^」\n]*」/g, (m) => ' '.repeat(m.length))
    .replace(/『[^』\n]*』/g, (m) => ' '.repeat(m.length));
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function roundMetric(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function matchesIgnored(snippet: string, ignoreSet: ReadonlySet<string>): boolean {
  for (const term of ignoreSet) {
    if (term.length >= 2 && snippet.includes(term)) return true;
  }
  return false;
}

function collectParagraphPatternHits(
  paragraphs: readonly AiSlopParagraphSpan[],
  patterns: readonly RegExp[],
  opts: {
    ignoreSet: ReadonlySet<string>;
    respectDialogueMask: boolean;
    matchTailOnly?: boolean;
  },
): { hits: number; samples: string[]; paragraphIds: string[] } {
  let hits = 0;
  const samples: string[] = [];
  const seenSamples = new Set<string>();
  const paragraphIds: string[] = [];
  const seenParagraphs = new Set<string>();

  for (const para of paragraphs) {
    const target = opts.matchTailOnly
      ? para.text.trim()
      : opts.respectDialogueMask
        ? stripDialogueQuotesForNarrative(para.text)
        : para.text;
    for (const pattern of patterns) {
      const re = new RegExp(pattern.source, pattern.flags);
      let m: RegExpExecArray | null;
      while ((m = re.exec(target)) !== null) {
        const snippet = m[0]!.trim();
        if (!snippet || matchesIgnored(snippet, opts.ignoreSet)) {
          if (!re.global) break;
          continue;
        }
        hits += 1;
        if (!seenParagraphs.has(para.paragraphId)) {
          seenParagraphs.add(para.paragraphId);
          paragraphIds.push(para.paragraphId);
        }
        const shortSample = snippet.length > 36 ? `${snippet.slice(0, 36)}…` : snippet;
        if (!seenSamples.has(shortSample) && samples.length < 5) {
          seenSamples.add(shortSample);
          samples.push(shortSample);
        }
        if (!re.global) break;
      }
    }
  }
  return { hits, samples, paragraphIds };
}

function splitSentencesForStylometrics(text: string): string[] {
  const raw = text.replace(/\r\n/g, '\n').split(/(?:[。！？!?…]+|\.(?=\s|["”’')\]]|$)|\n+)/);
  const out: string[] = [];
  for (const part of raw) {
    const cleaned = part.replace(/[“”"'‘’「」『』（）()【】\[\]\s]+/g, ' ').trim();
    const cjkCount = (cleaned.match(/[\u4e00-\u9fff]/g) ?? []).length;
    const latinWords = (cleaned.match(/[A-Za-z]+(?:'[A-Za-z]+)?/g) ?? []).length;
    if (cjkCount >= 2 || latinWords >= 2) {
      out.push(cleaned);
    }
  }
  return out;
}

function measureSentenceUnitLength(sentence: string): number {
  const cjkChars = (sentence.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinWords = (sentence.match(/[A-Za-z]+(?:'[A-Za-z]+)?/g) ?? []).length;
  return Math.round(cjkChars + latinWords * 2.0);
}

function tokenizeBilingualWords(text: string): {
  tokens: string[];
  languageProfile: 'zh' | 'en' | 'mixed';
} {
  const cjkTotal = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinTotal = (text.match(/[A-Za-z]+/g) ?? []).length;
  const languageProfile: 'zh' | 'en' | 'mixed' =
    cjkTotal > 0 && latinTotal > Math.max(8, cjkTotal * 0.25)
      ? 'mixed'
      : cjkTotal >= latinTotal
        ? 'zh'
        : 'en';

  const tokens: string[] = [];
  const SegmenterCtor = (
    Intl as unknown as {
      Segmenter?: new (
        locale: string,
        opts: { granularity: 'word' },
      ) => { segment(input: string): Iterable<{ segment: string; isWordLike?: boolean }> };
    }
  ).Segmenter;

  if (typeof SegmenterCtor === 'function') {
    const segmenter = new SegmenterCtor(languageProfile === 'en' ? 'en-US' : 'zh-CN', {
      granularity: 'word',
    });
    for (const seg of segmenter.segment(text)) {
      if (!seg.isWordLike) continue;
      const tok = seg.segment.trim().toLowerCase();
      if (tok.length > 0) tokens.push(tok);
    }
    return { tokens, languageProfile };
  }

  const fallbackRe = /[A-Za-z]+(?:'[A-Za-z]+)?|[\u4e00-\u9fff]{1,2}/g;
  let m: RegExpExecArray | null;
  while ((m = fallbackRe.exec(text)) !== null) {
    tokens.push(m[0]!.toLowerCase());
  }
  return { tokens, languageProfile };
}

function computeMtldOneDirection(tokens: readonly string[], ttrThreshold = 0.72): number {
  if (tokens.length === 0) return 0;
  let factors = 0;
  let count = 0;
  const seen = new Set<string>();

  for (const tok of tokens) {
    count += 1;
    seen.add(tok);
    const ttr = seen.size / count;
    if (ttr <= ttrThreshold) {
      factors += 1;
      count = 0;
      seen.clear();
    }
  }
  if (count > 0) {
    const finalTtr = seen.size / count;
    if (finalTtr < 1) {
      factors += (1 - finalTtr) / (1 - ttrThreshold);
    }
  }
  return factors <= 0 ? tokens.length : tokens.length / factors;
}

function countRegexMatches(
  text: string,
  patterns: readonly RegExp[],
  ignoreSet: ReadonlySet<string>,
): { hits: number; samples: string[] } {
  let hits = 0;
  const samples: string[] = [];
  const seen = new Set<string>();
  for (const pat of patterns) {
    const re = new RegExp(pat.source, pat.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const snippet = m[0]!.trim();
      if (!snippet || matchesIgnored(snippet, ignoreSet)) {
        if (!re.global) break;
        continue;
      }
      hits += 1;
      const short = snippet.length > 36 ? `${snippet.slice(0, 36)}…` : snippet;
      if (!seen.has(short) && samples.length < 6) {
        seen.add(short);
        samples.push(short);
      }
      if (!re.global) break;
    }
  }
  return { hits, samples };
}

/**
 * Wave 19A L1 确定性计算文体学探针（0-LLM，零模型偏差）。
 */
export function computeLiteraryStylometrics(
  text: string,
  options: LiteraryStylometricsOptions = {},
): LiteraryStylometricsReport {
  const ignoreSet = new Set((options.ignoreTerms ?? []).map((t) => t.trim()).filter(Boolean));
  const respectDialogueMask = options.respectDialogueMask ?? true;
  const paragraphs = splitNumberedParagraphs(text);
  const visibleChars = text.replace(/\s+/g, '').length;
  const kilo = Math.max(0.2, visibleChars / 1000);

  // 1. Sentence Burstiness
  const sentences = splitSentencesForStylometrics(text);
  const lengths = sentences.map(measureSentenceUnitLength);
  const sentenceCount = lengths.length;
  const meanLength = sentenceCount > 0 ? lengths.reduce((a, b) => a + b, 0) / sentenceCount : 0;
  const variance =
    sentenceCount > 0 ? lengths.reduce((a, b) => a + (b - meanLength) ** 2, 0) / sentenceCount : 0;
  const stdDev = Math.sqrt(variance);
  const cv = meanLength > 0 ? stdDev / meanLength : 0;

  let jumpSum = 0;
  let maxJump = 0;
  for (let i = 1; i < lengths.length; i += 1) {
    const jump = Math.abs(lengths[i]! - lengths[i - 1]!);
    jumpSum += jump;
    if (jump > maxJump) maxJump = jump;
  }
  const meanAdjacentJump = lengths.length > 1 ? jumpSum / (lengths.length - 1) : 0;
  const shortSentenceRatio =
    sentenceCount > 0 ? lengths.filter((l) => l <= 10).length / sentenceCount : 0;
  const longSentenceRatio =
    sentenceCount > 0 ? lengths.filter((l) => l >= 28).length / sentenceCount : 0;

  let uniformMediumRunCount = 0;
  let runLen = 0;
  for (let i = 0; i < lengths.length; i += 1) {
    const l = lengths[i]!;
    const prev = i > 0 ? lengths[i - 1]! : l;
    if (l >= 14 && l <= 36 && (runLen === 0 || Math.abs(l - prev) <= 6)) {
      runLen += 1;
    } else {
      if (runLen >= 3) uniformMediumRunCount += 1;
      runLen = l >= 14 && l <= 36 ? 1 : 0;
    }
  }
  if (runLen >= 3) uniformMediumRunCount += 1;

  const burstiness: SentenceBurstinessMetrics = {
    sentenceCount,
    meanLength: roundMetric(meanLength, 2),
    stdDev: roundMetric(stdDev, 2),
    cv: roundMetric(cv, 3),
    meanAdjacentJump: roundMetric(meanAdjacentJump, 2),
    maxJump: roundMetric(maxJump, 2),
    shortSentenceRatio: roundMetric(shortSentenceRatio, 3),
    longSentenceRatio: roundMetric(longSentenceRatio, 3),
    uniformMediumRunCount,
  };

  // 2. Bilingual MTLD Lexical Diversity
  const { tokens, languageProfile } = tokenizeBilingualWords(text);
  const uniqueTokenCount = new Set(tokens).size;
  const ttr = tokens.length > 0 ? uniqueTokenCount / tokens.length : 0;
  const mtldForward = computeMtldOneDirection(tokens);
  const mtldBackward = computeMtldOneDirection([...tokens].reverse());
  const mtld = tokens.length > 0 ? (mtldForward + mtldBackward) / 2 : 0;

  const lexicalDiversity: LexicalDiversityMetrics = {
    mtld: roundMetric(mtld, 2),
    mtldForward: roundMetric(mtldForward, 2),
    mtldBackward: roundMetric(mtldBackward, 2),
    ttr: roundMetric(ttr, 3),
    tokenCount: tokens.length,
    uniqueTokenCount,
    languageProfile,
  };

  // 3. Verb vs Modifier Load Ratio & Purple Prose Stacking
  const narrativeText = respectDialogueMask ? stripDialogueQuotesForNarrative(text) : text;
  const zhVerbs = (narrativeText.match(ZH_CONCRETE_VERB_PATTERN) ?? []).length;
  const enVerbs = (narrativeText.match(EN_ACTION_VERB_PATTERN) ?? []).length;
  const verbCount = zhVerbs + enVerbs;

  const zhSingleMods = (narrativeText.match(ZH_SINGLE_MODIFIER_PATTERN) ?? []).length;
  const enMods = (narrativeText.match(EN_MODIFIER_PATTERN) ?? []).length;
  const stackMatches = countRegexMatches(narrativeText, [ZH_MODIFIER_STACK_PATTERN], ignoreSet);
  const ornateMatches = countRegexMatches(narrativeText, PURPLE_ORNATE_PATTERNS, ignoreSet);
  const purpleModifierStackHits = stackMatches.hits + ornateMatches.hits;
  const modifierCount = zhSingleMods + enMods + ornateMatches.hits;
  const modifierToVerbRatio = modifierCount / Math.max(1, verbCount);

  const ornatePerKilo = ornateMatches.hits / kilo;
  const stackPerKilo = stackMatches.hits / kilo;
  const ratioExcess = Math.max(0, modifierToVerbRatio - 1.35);
  const purpleProseRiskScore = clampScore(
    ornatePerKilo * 12 + stackPerKilo * 16 + ratioExcess * 18,
  );
  const purpleModifierSamples = [...ornateMatches.samples, ...stackMatches.samples].slice(0, 6);

  const modifierLoad: ModifierLoadMetrics = {
    verbCount,
    modifierCount,
    modifierToVerbRatio: roundMetric(modifierToVerbRatio, 3),
    purpleModifierStackHits,
    purpleModifierSamples,
    purpleProseRiskScore,
  };

  // 4. Paragraph-Tail Abstract Summary / Preachy Elevation Density
  const tailHit = collectParagraphPatternHits(paragraphs, TAIL_SUMMARY_PATTERNS, {
    ignoreSet,
    respectDialogueMask: false,
    matchTailOnly: true,
  });
  const summaryTailRatio = paragraphs.length > 0 ? tailHit.hits / paragraphs.length : 0;
  const paragraphTailSummary: ParagraphTailSummaryMetrics = {
    paragraphCount: paragraphs.length,
    summaryTailHits: tailHit.hits,
    summaryTailRatio: roundMetric(summaryTailRatio, 3),
    samples: tailHit.samples,
    paragraphIds: tailHit.paragraphIds,
  };

  // 5. Direct Emotion Label Density & Cliché Density
  const emotionHit = collectParagraphPatternHits(paragraphs, DIRECT_EMOTION_LABEL_PATTERNS, {
    ignoreSet,
    respectDialogueMask,
  });
  const directEmotionLabels: DirectEmotionLabelMetrics = {
    hits: emotionHit.hits,
    perKilo: roundMetric(emotionHit.hits / kilo, 2),
    samples: emotionHit.samples,
    paragraphIds: emotionHit.paragraphIds,
  };

  const clicheAll = collectParagraphPatternHits(paragraphs, CLICHE_AND_PARALLEL_PATTERNS, {
    ignoreSet,
    respectDialogueMask,
  });
  const clicheDensityPerKilo = roundMetric(clicheAll.hits / kilo, 2);

  const flatnessPenalty =
    sentenceCount >= 5 && cv < 0.34
      ? Math.min(12, ((0.34 - cv) / 0.34) * 12 + uniformMediumRunCount * 2)
      : uniformMediumRunCount >= 2
        ? Math.min(8, uniformMediumRunCount * 2.5)
        : 0;
  const clichePenalty = Math.min(14, clicheDensityPerKilo * 2.2);
  const tailPenalty = Math.min(12, tailHit.hits * 4 + summaryTailRatio * 10);
  const emotionPenalty = Math.min(10, directEmotionLabels.perKilo * 2.5);
  const purpleProsePenalty = roundMetric(Math.min(30, purpleProseRiskScore * 0.3), 2);
  const aiSlopCompositePenalty = roundMetric(
    Math.min(
      45,
      flatnessPenalty + clichePenalty + tailPenalty + emotionPenalty + purpleProsePenalty * 0.5,
    ),
    2,
  );

  const signals: string[] = [];
  if (sentenceCount >= 5 && cv < 0.32) {
    signals.push(
      `低突发度均质句长（CV=${burstiness.cv}，相邻跳变均值=${burstiness.meanAdjacentJump}）`,
    );
  }
  if (purpleProseRiskScore >= 40) {
    signals.push(
      `高密度紫散文修饰堆砌告警（风险=${purpleProseRiskScore}/100，修饰/动词比=${modifierLoad.modifierToVerbRatio}）`,
    );
  }
  if (tailHit.hits > 0) {
    signals.push(`段尾抽象总结/升华句 ${tailHit.hits}/${paragraphs.length} 段`);
  }
  if (emotionHit.hits > 0) {
    signals.push(
      `直接情绪贴签（告诉而非展示）${emotionHit.hits} 处（${directEmotionLabels.perKilo}/千字）`,
    );
  }
  if (clicheDensityPerKilo >= 2.0) {
    signals.push(`高频 AI 套话/排比密度 ${clicheDensityPerKilo}/千字`);
  }

  let archetypeHint: LiteraryArchetypeHint = 'plain_neutral';
  if (purpleProseRiskScore >= 45) {
    archetypeHint = 'purple_prose_trap';
  } else if (
    aiSlopCompositePenalty >= 14 ||
    (clicheDensityPerKilo >= 3.0 && (tailHit.hits >= 1 || emotionHit.hits >= 1)) ||
    (sentenceCount >= 5 &&
      cv < 0.28 &&
      (clicheDensityPerKilo >= 1.5 || emotionHit.hits >= 1 || tailHit.hits >= 1))
  ) {
    archetypeHint = 'ai_fluent_flat';
  } else if (
    purpleProseRiskScore < 25 &&
    aiSlopCompositePenalty < 6 &&
    (cv >= 0.38 || meanAdjacentJump >= 8) &&
    verbCount >= 4 &&
    modifierToVerbRatio <= 1.25
  ) {
    archetypeHint = 'precise_literary';
  } else if (purpleProseRiskScore < 35 && aiSlopCompositePenalty < 10 && verbCount >= 3) {
    archetypeHint = 'vivid_commercial';
  }

  const screenwritingScales = computeScreenwritingProseScales(text, {
    knownCharacterNames: options.knownCharacterNames,
    language: languageProfile === 'en' ? 'en' : 'zh',
    ...(options.expressionLight ? { expressionLight: options.expressionLight } : {}),
    ...(options.cadenceProjection ? { cadenceProjection: options.cadenceProjection } : {}),
  });

  return {
    visibleChars,
    burstiness,
    lexicalDiversity,
    modifierLoad,
    paragraphTailSummary,
    directEmotionLabels,
    clicheDensityPerKilo,
    aiSlopCompositePenalty,
    purpleProsePenalty,
    archetypeHint,
    signals,
    screenwritingScales,
  };
}
