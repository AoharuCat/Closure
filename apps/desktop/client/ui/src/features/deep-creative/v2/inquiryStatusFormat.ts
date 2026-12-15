import type {
  DeepInquiryDetailResult,
  DeepInquiryRunSummary,
  DeepInquiryStreamEvent,
  InquiryNodeView,
  InquirySisterCardView,
  ModelRetryStatusEvent,
} from '@closure/shared-contracts';
import {
  formatModelErrorShortReason,
  formatModelRetryCompactLabel,
  formatModelTerminalError,
  type RetryTranslator,
} from '../../../shared/utils/modelRetryDisplay';

const UNHEALTHY_LEASE_STATES = new Set(['stale', 'expired', 'orphaned']);

export function isLeaseHealthUnhealthy(leaseHealth: string | undefined | null): boolean {
  return typeof leaseHealth === 'string' && UNHEALTHY_LEASE_STATES.has(leaseHealth);
}

const TERMINAL_CARD_STATUSES = new Set(['error', 'completed', 'stopped', 'interrupted']);
export const isTerminalCardStatus = (status: string): boolean => TERMINAL_CARD_STATUSES.has(status);
export const isCardStoppedOrFailed = (status: string): boolean =>
  status === 'error' || status === 'stopped' || status === 'interrupted';

export interface InquiryRunHealthSummary {
  totalCards: number;
  errorCards: number;
  retryingCards: number;
  activeRetryState: ModelRetryStatusEvent | null;
  firstErrorCard: InquirySisterCardView | null;
  firstErrorReason: string | null;
  isLeaseUnhealthy: boolean;
}

export function summarizeInquiryRunHealth(
  run: DeepInquiryRunSummary,
  cards?: readonly InquirySisterCardView[],
  nodes?: readonly InquiryNodeView[],
): InquiryRunHealthSummary {
  const hasCards = Array.isArray(cards) && cards.length > 0;
  const errorCardList = hasCards ? cards.filter((c) => c.status === 'error') : [];
  const retryingCardList = hasCards ? cards.filter((c) => c.status === 'retrying') : [];
  const retryingNodeList = Array.isArray(nodes) ? nodes.filter((n) => n.status === 'retrying') : [];
  const errorNode = Array.isArray(nodes) ? nodes.find((n) => n.status === 'error') : undefined;

  const errorCards = hasCards
    ? Math.max(errorCardList.length, run.failedCardsCount ?? 0)
    : (run.failedCardsCount ?? 0);
  const retryingCards = hasCards
    ? Math.max(retryingCardList.length, run.retryingCardsCount ?? 0)
    : Math.max(run.retryingCardsCount ?? 0, retryingNodeList.length);
  const totalCards = hasCards
    ? cards.length
    : Math.max(run.activeSistersCount + errorCards + retryingCards, errorCards + retryingCards);

  const retryCandidates = [
    ...retryingCardList.map((c) => c.retryState),
    ...retryingNodeList.map((n) => n.retryState),
  ].filter((r): r is ModelRetryStatusEvent => Boolean(r));
  retryCandidates.sort((a, b) => b.attempt - a.attempt || a.nextRetryAt - b.nextRetryAt);

  const firstErrorCard = errorCardList[0] ?? null;
  const firstErrorReason =
    firstErrorCard?.errorReason ?? errorNode?.errorReason ?? errorNode?.summaryExcerpt ?? null;

  const isLeaseUnhealthy = run.status === 'interrupted' || isLeaseHealthUnhealthy(run.leaseHealth);

  return {
    totalCards,
    errorCards,
    retryingCards,
    activeRetryState: retryCandidates[0] ?? null,
    firstErrorCard,
    firstErrorReason,
    isLeaseUnhealthy,
  };
}

export interface NodeCardRollup {
  effectiveStatus: InquiryNodeView['status'] | 'partial-error';
  errorCount: number;
  retryingCount: number;
  retryState: ModelRetryStatusEvent | null;
  errorReason: string | null;
}

