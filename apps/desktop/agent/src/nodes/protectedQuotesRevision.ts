/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Adapted from StoryForge v4.0.9 MIT:
 * - `src/lib/prose/quality-revision.ts`
 * - `src/lib/prose/quality-revision-evidence.ts`
 *
 * Scoped Protected-Quotes patch revision engine:
 * - Freezes authorized editable spans (`allowedSpans`) after subtracting unique
 *   `protectedQuotes` (dialogue / signature lines that must never be altered).
 * - Applies exact JSON span patches back-to-front while keeping unselected and
 *   protected characters byte-identical.
 * - Verifies protected quote integrity post-apply with automatic rollback if
 *   any protected quote is missing or duplicated.
 */

import {
  sha256Canonical,
  verifyWholeChapterQualityReview,
  type QualityReviewArtifact,
  type QualityReviewMessage,
} from './anchorQualityReview';
import { normalizeCreativeJsonEnvelope } from './safeJsonRepair';

export const QUALITY_REVISION_PROMPT_VERSION = 'closure-protected-quotes-revision-v1' as const;

export interface QualityRevisionSpan {
  id: string;
  start: number;
  end: number;
  text: string;
}

export interface QualityRevisionPlan {
  version: 1;
  type: 'quality-revision-plan';
  chapterId: string;
  reportHash: string;
  targetTextHash: string;
  issueIds: string[];
  allowedSpans: QualityRevisionSpan[];
  protectedQuotes: string[];
  authorRequest?: string;
  maxReplacementChars: number;
  planHash: string;
}

export interface QualityRevisionApplyResult {
  ok: boolean;
  outputText: string;
  rolledBack: boolean;
  changedSpanIds: string[];
  error?: string;
}

function paragraphSpans(text: string): QualityRevisionSpan[] {
  let start = 0;
  const spans: QualityRevisionSpan[] = [];
  for (const line of text.split('\n')) {
    if (line.trim()) {
      spans.push({
        id: `p${spans.length + 1}`,
        start,
        end: start + line.length,
        text: line,
      });
    }
    start += line.length + 1;
  }
  return spans;
}

/**
 * Automatically extract candidate protected dialogue quotes from prose
 * (unique verbatim dialogue strings >= minChars) for convenience when authors
 * opt into locking dialogue lines.
 */
export function extractUniqueDialogueQuotes(text: string, minChars = 6): string[] {
  const counts = new Map<string, number>();
  const re = /(?:“[^”\n]+”|「[^」\n]+」|『[^』\n]+』)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const q = m[0]!;
    if (q.length < minChars) continue;
    counts.set(q, (counts.get(q) ?? 0) + 1);
  }
  const unique: string[] = [];
  for (const [quote, count] of counts.entries()) {
    if (count === 1) unique.push(quote);
  }
  return unique;
}

/**
 * Freeze an immutable revision plan by subtracting `protectedQuotes` from
 * the paragraphs covering `selectedIssueIds` (plus optional `additionalParagraphs`).
 */
