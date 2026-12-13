/**
 * MIT License — Copyright (c) 2026 yuanbw2025 (storyforge)
 * Adapted & extended from StoryForge v4.0.9 MIT:
 * - `src/lib/reference-analysis/adaptive-requests.ts`
 *
 * Adaptive Sentence-Boundary Bisection, Rule-Based De-Naming Placeholders,
 * Verbatim Example-Sentence Verification, and Static Sub-Role Prefix Cache
 * Layout for Closure Decon (`adaptiveDeconSplit.ts`).
 */

import { utf8ByteLength } from '@closure/shared-contracts';
import { DECON_CHARS_PER_TOKEN } from './deconBudget';
import { parseJsonObjectSlice } from './deconLlmCore';

// ── 1. Static Sub-Role Prefix Cache Layout ───────────────────────────────────

export type DeconSubRoleId =
  | 'fact-extractor'
  | 'craft-analyst'
  | 'style-profiler'
  | 'structure-mapper';

export interface DeconPrefixCachePrompt {
  subRole: DeconSubRoleId;
  /** Immutable static prefix placed FIRST for maximum KV/Prefix Cache hit rate. */
  staticPrefix: string;
  /** Dynamic per-chunk payload placed LAST after the stable prefix. */
  dynamicPayload: string;
  /** Combined messages array preserving strict [static system -> dynamic user] ordering. */
  messages: Array<{ role: 'system' | 'user'; content: string }>;
}

/**
 * Frozen static prefixes per decon sub-role. Never interpolate chapter numbers,
 * timestamps, or book-specific text into these blocks so providers can cache
 * the entire prefix across every adaptive split and chapter pass.
 */
export const DECON_SUBROLE_STATIC_PREFIXES: Readonly<Record<DeconSubRoleId, string>> = {
  'fact-extractor': [
    '[DECON-ROLE:FACT-EXTRACTOR:V1]',
    '你是只读拆书事实提取子角色。只提取当前选读片段内明示发生的人物、事件、伏笔埋点与信息差。',
    '所有例句 quote 必须逐字复制自当前选读片段，严禁改写、拼凑或跨片段推测。',
    '严格输出单个 JSON 对象，不含 Markdown 围栏或多余说明。',
  ].join('\n'),
  'craft-analyst': [
    '[DECON-ROLE:CRAFT-ANALYST:V1]',
    '你是只读拆书技法分析子角色。提炼可复用的叙事手法、节奏控制与冲突结构，不复述剧情大纲。',
    '提炼技法结论时必须使用去名占位符（如 [角色A]、[地点1]），严禁把原书专名带入通用技法表述。',
    '每条技法必须附带逐字取自当前片段的例句 quote 供代码核验。严格输出单个 JSON 对象。',
  ].join('\n'),
  'style-profiler': [
    '[DECON-ROLE:STYLE-PROFILER:V1]',
    '你是只读拆书文风剖析子角色。分析句群节奏、叙述距离、感官偏好与对白密度。',
    '不得套用原书专名或抄袭原书标志性意象；所有证据引文必须逐字存在于当前片段。',
    '严格输出单个 JSON 对象。',
  ].join('\n'),
  'structure-mapper': [
    '[DECON-ROLE:STRUCTURE-MAPPER:V1]',
    '你是只读拆书结构映射子角色。标注场景转换、钩子、转折与阶段节拍。',
    '跨片段无法确认的关系必须标明未确定，不得补全未读内容。严格输出单个 JSON 对象。',
  ].join('\n'),
};

export function buildDeconStaticPrefixPrompt(input: {
  subRole: DeconSubRoleId;
  selection: DeconAdaptiveSelection;
  extraRubric?: string;
  dynamicContext?: string;
}): DeconPrefixCachePrompt {
  const basePrefix = DECON_SUBROLE_STATIC_PREFIXES[input.subRole];
  const staticPrefix = input.extraRubric?.trim()
    ? `${basePrefix}\n${input.extraRubric.trim()}`
    : basePrefix;

  const rangeHeader = `【实际选读范围 ${input.selection.start}—${input.selection.end}/${input.selection.sourceLength}（字符偏移，句界切分）】`;
  const dynamicPayload = [
    ...(input.dynamicContext?.trim() ? [input.dynamicContext.trim()] : []),
    rangeHeader,
    input.selection.part,
    '【边界声明】仅依据上述选读片段作答，跨范围无法确认的关系标明未确定。',
  ].join('\n\n');

  return {
    subRole: input.subRole,
    staticPrefix,
    dynamicPayload,
    messages: [
      { role: 'system', content: staticPrefix },
      { role: 'user', content: dynamicPayload },
    ],
  };
}

