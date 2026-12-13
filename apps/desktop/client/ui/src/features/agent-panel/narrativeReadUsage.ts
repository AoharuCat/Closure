import {
  narrativeReadUsageSchema,
  type NarrativeReadUsage,
  type NarrativeReadUsageMetadata,
} from '@closure/shared-contracts';
import type { AgentMessage } from '../../shared/api/agent';
import { isAuthorUserMessage } from './messageGrouping';
import { isToolErrorOutput, parseChildTag } from './toolMeta';

export type { NarrativeReadUsage, NarrativeReadUsageMetadata };

/**
 * Narrative / world / cognition / promise / relations read tools whose legacy
 * (pre-metadata) or in-flight/failed invocations belong to the narrative read surface.
 * Any tool result carrying `metadata.narrativeReadUsage` is also recognized regardless of toolName.
 */
export const NARRATIVE_READ_TOOL_NAMES: ReadonlySet<string> = new Set([
  'query_story',
  'query_world_state',
  'query_world_slice',
  'find_world_refs',
  'build_world_snapshot',
  'query_cognition',
  'query_cognition_graph',
  'query_promise',
  'query_relations',
  'query_chapter_summary',
  'query_mentions',
]);

export function isNarrativeReadToolName(toolName: string | undefined): boolean {
  if (!toolName) return false;
  return NARRATIVE_READ_TOOL_NAMES.has(toolName);
}

export type ExtractedToolNarrativeReadUsage =
  | { kind: 'valid'; usage: NarrativeReadUsage }
  | { kind: 'malformed' }
  | { kind: 'error-with-usage'; usage?: NarrativeReadUsage }
  | { kind: 'none' };

export function extractToolNarrativeReadUsage(result: {
  toolName?: string;
  output?: string;
  metadata?: unknown;
}): ExtractedToolNarrativeReadUsage {
  const isError = isToolErrorOutput(result.output);
  const meta = result.metadata;
  const rawUsage =
    meta !== null && typeof meta === 'object' && 'narrativeReadUsage' in meta
      ? (meta as Record<string, unknown>).narrativeReadUsage
      : undefined;

  if (rawUsage === undefined) {
    return { kind: 'none' };
  }

  const parsed = narrativeReadUsageSchema.safeParse(rawUsage);
  if (!parsed.success) {
    return isError ? { kind: 'error-with-usage' } : { kind: 'malformed' };
  }

  if (isError) {
    return { kind: 'error-with-usage', usage: parsed.data };
  }

  return { kind: 'valid', usage: parsed.data };
}

export type NarrativeReadTone = 'available' | 'partial' | 'unavailable' | 'scope-pending';

export const SCOPE_PENDING_GAP_CODES: ReadonlySet<string> = new Set([
  'read-context-cold-start-no-chapters',
  'read-context-scope-pending',
]);

/**
 * Single-source predicate identifying expected cold-start / preparation-stage
 * scope-pending receipts (zero chapters or reading scope not yet selected).
 * Genuine failures (`read-context-unavailable`, `read-context-source-changed`,
 * `retrieval-unavailable`, etc.) strictly return `false` so red alerts stay intact.
 */
export function isScopePendingUsage(usage: NarrativeReadUsage): boolean {
  return (
    usage.status === 'unavailable' &&
    usage.gaps.length > 0 &&
    usage.gaps.every((gap) => SCOPE_PENDING_GAP_CODES.has(gap))
  );
}

export function isColdStartNoChaptersUsage(usage: NarrativeReadUsage): boolean {
  return isScopePendingUsage(usage) && usage.gaps.includes('read-context-cold-start-no-chapters');
}

/**
 * Determines the honest verification tone for a single `NarrativeReadUsage` receipt.
 * Preserves `partial` and `unavailable` honestly; maps expected cold-start/scope-pending
 * receipts to neutral `scope-pending`; any gaps or SDK index-required/unavailable
 * state prevents an "available / all clean" tone.
 */