export function deriveNodeCardRollup(
  node: InquiryNodeView,
  cards: readonly InquirySisterCardView[] | undefined,
): NodeCardRollup {
  const linked = Array.isArray(cards)
    ? cards.filter((c) => c.nodeId === node.nodeId || node.coveredByCardIds.includes(c.cardId))
    : [];
  const errored = linked.filter((c) => c.status === 'error');
  const retrying = linked.filter((c) => c.status === 'retrying');

  const retryState = node.retryState ?? retrying.find((c) => c.retryState)?.retryState ?? null;
  const errorReason =
    node.errorReason ??
    errored.find((c) => c.errorReason)?.errorReason ??
    (node.status === 'error' ? (node.summaryExcerpt ?? null) : null);

  let effectiveStatus: NodeCardRollup['effectiveStatus'] = node.status;
  if (
    node.status === 'error' ||
    (errored.length > 0 && linked.length > 0 && errored.length === linked.length)
  ) {
    effectiveStatus = 'error';
  } else if (errored.length > 0) {
    effectiveStatus = 'partial-error';
  } else if (node.status === 'retrying' || retrying.length > 0) {
    effectiveStatus = 'retrying';
  }

  return {
    effectiveStatus,
    errorCount: Math.max(errored.length, node.status === 'error' ? 1 : 0),
    retryingCount: Math.max(retrying.length, node.status === 'retrying' ? 1 : 0),
    retryState,
    errorReason,
  };
}

/**
 * Strips trailing parenthetical internal English slug/IDs such as
 * `原典考据与页码核验官 (lore-canon-verifier)` -> `原典考据与页码核验官`.
 */
export function formatCardPersonaName(persona: string): string {
  const trimmed = persona.trim();
  if (!trimmed) return trimmed;
  const stripped = trimmed.replace(/\s*[（(][a-z][a-z0-9_-]{2,}[)）]\s*$/i, '').trim();
  return stripped || trimmed;
}

const SISTER_TOOL_CALL_CLOSED_RE =
  /<sister_tool_call(?:\s[^>]*)?>[\s\S]*?<\/sister_tool_call\s*>/gi;