// ── 2. Adaptive Sentence-Boundary Bisection (StoryForge MIT) ─────────────────

export interface DeconAdaptiveSelection {
  start: number;
  end: number;
  sourceLength: number;
  part: string;
  depth: number;
}

export interface DeconAdaptiveObservedAnswer {
  raw: string;
  finishReason?: string;
}

export type DeconAdaptiveCompletedAnswer = DeconAdaptiveObservedAnswer & {
  selection: DeconAdaptiveSelection;
  requestTokens: number;
};

export interface DeconAdaptiveRequestInput {
  source: string;
  completed?: readonly DeconAdaptiveCompletedAnswer[];
  /** Approximate token limit for request messages; triggers pre-split when exceeded. */
  inputLimit: number | null;
  /** Optional UTF-8 byte ceiling for request messages; triggers pre-split when exceeded. */
  maxRequestUtf8Bytes?: number | null;
  /** Anti-runaway guard (security spec §4.5): max recursion depth (default 10). */
  maxSplitDepth?: number;
  /** Anti-runaway guard (security spec §4.5): max total invocations (default 64). */
  maxTotalCalls?: number;
  buildMessages: (
    selection: DeconAdaptiveSelection,
  ) => Array<{ role: 'system' | 'user'; content: string }>;
  invoke: (
    messages: Array<{ role: 'system' | 'user'; content: string }>,
    selection: DeconAdaptiveSelection,
  ) => Promise<DeconAdaptiveObservedAnswer>;
  validateAnswer?: (answer: DeconAdaptiveObservedAnswer, selection: DeconAdaptiveSelection) => void;
  onCheckpoint?: (completed: DeconAdaptiveCompletedAnswer[]) => Promise<void> | void;
}

export function estimateDeconMessagesTokens(messages: ReadonlyArray<{ content: string }>): number {
  const totalChars = messages.reduce((sum, m) => sum + m.content.length, 0);
  return Math.ceil(totalChars / DECON_CHARS_PER_TOKEN) + messages.length * 8;
}

export function estimateDeconMessagesUtf8Bytes(
  messages: ReadonlyArray<{ content: string }>,
): number {
  return messages.reduce((sum, m) => sum + utf8ByteLength(m.content), 0);
}

/** Detect ONLY genuine provider context-window or ACP input-transfer rejections (never auth 400s). */
export function isDeconContextRejection(error: unknown): boolean {
  const row = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: string;
    deconConfirmedContextRejection?: boolean;
  };
  if (row?.deconConfirmedContextRejection === true) return true;
  if (row?.status === 413 || row?.statusCode === 413 || row?.code === 413 || row?.code === '413') {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(row?.message ?? '');
  if (
    /invalid[_ -]?(?:api[_ -]?)?token|\b(?:auth|authentication|unauthorized|forbidden)\b|expired[_ -]?token|\bbearer\b/i.test(
      msg,
    )
  ) {
    return false;
  }
  return /cli-acp-input-transfer-unqualified|request[_ -]?too[_ -]?large|payload[_ -]?too[_ -]?large|input exceeds|context_length_exceeded|maximum context length|exceeds.*context|context window.*exceed|too many tokens|prompt is too long|input length.*exceed/i.test(
    msg,
  );
}

/**
 * Find the balanced midpoint nearest to a complete sentence or paragraph boundary
 * (`。`, `！`, `？`, `!`, `?`, `.`, `\n`), respecting UTF-16 surrogate pairs.
 * Never drops characters and never produces an empty half.
 */
export function findSentenceBoundaryMidpoint(source: string, start: number, end: number): number {
  let middle = start + Math.floor((end - start) / 2);
  const sentenceEndRe = /[。！？!?.\n]/;

  for (let distance = 0; distance < end - start; distance += 1) {
    const before = middle - distance;
    const after = middle + distance;
    if (before > start && before < end && sentenceEndRe.test(source[before - 1]!)) {
      middle = before;
      break;
    }
    if (after > start && after < end && sentenceEndRe.test(source[after - 1]!)) {
      middle = after;
      break;
    }
  }

  // Respect UTF-16 surrogate boundary without collapsing back onto `start` (e.g. 3-unit high+low+char span)
  if (middle > start && middle < end && /[\uDC00-\uDFFF]/.test(source[middle]!)) {
    if (middle - 1 > start) {
      middle -= 1;
    } else if (middle + 1 < end) {
      middle += 1;
    }
  }

  return middle;
}

/**
 * Lossless adaptive sentence-boundary bisection runner:
 * - Pre-splits when request tokens >= `inputLimit`
 * - Splits reactively on `finishReason: 'length' | 'max_tokens' | 'MAX_TOKENS'`
 *   or provider context-length rejection
 * - Enforces hard `maxSplitDepth` & `maxTotalCalls` anti-runaway ceilings
 * - Supports checkpoint resumption with strict contiguous prefix validation
 */
