import type {
  ModelRetryStatusEvent,
  PiNativeToolExecute,
  PiNativeTurnEvent,
} from '@closure/shared-contracts';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type {
  ContextEdit,
  Conversation,
  Cursor,
  EntryId,
  EntryRecord,
} from '@earendil-works/pi-durable';
import { flushProjectBackupNowViaHook } from '@closure/shell-core/core/backupHooks';
import { registerPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import {
  canConsumeRefusalRetry,
  consumeRefusalRetry,
  createRefusalRetryBudget,
  type RefusalRetryBudget,
  type RefusalRetryStage,
} from '@closure/creative-domains/runtime/tavernCompat/carrier/carrierTypes';
import {
  REFUSAL_ROLLBACK_OMIT_KIND,
  buildPostWriteContinuationAnchor,
  collectRefusalRollbackOmittedIdsFromRows,
  createTurnMutationWatermark,
  extractRefusalRollbackOmittedIds,
  isLikelyReadonlyToolName,
  isReadonlyToolCall,
  markWatermarkMutatingStart,
  markWatermarkToolResultCommitted,
  normalizeRefusalStage,
  planRefusalTurnRollback,
  reasonCodeForRefusalStage,
  reconcileWatermarkFromTurnEntries,
  streamReplacedBudgetKey,
  type TurnEntryLike,
  type TurnMutationWatermark,
} from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/refusalTurnRollback';
import type { ProjectHostState, TurnOutcome } from './types/internalHostState';

export { isLikelyReadonlyToolName, isReadonlyToolCall };
registerPiDurableHostPorts({ isReadonlyToolCall });

const STREAM_REPLACED_DIAG_TYPE = 'closure.stream-replaced';
const hostWatermarks = new WeakMap<ProjectHostState, Map<string, TurnMutationWatermark>>();
const hostBudgets = new WeakMap<
  ProjectHostState,
  Map<string, { budget: RefusalRetryBudget; seen: Set<string>; emittedRollbacks: Set<string> }>
>();
const hostMap = <T>(store: WeakMap<ProjectHostState, Map<string, T>>, host: ProjectHostState) => {
  let map = store.get(host);
  if (!map) store.set(host, (map = new Map()));
  return map;
};

export function wrapPreWriteBackupExecutor(params: {
  readonly projectPath: string;
  readonly permissionMode?: string;
  readonly resolvePermissionMode?: () => string | undefined | Promise<string | undefined>;
  readonly executeTool: PiNativeToolExecute;
}): PiNativeToolExecute {
  const { projectPath, permissionMode, resolvePermissionMode, executeTool } = params;
  let checkpointPromise: Promise<void> | undefined;
  return async (call) => {
    if (!isReadonlyToolCall(call.toolName, call.args) && call.toolName !== 'ask_author') {
      const liveMode = resolvePermissionMode ? await resolvePermissionMode() : permissionMode;
      if (liveMode === 'execution' || liveMode === 'auto') {
        checkpointPromise ??= flushProjectBackupNowViaHook(
          projectPath,
          `写前检查点 · ${call.toolName}`,
        ).catch(() => undefined);
        await checkpointPromise;
      }
    }
    return executeTool(call);
  };
}

export function wrapTurnMutationWatermarkExecutor(
  host: ProjectHostState,
  conversationId: string,
  executeTool: PiNativeToolExecute,
): PiNativeToolExecute {
  return async (call) => {
    const wm = hostWatermarks.get(host)?.get(conversationId);
    if (wm) {
      wm.observedToolCallIds.add(call.callId);
      if (!isReadonlyToolCall(call.toolName, call.args)) {
        markWatermarkMutatingStart(wm, call.callId, call.toolName);
      }
    }
    return executeTool(call);
  };
}

export function recordCommittedToolResultOnHost(
  host: ProjectHostState,
  conversationId: string,
  entryId: number,
  callId: string,
  toolName: string,
): void {
  const wm = hostWatermarks.get(host)?.get(conversationId);
  if (wm) markWatermarkToolResultCommitted(wm, entryId, callId, toolName);
}

export async function queryRefusalRollbackOmittedIds(
  host: ProjectHostState,
  conversationId: string,
  extraEntries: readonly unknown[] = [],
): Promise<Set<string>> {
  const omitted = new Set<string>();
  const visited = new Set<number>();
  let current: number | undefined = Number(conversationId);
  while (
    current !== undefined &&
    Number.isSafeInteger(current) &&
    visited.size < 64 &&
    !visited.has(current)
  ) {
    visited.add(current);
    const rows = await host.runtime.adapter.all<{ record: string }>(
      `SELECT record FROM entries WHERE conversation_id = ? AND json_extract(record, '$.kind') = ?`,
      current,
      REFUSAL_ROLLBACK_OMIT_KIND,
    );
    collectRefusalRollbackOmittedIdsFromRows(rows, omitted);
    const convRow: { record: string } | undefined = await host.runtime.adapter.get<{
      record: string;
    }>('SELECT record FROM conversations WHERE id = ?', current);
    current = undefined;
    if (convRow) {
      try {
        const parsed = JSON.parse(convRow.record) as { parent?: { conversationId?: unknown } };
        const pid: number = Number(parsed?.parent?.conversationId);
        if (Number.isSafeInteger(pid)) current = pid;
      } catch {
        /* ignore malformed parent */
      }
    }
  }
  for (const e of extraEntries)
    for (const id of extractRefusalRollbackOmittedIds(e)) omitted.add(id);
  return omitted;
}

export async function readFilteredNativeHistoryPage(params: {
  readonly host: ProjectHostState;
  readonly conversation: Conversation;
  readonly conversationId: string;
  readonly limit: number;
  readonly initialCursor: Cursor | undefined;
  readonly abort?: AbortSignal;
  readonly filterVisibility: (chronological: readonly EntryRecord[]) => readonly EntryRecord[];
  readonly filterOmitted: (
    entries: readonly EntryRecord[],
    omittedIds: ReadonlySet<string>,
  ) => EntryRecord[];
}): Promise<
  | { readonly aborted: true }
  | { readonly aborted: false; readonly entries: EntryRecord[]; readonly next: Cursor | undefined }
> {
  const omittedIds = await queryRefusalRollbackOmittedIds(params.host, params.conversationId);
  const collected: EntryRecord[] = [];
  let cursor: Cursor | undefined = params.initialCursor;
  let next: Cursor | undefined;
  while (collected.length < params.limit) {
    if (params.abort?.aborted) return { aborted: true };
    const batchLimit = Math.max(1, params.limit - collected.length);
    const page = await params.conversation.entries({}, batchLimit, cursor, params.host.context);
    if (params.abort?.aborted) return { aborted: true };
    for (const item of page.items)
      for (const id of extractRefusalRollbackOmittedIds(item)) omittedIds.add(id);
    const visibleBatch = params.filterOmitted(
      params.filterVisibility([...page.items].reverse()),
      omittedIds,
    );
    if (visibleBatch.length > 0) collected.unshift(...visibleBatch);
    next = page.next;
    if (!next || (cursor !== undefined && next.after === cursor.after)) break;
    cursor = next;
  }
  return { aborted: false, entries: collected, next };
}

function debitSharedBudget(
  host: ProjectHostState,
  convId: string,
  key: string,
  stage: RefusalRetryStage,
): void {
  const slot = hostBudgets.get(host)?.get(convId);
  if (!slot || slot.seen.has(key)) return;
  slot.seen.add(key);
  consumeRefusalRetry(slot.budget, stage);
}

function emitTurnRollbackOnce(params: {
  readonly host: ProjectHostState;
  readonly conversationId: string;
  readonly dedupKey: string;
  readonly rollbackEvent: Extract<PiNativeTurnEvent, { kind: 'turn_rollback' }>;
  readonly retryEvent: ModelRetryStatusEvent;
  readonly onEvent: (event: PiNativeTurnEvent) => void;
  readonly notifyRetry: (event: ModelRetryStatusEvent) => void;
}): void {
  const slot = hostBudgets.get(params.host)?.get(params.conversationId);
  if (slot) {
    if (slot.emittedRollbacks.has(params.dedupKey)) return;
    slot.emittedRollbacks.add(params.dedupKey);
  }
  params.onEvent(params.rollbackEvent);
  params.onEvent({ kind: 'model_retry', retry: params.retryEvent });
  params.notifyRetry(params.retryEvent);
}

export function createProjectionRefusalObserver(params: {
  host: ProjectHostState;
  conversationId: string;
  now: () => number;
  onEvent: (event: PiNativeTurnEvent) => void;
  notifyRetry: (event: ModelRetryStatusEvent) => void;
  resetStreamForReplacement: () => string;
  clearStreamState: () => void;
}) {
  let seenReplaceCount = 0;
  const emitRetry = (retry: ModelRetryStatusEvent) => {
    params.onEvent({ kind: 'model_retry', retry });
    params.notifyRetry(retry);
  };
  return {
    resetReplaceCounter: () => {
      seenReplaceCount = 0;
    },
    handleCommittedEntry(entry: EntryRecord): boolean {
      if (entry.kind !== REFUSAL_ROLLBACK_OMIT_KIND) return false;
      params.clearStreamState();
      seenReplaceCount = 0;
      const d =
        entry.data && typeof entry.data === 'object' ? (entry.data as Record<string, unknown>) : {};
      const dedupKey =
        typeof d.turnRequestId === 'string' && d.turnRequestId.length > 0
          ? `req:${d.turnRequestId}`
          : `entry:${String(entry.id)}`;
      emitTurnRollbackOnce({
        host: params.host,
        conversationId: params.conversationId,
        dedupKey,
        rollbackEvent: {
          kind: 'turn_rollback',
          rollbackEntryIds: extractRefusalRollbackOmittedIds(entry),
          mode: d.mode === 'post-write-tail' ? 'post-write-tail' : 'full-readonly-turn',
          preservedWriteTools: Array.isArray(d.preservedWriteTools)
            ? d.preservedWriteTools.filter((x): x is string => typeof x === 'string')
            : [],
          nextStage: normalizeRefusalStage(d.retryStage),
        },
        retryEvent: {
          attempt: Math.max(1, Number(d.attempt ?? 1)),
          maxRetries: Math.max(1, Number(d.maxAttempts ?? 1)),
          delayMs: 0,
          nextRetryAt: params.now(),
          reasonCode: 'refusal-turn-rollback',
        },
        onEvent: params.onEvent,
        notifyRetry: params.notifyRetry,
      });
      return true;
    },
    observePartialDiagnostics(partial: AssistantMessage, _genKey: string): void {
      const diags = (partial.diagnostics ?? []).filter((d) => d.type === STREAM_REPLACED_DIAG_TYPE);
      for (let i = seenReplaceCount; i < diags.length; i += 1) {
        const d = diags[i]!;
        const det = (d.details ?? {}) as Record<string, unknown>;
        const { key, stage, attempt } = streamReplacedBudgetKey(d, i);
        const maxAttempts = Math.max(attempt, Number(det.maxAttempts ?? 1));
        debitSharedBudget(params.host, params.conversationId, key, stage);
        const messageId = params.resetStreamForReplacement();
        params.onEvent({
          kind: 'stream_replaced',
          messageId,
          stage,
          reason: typeof det.reason === 'string' ? det.reason : 'safety_refusal',
          attempt,
          maxAttempts,
        });
        params.onEvent({ kind: 'assistant_start', messageId });
        emitRetry({
          attempt,
          maxRetries: maxAttempts,
          delayMs: 0,
          nextRetryAt: params.now(),
          reasonCode: reasonCodeForRefusalStage(stage),
        });
      }
      seenReplaceCount = diags.length;
    },
    syncCommittedAssistantDiagnostics(_entryId: string, message: AssistantMessage): void {
      (message.diagnostics ?? [])
        .filter((d) => d.type === STREAM_REPLACED_DIAG_TYPE)
        .forEach((d, idx) => {
          const { key, stage } = streamReplacedBudgetKey(d, idx);
          debitSharedBudget(params.host, params.conversationId, key, stage);
        });
    },
  };
}

async function submitOmitRecord(
  conversation: Conversation,
  context: ProjectHostState['context'],
  payload: {
    mode: 'full-readonly-turn' | 'post-write-tail';
    turnRequestId: string;
    omittedEntryIds: readonly number[];
    preservedWriteTools: readonly string[];
    retryStage: RefusalRetryStage;
    attempt: number;
    maxAttempts: number;
    reason: string;
  },
): Promise<void> {
  const sub = await conversation.submit(
    {
      type: 'write',
      entry: {
        kind: REFUSAL_ROLLBACK_OMIT_KIND,
        data: {
          version: 1,
          ...payload,
          preservedWriteTools: [...payload.preservedWriteTools],
          omittedEntryIds: payload.omittedEntryIds.map(String),
        },
        edits: payload.omittedEntryIds.map(
          (id): ContextEdit => ({ target: id as EntryId, action: 'omit' }),
        ),
      },
    },
    context,
  );
  await sub.wait(context);
}

export interface RefusalRollbackRunInput {
  host: ProjectHostState;
  conversation: Conversation;
  conversationId: string;
  baseRequestId: string;
  abort: AbortSignal;
  now: () => number;
  onEvent: (event: PiNativeTurnEvent) => void;
  notifyRetry: (event: ModelRetryStatusEvent) => void;
  policy: { readonly enabled: boolean; readonly sameModelRetries: number };
  isHostClosingOrClosed: () => boolean;
  isEnhancedPrivateStaging: () => boolean;
  hasEnhancedFallbackArmed: boolean;
  safetyRefusalFallbackConversations: Set<string>;
  isNativeSafetyRefusalOutcome: (
    h: ProjectHostState,
    c: string,
    o: TurnOutcome,
  ) => Promise<boolean>;
  finishTurn: (requestId: string, status: TurnOutcome['status']) => Promise<boolean>;
  executeAttempt: (a: {
    requestId: string;
    attemptIndex: number;
    postWriteAnchor?: { readonly systemPromptSuffix: string; readonly continuationContent: string };
  }) => Promise<TurnOutcome>;
}

export async function runTurnWithRefusalRollback(
  ctx: RefusalRollbackRunInput,
): Promise<TurnOutcome> {
  const budget = createRefusalRetryBudget(ctx.policy.sameModelRetries);
  const watermark = createTurnMutationWatermark();
  const wmMap = hostMap(hostWatermarks, ctx.host);
  const budgetMap = hostMap(hostBudgets, ctx.host);
  wmMap.set(ctx.conversationId, watermark);
  budgetMap.set(ctx.conversationId, { budget, seen: new Set(), emittedRollbacks: new Set() });
  const latestId = async () =>
    (
      await ctx.host.runtime.adapter.get<{ id: number | null }>(
        'SELECT MAX(id) AS id FROM entries WHERE conversation_id = ?',
        Number(ctx.conversationId),
      )
    )?.id ?? 0;
  const turnStartId = await latestId();
  let attemptIndex = 0;
  let currentReqId = ctx.baseRequestId;
  let postWriteAnchor: ReturnType<typeof buildPostWriteContinuationAnchor> | undefined;
  try {
    for (;;) {
      const canRetryNext =
        !ctx.hasEnhancedFallbackArmed &&
        ctx.policy.enabled &&
        !ctx.isEnhancedPrivateStaging() &&
        canConsumeRefusalRetry(budget, 'l1-same-model');
      if (ctx.hasEnhancedFallbackArmed || canRetryNext)
        ctx.safetyRefusalFallbackConversations.add(ctx.conversationId);
      else ctx.safetyRefusalFallbackConversations.delete(ctx.conversationId);
      const outcome = await ctx.executeAttempt({
        requestId: currentReqId,
        attemptIndex,
        postWriteAnchor,
      });
      if (
        ctx.abort.aborted ||
        outcome.status === 'aborted' ||
        ctx.isHostClosingOrClosed() ||
        !(await ctx.isNativeSafetyRefusalOutcome(ctx.host, ctx.conversationId, outcome)) ||
        !ctx.policy.enabled ||
        ctx.isEnhancedPrivateStaging() ||
        ctx.hasEnhancedFallbackArmed
      ) {
        return outcome;
      }
      if (!canConsumeRefusalRetry(budget, 'l1-same-model')) {
        return outcome;
      }
      const rows = await ctx.host.runtime.adapter.all<{ id: number; record: string }>(
        'SELECT id, record FROM entries WHERE conversation_id = ? AND id > ? ORDER BY id ASC',
        Number(ctx.conversationId),
        turnStartId,
      );
      const entries: TurnEntryLike[] = rows.map((r) => {
        try {
          return { ...(JSON.parse(r.record) as Record<string, unknown>), id: r.id };
        } catch {
          return { id: r.id };
        }
      });
      reconcileWatermarkFromTurnEntries(entries, watermark);
      const plan = planRefusalTurnRollback(entries, watermark);
      if (plan.action === 'abort-mutating-pending') {
        await ctx.finishTurn(currentReqId, 'error');
        return { status: 'error', error: 'refusal-rollback-blocked:mutating-tool-pending' };
      }
      consumeRefusalRetry(budget, 'l1-same-model');
      attemptIndex += 1;
      await submitOmitRecord(ctx.conversation, ctx.host.context, {
        mode: plan.mode,
        turnRequestId: currentReqId,
        omittedEntryIds: plan.omittedEntryIds,
        preservedWriteTools: plan.preservedWriteTools,
        retryStage: 'l1-same-model',
        attempt: attemptIndex,
        maxAttempts: budget.sameModelMax,
        reason: outcome.error ?? 'safety-refusal',
      });
      await ctx.finishTurn(currentReqId, 'error');
      emitTurnRollbackOnce({
        host: ctx.host,
        conversationId: ctx.conversationId,
        dedupKey: `req:${currentReqId}`,
        rollbackEvent: {
          kind: 'turn_rollback',
          rollbackEntryIds: plan.omittedEntryIds.map(String),
          mode: plan.mode,
          preservedWriteTools: plan.preservedWriteTools,
          nextStage: 'l1-same-model',
        },
        retryEvent: {
          attempt: attemptIndex,
          maxRetries: budget.sameModelMax,
          delayMs: 0,
          nextRetryAt: ctx.now(),
          reasonCode: 'refusal-turn-rollback',
        },
        onEvent: ctx.onEvent,
        notifyRetry: ctx.notifyRetry,
      });
      currentReqId = `${ctx.baseRequestId}#refusal-${attemptIndex}`;
      postWriteAnchor =
        plan.mode === 'post-write-tail'
          ? buildPostWriteContinuationAnchor(plan.preservedWriteTools)
          : undefined;
    }
  } finally {
    wmMap.delete(ctx.conversationId);
    budgetMap.delete(ctx.conversationId);
    ctx.safetyRefusalFallbackConversations.delete(ctx.conversationId);
  }
}
