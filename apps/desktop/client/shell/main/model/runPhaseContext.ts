import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  AgentRunPhaseEvent,
  ModelRetryStatusEvent,
  PiNativeTurnEvent,
} from '@closure/shared-contracts';
import {
  currentModelRetryObserver,
  notifyModelRetryEvent,
  runWithModelRetryObserver,
  type ModelRetryObserverContext,
} from './modelRetryContext';

export interface RunPhaseObserverContext {
  readonly targetId?: string;
  readonly onRunPhase: (event: AgentRunPhaseEvent) => void;
}

const runPhaseObserverStorage = new AsyncLocalStorage<RunPhaseObserverContext | undefined>();

export const runWithRunPhaseObserver = <T>(observer: RunPhaseObserverContext, fn: () => T): T =>
  runPhaseObserverStorage.run(observer, fn);
export const runWithoutRunPhaseObserver = <T>(fn: () => T): T =>
  runPhaseObserverStorage.run(undefined, fn);
export const currentRunPhaseObserver = (): RunPhaseObserverContext | undefined =>
  runPhaseObserverStorage.getStore();
export function notifyRunPhaseEvent(
  event: AgentRunPhaseEvent,
  explicitCallback?: (event: AgentRunPhaseEvent) => void,
): void {
  const ambient = runPhaseObserverStorage.getStore();
  if (explicitCallback)
    try {
      explicitCallback(event);
    } catch {}
  if (ambient && ambient.onRunPhase !== explicitCallback)
    try {
      ambient.onRunPhase(event);
    } catch {}
}

export interface ConversationRuntimeSink {
  readonly onEvent: (event: PiNativeTurnEvent) => void;
  readonly retryObserver?: ModelRetryObserverContext;
  readonly runPhaseObserver?: RunPhaseObserverContext;
}

const conversationRuntimeSinks = new Map<string, Set<ConversationRuntimeSink>>();

export function registerConversationRuntimeSink(
  conversationId: string,
  onEvent: (event: PiNativeTurnEvent) => void,
): () => void {
  const sink: ConversationRuntimeSink = {
    onEvent,
    retryObserver: currentModelRetryObserver(),
    runPhaseObserver: currentRunPhaseObserver(),
  };
  const bucket = conversationRuntimeSinks.get(conversationId) ?? new Set<ConversationRuntimeSink>();
  conversationRuntimeSinks.set(conversationId, bucket);
  bucket.add(sink);
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    bucket.delete(sink);
    if (bucket.size === 0) conversationRuntimeSinks.delete(conversationId);
  };
}
const enrichRetry = (
  event: ModelRetryStatusEvent,
  obs?: ModelRetryObserverContext,
): ModelRetryStatusEvent =>
  !obs
    ? event
    : {
        ...event,
        ...(event.scope === undefined && obs.scope !== undefined ? { scope: obs.scope } : {}),
        ...(event.targetId === undefined && obs.targetId !== undefined
          ? { targetId: obs.targetId }
          : {}),
      };

export function emitConversationRetry(
  conversationId: string,
  event: ModelRetryStatusEvent,
  fallback?: ModelRetryObserverContext,
): void {
  const notified = new Set<(e: ModelRetryStatusEvent) => void>();
  for (const sink of conversationRuntimeSinks.get(conversationId) ?? []) {
    const enriched = enrichRetry(event, sink.retryObserver);
    try {
      sink.onEvent({ kind: 'model_retry', retry: enriched });
    } catch {}
    if (sink.retryObserver && !notified.has(sink.retryObserver.onRetry)) {
      notified.add(sink.retryObserver.onRetry);
      try {
        sink.retryObserver.onRetry(enriched);
      } catch {}
    }
  }
  if (fallback && !notified.has(fallback.onRetry)) {
    try {
      fallback.onRetry(enrichRetry(event, fallback));
    } catch {}
  } else if (notified.size === 0) {
    notifyModelRetryEvent(event);
  }
}

export function runWithGuardedChatObservers<T>(
  options: {
    readonly targetId: string;
    readonly signal: AbortSignal;
    readonly isTerminated: () => boolean;
    readonly sendEvent: (
      event:
        | { readonly type: 'run_phase'; readonly data: AgentRunPhaseEvent }
        | { readonly type: 'model_retry'; readonly data: ModelRetryStatusEvent },
    ) => void;
  },
  fn: () => T,
): T {
  const isClosed = () => options.isTerminated() || options.signal.aborted;
  return runWithRunPhaseObserver(
    {
      targetId: options.targetId,
      onRunPhase: (phase) => {
        if (!isClosed()) options.sendEvent({ type: 'run_phase', data: phase });
      },
    },
    () =>
      runWithModelRetryObserver(
        {
          scope: 'chat',
          targetId: options.targetId,
          onRetry: (retry) => {
            if (!isClosed()) options.sendEvent({ type: 'model_retry', data: retry });
          },
        },
        fn,
      ),
  );
}

export function emitConversationRunPhase(
  conversationId: string,
  event: AgentRunPhaseEvent,
  fallback?: RunPhaseObserverContext,
): void {
  const sinks = conversationRuntimeSinks.get(conversationId);
  if (sinks && sinks.size > 0) {
    for (const sink of sinks) {
      try {
        sink.onEvent({ kind: 'run_phase', phase: event });
      } catch {}
    }
    return;
  }
  if (fallback) notifyRunPhaseEvent(event, fallback.onRunPhase);
  else notifyRunPhaseEvent(event);
}
