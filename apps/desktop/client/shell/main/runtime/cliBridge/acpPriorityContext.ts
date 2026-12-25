import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import type { AgentRunPhaseEvent, CliTurnCallbacks } from '@closure/shared-contracts';
import {
  currentRunPhaseObserver,
  emitConversationRetry,
  emitConversationRunPhase,
  notifyRunPhaseEvent,
  type RunPhaseObserverContext,
} from '@closure/shell-core/model/runPhaseContext';
import {
  currentModelRetryObserver,
  type ModelRetryObserverContext,
} from '@closure/shell-core/model/modelRetryContext';

export type ExplicitAcpPriorityHint = 'P1' | 'P2';

const priorityHintStorage = new AsyncLocalStorage<ExplicitAcpPriorityHint>();
const priorityHintByRequest = new Map<
  string,
  { priority: ExplicitAcpPriorityHint; refs: number }
>();

function normalizeProjectKey(projectPath: string): string {
  const resolved = path.resolve(projectPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function makeRequestHintKey(projectPath: string, requestId: string): string {
  return `${normalizeProjectKey(projectPath)}\0${requestId}`;
}

export async function withAcpTurnPriorityHint<T>(
  input: {
    readonly projectPath: string;
    readonly requestId: string;
    readonly priority: ExplicitAcpPriorityHint;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const key = makeRequestHintKey(input.projectPath, input.requestId);
  const existing = priorityHintByRequest.get(key);
  if (existing) {
    existing.refs += 1;
    existing.priority = input.priority;
  } else {
    priorityHintByRequest.set(key, { priority: input.priority, refs: 1 });
  }
  try {
    return await priorityHintStorage.run(input.priority, fn);
  } finally {
    const current = priorityHintByRequest.get(key);
    if (current) {
      current.refs -= 1;
      if (current.refs <= 0) priorityHintByRequest.delete(key);
    }
  }
}

export function lookupAcpTurnPriorityHint(
  projectPath: string | undefined,
  requestId: string,
): ExplicitAcpPriorityHint | undefined {
  if (projectPath) {
    const entry = priorityHintByRequest.get(makeRequestHintKey(projectPath, requestId));
    if (entry) return entry.priority;
  }
  return priorityHintStorage.getStore();
}

export function resetAcpPriorityHintsForTest(): void {
  priorityHintByRequest.clear();
}

const runPhaseCallbacksByTurn = new WeakMap<
  CliTurnCallbacks,
  (event: AgentRunPhaseEvent) => void
>();

export function attachRunPhaseCallback(
  callbacks: CliTurnCallbacks,
  onRunPhase: ((event: AgentRunPhaseEvent) => void) | undefined,
): void {
  if (onRunPhase) runPhaseCallbacksByTurn.set(callbacks, onRunPhase);
}

export function getRunPhaseCallback(
  callbacks: CliTurnCallbacks | undefined,
): ((event: AgentRunPhaseEvent) => void) | undefined {
  return callbacks ? runPhaseCallbacksByTurn.get(callbacks) : undefined;
}

export function emitCliRunPhase(
  callbacks: CliTurnCallbacks | undefined,
  event: AgentRunPhaseEvent,
): void {
  const explicit = getRunPhaseCallback(callbacks);
  if (explicit) {
    try {
      explicit(event);
    } catch {}
    return;
  }
  notifyRunPhaseEvent(event);
}

export interface CapturedRuntimeObservers {
  readonly retryObserver?: ModelRetryObserverContext;
  readonly runPhaseObserver?: RunPhaseObserverContext;
}

export function captureRuntimeObservers(): CapturedRuntimeObservers {
  return {
    retryObserver: currentModelRetryObserver(),
    runPhaseObserver: currentRunPhaseObserver(),
  };
}

export type ExternalTurnRuntimeCallbacks = CliTurnCallbacks & {
  readonly onAttemptDiscarded?: () => void;
};

export function wireExternalTurnRuntimeCallbacks(
  callbacks: ExternalTurnRuntimeCallbacks,
  conversationId: string,
  observers?: CapturedRuntimeObservers,
): ExternalTurnRuntimeCallbacks {
  const wired: ExternalTurnRuntimeCallbacks = {
    ...callbacks,
    onRetry: (event) => emitConversationRetry(conversationId, event, observers?.retryObserver),
  };
  attachRunPhaseCallback(wired, (event) =>
    emitConversationRunPhase(conversationId, event, observers?.runPhaseObserver),
  );
  return wired;
}