const SISTER_TOOL_CALL_SELF_CLOSING_RE = /<sister_tool_call(?:\s[^>]*)?\/>/gi;
const SISTER_TOOL_CALL_UNCLOSED_TAIL_RE = /<sister_tool_call(?:\s[^>]*)?(?:>[\s\S]*)?$/i;
const SISTER_TOOL_CALL_PARTIAL_OPEN_RE = /<sister_[a-z_]*$/i;
const SISTER_TOOL_CALL_ORPHAN_CLOSE_RE = /<\/sister_tool_call\s*>/gi;
const SISTER_TOOL_CALLS_JSON_LINE_RE = /^\{\s*"(?:sisterToolCalls|toolCall)"\s*:/;

function countJsonBraceDelta(line: string): number {
  let delta = 0;
  let inStr = false;
  let esc = false;
  for (const ch of line) {
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') delta += 1;
    else if (ch === '}') delta -= 1;
  }
  return delta;
}

/** Strips `<sister_tool_call>` blocks/streaming tails and standalone `{"sisterToolCalls":[...]}` protocol JSON. */
export function stripSisterToolCallTags(text: string): string {
  if (!text) return '';
  const lines = text
    .replace(SISTER_TOOL_CALL_CLOSED_RE, '')
    .replace(SISTER_TOOL_CALL_SELF_CLOSING_RE, '')
    .replace(SISTER_TOOL_CALL_UNCLOSED_TAIL_RE, '')
    .replace(SISTER_TOOL_CALL_PARTIAL_OPEN_RE, '')
    .replace(SISTER_TOOL_CALL_ORPHAN_CLOSE_RE, '')
    .split(/\r?\n/);
  const kept: string[] = [];
  let inCodeFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!inCodeFence) {
      const openFence = /^```([a-z0-9_-]*)[ \t]*$/i.exec(trimmed);
      if (openFence) {
        const lang = (openFence[1] ?? '').toLowerCase();
        if (lang === 'json' || lang === '') {
          const closeIdx = lines.findIndex((l, idx) => idx > i && /^```[ \t]*$/.test(l.trim()));
          const bodyEnd = closeIdx === -1 ? lines.length : closeIdx;
          const body = lines
            .slice(i + 1, bodyEnd)
            .join('\n')
            .trim();
          if (SISTER_TOOL_CALLS_JSON_LINE_RE.test(body)) {
            i = closeIdx === -1 ? lines.length : closeIdx;
            continue;
          }
        }
        inCodeFence = true;
      } else if (SISTER_TOOL_CALLS_JSON_LINE_RE.test(trimmed)) {
        let depth = countJsonBraceDelta(trimmed);
        while (depth > 0 && i + 1 < lines.length) depth += countJsonBraceDelta(lines[++i]!);
        continue;
      }
    } else if (/^```[ \t]*$/.test(trimmed)) {
      inCodeFence = false;
    }
    kept.push(line);
  }
  const joined = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\s*\n+/, '')
    .trimEnd();
  return /\S/.test(joined) ? joined : '';
}

const CARD_JSON_FOOTER_KEY_RE = /"(?:summary|citations)"\s*:/i;
const SINGLE_LINE_TRAILING_JSON_FENCE_RE =
  /(?:^|\r?\n)[ \t]*```(?:json)?[ \t]*(\{[^\r\n]*\})[ \t]*```[ \t]*$/i;

/**
 * Strips structured trailing JSON metadata code fences emitted at the tail of sister
 * expert cards — both closed ```` ```json ... ``` ```` blocks containing `"summary"` /
 * `"citations"` and unclosed streaming ```` ```json ```` draft tails — while preserving
 * ordinary code blocks embedded inside the body prose.
 */
export function stripInquiryCardTrailingJson(markdown: string): string {
  if (!markdown) return '';
  let text = markdown.trimEnd();
  if (!text) return '';

  // Handle single-line closed trailing JSON fence (e.g. ```json {"summary":"..."} ```).
  const singleLineMatch = SINGLE_LINE_TRAILING_JSON_FENCE_RE.exec(text);
  if (singleLineMatch && CARD_JSON_FOOTER_KEY_RE.test(singleLineMatch[1] ?? '')) {
    text = text.slice(0, singleLineMatch.index).trimEnd();
  }

  const lines = text.split(/\r?\n/);
  interface FenceBlock {
    startLine: number;
    endLine: number | null;
    lang: string;
    bodyLines: string[];
  }
  const blocks: FenceBlock[] = [];
  let active: FenceBlock | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!active) {
      const openMatch = /^```([a-z0-9_-]*)[ \t]*$/i.exec(trimmed);
      if (openMatch) {
        active = {
          startLine: i,
          endLine: null,
          lang: (openMatch[1] ?? '').toLowerCase(),
          bodyLines: [],
        };
      }
    } else if (/^```[ \t]*$/.test(trimmed)) {
      active.endLine = i;
      blocks.push(active);
      active = null;
    } else {
      active.bodyLines.push(line);
    }
  }
  if (active) {
    blocks.push(active);
  }

  const lastBlock = blocks[blocks.length - 1];
  if (!lastBlock) return text;

  const bodyTrimmed = lastBlock.bodyLines.join('\n').trim();

  if (lastBlock.endLine === null) {
    // Unclosed streaming tail: strip if it is a ```json draft fence (empty, starting with `{`, or containing summary/citations).
    if (
      lastBlock.lang === 'json' &&
      (bodyTrimmed === '' ||
        bodyTrimmed.startsWith('{') ||
        CARD_JSON_FOOTER_KEY_RE.test(bodyTrimmed))
    ) {
      return lines.slice(0, lastBlock.startLine).join('\n').trimEnd();
    }
    return text;
  }

  // Closed block: only strip if nothing except whitespace follows the closing fence.
  const hasTrailingContent = lines.slice(lastBlock.endLine + 1).some((l) => l.trim().length > 0);
  if (hasTrailingContent) return text;

  const isJsonLike = lastBlock.lang === 'json' || lastBlock.lang === '';
  if (
    isJsonLike &&
    CARD_JSON_FOOTER_KEY_RE.test(bodyTrimmed) &&
    (lastBlock.lang === 'json' || bodyTrimmed.startsWith('{'))
  ) {
    return lines.slice(0, lastBlock.startLine).join('\n').trimEnd();
  }

  return text;
}

