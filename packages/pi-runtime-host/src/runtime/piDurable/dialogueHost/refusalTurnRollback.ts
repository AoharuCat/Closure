import {
  ALL_CORE_READONLY_TOOL_IDS,
  LEGACY_SCATTERED_READ_TOOL_IDS,
  type ModelRetryReasonCode,
  screenSafetyRefusalFast,
} from '@closure/shared-contracts';
import { classifyTool } from '@closure/desktop-agent';
import type { AssistantMessage, ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';

export const REFUSAL_ROLLBACK_OMIT_KIND = 'closure.refusal-rollback-omit';
export const NON_TURN_ROLLBACK_KINDS = new Set([
  'pi.system',
  'pi.compaction',
  'pi.reset',
  'closure.aborted-input-omit',
  REFUSAL_ROLLBACK_OMIT_KIND,
]);

const NATIVE_REFUSAL_TEXT_RE =
  /\btavern-refusal-intercepted\b|\bPROHIBITED_CONTENT\b|\bIMAGE_SAFETY\b|\bcontent_filter\b|\bcontent_policy_violation\b|\bsafety[_\s-]*block(?:ed)?\b|\bsafety[_\s-]*refusal\b|\bblocked[_\s-]*(?:by|due\s+to|for)[_\s-]*safety\b|\bfiltered[_\s-]*by[_\s-]*safety\b|\bfinish[_\s-]*reason['":=\s]*safety\b|\bstop[_\s-]*reason['":=\s]*safety\b|\b(?:finishReason|stopReason|code|reason|status|category)['":=\s]+['"]?SAFETY['"]?(?:\b|$)|^SAFETY$|(?:400|bad\s*request)[\s\S]{0,160}\bsafety\b|\bsafety\b[\s\S]{0,160}(?:400|blocked|refusal|prohibited|filter|violation)/i;

/** Strict Fail-Closed builtin readonly tool whitelist (unknown/MCP/ask_author/write -> false). */
const STRICT_READONLY_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  ...ALL_CORE_READONLY_TOOL_IDS,
  ...LEGACY_SCATTERED_READ_TOOL_IDS.filter((id) => id !== 'build_world_snapshot'),
  'discover_tools',
  'query_app_help',
  'deep_inquiry_read',
  'deep_reading_read',
  'card_board_consult',
  'delete_impact_preview',
  'assess_visual_opportunities',
  'review_existing_chapter',
  'web_search',
  'wiki_search',
  'wiki_read',
  'web_fetch',
  'render_page',
  'browser_list',
  'media_subtitles',
  'git_log',
  'git_diff',
  'git_status',
  'git_show',
  'git_timeline_read',
  'skill_resource_list',
  'skill_resource_read',
  'workbench_read',
  'workbench_read_discussion',
  'workbench_read_draft',
  'workbench_discover_drafts',
]);

const isStrictReadonlyToolName = (toolName: string): boolean =>
  STRICT_READONLY_TOOL_NAMES.has(toolName) && classifyTool(toolName) === 'read';

export const isLikelyReadonlyToolName = (toolName: string): boolean =>
  toolName === 'ask_author' || isStrictReadonlyToolName(toolName);

export function isReadonlyToolCall(toolName: string, args: unknown): boolean {
  if (isStrictReadonlyToolName(toolName)) return true;
  const params = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined;
  if (!params) return false;
  if (toolName === 'world_table_mutate' && params.dryRun === true) return true;
  if (toolName === 'build_world_snapshot' && params.readOnly === true) return true;
  if (
    toolName === 'run_audit_rescue' &&
    params.applyToChapter !== true &&
    params.saveSnapshot !== true
  )
    return true;
  if (toolName === 'configure_writing_style_and_rules' && params.action === 'list_presets')
    return true;
  return toolName === 'safe_entity_rename' && params.action === 'preview';
}

export interface TurnMutationWatermark {
  mutatingPending: boolean;
  lastMutatingToolEntryId: number | null;
  readonly preservedWriteTools: string[];
  readonly pendingCallIds: Set<string>;
  readonly mutatingCallIds: Set<string>;
  readonly observedToolCallIds: Set<string>;
  readonly callNamesById: Map<string, string>;
}

export type RefusalRollbackPlan =
  | { readonly action: 'abort-mutating-pending'; readonly preservedWriteTools: readonly string[] }
  | {
      readonly action: 'omit';
      readonly mode: 'full-readonly-turn' | 'post-write-tail';
      readonly omittedEntryIds: readonly number[];
      readonly preservedWriteTools: readonly string[];
    };

export interface TurnEntryLike {
  readonly id: number;
  readonly kind?: unknown;
  readonly model?: unknown;
  readonly data?: unknown;
  readonly edits?: unknown;
}

