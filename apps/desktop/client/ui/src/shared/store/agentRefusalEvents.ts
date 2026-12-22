import type { ModelRetryReasonCode, ModelRetryStatusEvent } from '@closure/shared-contracts';
import type {
  AgentMessage,
  AgentStreamReplacedData,
  AgentTurnRollbackData,
  RefusalLadderStage,
} from '../api/agentTypes';
import { setSessionModelRetry } from './agentModelRetry';
import { noteSessionRunActivity } from './agentRunPhaseTracker';
import { clearStreamingPlaceholderBuffer } from './agentStreamBuffer';

export function refusalStageToReasonCode(stage: RefusalLadderStage): ModelRetryReasonCode {
  if (stage === 'l1-same-model') return 'refusal-l1-same-model';
  if (stage === 'l2-tavern') return 'refusal-l2-tavern-preset';
  return 'refusal-l3-fallback-model';
}

export function buildStreamReplacedRetryEvent(
  data: AgentStreamReplacedData,
  nowMs = Date.now(),
): ModelRetryStatusEvent {
  return {
    attempt: data.attempt,
    maxRetries: data.maxAttempts,
    delayMs: 0,
    nextRetryAt: nowMs,
    reasonCode: refusalStageToReasonCode(data.stage),
    ...(data.reason ? { detail: data.reason } : {}),
  };
}

export function buildTurnRollbackRetryEvent(
  data: AgentTurnRollbackData,
  nowMs = Date.now(),
): ModelRetryStatusEvent {
  const preserved = data.preservedWriteTools.filter((t) => t.trim().length > 0);
  return {
    attempt: 1,
    maxRetries: 1,
    delayMs: 0,
    nextRetryAt: nowMs,
    reasonCode: 'refusal-turn-rollback',
    ...(preserved.length > 0 ? { detail: preserved.join(', ') } : {}),
  };
}

/** Filters rolled-back messages by `nativeEntryId` or `id`; returns original reference when unchanged. */
export function applyTurnRollbackToMessages(
  messages: AgentMessage[],
  rollbackEntryIds: readonly string[],
): AgentMessage[] {
  if (rollbackEntryIds.length === 0 || messages.length === 0) return messages;
  const targets = new Set(rollbackEntryIds);
  const next = messages.filter(
    (msg) =>
      !targets.has(msg.id) && !(msg.nativeEntryId !== undefined && targets.has(msg.nativeEntryId)),
  );
  return next.length === messages.length ? messages : next;
}

type RefusalEventState = {
  agentSessionId: string | null;
  agentMessages: AgentMessage[];
  modelRetryBySession?: Record<string, ModelRetryStatusEvent>;
};

type RefusalEventStore<S extends RefusalEventState> = {
  getState: () => S;
  setState: (partial: Partial<S> | ((state: S) => Partial<S>)) => void;
};

export function handleRefusalStreamEvent<S extends RefusalEventState>(
  store: RefusalEventStore<S>,
  sid: string,
  isActiveView: boolean,
  event:
    | { type: 'stream_replaced'; data: AgentStreamReplacedData }
    | { type: 'turn_rollback'; data: AgentTurnRollbackData },
): void {
  if (event.type === 'stream_replaced') {
    clearStreamingPlaceholderBuffer(store, sid, event.data.messageId);
    setSessionModelRetry(store, sid, buildStreamReplacedRetryEvent(event.data));
  } else {
    clearStreamingPlaceholderBuffer(store, sid);
    if (isActiveView && event.data.rollbackEntryIds.length > 0) {
      store.setState((s) => {
        const next = applyTurnRollbackToMessages(s.agentMessages, event.data.rollbackEntryIds);
        return next === s.agentMessages
          ? ({} as Partial<S>)
          : ({ agentMessages: next } as Partial<S>);
      });
    }
    setSessionModelRetry(store, sid, buildTurnRollbackRetryEvent(event.data));
  }
  noteSessionRunActivity(sid, {
    ensureActive: true,
    phaseFallback: { phase: 'retrying', startedAtMs: Date.now() },
  });
}