interface ToolTracePattern {
  id: string;
  match: RegExp;
  baseKey: string;
  countKey: string;
  isWebWikiDeepResearch?: boolean;
}

const INTERNAL_TELEMETRY_TRACE_RE = /^(?:expert_soul_lazy_loaded|local_work_fast_path)\b/i;

function tracePattern(
  id: string,
  match: RegExp,
  key: string,
  isWebWikiDeepResearch?: boolean,
): ToolTracePattern {
  return {
    id,
    match,
    baseKey: `deepCreative.v2.toolTrace.${key}`,
    countKey: `deepCreative.v2.toolTrace.${key}WithCount`,
    ...(isWebWikiDeepResearch ? { isWebWikiDeepResearch: true } : {}),
  };
}

const TOOL_TRACE_PATTERNS: readonly ToolTracePattern[] = [
  tracePattern('novel_context', /^novel_context\b/i, 'novelContext'),
  tracePattern('search_craft', /^search_craft\b|^craft_(?:catalog|doc)_read\b/i, 'searchCraft'),
  tracePattern('web_wiki_deep_research', /^web_wiki_deep_research\b/i, 'webWikiDeepResearch', true),
  tracePattern('web_search', /^web_search\b|^web_fetch\b/i, 'webSearch'),
  tracePattern('wiki_search', /^wiki_(?:search|read)\b/i, 'wikiSearch'),
  tracePattern('world_tables', /^query_world_tables\b/i, 'worldTables'),
  tracePattern(
    'world_state',
    /^query_world_state\b|^inspect_world\b|^build_world_snapshot\b/i,
    'worldState',
  ),
  tracePattern('card_schema', /^card_schema_read\b/i, 'cardSchema'),
  tracePattern('recall_story', /^recall_story\b|^query_story\b/i, 'recallStory'),
  tracePattern('read_chapters', /^read_chapters\b|^chapter_archive_read\b/i, 'readChapters'),
  tracePattern(
    'inspect_plot',
    /^inspect_plot\b|^outline_read\b|^query_arc\b|^query_promise\b/i,
    'inspectPlot',
  ),
  tracePattern('inspect_atlas', /^inspect_atlas\b/i, 'inspectAtlas'),
  tracePattern('doc_find', /^doc_(?:find|read)\b/i, 'docFind'),
  tracePattern('visual_check', /^(?:doc_page_image|analyze_image)\b/i, 'visualCheck'),
  tracePattern(
    'materials',
    /^(?:local_materials|material_search|read_material|page_index|doc_list|doc_verify|parse_document)\b/i,
    'materials',
  ),
  tracePattern('request_help', /^request_help\b/i, 'requestHelp'),
];

function stripParentheticalSegments(raw: string): string {
  let prev = raw;
  for (let pass = 0; pass < 3; pass++) {
    const next = prev.replace(/\([^()]*\)/g, ' ');
    if (next === prev) break;
    prev = next;
  }
  return prev.replace(/\s+/g, ' ').trim();
}

const IGNORED_PARAM_SUMMARY_RE =
  /^(?:auto|read|full|default|h-gate|adult\s*=|mode\s*=|hits\s*=|missing-|invalid-|\d+$)/i;

function extractFirstParamSummary(normalized: string): string | null {
  const m = /^\s*[a-z0-9_-]+\(([^)]+)\)/i.exec(normalized);
  const inner = m?.[1]?.trim() ?? '';
  return inner && !IGNORED_PARAM_SUMMARY_RE.test(inner) ? inner : null;
}

interface ParsedToolTrace {
  groupKey: string;
  pattern: ToolTracePattern | null;
  genericHead: string;
  count: number | null;
  deepReadCount: number | null;
  detailLine: string | null;
  hasParamDetail: boolean;
}