export function freezeQualityRevisionPlan(input: {
  chapterId: string;
  report: QualityReviewArtifact;
  originalText: string;
  selectedIssueIds: readonly string[];
  additionalParagraphs?: readonly number[];
  protectedQuotes?: readonly string[];
  authorRequest?: string;
}): QualityRevisionPlan {
  if (!verifyWholeChapterQualityReview(input.report, input.originalText)) {
    throw new Error('评审报告或原稿已变化，不能使用过期问题修订。');
  }
  if (!input.chapterId.trim()) {
    throw new Error('修订计划缺少章节标识。');
  }
  if (
    input.selectedIssueIds.length === 0 ||
    new Set(input.selectedIssueIds).size !== input.selectedIssueIds.length
  ) {
    throw new Error('请明确选择不重复的本轮修订问题。');
  }

  const selected = input.selectedIssueIds.map((id) =>
    input.report.issues.find((issue) => issue.id === id),
  );
  if (selected.some((item) => !item)) {
    throw new Error('所选问题不属于当前评审报告。');
  }

  const sourceSpans = paragraphSpans(input.originalText);
  const additional = input.additionalParagraphs ?? [];
  if (
    additional.some(
      (value) => !Number.isSafeInteger(value) || value < 1 || value > sourceSpans.length,
    )
  ) {
    throw new Error('附加可改段落编号超出当前原稿范围。');
  }

  const requested = sourceSpans.filter(
    (span, index) =>
      additional.includes(index + 1) ||
      selected.some((issue) => issue!.start < span.end && issue!.end > span.start),
  );

  const protectedQuotes = [...new Set(input.protectedQuotes ?? [])];
  const protectedRanges = protectedQuotes
    .map((quote) => {
      const start = input.originalText.indexOf(quote);
      if (!quote.trim() || start < 0 || input.originalText.indexOf(quote, start + 1) >= 0) {
        throw new Error(`保护文字 "${quote.slice(0, 24)}" 必须是原稿中的唯一引文。`);
      }
      return { start, end: start + quote.length };
    })
    .sort((a, b) => a.start - b.start);

  if (
    protectedRanges.some(
      (range, index) => index > 0 && range.start < protectedRanges[index - 1]!.end,
    )
  ) {
    throw new Error('保护文字范围不能重叠。');
  }

  const allowedSpans: QualityRevisionSpan[] = [];
  for (const span of requested) {
    let cursor = span.start;
    let part = 0;
    const pushSegment = (end: number) => {
      if (end > cursor) {
        allowedSpans.push({
          id: `${span.id}.${++part}`,
          start: cursor,
          end,
          text: input.originalText.slice(cursor, end),
        });
      }
    };
    for (const pRange of protectedRanges.filter(
      (range) => range.start < span.end && range.end > span.start,
    )) {
      pushSegment(Math.max(cursor, pRange.start));
      cursor = Math.min(span.end, pRange.end);
    }
    pushSegment(span.end);
  }

  if (allowedSpans.length === 0) {
    throw new Error('所选段落已全部受保护，没有可授权修改的文字范围。');
  }

  const body: Omit<QualityRevisionPlan, 'planHash'> = {
    version: 1,
    type: 'quality-revision-plan',
    chapterId: input.chapterId.trim(),
    reportHash: input.report.artifactHash,
    targetTextHash: input.report.targetTextHash,
    issueIds: [...input.selectedIssueIds],
    allowedSpans,
    protectedQuotes,
    maxReplacementChars: Math.max(800, Math.ceil(input.originalText.length * 1.25)),
    ...(input.authorRequest?.trim() ? { authorRequest: input.authorRequest.trim() } : {}),
  };

  return {
    ...body,
    planHash: sha256Canonical(body),
  };
}

export function buildQualityRevisionRequest(input: {
  plan: QualityRevisionPlan;
  report: QualityReviewArtifact;
  originalText: string;
  registeredContext?: string;
}): QualityReviewMessage[] {
  if (input.report.artifactHash !== input.plan.reportHash) {
    throw new Error('修订的初审报告与冻结计划不一致。');
  }
  const { plan, report } = input;
  return [
    {
      role: 'system',
      content: [
        `范围修订契约：${QUALITY_REVISION_PROMPT_VERSION}。`,
        '只处理作者明确选中的阅读问题。只能替换允许范围，严禁修改保护文字、其他段落或未授权事实。',
        'spanId 只能逐字复制允许替换范围中的 id；replacement 仅替换该范围，不得重复附加已扣除的保护文字。',
        `严格输出单个 JSON：{"edits":[{"spanId":"p1.1","replacement":"替换文字"}]}。每个 spanId 最多一次，总替换字符不超过 ${plan.maxReplacementChars}。`,
      ].join('\n'),
    },
    {
      role: 'user',
      content: [
        `【完整原稿】\n${input.originalText}`,
        `【作者选中的问题】\n${JSON.stringify(report.issues.filter((i) => plan.issueIds.includes(i.id)))}`,
        `【初审保留点】\n${JSON.stringify(report.strengths)}`,
        `【允许替换的文字范围】\n${JSON.stringify(plan.allowedSpans)}`,
        `【保护文字（绝不可改写、删除或重复）】\n${JSON.stringify(plan.protectedQuotes)}`,
        ...(input.registeredContext?.trim()
          ? [`【登记资料】\n${input.registeredContext.trim()}`]
          : []),
        ...(plan.authorRequest ? [`【作者补充要求】\n${plan.authorRequest}`] : []),
      ].join('\n\n'),
    },
  ];
}