export async function runAdaptiveDeconRequests(
  input: DeconAdaptiveRequestInput,
): Promise<DeconAdaptiveCompletedAnswer[]> {
  const maxSplitDepth = input.maxSplitDepth ?? 10;
  const maxTotalCalls = input.maxTotalCalls ?? 64;
  const completed: DeconAdaptiveCompletedAnswer[] = [...(input.completed ?? [])];

  let offset = 0;
  for (const answer of completed) {
    const range = answer.selection;
    if (
      range.start !== offset ||
      range.end <= offset ||
      range.end > input.source.length ||
      range.sourceLength !== input.source.length ||
      range.part !== input.source.slice(range.start, range.end)
    ) {
      throw new Error('拆书恢复范围或原始资料不匹配。');
    }
    offset = range.end;
  }

  const queue: Array<{ start: number; end: number; depth: number }> =
    offset < input.source.length ? [{ start: offset, end: input.source.length, depth: 0 }] : [];

  let totalCalls = 0;

  while (queue.length > 0) {
    const range = queue.shift()!;
    const selection: DeconAdaptiveSelection = {
      start: range.start,
      end: range.end,
      sourceLength: input.source.length,
      part: input.source.slice(range.start, range.end),
      depth: range.depth,
    };
    const messages = input.buildMessages(selection);
    const reqTokens = estimateDeconMessagesTokens(messages);
    const reqBytes =
      input.maxRequestUtf8Bytes != null ? estimateDeconMessagesUtf8Bytes(messages) : 0;

    let shouldSplit =
      (input.inputLimit !== null && reqTokens >= input.inputLimit) ||
      (input.maxRequestUtf8Bytes != null && reqBytes > input.maxRequestUtf8Bytes);

    if (!shouldSplit) {
      if (totalCalls >= maxTotalCalls) {
        throw new Error(`拆书自适应调用次数达到上限（${maxTotalCalls}），已停止防止成本失控。`);
      }
      totalCalls += 1;
      try {
        const answer = await input.invoke(messages, selection);
        if (answer.finishReason === 'content_filter') {
          throw new Error('服务过滤导致拆书回答未完成；原资料已保留，未自动重发。');
        }
        if (!['length', 'max_tokens', 'MAX_TOKENS'].includes(answer.finishReason ?? '')) {
          const parsed = parseJsonObjectSlice(answer.raw);
          if (!parsed) {
            throw new Error('拆书结果必须为合法 JSON 对象。');
          }
          input.validateAnswer?.(answer, selection);
          completed.push({ ...answer, selection, requestTokens: reqTokens });
          await input.onCheckpoint?.([...completed]);
          continue;
        }
        shouldSplit = true;
      } catch (err) {
        if (!isDeconContextRejection(err)) throw err;
        shouldSplit = true;
      }
    }

    if (shouldSplit) {
      if (range.depth >= maxSplitDepth) {
        throw new Error(`拆书句界二分超过最大深度（${maxSplitDepth}），已中止防止无限细分。`);
      }
      const middle = findSentenceBoundaryMidpoint(input.source, range.start, range.end);
      if (middle <= range.start || middle >= range.end) {
        throw new Error('服务窗口无法容纳最低拆书协议与单个完整字符，任务未完成。');
      }
      queue.unshift(
        { start: range.start, end: middle, depth: range.depth + 1 },
        { start: middle, end: range.end, depth: range.depth + 1 },
      );
    }
  }

  return completed;
}

// ── 3. Rule-Based De-Naming Placeholders (Anti-Plagiarism Scrubbing) ─────────

export type DeconNamedEntityKind = 'character' | 'location' | 'faction' | 'item';

export interface DeconNamedEntityRef {
  name: string;
  kind: DeconNamedEntityKind;
  aliases?: readonly string[];
}

export interface DeconAnonymizeResult {
  anonymizedText: string;
  /** Mapping from original proper noun -> deterministic placeholder token. */
  replacements: Record<string, string>;
  replacedCount: number;
}