function parseInquiryToolTrace(raw: string): ParsedToolTrace | null {
  const normalized = raw
    .trim()
    .replace(/^sister:\s*/i, '')
    .trim();
  if (!normalized || INTERNAL_TELEMETRY_TRACE_RE.test(normalized)) return null;

  // Strip parenthetical segments first so IDs like `(research:20261129-foo)` never leak colons/dates into counts.
  const withoutParens = stripParentheticalSegments(normalized);
  const colonIdx = withoutParens.indexOf(':');
  const headPart = (colonIdx >= 0 ? withoutParens.slice(0, colonIdx) : withoutParens).trim();
  const afterColon = colonIdx >= 0 ? withoutParens.slice(colonIdx + 1).trim() : '';

  const hitsMatch = /\bhits\s*=\s*(\d+)\b/i.exec(afterColon);
  const deepReadMatch = /\bdeep_read\s*=\s*(\d+)\b/i.exec(afterColon);
  const outerCountMatch =
    /^\s*(\d+)\s*(?:items?|hits?|results?|docs?|chunks?|entries?|pages?)?\b/i.exec(afterColon);
  const parenCountMatch = /^\s*[a-z0-9_-]+\(\s*(?:hits\s*=\s*)?(\d+)\s*\)\s*$/i.exec(normalized);

  const rawCount = hitsMatch?.[1] ?? outerCountMatch?.[1] ?? parenCountMatch?.[1];
  const parsedCount = rawCount ? Number.parseInt(rawCount, 10) : null;
  const count = parsedCount !== null && Number.isFinite(parsedCount) ? parsedCount : null;
  const parsedDeep = deepReadMatch?.[1] ? Number.parseInt(deepReadMatch[1], 10) : null;
  const deepReadCount = parsedDeep !== null && Number.isFinite(parsedDeep) ? parsedDeep : null;

  const pattern = TOOL_TRACE_PATTERNS.find((p) => p.match.test(normalized)) ?? null;
  const genericHead = headPart.replace(/[_-]+/g, ' ').trim() || withoutParens;
  const groupKey = pattern ? pattern.id : `generic:${genericHead.toLowerCase()}`;

  const paramSummary = extractFirstParamSummary(normalized);
  let detailLine: string | null = null;
  if (paramSummary) {
    detailLine = count !== null ? `${paramSummary} · ${count}` : paramSummary;
  } else if (pattern?.isWebWikiDeepResearch && (count !== null || deepReadCount !== null)) {
    const parts: string[] = [];
    if (count !== null) parts.push(`hits=${count}`);
    if (deepReadCount !== null) parts.push(`deep_read=${deepReadCount}`);
    detailLine = parts.join(', ');
  } else if (count !== null) {
    detailLine = `${headPart || genericHead}: ${count}`;
  }

  return {
    groupKey,
    pattern,
    genericHead,
    count,
    deepReadCount,
    detailLine,
    hasParamDetail: paramSummary !== null,
  };
}

function formatParsedToolTraceGroup(
  pattern: ToolTracePattern | null,
  genericHead: string,
  count: number | null,
  deepReadCount: number | null,
  t: RetryTranslator,
): string {
  if (pattern?.isWebWikiDeepResearch) {
    if (count !== null && deepReadCount !== null && deepReadCount > 0) {
      return t('deepCreative.v2.toolTrace.webWikiDeepResearchWithDeepRead', {
        hits: count,
        deepRead: deepReadCount,
      });
    }
    if (count !== null) {
      return t(pattern.countKey, { hits: count });
    }
    return t(pattern.baseKey);
  }
  if (pattern) {
    if (count !== null && Number.isFinite(count)) {
      return t(pattern.countKey, { count });
    }
    return t(pattern.baseKey);
  }
  if (count !== null && Number.isFinite(count)) {
    return t('deepCreative.v2.toolTrace.genericWithCount', { label: genericHead, count });
  }
  return genericHead;
}

