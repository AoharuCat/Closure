/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Adapted from StoryForge v4.0.9 MIT:
 * - `src/lib/prose/quality-review.ts`
 * - `src/lib/prose/quality-review-request-options.ts`
 *
 * Anchor-ID zero-hallucination whole-chapter quality review with `correlatedJudge`
 * detection and 6-gram `evidence_supported` verification to filter fabricated claims.
 */

import { createHash } from 'node:crypto';
import type { ThinkingControl } from '@closure/shared-contracts';
import { normalizeCreativeJsonEnvelope } from './safeJsonRepair';

export const QUALITY_REVIEW_PROMPT_VERSION = 'closure-anchor-quality-review-v1' as const;

export type QualityReviewMode = 'quality' | 'style' | 'readability';

export const QUALITY_REVIEW_DIMENSIONS = [
  'expectation',
  'agency',
  'causality',
  'system-payoff',
  'voice',
  'repetition',
  'pace',
  'continuity',
] as const;

export type QualityReviewDimension = (typeof QUALITY_REVIEW_DIMENSIONS)[number];

export interface QualityReviewAnchor {
  anchorId: string;
  quote: string;
  start: number;
  end: number;
  paragraph: number;
}

export interface ModelIdentity {
  provider: string;
  model: string;
}

export interface QualityReviewIssue {
  id: string;
  anchorId: string;
  dimension: QualityReviewDimension;
  confidence: 'suggestion' | 'uncertain';
  quote: string;
  start: number;
  end: number;
  paragraph: number;
  reason: string;
  suggestion: string;
  /** 6-gram evidence verification against the chapter prose. */
  evidenceSupported: boolean;
  evidenceSupportRatio: number;
  /** Extracted quoted snippets checked by 6-gram verification (if any). */
  evidenceClaims: string[];
}

export interface QualityReviewArtifact {
  version: 1;
  type: 'whole-chapter-quality-review';
  mode: QualityReviewMode;
  targetTextHash: string;
  coverage: {
    kind: 'whole-input';
    start: 0;
    end: number;
    utf16Length: number;
    paragraphs: number;
    requestHash: string;
  };
  reviewer: {
    provider: string;
    model: string;
    promptVersion: typeof QUALITY_REVIEW_PROMPT_VERSION;
    /** True when reviewer identity matches generator identity (or generator unknown). */
    correlatedJudge: boolean;
    generatorIdentity: ModelIdentity | null;
  };
  issues: QualityReviewIssue[];
  /** Number of issues dropped because fabricated evidence failed 6-gram verification. */
  filteredUnsupportedCount: number;
  summary: string;
  strengths: string[];
  createdAt: number;
  artifactHash: string;
}

export interface QualityReviewMessage {
  role: 'system' | 'user';
  content: string;
}

const MODE_LABELS: Record<QualityReviewMode, string> = {
  quality: '章节阅读质量',
  style: '表达与重复',
  readability: '继续阅读的动力',
};

const HASH_RE = /^[a-f0-9]{64}$/;
const MAX_ANCHOR_SPAN_CHARS = 160;