const ALPHA_LABELS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function makePlaceholder(kind: DeconNamedEntityKind, ordinal: number): string {
  if (kind === 'character') {
    const letter = ordinal < ALPHA_LABELS.length ? ALPHA_LABELS[ordinal]! : `C${ordinal + 1}`;
    return `[角色${letter}]`;
  }
  if (kind === 'location') return `[地点${ordinal + 1}]`;
  if (kind === 'faction') return `[势力${ordinal + 1}]`;
  return `[器物${ordinal + 1}]`;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Deterministically scrub concrete character/location/faction/item names from
 * extracted craft prose into neutral placeholders (`[角色A]`, `[地点1]`, etc.).
 * Longer terms are substituted first so multi-character names never suffer
 * partial-substring corruption (e.g. "林青衣" before "林青").
 */
export function anonymizeDeconCraftText(
  text: string,
  entities: readonly DeconNamedEntityRef[],
): DeconAnonymizeResult {
  if (!text || entities.length === 0) {
    return { anonymizedText: text, replacements: {}, replacedCount: 0 };
  }

  const counters: Record<DeconNamedEntityKind, number> = {
    character: 0,
    location: 0,
    faction: 0,
    item: 0,
  };

  const termToPlaceholder = new Map<string, string>();
  for (const entity of entities) {
    const primary = entity.name.trim();
    if (primary.length < 2) continue;
    let placeholder = termToPlaceholder.get(primary);
    if (!placeholder) {
      placeholder = makePlaceholder(entity.kind, counters[entity.kind]);
      counters[entity.kind] += 1;
      termToPlaceholder.set(primary, placeholder);
    }
    for (const alias of entity.aliases ?? []) {
      const cleanAlias = alias.trim();
      if (cleanAlias.length >= 2 && !termToPlaceholder.has(cleanAlias)) {
        termToPlaceholder.set(cleanAlias, placeholder);
      }
    }
  }

  const sortedTerms = [...termToPlaceholder.keys()].sort((a, b) => b.length - a.length);
  if (sortedTerms.length === 0) {
    return { anonymizedText: text, replacements: {}, replacedCount: 0 };
  }

  // Single-pass union regex replacement prevents any secondary placeholder pollution
  const unionPattern = new RegExp(sortedTerms.map((term) => escapeRegExp(term)).join('|'), 'g');
  const usedReplacements: Record<string, string> = {};
  let replacedCount = 0;

  const output = text.replace(unionPattern, (matched) => {
    const placeholder = termToPlaceholder.get(matched);
    if (!placeholder) return matched;
    usedReplacements[matched] = placeholder;
    replacedCount += 1;
    return placeholder;
  });

  return {
    anonymizedText: output,
    replacements: usedReplacements,
    replacedCount,
  };
}

// ── 4. Verbatim Example-Sentence Verification ────────────────────────────────

export interface VerifiedDeconQuote {
  quote: string;
  verified: boolean;
  start: number;
  end: number;
}

export interface VerifyDeconQuotesResult {
  verifiedQuotes: VerifiedDeconQuote[];
  droppedQuotes: string[];
  verificationRate: number;
}

function collapseWhitespaceWithMap(text: string): { compact: string; indexMap: number[] } {
  let compact = '';
  const indexMap: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (/\s/.test(ch)) continue;
    compact += ch;
    indexMap.push(i);
  }
  return { compact, indexMap };
}

/**
 * Strictly verify that every extracted example quote exists verbatim in `source`
 * (allowing only whitespace/newline normalization). Rejects paraphrased or
 * hallucinated pseudo-examples so craft cards carry 100% grounded citations.
 */
export function verifyDeconExampleQuotes(
  quotes: readonly string[],
  source: string,
  minQuoteChars = 4,
): VerifyDeconQuotesResult {
  if (quotes.length === 0) {
    return { verifiedQuotes: [], droppedQuotes: [], verificationRate: 1 };
  }

  const { compact: compactSource, indexMap } = collapseWhitespaceWithMap(source);
  const verifiedQuotes: VerifiedDeconQuote[] = [];
  const droppedQuotes: string[] = [];

  for (const rawQuote of quotes) {
    const trimmed = rawQuote.trim();
    const compactQuote = trimmed.replace(/\s+/g, '');
    if (compactQuote.length < minQuoteChars) {
      droppedQuotes.push(rawQuote);
      continue;
    }

    const exactIdx = source.indexOf(trimmed);
    if (exactIdx >= 0) {
      verifiedQuotes.push({
        quote: trimmed,
        verified: true,
        start: exactIdx,
        end: exactIdx + trimmed.length,
      });
      continue;
    }

    const compactIdx = compactSource.indexOf(compactQuote);
    if (compactIdx >= 0) {
      const start = indexMap[compactIdx]!;
      const end = indexMap[compactIdx + compactQuote.length - 1]! + 1;
      verifiedQuotes.push({
        quote: source.slice(start, end),
        verified: true,
        start,
        end,
      });
      continue;
    }

    droppedQuotes.push(rawQuote);
  }

  return {
    verifiedQuotes,
    droppedQuotes,
    verificationRate: Number((verifiedQuotes.length / quotes.length).toFixed(3)),
  };
}