export const isSafetyRefusalText = (text: string | undefined): boolean =>
  Boolean(
    text && (NATIVE_REFUSAL_TEXT_RE.test(text) || screenSafetyRefusalFast({ error: text }).matched),
  );

export function isSafetyRefusalAssistantMessage(message: AssistantMessage | undefined): boolean {
  if (!message || message.role !== 'assistant') return false;
  const stop = String(message.stopReason ?? '');
  if (stop === 'aborted') return false;
  if (/^(?:content_filter|safety|prohibited_content|image_safety|refusal)$/i.test(stop))
    return true;
  if (stop === 'error' && isSafetyRefusalText(message.errorMessage)) return true;
  const parts = Array.isArray(message.content) ? message.content : [];
  const textParts = parts
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('')
    .trim();
  const hasTools = parts.some((p) => p.type === 'toolCall');
  if (
    !hasTools &&
    textParts.length > 0 &&
    screenSafetyRefusalFast({
      stopReason: stop || undefined,
      error: message.errorMessage,
      outputText: textParts,
      hadToolCalls: false,
    }).matched
  ) {
    return true;
  }
  return (
    !textParts &&
    !hasTools &&
    (isSafetyRefusalText(message.errorMessage) ||
      isSafetyRefusalText(JSON.stringify((message as { diagnostics?: unknown }).diagnostics ?? [])))
  );
}

export const createTurnMutationWatermark = (): TurnMutationWatermark => ({
  mutatingPending: false,
  lastMutatingToolEntryId: null,
  preservedWriteTools: [],
  pendingCallIds: new Set(),
  mutatingCallIds: new Set(),
  observedToolCallIds: new Set(),
  callNamesById: new Map(),
});

export function markWatermarkMutatingStart(
  wm: TurnMutationWatermark,
  callId: string,
  toolName: string,
): void {
  wm.observedToolCallIds.add(callId);
  wm.mutatingCallIds.add(callId);
  wm.pendingCallIds.add(callId);
  wm.callNamesById.set(callId, toolName);
  wm.mutatingPending = true;
}

export function markWatermarkToolResultCommitted(
  wm: TurnMutationWatermark,
  entryId: number,
  callId: string,
  toolName: string,
): void {
  const isMutating =
    wm.mutatingCallIds.has(callId) ||
    (!wm.observedToolCallIds.has(callId) && !isReadonlyToolCall(toolName, undefined));
  if (!isMutating) return;
  wm.mutatingCallIds.add(callId);
  wm.pendingCallIds.delete(callId);
  wm.mutatingPending = wm.pendingCallIds.size > 0;
  wm.lastMutatingToolEntryId =
    wm.lastMutatingToolEntryId === null ? entryId : Math.max(wm.lastMutatingToolEntryId, entryId);
  const name = wm.callNamesById.get(callId) ?? toolName;
  if (name && !wm.preservedWriteTools.includes(name)) wm.preservedWriteTools.push(name);
}

export function extractRefusalRollbackOmittedIds(entry: unknown): string[] {
  if (!entry || typeof entry !== 'object') return [];
  const rec = entry as { kind?: unknown; data?: { omittedEntryIds?: unknown }; edits?: unknown };
  if (rec.kind !== REFUSAL_ROLLBACK_OMIT_KIND) return [];
  const ids = new Set<string>();
  if (Array.isArray(rec.data?.omittedEntryIds)) {
    for (const id of rec.data.omittedEntryIds) {
      if (typeof id === 'string' || typeof id === 'number') ids.add(String(id));
    }
  }
  if (Array.isArray(rec.edits)) {
    for (const e of rec.edits as Array<{ action?: unknown; target?: unknown }>) {
      if (e?.action === 'omit' && (typeof e.target === 'string' || typeof e.target === 'number')) {
        ids.add(String(e.target));
      }
    }
  }
  return [...ids];
}

export function collectRefusalRollbackOmittedIdsFromRows(
  rows: Iterable<{ record: string }>,
  into: Set<string> = new Set(),
): Set<string> {
  for (const row of rows) {
    try {
      for (const id of extractRefusalRollbackOmittedIds(JSON.parse(row.record))) into.add(id);
    } catch {
      /* ignore malformed */
    }
  }
  return into;
}

export const filterRefusalRollbackEntries = <T extends { id?: unknown; kind?: unknown }>(
  entries: readonly T[],
  omittedIds: ReadonlySet<string>,
): T[] =>
  entries.filter((e) => e.kind !== REFUSAL_ROLLBACK_OMIT_KIND && !omittedIds.has(String(e.id)));