export function getNarrativeReadTone(usage: NarrativeReadUsage): NarrativeReadTone {
  if (usage.status === 'unavailable') {
    return isScopePendingUsage(usage) ? 'scope-pending' : 'unavailable';
  }
  if (
    usage.status === 'partial' ||
    usage.gaps.length > 0 ||
    usage.sdk?.state === 'index-required' ||
    usage.sdk?.state === 'unavailable'
  ) {
    return 'partial';
  }
  return 'available';
}

export type SdkContributionSummary =
  | { mode: 'not-recorded' }
  | { mode: 'disabled' }
  | {
      mode: 'ready-delivered';
      deliveredHitCount: number;
      candidates: { multipath: number; neighbors: number };
    }
  | {
      mode: 'ready-zero';
      deliveredHitCount: 0;
      candidates: { multipath: number; neighbors: number };
    }
  | { mode: 'index-required'; reason: string }
  | { mode: 'unavailable'; reason: string };

/**
 * Classifies SDK contribution for a single narrative read.
 * Rule 1: `state: 'ready'` with `deliveredHitCount: 0` explicitly contributed NO delivered SDK evidence
 * (candidate counts are never treated as delivered hits).
 * Rule 2: `sdk === undefined` means SDK delivery was not recorded in this receipt (neither proof of
 * a local NWM structured read nor proof that SDK was never attempted).
 */
export function describeSdkContribution(sdk: NarrativeReadUsage['sdk']): SdkContributionSummary {
  if (!sdk) {
    return { mode: 'not-recorded' };
  }
  if (sdk.state === 'disabled') {
    return { mode: 'disabled' };
  }
  if (sdk.state !== 'ready') {
    return sdk.state === 'index-required'
      ? { mode: 'index-required', reason: sdk.reason }
      : { mode: 'unavailable', reason: sdk.reason };
  }
  if (sdk.deliveredHitCount > 0) {
    return {
      mode: 'ready-delivered',
      deliveredHitCount: sdk.deliveredHitCount,
      candidates: {
        multipath: sdk.candidates.multipath,
        neighbors: sdk.candidates.neighbors,
      },
    };
  }
  return {
    mode: 'ready-zero',
    deliveredHitCount: 0,
    candidates: {
      multipath: sdk.candidates.multipath,
      neighbors: sdk.candidates.neighbors,
    },
  };
}

export type ScopeTDescription =
  | {
      kind: 'actual-ordinal-bound';
      domainId: string;
      revision: string;
      point: string;
      coordinateText: string;
    }
  | {
      kind: 'ordinal-bound';
      ceiling: number;
      coordinateText: string;
    }
  | {
      kind: 'unknown';
      reason: string;
    };

/**
 * Rule 5: Keep exact string coordinates for `scope.t`.
 * When `t.kind === 'actual-ordinal-bound'`, preserves `t.point` as its raw string without number coercion.
 */
export function describeScopeT(
  t: NonNullable<NarrativeReadUsage['scope']>['t'],
): ScopeTDescription {
  if (t.kind === 'actual-ordinal-bound') {
    const domainId = t.ordinalDomainRef.domainId;
    const revision = t.ordinalDomainRef.revision;
    const point = t.point;
    return {
      kind: 'actual-ordinal-bound',
      domainId,
      revision,
      point,
      coordinateText: `${domainId}@${revision}:${point}`,
    };
  }
  if (t.kind === 'ordinal-bound') {
    return {
      kind: 'ordinal-bound',
      ceiling: t.ceiling,
      coordinateText: `<=${t.ceiling}`,
    };
  }
  return {
    kind: 'unknown',
    reason: t.reason,
  };
}

export type ScopeHDescription =
  | {
      kind: 'chapter-bounded';
      targetOrdinal: number;
      includeTargetPreEdit: boolean;
      includeTargetPublished: boolean;
    }
  | { kind: 'whole-book-author-plan' }
  | { kind: 'unavailable'; reason: string };