/** Formats raw backend tool trace badges into clean localized labels without jargon or date leaks. */
export function formatInquiryToolTraceLabel(raw: string, t: RetryTranslator): string {
  const p = parseInquiryToolTrace(raw);
  return p ? formatParsedToolTraceGroup(p.pattern, p.genericHead, p.count, p.deepReadCount, t) : '';
}

export interface AggregatedInquiryToolTrace {
  key: string;
  label: string;
  details: string[];
  entryCount: number;
  hasDetailTooltip: boolean;
}

/** Aggregates same-category tool traces on a sister card into concise single badges with tooltip details. */
export function aggregateInquiryToolTraces(
  traces: readonly string[],
  t: RetryTranslator,
): AggregatedInquiryToolTrace[] {
  const buckets = new Map<
    string,
    {
      key: string;
      pattern: ToolTracePattern | null;
      genericHead: string;
      hasExplicitCount: boolean;
      explicitSum: number;
      uncountedEntries: number;
      hasDeepRead: boolean;
      deepReadSum: number;
      entryCount: number;
      details: string[];
      hasParamDetail: boolean;
    }
  >();

  for (const raw of traces) {
    const parsed = parseInquiryToolTrace(raw);
    if (!parsed) continue;
    let bucket = buckets.get(parsed.groupKey);
    if (!bucket) {
      bucket = {
        key: parsed.groupKey,
        pattern: parsed.pattern,
        genericHead: parsed.genericHead,
        hasExplicitCount: false,
        explicitSum: 0,
        uncountedEntries: 0,
        hasDeepRead: false,
        deepReadSum: 0,
        entryCount: 0,
        details: [],
        hasParamDetail: false,
      };
      buckets.set(parsed.groupKey, bucket);
    }
    bucket.entryCount += 1;
    if (parsed.count !== null) {
      bucket.hasExplicitCount = true;
      bucket.explicitSum += parsed.count;
    } else {
      bucket.uncountedEntries += 1;
    }
    if (parsed.deepReadCount !== null) {
      bucket.hasDeepRead = true;
      bucket.deepReadSum += parsed.deepReadCount;
    }
    if (parsed.detailLine) {
      bucket.details.push(parsed.detailLine);
      if (parsed.hasParamDetail) bucket.hasParamDetail = true;
    }
  }

  return Array.from(buckets.values(), (b) => {
    const totalCount = b.hasExplicitCount
      ? b.explicitSum + b.uncountedEntries
      : b.entryCount > 1
        ? b.entryCount
        : null;
    const totalDeepRead = b.hasDeepRead ? b.deepReadSum : null;
    return {
      key: b.key,
      label: formatParsedToolTraceGroup(b.pattern, b.genericHead, totalCount, totalDeepRead, t),
      details: b.details,
      entryCount: b.entryCount,
      hasDetailTooltip: b.details.length > 0 && (b.entryCount > 1 || b.hasParamDetail),
    };
  });
}

const TRAILING_NODE_PHASE_JARGON_RE =
  /\s*\((?:Join|Fork|Plan|Cards|Conclusion|Red-Team|Dispose|Divergence|Decision|Report)\)\s*$/i;

/**
 * Cleans internal engineering jargon in DAG node titles/questions (both live and persisted).
 */
export function humanizeInquiryNodeText(
  node: Pick<InquiryNodeView, 'title' | 'question'>,
  t: RetryTranslator,
): { title: string; question: string } {
  const rawTitle = node.title.trim();
  let title = rawTitle;

  if (/^平行卡片汇流(?:\s*\(Join\))?$/i.test(rawTitle)) {
    title = t('deepCreative.v2.dag.nodeTitleJoinMerge');
  } else if (/covered_by/i.test(rawTitle) || /^回答森林.*对账$/.test(rawTitle)) {
    title = t('deepCreative.v2.dag.nodeTitleCoverageAudit');
  } else {
    title = rawTitle.replace(TRAILING_NODE_PHASE_JARGON_RE, '').trim();
  }

  const rawQuestion = node.question.trim();
  let question = rawQuestion;
  if (/SHA-256\s*校验的卡片交付|covered_by/i.test(rawQuestion)) {
    question = t('deepCreative.v2.dag.nodeQuestionCoverageAudit');
  }

  return { title, question };
}