export function reconcileWatermarkFromTurnEntries(
  entries: readonly TurnEntryLike[],
  wm: TurnMutationWatermark,
): void {
  const omitted = new Set(entries.flatMap(extractRefusalRollbackOmittedIds));
  const callArgs = new Map<string, { name: string; args: unknown }>();
  const committedIds = new Set<string>();
  for (const entry of entries) {
    if (omitted.has(String(entry.id))) continue;
    const msg = Array.isArray(entry.model)
      ? (entry.model[0] as Record<string, unknown>)
      : undefined;
    if (entry.kind === 'pi.assistant' && Array.isArray(msg?.content)) {
      for (const part of msg.content as Array<Partial<ToolCall>>) {
        if (
          part.type === 'toolCall' &&
          typeof part.id === 'string' &&
          typeof part.name === 'string'
        ) {
          callArgs.set(part.id, { name: part.name, args: part.arguments });
          if (!isReadonlyToolCall(part.name, part.arguments)) {
            wm.mutatingCallIds.add(part.id);
            wm.callNamesById.set(part.id, part.name);
          }
        }
      }
    } else if (entry.kind === 'pi.tool-result' && msg?.role === 'toolResult') {
      const tr = msg as unknown as ToolResultMessage;
      if (typeof tr.toolCallId !== 'string') continue;
      committedIds.add(tr.toolCallId);
      const rec = callArgs.get(tr.toolCallId);
      const mut =
        wm.mutatingCallIds.has(tr.toolCallId) ||
        (rec !== undefined && !isReadonlyToolCall(rec.name, rec.args)) ||
        (rec === undefined &&
          !wm.observedToolCallIds.has(tr.toolCallId) &&
          !isReadonlyToolCall(tr.toolName, undefined));
      if (mut) {
        wm.mutatingCallIds.add(tr.toolCallId);
        markWatermarkToolResultCommitted(wm, entry.id, tr.toolCallId, tr.toolName);
      }
    }
  }
  for (const callId of wm.mutatingCallIds) {
    if (committedIds.has(callId)) wm.pendingCallIds.delete(callId);
    else wm.pendingCallIds.add(callId);
  }
  wm.mutatingPending = wm.pendingCallIds.size > 0;
}

export function planRefusalTurnRollback(
  entries: readonly TurnEntryLike[],
  wm: TurnMutationWatermark,
): RefusalRollbackPlan {
  if (wm.mutatingPending) {
    return { action: 'abort-mutating-pending', preservedWriteTools: [...wm.preservedWriteTools] };
  }
  const omitted = new Set(entries.flatMap(extractRefusalRollbackOmittedIds));
  const eligible = entries.filter(
    (e) => !NON_TURN_ROLLBACK_KINDS.has(String(e.kind ?? '')) && !omitted.has(String(e.id)),
  );
  if (wm.lastMutatingToolEntryId === null) {
    return {
      action: 'omit',
      mode: 'full-readonly-turn',
      omittedEntryIds: eligible.map((e) => e.id),
      preservedWriteTools: [],
    };
  }
  let preserveThroughId = wm.lastMutatingToolEntryId;
  for (const entry of eligible) {
    if (entry.id <= preserveThroughId) continue;
    if (entry.kind === 'pi.tool-result') preserveThroughId = entry.id;
    else break;
  }
  return {
    action: 'omit',
    mode: 'post-write-tail',
    omittedEntryIds: eligible.filter((e) => e.id > preserveThroughId).map((e) => e.id),
    preservedWriteTools: [...wm.preservedWriteTools],
  };
}

export type RefusalStageKind = 'l1-same-model' | 'l2-tavern' | 'l3-fallback';

export const normalizeRefusalStage = (v: unknown): RefusalStageKind =>
  v === 'l2-tavern' || v === 'l3-fallback' ? v : 'l1-same-model';

export const reasonCodeForRefusalStage = (s: RefusalStageKind): ModelRetryReasonCode =>
  s === 'l2-tavern'
    ? 'refusal-l2-tavern-preset'
    : s === 'l3-fallback'
      ? 'refusal-l3-fallback-model'
      : 'refusal-l1-same-model';

export const streamReplacedBudgetKey = (
  d: { readonly timestamp?: number; readonly details?: unknown },
  idx: number,
): { readonly key: string; readonly stage: RefusalStageKind; readonly attempt: number } => {
  const det = (d.details ?? {}) as Record<string, unknown>;
  const stage = normalizeRefusalStage(det.stage);
  const attempt = Math.max(1, Number(det.attempt ?? idx + 1));
  return { key: `stream-replaced:${d.timestamp ?? ''}:${stage}:${attempt}:${idx}`, stage, attempt };
};

export function buildPostWriteContinuationAnchor(preservedWriteTools: readonly string[]) {
  const list = preservedWriteTools.length > 0 ? preservedWriteTools.join('、') : '写入工具';
  const msg = `前序写入工具（${list}）已落盘，严禁重复写入，请基于已有工具结果继续完成剩余步骤或回复。`;
  return { systemPromptSuffix: `\n\n[系统续接锚点] ${msg}`, continuationContent: msg };
}
