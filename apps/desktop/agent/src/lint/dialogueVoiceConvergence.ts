/**
 * Wave 19A: Character Dialogue Voice Convergence Pre-Screen (`dialogueVoiceConvergence.ts`)
 *
 * Extracts character dialogue spans via `threeLayerMask.ts` (`computeThreeLayerRanges`) and
 * compares distinct speakers' utterance length, punctuation habits, pause density, and
 * high-frequency lexical Jaccard overlap, emitting a soft `voiceConvergenceHint` for L2/L3
 * "Mask Speaker Name" verification.
 */

import { computeThreeLayerRanges } from './threeLayerMask';

export interface SpeakerVoiceFingerprint {
  speaker: string;
  utteranceCount: number;
  meanUtteranceLength: number;
  punctuationProfile: {
    questionRatio: number;
    exclamationRatio: number;
    ellipsisRatio: number;
    dashRatio: number;
    pauseDensity: number;
  };
  topContentTokens: string[];
}

export interface VoiceConvergencePair {
  speakerA: string;
  speakerB: string;
  lengthSimilarity: number;
  punctuationSimilarity: number;
  lexicalJaccard: number;
  /** 0..1 overall convergence score (higher = speakers sound dangerously indistinguishable). */
  convergenceScore: number;
}

export interface DialogueVoiceConvergenceReport {
  checked: boolean;
  totalDialogueTurns: number;
  attributedTurns: number;
  speakerCount: number;
  speakers: SpeakerVoiceFingerprint[];
  convergentPairs: VoiceConvergencePair[];
  maxConvergenceScore: number;
  /** Non-null soft hint for L2/L3 blind-judge "Mask Speaker Name" verification when speakers converge. */
  voiceConvergenceHint: string | null;
}

export interface DialogueVoiceConvergenceOptions {
  knownCharacterNames?: readonly string[];
  /** Threshold (0..1) above which a speaker pair is flagged as convergent (default 0.72). */
  convergenceThreshold?: number;
}

const NON_SPEAKER_PREFIXES = new Set([
  '他',
  '她',
  '它',
  '我',
  '你',
  '他们',
  '她们',
  '我们',
  '你们',
  '众人',
  '大家',
  '有人',
  '那人',
  '这人',
  '对方',
  '声音',
  '话音',
  '空气',
  '突然',
  '忽然',
  '片刻',
  '此时',
  '这时',
  '接着',
  '随后',
  '然后',
  '不过',
  '只是',
  '可是',
  '但是',
  '然而',
  '于是',
  '终于',
  '最后',
]);

const VOICE_STOP_TOKENS = new Set([
  '的',
  '了',
  '是',
  '在',
  '我',
  '你',
  '他',
  '她',
  '们',
  '就',
  '都',
  '也',
  '还',
  '很',
  '这',
  '那',
  '吧',
  '啊',
  '吗',
  '呢',
  '呀',
  '哦',
  '嗯',
  '不',
  '没',
  '有',
  '会',
  '要',
  '把',
  '被',
  'the',
  'a',
  'an',
  'is',
  'are',
  'was',
  'were',
  'to',
  'of',
  'in',
  'on',
  'and',
  'or',
  'i',
  'you',
  'he',
  'she',
  'it',
  'we',
  'they',
  'that',
  'this',
  'for',
  'with',
]);

const ZH_BEFORE_SPEAKER_RE =
  /([\u4e00-\u9fff]{2,4})(?:[\u4e00-\u9fff]{0,6}?)(?:说道|问道|答道|笑道|冷笑道|淡声道|沉声道|轻声道|低声道|开口道|缓缓道|淡淡地说|冷冷地说|轻声说|低声说|叹道|喝道|喊道|吼道|喃喃道|回应道|打断道|接口道|冷哼|说|问|答|道|喊|叹)[：:,，]?\s*$/;

const ZH_COLON_SPEAKER_RE = /(?:^|[\n。！？])\s*([\u4e00-\u9fff]{2,4})[：:]\s*$/;

const ZH_AFTER_SPEAKER_RE =
  /^\s*[，,]?\s*([\u4e00-\u9fff]{2,4})(?:[\u4e00-\u9fff]{0,4}?)(?:说道|问道|答道|笑道|冷笑道|淡声道|沉声道|轻声道|低声道|开口道|缓缓道|说|问|答|道|喊|叹)/;

const EN_BEFORE_SPEAKER_RE =
  /\b([A-Z][a-z]{1,18})\s+(?:said|asked|replied|whispered|muttered|snapped|laughed|sighed|added|answered)[,:\s]*$/;

const EN_AFTER_SPEAKER_RE =
  /^\s*(?:said|asked|replied|whispered|muttered|snapped|laughed|sighed|added|answered)\s+([A-Z][a-z]{1,18})\b|^\s*([A-Z][a-z]{1,18})\s+(?:said|asked|replied|whispered|muttered|snapped|laughed|sighed|added|answered)\b/;