export function sha256Canonical(value: unknown): string {
  const payload = typeof value === 'string' ? value : JSON.stringify(value);
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * Resolve bounded request options for structured whole-chapter quality review.
 * Disables verbose reasoning tokens for bounded JSON review models when requested.
 */
export function resolveQualityReviewRequestOptions(options: { disableThinking?: boolean }): {
  responseFormat: 'json_object';
  thinking?: ThinkingControl;
} {
  return {
    responseFormat: 'json_object',
    ...(options.disableThinking ? { thinking: { level: 'off' } } : {}),
  };
}

/**
 * Slice chapter prose into exact, bounded UTF-16 spans with deterministic Anchor-IDs
 * (`p1` for paragraphs <=160 chars, `p1-1`/`p1-2` for longer paragraphs).
 * The model only selects an `anchorId`; code resolves verbatim quote & UTF-16 offsets.
 */
export function qualityReviewAnchors(chapterText: string): QualityReviewAnchor[] {
  const anchors: QualityReviewAnchor[] = [];
  let paragraph = 0;
  for (const match of chapterText.matchAll(/[^\n]+/g)) {
    const lineText = match[0]!;
    if (!lineText.trim()) continue;
    paragraph += 1;
    const matchStart = match.index ?? 0;
    const limit = matchStart + lineText.length;
    const singlePart = lineText.length <= MAX_ANCHOR_SPAN_CHARS;
    let part = 0;
    for (let start = matchStart; start < limit; ) {
      let end = Math.min(start + MAX_ANCHOR_SPAN_CHARS, limit);
      const lastCode = chapterText.charCodeAt(end - 1);
      if (end < limit && lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end -= 1;
      }
      part += 1;
      anchors.push({
        anchorId: singlePart ? `p${paragraph}` : `p${paragraph}-${part}`,
        quote: chapterText.slice(start, end),
        start,
        end,
        paragraph,
      });
      start = end;
    }
  }
  return anchors;
}

export function formatQualityReviewAnchors(chapterText: string): string {
  return JSON.stringify(
    qualityReviewAnchors(chapterText).map(({ anchorId, quote }) => ({ anchorId, text: quote })),
  );
}

// ── 6-Gram `evidence_supported` Verifier ─────────────────────────────────────

function normalizeForNgram(text: string): string {
  return text
    .replace(/[\s\u3000]+/g, '')
    .replace(/[“”"'‘’「」『』《》〈〉（）()【】\[\]，。！？、；：,.!?;:…—\-]/g, '')
    .toLowerCase();
}

function buildSixGrams(normalized: string): string[] {
  if (normalized.length === 0) return [];
  if (normalized.length <= 6) return [normalized];
  const grams: string[] = [];
  for (let i = 0; i <= normalized.length - 6; i += 1) {
    grams.push(normalized.slice(i, i + 6));
  }
  return grams;
}

/** Extract quoted evidence spans cited by the reviewer inside `reason` (e.g. 「...」 or “...”). */
export function extractCitedEvidenceSnippets(reason: string): string[] {
  const snippets: string[] = [];
  // Restrict ASCII quotes to single-sentence / non-line-crossing spans so stray quotes never bridge across sentences
  const re =
    /(?:「([^」\n]{6,120})」|『([^』\n]{6,120})』|“([^”\n]{6,120})”|"(?!\s)([^"\n。！？!?]{6,120})(?<!\s)")/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(reason)) !== null) {
    const candidate = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim();
    if (candidate.length >= 6 && !snippets.includes(candidate)) {
      snippets.push(candidate);
    }
  }
  return snippets;
}

export interface SixGramEvidenceVerification {
  evidenceSupported: boolean;
  supportRatio: number;
  checkedClaims: string[];
  unsupportedClaims: string[];
}

/**
 * 6-gram `evidence_supported` verifier:
 * - Always verifies that the anchor's verbatim quote exists in `chapterText` (including punctuation-only anchors).
 * - If the reviewer's `reason` explicitly cites verbatim quotes (`「...」`/`“...”`, >=6 chars),
 *   verifies each cited claim against 6-grams of `chapterText` (threshold >= 0.50 overlap)
 *   to catch hallucinated pseudo-evidence.
 */
export function verifySixGramEvidenceSupport(
  anchorQuote: string,
  reason: string,
  chapterText: string,
  minSupportRatio = 0.5,
): SixGramEvidenceVerification {
  const normChapter = normalizeForNgram(chapterText);
  const normQuote = normalizeForNgram(anchorQuote);

  const anchorExists = normQuote
    ? normChapter.includes(normQuote)
    : anchorQuote.length > 0 && chapterText.includes(anchorQuote);

  if (!anchorExists) {
    return {
      evidenceSupported: false,
      supportRatio: 0,
      checkedClaims: [anchorQuote],
      unsupportedClaims: [anchorQuote],
    };
  }

  const cited = extractCitedEvidenceSnippets(reason);
  if (cited.length === 0) {
    return {
      evidenceSupported: true,
      supportRatio: 1,
      checkedClaims: [anchorQuote],
      unsupportedClaims: [],
    };
  }

  const chapterGrams = new Set(buildSixGrams(normChapter));
  const unsupportedClaims: string[] = [];
  let ratioSum = 0;

  for (const claim of cited) {
    const normClaim = normalizeForNgram(claim);
    if (normClaim.length < 6) {
      ratioSum += normChapter.includes(normClaim) ? 1 : 0;
      if (!normChapter.includes(normClaim)) unsupportedClaims.push(claim);
      continue;
    }
    const grams = buildSixGrams(normClaim);
    let matched = 0;
    for (const g of grams) {
      if (chapterGrams.has(g)) matched += 1;
    }
    const ratio = grams.length > 0 ? matched / grams.length : 0;
    ratioSum += ratio;
    if (ratio < minSupportRatio) {
      unsupportedClaims.push(claim);
    }
  }

  const avgRatio = Number((ratioSum / cited.length).toFixed(3));
  return {
    evidenceSupported: unsupportedClaims.length === 0,
    supportRatio: avgRatio,
    checkedClaims: cited,
    unsupportedClaims,
  };
}

// ── Request Builder & Zero-Hallucination Parser ──────────────────────────────

export function buildQualityReviewSystemGuidance(mode: QualityReviewMode): string {
  return [
    `全文评审契约：${QUALITY_REVIEW_PROMPT_VERSION}。`,
    `你提供${MODE_LABELS[mode]}的编辑建议。阅读下方完整正文，尊重作者场景任务、文风与停笔位置。`,
    `每条 issues 必须包含 dimension、confidence、anchorId、reason、suggestion 五个键。`,
    `dimension 只能取：${QUALITY_REVIEW_DIMENSIONS.join('|')}；confidence 只能取 suggestion|uncertain。`,
    `每个问题必须从下方定位目录选择确切的 anchorId（禁止编造编号，禁止另写 quote/start/end）。`,
    `引用原文证据时必须逐字取自正文，严禁编造正文未出现的句段。`,
    `缓冲、留白、角色有意隐瞒与舒缓叙述不自动构成问题；不输出 AI 概率或未校准质量分。`,
  ].join('\n');
}

export function buildWholeChapterQualityReviewRequest(input: {
  mode: QualityReviewMode;
  chapterTitle: string;
  chapterText: string;
  registeredContext?: string;
  authorRequest?: string;
}): { messages: QualityReviewMessage[]; targetTextHash: string } {
  if (!Object.prototype.hasOwnProperty.call(MODE_LABELS, input.mode)) {
    throw new Error('评审模式无效。');
  }
  if (!input.chapterText.trim()) {
    throw new Error('正文为空，不能进行全文评审。');
  }
  const targetTextHash = sha256Canonical(input.chapterText);
  const system = [
    buildQualityReviewSystemGuidance(input.mode),
    '严格只输出一个 JSON 对象，外层必须包含 summary、strengths、issues 三个键：',
    '{"summary":"阅读情况","strengths":["保留的有效写法"],"issues":[{"dimension":"causality","confidence":"suggestion","anchorId":"p1","reason":"问题及影响","suggestion":"最小可执行建议"}]}',
  ].join('\n');

  const user = [
    `【登记资料与作者意图】\n${input.registeredContext?.trim() || '（暂无）'}`,
    ...(input.authorRequest?.trim() ? [`【本次作者评审要求】\n${input.authorRequest.trim()}`] : []),
    `【章节】${input.chapterTitle}`,
    `【完整正文 · hash ${targetTextHash} · UTF16长度 ${input.chapterText.length}】\n${input.chapterText}\n【正文结束】`,
    `【当前正文定位目录 · 只从这里选择 anchorId】\n${formatQualityReviewAnchors(input.chapterText)}`,
  ].join('\n\n');

  return {
    targetTextHash,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
}

function assertNonEmptyText(value: unknown, label: string, maxLen: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLen) {
    throw new Error(`${label} 必须是有效文本。`);
  }
  return value.trim();
}

export interface ParseQualityReviewInput {
  raw: string;
  mode: QualityReviewMode;
  chapterText: string;
  targetTextHash: string;
  messages: readonly QualityReviewMessage[];
  responseCompletion: 'complete' | 'length' | 'unknown';
  reviewerIdentity: ModelIdentity;
  generatorIdentity?: ModelIdentity | null;
  /** When true (default), drop issues whose cited evidence fails 6-gram verification. */
  dropUnsupportedEvidence?: boolean;
  createdAt?: number;
}

/**
 * Parse and verify whole-chapter anchor-ID quality review output:
 * - Rejects incomplete completions or stale text hashes.
 * - Rejects unknown/fabricated `anchorId`s.
 * - Flags `correlatedJudge` when reviewer model matches generator model.
 * - Runs 6-gram `evidence_supported` verification to drop hallucinated pseudo-evidence.
 */
export function parseWholeChapterQualityReview(
  input: ParseQualityReviewInput,
): QualityReviewArtifact {
  if (!Object.prototype.hasOwnProperty.call(MODE_LABELS, input.mode)) {
    throw new Error('评审模式无效。');
  }
  if (input.responseCompletion !== 'complete') {
    throw new Error('评审响应未完成，不能形成全文审校报告。');
  }
  if (!input.messages.some((m) => m.content.includes(input.chapterText))) {
    throw new Error('实际评审请求缺少完整正文。');
  }
  if (
    !HASH_RE.test(input.targetTextHash) ||
    input.targetTextHash !== sha256Canonical(input.chapterText)
  ) {
    throw new Error('报告目标正文已变化。');
  }

  const envelope = normalizeCreativeJsonEnvelope<Record<string, unknown>>(input.raw, {
    root: 'object',
    maxChars: 240_000,
    allowedRootFields: ['summary', 'strengths', 'issues'],
    requiredRootFields: ['summary', 'strengths', 'issues'],
  });
  if (!envelope.ok || !envelope.value) {
    throw new Error(envelope.issues[0]?.message ?? '评审响应格式不完整或无效，不能形成报告。');
  }

  const root = envelope.value;
  const summary = assertNonEmptyText(root.summary, 'summary', 3000);
  if (
    !Array.isArray(root.strengths) ||
    root.strengths.length > 20 ||
    !Array.isArray(root.issues) ||
    root.issues.length > 40
  ) {
    throw new Error('评审列表超出范围或格式无效。');
  }
  const strengths = root.strengths.map((v, idx) =>
    assertNonEmptyText(v, `strengths[${idx}]`, 1000),
  );

  const anchorMap = new Map(
    qualityReviewAnchors(input.chapterText).map((anchor) => [anchor.anchorId, anchor]),
  );

  const dropUnsupported = input.dropUnsupportedEvidence ?? true;
  const issues: QualityReviewIssue[] = [];
  let filteredUnsupportedCount = 0;

  for (let index = 0; index < root.issues.length; index += 1) {
    const rawItem = root.issues[index];
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new Error(`issues[${index}] 必须是对象。`);
    }
    const row = rawItem as Record<string, unknown>;
    const dimension = row.dimension as QualityReviewDimension;
    const confidence = row.confidence;
    if (
      !QUALITY_REVIEW_DIMENSIONS.includes(dimension) ||
      (confidence !== 'suggestion' && confidence !== 'uncertain')
    ) {
      throw new Error(`issues[${index}] 维度或置信度无效。`);
    }
    const anchorId = typeof row.anchorId === 'string' ? row.anchorId.trim() : '';
    const anchor = anchorMap.get(anchorId);
    if (!anchor) {
      throw new Error(`issues[${index}] 定位编号 "${anchorId}" 不属于当前正文，拒绝猜测引文。`);
    }
    const reason = assertNonEmptyText(row.reason, `issues[${index}].reason`, 2000);
    const suggestion = assertNonEmptyText(row.suggestion, `issues[${index}].suggestion`, 2000);

    const verification = verifySixGramEvidenceSupport(anchor.quote, reason, input.chapterText);
    if (dropUnsupported && !verification.evidenceSupported) {
      filteredUnsupportedCount += 1;
      continue;
    }

    issues.push({
      id: `${input.targetTextHash.slice(0, 12)}:${index + 1}`,
      anchorId: anchor.anchorId,
      dimension,
      confidence,
      quote: anchor.quote,
      start: anchor.start,
      end: anchor.end,
      paragraph: anchor.paragraph,
      reason,
      suggestion,
      evidenceSupported: verification.evidenceSupported,
      evidenceSupportRatio: verification.supportRatio,
      evidenceClaims: verification.checkedClaims,
    });
  }

  const generatorIdentity = input.generatorIdentity
    ? {
        provider: input.generatorIdentity.provider.trim(),
        model: input.generatorIdentity.model.trim(),
      }
    : null;
  const correlatedJudge =
    !generatorIdentity ||
    (generatorIdentity.provider === input.reviewerIdentity.provider.trim() &&
      generatorIdentity.model === input.reviewerIdentity.model.trim());

  const createdAt = input.createdAt ?? Date.now();
  const paragraphs = input.chapterText.split(/\n+/).filter((line) => line.trim()).length;

  const body: Omit<QualityReviewArtifact, 'artifactHash'> = {
    version: 1,
    type: 'whole-chapter-quality-review',
    mode: input.mode,
    targetTextHash: input.targetTextHash,
    coverage: {
      kind: 'whole-input',
      start: 0,
      end: input.chapterText.length,
      utf16Length: input.chapterText.length,
      paragraphs,
      requestHash: sha256Canonical(input.messages),
    },
    reviewer: {
      provider: input.reviewerIdentity.provider.trim(),
      model: input.reviewerIdentity.model.trim(),
      promptVersion: QUALITY_REVIEW_PROMPT_VERSION,
      correlatedJudge,
      generatorIdentity,
    },
    issues,
    filteredUnsupportedCount,
    summary,
    strengths,
    createdAt,
  };

  return {
    ...body,
    artifactHash: sha256Canonical(body),
  };
}

export function verifyWholeChapterQualityReview(
  artifact: QualityReviewArtifact,
  chapterText: string,
): boolean {
  if (!artifact || artifact.version !== 1 || artifact.type !== 'whole-chapter-quality-review') {
    return false;
  }
  const { artifactHash, ...body } = artifact;
  if (artifactHash !== sha256Canonical(body)) return false;
  if (artifact.targetTextHash !== sha256Canonical(chapterText)) return false;
  if (artifact.coverage.start !== 0 || artifact.coverage.end !== chapterText.length) return false;
  for (const issue of artifact.issues) {
    if (chapterText.slice(issue.start, issue.end) !== issue.quote) return false;
  }
  return true;
}
