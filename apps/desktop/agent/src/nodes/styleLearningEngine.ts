/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Adapted & extended from StoryForge v4.0.9 MIT (`src/lib/style/style-learning.ts`).
 *
 * `#1` Automatic Author-Revision-Diff Style Learning Engine (`styleLearningEngine.ts`):
 * - Compares AI draft (`beforeText`) against author final revision (`afterText`)
 * - Extracts bounded changed excerpts + deterministic quantitative preference traits
 * - Maintains reviewable, manageable Few-Shot style pairs (`pending | approved | rejected`)
 * - Exposes pure data APIs for W3B SQLite/file persistence and W4 UI review workflows.
 */

import { scanSixDimAiSlop } from '../lint/aiSlopSixDimDetector';

export const MAX_STYLE_REVISION_PAIRS = 12;
export const MAX_INJECTED_STYLE_PAIRS = 3;
const MAX_PAIR_EXCERPT_CHARS = 560;
const MAX_CALIBRATION_EXCERPT_CHARS = 700;
const MAX_STYLE_NOTE_CHARS = 240;
const MAX_STYLE_SAMPLE_TITLE_CHARS = 120;

export type StylePairReviewStatus = 'pending' | 'approved' | 'rejected';
export type StyleCalibrationVerdict = 'closer' | 'needs-adjustment';

export interface StylePreferenceSignals {
  /** Positive = author expanded; negative = author tightened/trimmed. */
  charDelta: number;
  charRatio: number;
  /** Change in average sentence length (negative = crisper sentences). */
  avgSentenceLengthDelta: number;
  /** Change in dialogue character proportion (positive = more dialogue-driven). */
  dialogueRatioDelta: number;
  /** Reduction in 6-dim AI-slop overall score (positive = author removed AI-isms). */
  slopScoreReduction: number;
  /** Human-readable preference cues inferred strictly from the measured diff. */
  inferredTraits: string[];
}

export interface StyleRevisionPair {
  id: string;
  sourceChapterId: string | null;
  chapterTitle: string;
  beforeText: string;
  afterText: string;
  authorNote?: string;
  status: StylePairReviewStatus;
  signals: StylePreferenceSignals;
  capturedAt: number;
}

export interface StyleCalibrationFeedback {
  id: string;
  verdict: StyleCalibrationVerdict;
  note: string;
  sourceExcerpt: string;
  resultExcerpt: string;
  createdAt: number;
}

export interface AggregatedStyleProfile {
  approvedPairCount: number;
  pendingPairCount: number;
  avgCharRatio: number;
  avgSentenceLengthDelta: number;
  avgDialogueRatioDelta: number;
  avgSlopScoreReduction: number;
  topTraits: string[];
}

// Strictly strip ONLY valid HTML tags (multilingual-contract §2.8: NEVER swallow `<系统提示：...>` novel prose)
const VALID_HTML_TAG_RE =
  /<\/?(?:a|abbr|b|blockquote|br|code|del|div|em|font|h[1-6]|hr|i|img|ins|li|mark|ol|p|pre|q|ruby|rt|rp|s|section|small|span|strong|sub|sup|table|tbody|td|th|thead|tr|u|ul)(?:\s+[^<>]*)?\/?>/gi;

function stripBasicHtml(value: string): string {
  return value
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(VALID_HTML_TAG_RE, '');
}

