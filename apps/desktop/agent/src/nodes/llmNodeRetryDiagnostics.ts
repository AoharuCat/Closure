import { maskReasoningBlocks } from '@closure/shared-contracts';
import { detectTruncatedJsonEnvelope } from './safeJsonRepair';

export type LlmNodeFailureCategory =
  | 'empty_response'
  | 'thinking_budget_exhausted'
  | 'output_truncated'
  | 'schema_or_json_violation';

export interface LlmNodeFailureEvidence {
  readonly category: LlmNodeFailureCategory;
  readonly finishReason?: string;
  readonly hadReasoning: boolean;
  readonly thinkingTokens?: number;
  readonly truncatedDelimiters?: readonly string[];
  readonly fieldHints: readonly string[];
  readonly summary: string;
}
export interface SmartRetryDirective {
  readonly mode: 'resend_inplace' | 'append_targeted_repair';
  readonly retryUserMessage?: string;
  readonly degradeThinkingTo?: 'off' | 'low';
}
const DEFAULT_MAX_EXCERPT_CHARS = 2_400;
const HARD_MAX_RETRY_MESSAGE_CHARS = 3_600;
const SHORT_THINKING_EXHAUSTION_CHARS = 24;
const LENGTH_FINISH_REASON_RE = /^(?:length|max_tokens|max_output_tokens)$/i;
const TRUNCATION_MARKER = '\n...[已截断中间输出]...\n';
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isLengthFinishReason = (r?: string): boolean =>
  typeof r === 'string' && LENGTH_FINISH_REASON_RE.test(r.trim());