export function describeScopeH(
  h: NonNullable<NarrativeReadUsage['scope']>['h'],
): ScopeHDescription {
  if (h.kind === 'chapter-bounded') {
    return {
      kind: 'chapter-bounded',
      targetOrdinal: h.targetOrdinal,
      includeTargetPreEdit: h.includeTargetPreEdit,
      includeTargetPublished: Boolean(h.includeTargetPublished),
    };
  }
  if (h.kind === 'whole-book-author-plan') {
    return { kind: 'whole-book-author-plan' };
  }
  return { kind: 'unavailable', reason: h.reason };
}

export type ScopePovDescription =
  | { kind: 'author' }
  | { kind: 'reader' }
  | { kind: 'character'; subjectId: string; cardId?: string }
  | { kind: 'unavailable'; reason: string };

export function describeScopePov(
  pov: NonNullable<NarrativeReadUsage['scope']>['pov'],
): ScopePovDescription {
  if (pov.kind === 'author') return { kind: 'author' };
  if (pov.kind === 'reader') return { kind: 'reader' };
  if (pov.kind === 'character') {
    return {
      kind: 'character',
      subjectId: pov.subjectId,
      ...(pov.cardId ? { cardId: pov.cardId } : {}),
    };
  }
  return { kind: 'unavailable', reason: pov.reason };
}

export type EstablishedCountDescription =
  | { established: true; count: number }
  | { established: false };

/**
 * Rule 3: `sourceCount` and `assertionCount` are emitted only when established;
 * missing (`undefined`) is unknown, never zero.
 */
export function describeEstablishedCount(value: number | undefined): EstablishedCountDescription {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return { established: true, count: value };
  }
  return { established: false };
}

export type TurnNarrativeReadState =
  | 'used'
  | 'partial'
  | 'unavailable'
  | 'reading'
  | 'legacy'
  | 'not-read';

export interface TurnNarrativeReadEntry {
  messageId: string;
  toolCallId?: string;
  toolName?: string;
  usage: NarrativeReadUsage;
  tone: NarrativeReadTone;
  sdkSummary: SdkContributionSummary;
}

export interface TurnFailedNarrativeReadEntry {
  messageId: string;
  toolCallId?: string;
  toolName?: string;
  reason: 'tool-error' | 'malformed-metadata';
  usage?: NarrativeReadUsage;
}

export interface TurnLegacyNarrativeReadEntry {
  messageId: string;
  toolCallId?: string;
  toolName?: string;
}

export type TurnSdkOverview =
  | { mode: 'none' }
  | { mode: 'not-recorded' }
  | { mode: 'disabled' }
  | {
      mode: 'ready-delivered';
      deliveredHitCount: number;
      multipathCandidates: number;
      neighborCandidates: number;
      degradedReasons: string[];
    }
  | {
      mode: 'ready-zero';
      multipathCandidates: number;
      neighborCandidates: number;
      degradedReasons: string[];
    }
  | {
      mode: 'degraded';
      state: 'index-required' | 'unavailable';
      reasons: string[];
    };

export type TurnEvidenceDeliveryState = 'delivered' | 'zero' | 'unknown' | 'none';

export interface TurnNarrativeReadSummary {
  turnId: string;
  targetMessageId: string;
  attachTargetKind: 'assistant-message' | 'fallback-tail-message';
  state: TurnNarrativeReadState;
  evidenceDelivery: TurnEvidenceDeliveryState;
  reads: TurnNarrativeReadEntry[];
  failedReads: TurnFailedNarrativeReadEntry[];
  legacyReads: TurnLegacyNarrativeReadEntry[];
  pendingToolNames: string[];
  canceledToolNames: string[];
  kinds: NarrativeReadUsage['kind'][];
  sdkOverview: TurnSdkOverview;
  actualTimeOverview: 'qualified' | 'partial' | 'unverified' | 'none';
  establishedSources: { count: number; hasUnestablished: boolean; anyEstablished: boolean };
  establishedAssertions: { count: number; hasUnestablished: boolean; anyEstablished: boolean };
  totalGapCount: number;
  hasExpandableDetails: boolean;
}