import { applyDeepInquiryRetryEvent } from '../../../shared/store/deepInquiryStateHelpers';

export { applyDeepInquiryRetryEvent };

export interface CapsuleDeepInquiryPresentation {
  tone: 'run' | 'warn' | 'err';
  phase: string;
  hasPartialError: boolean;
  retryingState: ModelRetryStatusEvent | null;
  hasRetrying: boolean;
}

export function deriveCapsuleDeepInquiryRunningState(
  diRun: DeepInquiryRunSummary,
  currentRunId: string | null,
  currentDetail: DeepInquiryDetailResult | null,
  t: RetryTranslator,
): CapsuleDeepInquiryPresentation {
  const detail = currentRunId === diRun.runId ? currentDetail : null;
  const health = summarizeInquiryRunHealth(diRun, detail?.cards, detail?.nodes);
  const base = { hasPartialError: false, retryingState: null, hasRetrying: false } as const;

  if (health.isLeaseUnhealthy) {
    return {
      ...base,
      tone: 'err',
      phase: t('deepCreative.v2.lampInterrupted'),
      hasPartialError: true,
    };
  }
  if (health.errorCards > 0) {
    const phase = t('deepCreative.v2.lampRunningPartialError', {
      failed: health.errorCards,
      total: Math.max(health.totalCards, health.errorCards),
    });
    return { ...base, tone: 'err', phase, hasPartialError: true };
  }
  if (health.retryingCards > 0) {
    const phase = health.activeRetryState
      ? formatModelRetryCompactLabel(health.activeRetryState, null, t)
      : t('deepCreative.v2.lampRetrying', { count: health.retryingCards });
    return {
      ...base,
      tone: 'warn',
      phase,
      retryingState: health.activeRetryState,
      hasRetrying: true,
    };
  }
  const phase = t('deepCreative.v2.lampRunning', {
    sisters: diRun.activeSistersCount,
    round: diRun.dualLoopRound,
  });
  return { ...base, tone: 'run', phase };
}

const INQUIRY_CONTROL_ERROR_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\breframed-by-author-ruling\b/i, 'deepCreative.v2.sisters.reframedCardNotice'],
  [/\bno-retryable-error-cards\b/i, 'deepCreative.v2.sisters.retryErrNoRetryableCards'],
  [/\bcard-not-retryable:completed\b/i, 'deepCreative.v2.sisters.retryErrAlreadyCompleted'],
  [
    /\b(?:card-not-retryable:discarded|author-cancelled|cancelled-by-plan-change|branch-pruned|pruned-by-plan-change)\b/i,
    'deepCreative.v2.sisters.retryErrDiscarded',
  ],
  [/\bcard-not-retryable:cancelled-node\b/i, 'deepCreative.v2.sisters.retryErrCancelledNode'],
  [/\bcard-not-retryable:[^\s]+/i, 'deepCreative.v2.sisters.retryErrNotRetryable'],
  [/\bcard-not-found:[^\s]+/i, 'deepCreative.v2.sisters.retryErrCardNotFound'],
];

export function formatInquiryErrorDisplay(
  rawError: string | null | undefined,
  t: RetryTranslator,
): string {
  if (!rawError?.trim()) return t('deepCreative.v2.lampError');
  const mapped = INQUIRY_CONTROL_ERROR_RULES.find(([re]) => re.test(rawError));
  return mapped ? t(mapped[1]) : formatModelTerminalError(rawError, t);
}

export function formatInquiryShortErrorBadge(
  rawError: string | null | undefined,
  errorCount: number,
  t: RetryTranslator,
): string {
  const reason = formatModelErrorShortReason(rawError, t);
  return errorCount > 1
    ? t('deepCreative.v2.dag.nodePartialErrorBadge', { failed: errorCount, reason })
    : t('deepCreative.v2.dag.nodeErrorBadge', { reason });
}