function stripOuterJsonFenceForScan(text: string): string {
  const trimmed = text.trim();
  const closed = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i.exec(trimmed);
  if (closed?.[1] !== undefined) return closed[1].trim();
  const unclosed = /^```(?:json)?[ \t]*\r?\n([\s\S]*)$/i.exec(trimmed);
  if (unclosed?.[1] !== undefined) return unclosed[1].trim();
  return trimmed;
}

function truncateCharsHeadTail(text: string, maxChars: number, marker: string): string {
  const safeMax = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  if (text.length <= safeMax) return text;
  if (safeMax === 0) return '';
  if (safeMax <= marker.length) return text.slice(0, safeMax);
  const available = safeMax - marker.length;
  const headLen = Math.floor(available * 0.7);
  const tailLen = available - headLen;
  return `${text.slice(0, headLen)}${marker}${tailLen > 0 ? text.slice(-tailLen) : ''}`;
}

function formatIssuePath(rawPath: unknown): string {
  if (typeof rawPath === 'string' && rawPath.trim().length > 0) {
    const trimmed = rawPath.trim();
    return trimmed.startsWith('$') ? trimmed : `$.${trimmed}`;
  }
  if (Array.isArray(rawPath) && rawPath.length > 0) {
    let out = '$';
    for (const seg of rawPath) {
      if (typeof seg === 'number' && Number.isFinite(seg)) out += `[${seg}]`;
      else if (typeof seg === 'string' && seg.length > 0) out += `.${seg}`;
    }
    return out;
  }
  return '$';
}

function formatSingleIssueHint(item: unknown): string | null {
  if (!isRecord(item)) return null;
  const path = formatIssuePath(item.path);
  const code = typeof item.code === 'string' && item.code.trim() ? item.code.trim() : '';
  const msg = typeof item.message === 'string' && item.message.trim() ? item.message.trim() : '';
  if (!msg && !code) return null;
  const detail = [code, msg].filter(Boolean).join(': ');
  return `${path} (${truncateCharsHeadTail(detail, 180, '...')})`;
}

/** Extract bounded field path hints from Zod errors, SafeJsonIssue, or plain Error messages. */
export function extractSchemaViolationFieldHints(error: unknown, maxHints = 6): string[] {
  const cap = Number.isFinite(maxHints) && maxHints > 0 ? Math.floor(maxHints) : 6;
  const hints: string[] = [];
  const push = (hint: string | null) => {
    if (!hint || hints.length >= cap || hints.includes(hint)) return;
    hints.push(hint);
  };

  if (isRecord(error)) {
    const issueLists = [error.issues, isRecord(error.cause) ? error.cause.issues : undefined];
    for (const list of issueLists) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        push(formatSingleIssueHint(item));
        if (hints.length >= cap) return hints;
      }
    }
    if (!(error instanceof Error) || error.path !== undefined || typeof error.code === 'string') {
      push(formatSingleIssueHint(error));
    }
    if (hints.length > 0) return hints;
  }

  const rawMsg =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String(error ?? '');
  const trimmedMsg = rawMsg.trim();
  if (trimmedMsg) {
    const pathMatches = trimmedMsg.match(/\$\.[A-Za-z0-9_.\[\]]+/g) ?? [];
    for (const match of pathMatches) {
      push(match);
      if (hints.length >= cap) return hints;
    }
    if (hints.length === 0) {
      push(truncateCharsHeadTail(trimmedMsg, 240, '...'));
    }
  }
  return hints;
}

/** Classify a parseOutput failure into one of four evidence-backed retry categories. */
export function classifyLlmNodeParseFailure(input: {
  content: string;
  finishReason?: string;
  reasoning?: string;
  thinkingTokens?: number;
  error: unknown;
}): LlmNodeFailureEvidence {
  const rawContent = typeof input.content === 'string' ? input.content : '';
  const masked = maskReasoningBlocks(rawContent);
  const visibleContent = masked.strippedText.trim();
  const hasExplicitReasoning = typeof input.reasoning === 'string' && input.reasoning.trim() !== '';
  const thinkingTokens =
    typeof input.thinkingTokens === 'number' && Number.isFinite(input.thinkingTokens)
      ? input.thinkingTokens
      : undefined;
  const hadReasoning =
    hasExplicitReasoning ||
    masked.hadReasoning ||
    (thinkingTokens !== undefined && thinkingTokens > 0);
  const finishReason =
    typeof input.finishReason === 'string' && input.finishReason.trim()
      ? input.finishReason.trim()
      : undefined;
  const lengthTruncated = isLengthFinishReason(finishReason);
  const fieldHints = extractSchemaViolationFieldHints(input.error);

  if (
    hadReasoning &&
    (visibleContent.length === 0 ||
      (visibleContent.length <= SHORT_THINKING_EXHAUSTION_CHARS && lengthTruncated))
  ) {
    return {
      category: 'thinking_budget_exhausted',
      ...(finishReason ? { finishReason } : {}),
      hadReasoning: true,
      ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
      fieldHints,
      summary: '模型耗尽思考预算后未产出有效 JSON 正文',
    };
  }

  if (visibleContent.length === 0) {
    return {
      category: 'empty_response',
      ...(finishReason ? { finishReason } : {}),
      hadReasoning,
      ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
      fieldHints,
      summary: '模型返回为空内容',
    };
  }

  const envelopeCheck = detectTruncatedJsonEnvelope(stripOuterJsonFenceForScan(visibleContent));
  if (lengthTruncated || envelopeCheck.truncated) {
    const delimiters = [...envelopeCheck.unclosedDelimiters];
    if (envelopeCheck.inUnclosedString) delimiters.push('"');
    return {
      category: 'output_truncated',
      ...(finishReason ? { finishReason } : {}),
      hadReasoning,
      ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
      truncatedDelimiters: delimiters,
      fieldHints,
      summary: lengthTruncated
        ? `模型输出因长度上限截断（finishReason=${finishReason}）`
        : `模型输出 JSON 存在未闭合符号（${delimiters.join(' ') || 'unknown'}）`,
    };
  }

  return {
    category: 'schema_or_json_violation',
    ...(finishReason ? { finishReason } : {}),
    hadReasoning,
    ...(thinkingTokens !== undefined ? { thinkingTokens } : {}),
    fieldHints,
    summary: fieldHints[0]
      ? `结构化 JSON 或契约校验失败：${fieldHints[0]}`
      : '模型输出不符合有效 JSON 或目标契约',
  };
}

/** Build a bounded retry directive; never appends repair messages on `empty_response`. */
export function buildSmartRetryDirective(input: {
  evidence: LlmNodeFailureEvidence;
  rawContent: string;
  maxExcerptChars?: number;
}): SmartRetryDirective {
  const { evidence } = input;
  if (evidence.category === 'empty_response') {
    return { mode: 'resend_inplace', degradeThinkingTo: 'low' };
  }

  if (evidence.category === 'thinking_budget_exhausted') {
    return {
      mode: 'append_targeted_repair',
      degradeThinkingTo: 'off',
      retryUserMessage:
        '你上次耗尽了思考预算，未能输出完整 JSON。请大幅缩短或关闭思考过程，直接输出符合契约的紧凑纯 JSON，不要附带任何解释或 markdown 代码围栏。',
    };
  }

  const maxExcerpt = Math.min(
    DEFAULT_MAX_EXCERPT_CHARS,
    Math.max(200, Math.floor(input.maxExcerptChars ?? DEFAULT_MAX_EXCERPT_CHARS)),
  );
  const maskedOutput = maskReasoningBlocks(input.rawContent ?? '').strippedText.trim();
  const excerpt = maskedOutput
    ? truncateCharsHeadTail(maskedOutput, maxExcerpt, TRUNCATION_MARKER)
    : '（无可用可见文本）';
  const hintsLine =
    evidence.fieldHints.length > 0 ? `\n校验问题：${evidence.fieldHints.join('；')}` : '';

  const isTrunc = evidence.category === 'output_truncated';
  const unclosed = evidence.truncatedDelimiters?.length
    ? evidence.truncatedDelimiters.join(' ')
    : '无';
  const rawMsg = isTrunc
    ? `你上次的输出被截断，未完成完整 JSON（原因：${evidence.summary}；未闭合符号：${unclosed}）。请精简冗余描述并一次性输出完整、闭合、符合契约的纯 JSON，不要附带解释或 markdown 代码围栏。${hintsLine}\n上次输出头尾片段：\n${excerpt}`
    : `你上次的输出未通过 JSON 或契约校验。${hintsLine}\n请修正上述字段或语法问题，仅输出符合契约的纯 JSON，不要附带解释或 markdown 代码围栏。\n上次输出头尾片段：\n${excerpt}`;
  return {
    mode: 'append_targeted_repair',
    retryUserMessage: truncateCharsHeadTail(
      rawMsg,
      HARD_MAX_RETRY_MESSAGE_CHARS,
      TRUNCATION_MARKER,
    ),
  };
}