const QUESTION_FENCE_RE = /```question[\s\S]*?```/g;

function hasVisibleAssistantProse(message: AgentMessage): boolean {
  const raw = (message.content ?? '').replace(QUESTION_FENCE_RE, '').trim();
  return raw.length > 0;
}

function isChildMessage(message: AgentMessage): boolean {
  return Boolean(message.childSource || parseChildTag(message.content ?? ''));
}

function isAbsorbedByLeaderToolRunGroup(
  message: AgentMessage,
  turnMessages: AgentMessage[],
): boolean {
  if (message.role !== 'assistant') return false;
  if (isChildMessage(message)) return false;
  if ((message.content ?? '').trim().length > 0) return false;
  if ((message.reasoning ?? '').trim().length > 0) return false;
  if (message.streaming) return false;
  if ((message.toolCalls?.length ?? 0) === 0) return false;
  // Mirrors messageGrouping.ts: a contiguous run of leader tool-run members with >= 2 tool messages
  // is rendered by LeaderToolRunGroup, which only renders m.role === 'tool' children.
  const idx = turnMessages.indexOf(message);
  if (idx < 0) return false;
  const isMember = (m: AgentMessage): boolean => {
    if (isChildMessage(m)) return false;
    if (m.role === 'tool') return true;
    if (m.role === 'assistant') {
      if ((m.content ?? '').trim().length > 0) return false;
      if ((m.reasoning ?? '').trim().length > 0) return false;
      if (m.streaming) return false;
      return (m.toolCalls?.length ?? 0) > 0;
    }
    return false;
  };
  let start = idx;
  while (start > 0 && isMember(turnMessages[start - 1]!)) start -= 1;
  let end = idx;
  while (end + 1 < turnMessages.length && isMember(turnMessages[end + 1]!)) end += 1;
  let toolCount = 0;
  for (let i = start; i <= end; i += 1) {
    if (turnMessages[i]!.role === 'tool') toolCount += 1;
  }
  return toolCount >= 2;
}

function buildSdkOverview(reads: TurnNarrativeReadEntry[]): TurnSdkOverview {
  if (reads.length === 0) {
    return { mode: 'none' };
  }
  let hasReady = false;
  let hasDisabled = false;
  let deliveredHitCount = 0;
  let multipathCandidates = 0;
  let neighborCandidates = 0;
  let firstDegradedState: 'index-required' | 'unavailable' | undefined;
  const degradedReasons: string[] = [];

  for (const r of reads) {
    const sdk = r.sdkSummary;
    if (sdk.mode === 'ready-delivered') {
      hasReady = true;
      deliveredHitCount += sdk.deliveredHitCount;
      multipathCandidates += sdk.candidates.multipath;
      neighborCandidates += sdk.candidates.neighbors;
    } else if (sdk.mode === 'ready-zero') {
      hasReady = true;
      multipathCandidates += sdk.candidates.multipath;
      neighborCandidates += sdk.candidates.neighbors;
    } else if (sdk.mode === 'disabled') {
      hasDisabled = true;
    } else if (sdk.mode === 'index-required' || sdk.mode === 'unavailable') {
      if (!firstDegradedState) firstDegradedState = sdk.mode;
      if (sdk.reason && !degradedReasons.includes(sdk.reason)) {
        degradedReasons.push(sdk.reason);
      }
    }
  }

  if (deliveredHitCount > 0) {
    return {
      mode: 'ready-delivered',
      deliveredHitCount,
      multipathCandidates,
      neighborCandidates,
      degradedReasons,
    };
  }
  if (hasReady) {
    return {
      mode: 'ready-zero',
      multipathCandidates,
      neighborCandidates,
      degradedReasons,
    };
  }
  if (firstDegradedState) {
    return {
      mode: 'degraded',
      state: firstDegradedState,
      reasons: degradedReasons,
    };
  }
  if (hasDisabled) {
    return { mode: 'disabled' };
  }
  return { mode: 'not-recorded' };
}