/**
 * Exact protection gate: every frozen protected quote (unique in source) must
 * appear verbatim and exactly once in `outputText`.
 */
export function qualityRevisionProtectionError(
  plan: Pick<QualityRevisionPlan, 'protectedQuotes'>,
  outputText: string,
): string | null {
  for (const quote of plan.protectedQuotes) {
    const first = outputText.indexOf(quote);
    if (first < 0) return `修订稿缺少受保护原句（${quote.slice(0, 20)}），已回退保护。`;
    if (outputText.indexOf(quote, first + 1) >= 0) {
      return `修订稿重复附加受保护原句（${quote.slice(0, 20)}），已回退保护。`;
    }
  }
  return null;
}

/**
 * Apply scoped JSON patches deterministically with automatic rollback if
 * plan integrity, span boundaries, replacement budget, or protected quotes fail.
 */
export function applyQualityRevisionPatches(input: {
  plan: QualityRevisionPlan;
  originalText: string;
  raw: string;
}): QualityRevisionApplyResult {
  const rollback = (error: string): QualityRevisionApplyResult => ({
    ok: false,
    outputText: input.originalText,
    rolledBack: true,
    changedSpanIds: [],
    error,
  });

  const { planHash, ...body } = input.plan;
  if (
    planHash !== sha256Canonical(body) ||
    input.plan.targetTextHash !== sha256Canonical(input.originalText)
  ) {
    return rollback('修订计划或原稿版本已变化。');
  }

  const envelope = normalizeCreativeJsonEnvelope<Record<string, unknown>>(input.raw, {
    root: 'object',
    maxChars: 240_000,
    allowedRootFields: ['edits'],
    requiredRootFields: ['edits'],
  });
  if (!envelope.ok || !envelope.value) {
    return rollback(envelope.issues[0]?.message ?? '修订输出不是合法 JSON。');
  }

  const rawEdits = envelope.value.edits;
  if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
    return rollback('修订只能返回非空的明确范围 edits。');
  }

  const seen = new Set<string>();
  let replacementChars = 0;
  const resolvedEdits: Array<QualityRevisionSpan & { replacement: string }> = [];

  for (const item of rawEdits) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return rollback('修订项格式无效。');
    }
    const row = item as Record<string, unknown>;
    if (
      Object.keys(row).sort().join('|') !== 'replacement|spanId' ||
      typeof row.spanId !== 'string' ||
      typeof row.replacement !== 'string'
    ) {
      return rollback('修订项只允许 spanId 与 replacement 两个字符串字段。');
    }
    const span = input.plan.allowedSpans.find((s) => s.id === row.spanId);
    if (
      !span ||
      seen.has(span.id) ||
      input.originalText.slice(span.start, span.end) !== span.text
    ) {
      return rollback(`修订试图越过授权范围或重复修改 spanId="${row.spanId}"。`);
    }
    seen.add(span.id);
    replacementChars += row.replacement.length;
    resolvedEdits.push({ ...span, replacement: row.replacement });
  }

  if (replacementChars > input.plan.maxReplacementChars) {
    return rollback('本轮修订超出冻结篇幅预算。');
  }

  let outputText = input.originalText;
  for (const edit of resolvedEdits.sort((a, b) => b.start - a.start)) {
    outputText = outputText.slice(0, edit.start) + edit.replacement + outputText.slice(edit.end);
  }

  const protectionErr = qualityRevisionProtectionError(input.plan, outputText);
  if (protectionErr) {
    return rollback(protectionErr);
  }

  return {
    ok: true,
    outputText,
    rolledBack: false,
    changedSpanIds: [...seen],
  };
}