function roundNum(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function attributeSpeakerForSpan(
  content: string,
  spanStart: number,
  spanEnd: number,
  knownNames: readonly string[],
): string | null {
  const lineStart = content.lastIndexOf('\n', Math.max(0, spanStart - 1)) + 1;
  const nextNewline = content.indexOf('\n', spanEnd);
  const lineEnd = nextNewline === -1 ? content.length : nextNewline;

  const beforeWindow = content.slice(Math.max(lineStart, spanStart - 36), spanStart);
  const afterWindow = content.slice(spanEnd, Math.min(lineEnd, spanEnd + 28));

  if (knownNames.length > 0) {
    let bestName: string | null = null;
    let bestDist = Infinity;
    for (const name of knownNames) {
      if (name.length < 2) continue;
      const beforeIdx = beforeWindow.lastIndexOf(name);
      if (beforeIdx >= 0) {
        const dist = beforeWindow.length - (beforeIdx + name.length);
        if (dist < bestDist) {
          bestDist = dist;
          bestName = name;
        }
      }
      const afterIdx = afterWindow.indexOf(name);
      if (afterIdx >= 0 && afterIdx + 4 < bestDist) {
        bestDist = afterIdx + 4;
        bestName = name;
      }
    }
    if (bestName) return bestName;
  }

  const cleanCandidate = (raw: string | undefined): string | null => {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (trimmed.length < 2 || NON_SPEAKER_PREFIXES.has(trimmed)) return null;
    return trimmed;
  };

  const mColon = ZH_COLON_SPEAKER_RE.exec(beforeWindow);
  if (mColon) {
    const c = cleanCandidate(mColon[1]);
    if (c) return c;
  }
  const mZhBefore = ZH_BEFORE_SPEAKER_RE.exec(beforeWindow);
  if (mZhBefore) {
    const c = cleanCandidate(mZhBefore[1]);
    if (c) return c;
  }
  const mZhAfter = ZH_AFTER_SPEAKER_RE.exec(afterWindow);
  if (mZhAfter) {
    const c = cleanCandidate(mZhAfter[1]);
    if (c) return c;
  }
  const mEnBefore = EN_BEFORE_SPEAKER_RE.exec(beforeWindow);
  if (mEnBefore) {
    const c = cleanCandidate(mEnBefore[1]);
    if (c) return c;
  }
  const mEnAfter = EN_AFTER_SPEAKER_RE.exec(afterWindow);
  if (mEnAfter) {
    const c = cleanCandidate(mEnAfter[1] ?? mEnAfter[2]);
    if (c) return c;
  }

  return null;
}

function extractDialogueContentTokens(utterances: readonly string[]): string[] {
  const counts = new Map<string, number>();
  const joined = utterances.join(' ');
  const enWords = joined.toLowerCase().match(/[a-z]{3,}/g) ?? [];
  for (const w of enWords) {
    if (VOICE_STOP_TOKENS.has(w)) continue;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  for (const utt of utterances) {
    const cjkRuns = utt.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length - 1; i += 1) {
        const a = run[i]!;
        const b = run[i + 1]!;
        if (VOICE_STOP_TOKENS.has(a) && VOICE_STOP_TOKENS.has(b)) continue;
        const gram = a + b;
        counts.set(gram, (counts.get(gram) ?? 0) + 1);
      }
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 20)
    .map(([tok]) => tok);
}

function computeJaccard(a: readonly string[], b: readonly string[]): number {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size === 0 && setB.size === 0) return 0;
  let inter = 0;
  for (const item of setA) {
    if (setB.has(item)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

export function analyzeDialogueVoiceConvergence(
  text: string,
  options: DialogueVoiceConvergenceOptions = {},
): DialogueVoiceConvergenceReport {
  const threshold = options.convergenceThreshold ?? 0.72;
  const knownNames = (options.knownCharacterNames ?? [])
    .map((n) => n.trim())
    .filter((n) => n.length >= 2)
    .sort((a, b) => b.length - a.length);

  const { dialogueRanges } = computeThreeLayerRanges(text);
  const bySpeaker = new Map<string, string[]>();
  let attributedTurns = 0;

  for (const [start, end] of dialogueRanges) {
    const rawQuote = text.slice(start, end);
    const inner = rawQuote.replace(/^[“「"]|[”」"]$/g, '').trim();
    if (!inner) continue;
    const speaker = attributeSpeakerForSpan(text, start, end, knownNames);
    if (!speaker) continue;
    attributedTurns += 1;
    const list = bySpeaker.get(speaker) ?? [];
    list.push(inner);
    bySpeaker.set(speaker, list);
  }

  const speakers: SpeakerVoiceFingerprint[] = [];
  for (const [speaker, utterances] of bySpeaker.entries()) {
    if (utterances.length < 2) continue;
    const lengths = utterances.map((u) => u.replace(/\s+/g, '').length);
    const meanUtteranceLength = roundNum(lengths.reduce((a, b) => a + b, 0) / utterances.length, 2);
    let qTurns = 0;
    let eTurns = 0;
    let elTurns = 0;
    let dTurns = 0;
    let pauseSum = 0;
    let totalChars = 0;
    for (const u of utterances) {
      if (/[？?]/.test(u)) qTurns += 1;
      if (/[！!]/.test(u)) eTurns += 1;
      if (/…|\.{3,}/.test(u)) elTurns += 1;
      if (/—|--/.test(u)) dTurns += 1;
      pauseSum += (u.match(/[，,、；;…—]/g) ?? []).length;
      totalChars += Math.max(1, u.replace(/\s+/g, '').length);
    }
    speakers.push({
      speaker,
      utteranceCount: utterances.length,
      meanUtteranceLength,
      punctuationProfile: {
        questionRatio: roundNum(qTurns / utterances.length, 3),
        exclamationRatio: roundNum(eTurns / utterances.length, 3),
        ellipsisRatio: roundNum(elTurns / utterances.length, 3),
        dashRatio: roundNum(dTurns / utterances.length, 3),
        pauseDensity: roundNum((pauseSum / Math.max(1, totalChars)) * 10, 3),
      },
      topContentTokens: extractDialogueContentTokens(utterances),
    });
  }

  if (speakers.length < 2) {
    return {
      checked: true,
      totalDialogueTurns: dialogueRanges.length,
      attributedTurns,
      speakerCount: speakers.length,
      speakers,
      convergentPairs: [],
      maxConvergenceScore: 0,
      voiceConvergenceHint: null,
    };
  }

  const convergentPairs: VoiceConvergencePair[] = [];
  let maxConvergenceScore = 0;

  for (let i = 0; i < speakers.length; i += 1) {
    for (let j = i + 1; j < speakers.length; j += 1) {
      const a = speakers[i]!;
      const b = speakers[j]!;
      const lengthSimilarity =
        1 -
        Math.abs(a.meanUtteranceLength - b.meanUtteranceLength) /
          Math.max(a.meanUtteranceLength, b.meanUtteranceLength, 8);

      const pa = a.punctuationProfile;
      const pb = b.punctuationProfile;
      const punctDist =
        (Math.abs(pa.questionRatio - pb.questionRatio) +
          Math.abs(pa.exclamationRatio - pb.exclamationRatio) +
          Math.abs(pa.ellipsisRatio - pb.ellipsisRatio) +
          Math.abs(pa.dashRatio - pb.dashRatio) +
          Math.min(1, Math.abs(pa.pauseDensity - pb.pauseDensity) / 1.5)) /
        5;
      const punctuationSimilarity = Math.max(0, 1 - punctDist);
      const lexicalJaccard = computeJaccard(a.topContentTokens, b.topContentTokens);

      const convergenceScore = roundNum(
        lengthSimilarity * 0.42 + punctuationSimilarity * 0.36 + lexicalJaccard * 0.22,
        3,
      );

      if (convergenceScore > maxConvergenceScore) {
        maxConvergenceScore = convergenceScore;
      }
      if (convergenceScore >= threshold) {
        convergentPairs.push({
          speakerA: a.speaker,
          speakerB: b.speaker,
          lengthSimilarity: roundNum(lengthSimilarity, 3),
          punctuationSimilarity: roundNum(punctuationSimilarity, 3),
          lexicalJaccard: roundNum(lexicalJaccard, 3),
          convergenceScore,
        });
      }
    }
  }

  convergentPairs.sort((x, y) => y.convergenceScore - x.convergenceScore);

  const voiceConvergenceHint =
    convergentPairs.length > 0
      ? `对白声线趋同预警：${convergentPairs
          .slice(0, 3)
          .map(
            (p) =>
              `「${p.speakerA}」与「${p.speakerB}」趋同度 ${(p.convergenceScore * 100).toFixed(0)}%（句长相似 ${(p.lengthSimilarity * 100).toFixed(0)}%、标点/停顿相似 ${(p.punctuationSimilarity * 100).toFixed(0)}%、词频重叠 ${(p.lexicalJaccard * 100).toFixed(0)}%）`,
          )
          .join('；')}——请在 L2/L3 执行「遮人名辨声」核验。`
      : null;

  return {
    checked: true,
    totalDialogueTurns: dialogueRanges.length,
    attributedTurns,
    speakerCount: speakers.length,
    speakers,
    convergentPairs,
    maxConvergenceScore,
    voiceConvergenceHint,
  };
}