function buildActualTimeOverview(
  reads: TurnNarrativeReadEntry[],
): 'qualified' | 'partial' | 'unverified' | 'none' {
  if (reads.length === 0) return 'none';
  if (reads.every((r) => r.usage.actualTime === 'qualified')) return 'qualified';
  if (reads.every((r) => r.usage.actualTime === 'unverified')) return 'unverified';
  return 'partial';
}

function summarizeTurnSlice(
  turnId: string,
  hasUserPrompt: boolean,
  turnMessages: AgentMessage[],
  isTurnRunning: boolean,
  isTailTurn: boolean,
): TurnNarrativeReadSummary | undefined {
  const leaderMessages = turnMessages.filter((m) => !isChildMessage(m));
  if (leaderMessages.length === 0) return undefined;

  const reads: TurnNarrativeReadEntry[] = [];
  const failedReads: TurnFailedNarrativeReadEntry[] = [];
  const legacyReads: TurnLegacyNarrativeReadEntry[] = [];
  const pendingToolNames: string[] = [];
  const canceledToolNames: string[] = [];

  // Track open toolCalls within THIS turn/group slice so that a previous turn's
  // toolResult with a reused toolCallId never resolves a pending call in a later turn.
  const unresolvedCalls: Array<{
    id?: string;
    name: string;
    assistantMessageId: string;
    streaming: boolean;
  }> = [];

  for (const m of leaderMessages) {
    if (m.role === 'assistant') {
      if (m.streaming && m.streamingToolName && isNarrativeReadToolName(m.streamingToolName)) {
        if (isTailTurn) {
          pendingToolNames.push(m.streamingToolName);
        } else {
          canceledToolNames.push(m.streamingToolName);
        }
      }
      for (const tc of m.toolCalls ?? []) {
        unresolvedCalls.push({
          id: tc.id,
          name: tc.name,
          assistantMessageId: m.id,
          streaming: Boolean(m.streaming),
        });
      }
    } else if (m.role === 'tool') {
      for (const r of m.toolResults ?? []) {
        if (r.toolCallId) {
          const matchIdx = unresolvedCalls.findIndex((c) => c.id === r.toolCallId);
          if (matchIdx >= 0) {
            unresolvedCalls.splice(matchIdx, 1);
          }
        }
        const toolName = r.toolName ?? (r as { toolId?: string }).toolId;
        const extracted = extractToolNarrativeReadUsage({
          toolName,
          output: r.output,
          metadata: r.metadata,
        });
        if (extracted.kind === 'valid') {
          reads.push({
            messageId: m.id,
            toolCallId: r.toolCallId,
            toolName,
            usage: extracted.usage,
            tone: getNarrativeReadTone(extracted.usage),
            sdkSummary: describeSdkContribution(extracted.usage.sdk),
          });
        } else if (extracted.kind === 'malformed') {
          failedReads.push({
            messageId: m.id,
            toolCallId: r.toolCallId,
            toolName,
            reason: 'malformed-metadata',
          });
        } else if (extracted.kind === 'error-with-usage') {
          failedReads.push({
            messageId: m.id,
            toolCallId: r.toolCallId,
            toolName,
            reason: 'tool-error',
            usage: extracted.usage,
          });
        } else if (isToolErrorOutput(r.output) && isNarrativeReadToolName(toolName)) {
          failedReads.push({
            messageId: m.id,
            toolCallId: r.toolCallId,
            toolName,
            reason: 'tool-error',
          });
        } else if (!isToolErrorOutput(r.output) && isNarrativeReadToolName(toolName)) {
          legacyReads.push({
            messageId: m.id,
            toolCallId: r.toolCallId,
            toolName,
          });
        }
      }
    }
  }

  for (const c of unresolvedCalls) {
    if (!isNarrativeReadToolName(c.name)) continue;
    if (isTurnRunning || (isTailTurn && c.streaming)) {
      pendingToolNames.push(c.name);
    } else {
      canceledToolNames.push(c.name);
    }
  }

  const hasPending = pendingToolNames.length > 0;
  const hasValidReads = reads.length > 0;
  const hasFailedOrCanceled = failedReads.length > 0 || canceledToolNames.length > 0;
  const hasLegacy = legacyReads.length > 0;
  const hasAnyNarrativeActivity = hasPending || hasValidReads || hasFailedOrCanceled || hasLegacy;

  let state: TurnNarrativeReadState;
  if (hasPending) {
    state = 'reading';
  } else if (hasValidReads) {
    const allUnavailable = reads.every((r) => r.usage.status === 'unavailable');
    const allCleanAvailable =
      reads.every((r) => r.tone === 'available') && !hasFailedOrCanceled && !hasLegacy;
    if (allUnavailable) {
      state = 'unavailable';
    } else if (allCleanAvailable) {
      state = 'used';
    } else {
      state = 'partial';
    }
  } else if (hasFailedOrCanceled) {
    state = 'unavailable';
  } else if (hasLegacy) {
    state = 'legacy';
  } else {
    state = 'not-read';
  }

  // Pick the single target message for this turn so there is never duplicate per-message spam.
  let targetAssistant: AgentMessage | undefined;
  for (let i = leaderMessages.length - 1; i >= 0; i -= 1) {
    const m = leaderMessages[i]!;
    if (m.role !== 'assistant') continue;
    if (isAbsorbedByLeaderToolRunGroup(m, turnMessages)) continue;
    if (hasVisibleAssistantProse(m) || m.nativeOutcome) {
      targetAssistant = m;
      break;
    }
  }

  if (!targetAssistant && (hasPending || canceledToolNames.length > 0)) {
    for (let i = leaderMessages.length - 1; i >= 0; i -= 1) {
      const m = leaderMessages[i]!;
      if (m.role !== 'assistant') continue;
      if (isAbsorbedByLeaderToolRunGroup(m, turnMessages)) continue;
      const hasUnresolved = unresolvedCalls.some((c) => c.assistantMessageId === m.id);
      if ((isTailTurn && m.streaming) || hasUnresolved) {
        targetAssistant = m;
        break;
      }
    }
  }

  if (state === 'not-read') {
    // Only show 'not-read' on a settled leader assistant answer in an explicit user turn.
    // Bare historical assistant fixtures without a user prompt or mid-stream placeholders stay untouched.
    if (
      !hasUserPrompt ||
      !targetAssistant ||
      targetAssistant.streaming ||
      !hasVisibleAssistantProse(targetAssistant)
    ) {
      return undefined;
    }
  }

  let targetMessageId: string;
  let attachTargetKind: 'assistant-message' | 'fallback-tail-message';
  if (targetAssistant) {
    targetMessageId = targetAssistant.id;
    attachTargetKind = 'assistant-message';
  } else if (hasAnyNarrativeActivity) {
    const lastLeader = leaderMessages[leaderMessages.length - 1]!;
    targetMessageId = lastLeader.id;
    attachTargetKind = 'fallback-tail-message';
  } else {
    return undefined;
  }

  const kinds: NarrativeReadUsage['kind'][] = [];
  let sourceSum = 0;
  let anySourceEstablished = false;
  let hasUnestablishedSource = false;
  let assertionSum = 0;
  let anyAssertionEstablished = false;
  let hasUnestablishedAssertion = false;
  let totalGapCount = 0;

  for (const r of reads) {
    if (!kinds.includes(r.usage.kind)) {
      kinds.push(r.usage.kind);
    }
    const sc = describeEstablishedCount(r.usage.sourceCount);
    if (sc.established) {
      sourceSum += sc.count;
      anySourceEstablished = true;
    } else {
      hasUnestablishedSource = true;
    }
    const ac = describeEstablishedCount(r.usage.assertionCount);
    if (ac.established) {
      assertionSum += ac.count;
      anyAssertionEstablished = true;
    } else {
      hasUnestablishedAssertion = true;
    }
    totalGapCount += r.usage.gaps.length;
  }

  const sdkOverview = buildSdkOverview(reads);
  let evidenceDelivery: TurnEvidenceDeliveryState = 'none';
  if (reads.length > 0) {
    const hasDelivered =
      sourceSum > 0 || assertionSum > 0 || sdkOverview.mode === 'ready-delivered';
    if (hasDelivered) {
      evidenceDelivery = 'delivered';
    } else if (
      !hasUnestablishedSource &&
      !hasUnestablishedAssertion &&
      (anySourceEstablished || anyAssertionEstablished)
    ) {
      evidenceDelivery = 'zero';
    } else {
      evidenceDelivery = 'unknown';
    }
  }

  const hasExpandableDetails =
    reads.length > 0 ||
    failedReads.length > 0 ||
    legacyReads.length > 0 ||
    canceledToolNames.length > 0;

  return {
    turnId,
    targetMessageId,
    attachTargetKind,
    state,
    evidenceDelivery,
    reads,
    failedReads,
    legacyReads,
    pendingToolNames,
    canceledToolNames,
    kinds,
    sdkOverview,
    actualTimeOverview: buildActualTimeOverview(reads),
    establishedSources: {
      count: sourceSum,
      anyEstablished: anySourceEstablished,
      hasUnestablished: hasUnestablishedSource,
    },
    establishedAssertions: {
      count: assertionSum,
      anyEstablished: anyAssertionEstablished,
      hasUnestablished: hasUnestablishedAssertion,
    },
    totalGapCount,
    hasExpandableDetails,
  };
}