function normalizePlainText(value: string): string {
  const plain = VALID_HTML_TAG_RE.test(value) ? stripBasicHtml(value) : value;
  VALID_HTML_TAG_RE.lastIndex = 0;
  return plain
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function stableHash(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

function commonSuffixLength(left: string, right: string, prefix: number): number {
  const limit = Math.min(left.length, right.length) - prefix;
  let count = 0;
  while (count < limit && left[left.length - 1 - count] === right[right.length - 1 - count]) {
    count += 1;
  }
  return count;
}

function changedExcerpt(text: string, changeStart: number, changeEnd: number): string {
  if (text.length <= MAX_PAIR_EXCERPT_CHARS) return text;
  const changedLength = Math.max(0, changeEnd - changeStart);
  const contextBudget = Math.max(120, MAX_PAIR_EXCERPT_CHARS - Math.min(changedLength, 360));
  const beforeContext = Math.floor(contextBudget / 2);
  let start = Math.max(0, changeStart - beforeContext);
  let end = Math.min(text.length, Math.max(changeEnd, changeStart + 1) + beforeContext);
  if (end - start > MAX_PAIR_EXCERPT_CHARS) end = start + MAX_PAIR_EXCERPT_CHARS;
  if (end - start < MAX_PAIR_EXCERPT_CHARS && start > 0) {
    start = Math.max(0, end - MAX_PAIR_EXCERPT_CHARS);
  }
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

function avgSentenceLen(text: string): number {
  const sentences = text
    .split(/[。！？!?\n]+/)
    .map((s) => s.replace(/\s+/g, ''))
    .filter((s) => s.length >= 2);
  if (sentences.length === 0) return text.replace(/\s+/g, '').length;
  return sentences.reduce((sum, s) => sum + s.length, 0) / sentences.length;
}

function dialogueProportion(text: string): number {
  const visible = text.replace(/\s+/g, '').length;
  if (visible === 0) return 0;
  let dialogueChars = 0;
  const re = /(?:“[^”\n]*”|「[^」\n]*」|『[^』\n]*』)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    dialogueChars += m[0]!.length;
  }
  return dialogueChars / visible;
}

/**
 * Deterministically measure preference signals from an AI-draft vs author-final pair.
 */
export function analyzeStyleRevisionDiff(
  beforeText: string,
  afterText: string,
): StylePreferenceSignals {
  const beforeLen = Math.max(1, beforeText.replace(/\s+/g, '').length);
  const afterLen = afterText.replace(/\s+/g, '').length;
  const charDelta = afterLen - beforeLen;
  const charRatio = Number((afterLen / beforeLen).toFixed(2));

  const avgSentenceLengthDelta = Number(
    (avgSentenceLen(afterText) - avgSentenceLen(beforeText)).toFixed(1),
  );
  const dialogueRatioDelta = Number(
    (dialogueProportion(afterText) - dialogueProportion(beforeText)).toFixed(2),
  );

  const beforeSlop = scanSixDimAiSlop(beforeText);
  const afterSlop = scanSixDimAiSlop(afterText);
  const slopScoreReduction = beforeSlop.overallScore - afterSlop.overallScore;

  const inferredTraits: string[] = [];
  if (charRatio <= 0.85) {
    inferredTraits.push('偏好精简压缩，删减冗余解释与水词');
  } else if (charRatio >= 1.2) {
    inferredTraits.push('偏好延展细节与具体动作展开');
  }
  if (avgSentenceLengthDelta <= -3.5) {
    inferredTraits.push('偏好短句断行与更利落的叙事节奏');
  } else if (avgSentenceLengthDelta >= 3.5) {
    inferredTraits.push('偏好从容舒展的长句叙述');
  }
  if (dialogueRatioDelta >= 0.08) {
    inferredTraits.push('偏好用对白与交锋替代旁白说明');
  } else if (dialogueRatioDelta <= -0.08) {
    inferredTraits.push('偏好用克制叙述与动作留白替代直白对白');
  }
  if (slopScoreReduction >= 10) {
    inferredTraits.push('主动清除 AI 套话、抽象贴签或总结尾句');
  }

  return {
    charDelta,
    charRatio,
    avgSentenceLengthDelta,
    dialogueRatioDelta,
    slopScoreReduction,
    inferredTraits,
  };
}

/**
 * Capture a reviewable style-learning pair from an AI draft and author's edited final text.
 * Returns `null` if either side is empty or identical after normalization.
 */
export function createStyleRevisionPair(input: {
  sourceChapterId?: string | null;
  chapterTitle: string;
  beforeText: string;
  afterText: string;
  authorNote?: string;
  status?: StylePairReviewStatus;
  capturedAt?: number;
}): StyleRevisionPair | null {
  const before = normalizePlainText(input.beforeText);
  const after = normalizePlainText(input.afterText);
  if (!before || !after || before === after) return null;

  const prefix = commonPrefixLength(before, after);
  const suffix = commonSuffixLength(before, after, prefix);
  const beforeEnd = before.length - suffix;
  const afterEnd = after.length - suffix;
  const beforeExcerpt = changedExcerpt(before, prefix, beforeEnd);
  const afterExcerpt = changedExcerpt(after, prefix, afterEnd);
  const capturedAt = input.capturedAt ?? Date.now();
  const signals = analyzeStyleRevisionDiff(beforeExcerpt, afterExcerpt);

  return {
    id: `${input.sourceChapterId ?? 'manual'}-${stableHash(`${beforeExcerpt}\0${afterExcerpt}`)}`,
    sourceChapterId: input.sourceChapterId ?? null,
    chapterTitle: input.chapterTitle.trim().slice(0, MAX_STYLE_SAMPLE_TITLE_CHARS) || '未命名样本',
    beforeText: beforeExcerpt,
    afterText: afterExcerpt,
    ...(input.authorNote?.trim()
      ? { authorNote: input.authorNote.trim().slice(0, MAX_STYLE_NOTE_CHARS) }
      : {}),
    status: input.status ?? 'pending',
    signals,
    capturedAt,
  };
}

export function upsertStyleRevisionPair(
  pairs: readonly StyleRevisionPair[],
  pair: StyleRevisionPair,
): StyleRevisionPair[] {
  return [...pairs.filter((item) => item.id !== pair.id), pair]
    .sort((left, right) => right.capturedAt - left.capturedAt)
    .slice(0, MAX_STYLE_REVISION_PAIRS);
}

/**
 * Manage/review a learned style pair (approve, reject, update authorNote, or delete).
 */
export function reviewStyleRevisionPair(
  pairs: readonly StyleRevisionPair[],
  action:
    | { type: 'approve'; id: string; authorNote?: string }
    | { type: 'reject'; id: string }
    | { type: 'delete'; id: string }
    | { type: 'note'; id: string; authorNote: string },
): StyleRevisionPair[] {
  if (action.type === 'delete') {
    return pairs.filter((p) => p.id !== action.id);
  }
  return pairs.map((pair) => {
    if (pair.id !== action.id) return pair;
    if (action.type === 'reject') {
      return { ...pair, status: 'rejected' };
    }
    if (action.type === 'approve') {
      return {
        ...pair,
        status: 'approved',
        ...(action.authorNote !== undefined
          ? { authorNote: action.authorNote.trim().slice(0, MAX_STYLE_NOTE_CHARS) || undefined }
          : {}),
      };
    }
    return {
      ...pair,
      authorNote: action.authorNote.trim().slice(0, MAX_STYLE_NOTE_CHARS) || undefined,
    };
  });
}

export function parseStyleRevisionPairs(raw: string | undefined): StyleRevisionPair[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: StyleRevisionPair[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      if (
        typeof r.id !== 'string' ||
        typeof r.chapterTitle !== 'string' ||
        typeof r.beforeText !== 'string' ||
        typeof r.afterText !== 'string' ||
        typeof r.capturedAt !== 'number' ||
        !Number.isFinite(r.capturedAt)
      ) {
        continue;
      }
      const status: StylePairReviewStatus =
        r.status === 'approved' || r.status === 'rejected' ? r.status : 'pending';
      const rawSignals = r.signals as Record<string, unknown> | undefined;
      const signalsValid =
        rawSignals !== null &&
        typeof rawSignals === 'object' &&
        !Array.isArray(rawSignals) &&
        typeof rawSignals.charDelta === 'number' &&
        Number.isFinite(rawSignals.charDelta) &&
        typeof rawSignals.charRatio === 'number' &&
        Number.isFinite(rawSignals.charRatio) &&
        typeof rawSignals.avgSentenceLengthDelta === 'number' &&
        Number.isFinite(rawSignals.avgSentenceLengthDelta) &&
        typeof rawSignals.dialogueRatioDelta === 'number' &&
        Number.isFinite(rawSignals.dialogueRatioDelta) &&
        typeof rawSignals.slopScoreReduction === 'number' &&
        Number.isFinite(rawSignals.slopScoreReduction) &&
        Array.isArray(rawSignals.inferredTraits) &&
        rawSignals.inferredTraits.every((t) => typeof t === 'string');
      const signals = signalsValid
        ? (rawSignals as unknown as StylePreferenceSignals)
        : analyzeStyleRevisionDiff(r.beforeText, r.afterText);
      out.push({
        id: r.id,
        sourceChapterId: typeof r.sourceChapterId === 'string' ? r.sourceChapterId : null,
        chapterTitle: r.chapterTitle,
        beforeText: r.beforeText,
        afterText: r.afterText,
        ...(typeof r.authorNote === 'string' && r.authorNote.trim()
          ? { authorNote: r.authorNote.trim().slice(0, MAX_STYLE_NOTE_CHARS) }
          : {}),
        status,
        signals,
        capturedAt: r.capturedAt,
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Select Few-Shot style pairs for prompt injection.
 * By default only `approved` pairs are injected (authors remain in full control);
 * pass `includePending: true` for preview/calibration flows.
 */
export function selectStyleFewShotPairs(
  pairs: readonly StyleRevisionPair[],
  options: { limit?: number; includePending?: boolean } = {},
): StyleRevisionPair[] {
  const limit = options.limit ?? MAX_INJECTED_STYLE_PAIRS;
  const allowPending = options.includePending === true;
  return [...pairs]
    .filter(
      (pair) =>
        pair.beforeText.trim().length > 0 &&
        pair.afterText.trim().length > 0 &&
        (pair.status === 'approved' || (allowPending && pair.status === 'pending')),
    )
    .sort(
      (left, right) =>
        Number(right.status === 'approved') - Number(left.status === 'approved') ||
        Number(Boolean(right.authorNote?.trim())) - Number(Boolean(left.authorNote?.trim())) ||
        right.capturedAt - left.capturedAt,
    )
    .slice(0, Math.max(0, limit));
}

export function extractStylePreferenceProfile(
  pairs: readonly StyleRevisionPair[],
): AggregatedStyleProfile {
  const approved = pairs.filter((p) => p.status === 'approved');
  const pending = pairs.filter((p) => p.status === 'pending');
  if (approved.length === 0) {
    return {
      approvedPairCount: 0,
      pendingPairCount: pending.length,
      avgCharRatio: 1,
      avgSentenceLengthDelta: 0,
      avgDialogueRatioDelta: 0,
      avgSlopScoreReduction: 0,
      topTraits: [],
    };
  }
  const avg = (vals: number[]) =>
    Number((vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(2));
  const traitCounts = new Map<string, number>();
  for (const p of approved) {
    for (const trait of p.signals.inferredTraits) {
      traitCounts.set(trait, (traitCounts.get(trait) ?? 0) + 1);
    }
  }
  const topTraits = [...traitCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 5)
    .map(([trait]) => trait);

  return {
    approvedPairCount: approved.length,
    pendingPairCount: pending.length,
    avgCharRatio: avg(approved.map((p) => p.signals.charRatio)),
    avgSentenceLengthDelta: avg(approved.map((p) => p.signals.avgSentenceLengthDelta)),
    avgDialogueRatioDelta: avg(approved.map((p) => p.signals.dialogueRatioDelta)),
    avgSlopScoreReduction: avg(approved.map((p) => p.signals.slopScoreReduction)),
    topTraits,
  };
}

export function formatStyleFewShotPairs(
  pairs: readonly StyleRevisionPair[],
  options: { limit?: number; includePending?: boolean } = {},
): string {
  const selected = selectStyleFewShotPairs(pairs, options);
  if (selected.length === 0) return '';
  const profile = extractStylePreferenceProfile(selected);
  const header =
    profile.topTraits.length > 0
      ? `【作者改稿习惯摘要】\n${profile.topTraits.map((t) => `- ${t}`).join('\n')}\n\n`
      : '';
  const examples = selected
    .map((pair, index) =>
      [
        `【改稿对照 ${index + 1}·${pair.chapterTitle.slice(0, MAX_STYLE_SAMPLE_TITLE_CHARS)}】`,
        `改前：${pair.beforeText.slice(0, MAX_PAIR_EXCERPT_CHARS)}`,
        `改后：${pair.afterText.slice(0, MAX_PAIR_EXCERPT_CHARS)}`,
        pair.authorNote?.trim()
          ? `作者说明：${pair.authorNote.trim().slice(0, MAX_STYLE_NOTE_CHARS)}`
          : '',
      ]
        .filter(Boolean)
        .join('\n'),
    )
    .join('\n\n');
  return `${header}${examples}`;
}

export function createStyleCalibrationFeedback(input: {
  verdict: StyleCalibrationVerdict;
  note: string;
  sourceText: string;
  resultText: string;
  createdAt?: number;
}): StyleCalibrationFeedback {
  const sourceExcerpt = normalizePlainText(input.sourceText).slice(
    0,
    MAX_CALIBRATION_EXCERPT_CHARS,
  );
  const resultExcerpt = normalizePlainText(input.resultText).slice(
    0,
    MAX_CALIBRATION_EXCERPT_CHARS,
  );
  const createdAt = input.createdAt ?? Date.now();
  return {
    id: `${createdAt}-${stableHash(`${input.verdict}\0${input.note}\0${sourceExcerpt}\0${resultExcerpt}`)}`,
    verdict: input.verdict,
    note: input.note.trim().slice(0, MAX_STYLE_NOTE_CHARS),
    sourceExcerpt,
    resultExcerpt,
    createdAt,
  };
}

export function parseStyleCalibrationFeedback(raw: string | undefined): StyleCalibrationFeedback[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is StyleCalibrationFeedback =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as StyleCalibrationFeedback).id === 'string' &&
        ((item as StyleCalibrationFeedback).verdict === 'closer' ||
          (item as StyleCalibrationFeedback).verdict === 'needs-adjustment') &&
        typeof (item as StyleCalibrationFeedback).note === 'string' &&
        typeof (item as StyleCalibrationFeedback).createdAt === 'number' &&
        Number.isFinite((item as StyleCalibrationFeedback).createdAt),
    );
  } catch {
    return [];
  }
}

export function formatStyleCalibrationFeedback(
  feedback: readonly StyleCalibrationFeedback[],
  limit = 5,
): string {
  return [...feedback]
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, Math.max(0, limit))
    .map(
      (item) =>
        `- ${item.verdict === 'closer' ? '接近作者风格' : '仍需调整'}：${
          item.note.trim().slice(0, MAX_STYLE_NOTE_CHARS) || '作者未补充文字说明'
        }`,
    )
    .join('\n');
}