/**
 * Partitions renderable messages by logical user turns and derives at most one
 * `TurnNarrativeReadSummary` per logical turn.
 * Only the current logical tail turn may inherit `isSessionRunning`; earlier turns
 * treat unresolved tool calls as canceled/incomplete.
 */
export function deriveTurnNarrativeReadSummaries(
  renderableMessages: AgentMessage[],
  _resolvedToolCallIds: ReadonlySet<string>,
  isSessionRunning: boolean,
): Map<string, TurnNarrativeReadSummary> {
  const byTargetMessageId = new Map<string, TurnNarrativeReadSummary>();
  if (renderableMessages.length === 0) return byTargetMessageId;

  const turns: Array<{
    turnId: string;
    hasUserPrompt: boolean;
    messages: AgentMessage[];
  }> = [];

  let currentTurn: {
    turnId: string;
    hasUserPrompt: boolean;
    messages: AgentMessage[];
  } | null = null;

  for (const m of renderableMessages) {
    if (isAuthorUserMessage(m)) {
      currentTurn = {
        turnId: `turn:${m.id}`,
        hasUserPrompt: true,
        messages: [],
      };
      turns.push(currentTurn);
    } else {
      if (!currentTurn) {
        currentTurn = {
          turnId: `turn:leading:${m.id}`,
          hasUserPrompt: false,
          messages: [],
        };
        turns.push(currentTurn);
      }
      currentTurn.messages.push(m);
    }
  }

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    const isTailTurn = i === turns.length - 1;
    const summary = summarizeTurnSlice(
      turn.turnId,
      turn.hasUserPrompt,
      turn.messages,
      isTailTurn && isSessionRunning,
      isTailTurn,
    );
    if (summary) {
      byTargetMessageId.set(summary.targetMessageId, summary);
    }
  }

  return byTargetMessageId;
}

/**
 * Summarizes narrative read tool results inside a `LeaderToolRunGroup` so a collapsed
 * group header can surface narrative read status when present. Returns `undefined` when
 * the group contains no narrative read activity.
 */
export function summarizeGroupNarrativeReads(
  messages: AgentMessage[],
  _resolvedToolCallIds: ReadonlySet<string> | undefined,
  isGroupActive: boolean,
): TurnNarrativeReadSummary | undefined {
  const summary = summarizeTurnSlice(
    `group:${messages[0]?.id ?? 'empty'}`,
    false,
    messages,
    isGroupActive,
    isGroupActive,
  );
  if (!summary || summary.state === 'not-read') return undefined;
  return summary;
}
