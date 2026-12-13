import type { ModelRef, NativeDialoguePorts } from '@closure/shared-contracts';

export type RecommendationExternalTurnMode = Awaited<
  ReturnType<NonNullable<NativeDialoguePorts['resolveExternalTurnMode']>>
>;

/**
 * 建议型前置预检（9.5 方法论 / 9.6 真实性）是非门槛提醒，CLI/ACP 路由严禁套用 5h 长超时。
 * 统一收紧为 15s 短预算，超时即 abort 底层请求并静默降级放行主对话。
 */
export const CLI_RECOMMENDATION_TIMEOUT_MS = 15_000;

export function resolveRecommendationTimeoutMs(
  mode: RecommendationExternalTurnMode,
  httpTimeoutMs: number,
  callerTimeoutMs?: number,
): number {
  if (callerTimeoutMs !== undefined && (!Number.isFinite(callerTimeoutMs) || callerTimeoutMs < 0))
    throw new Error('recommendation-timeout-invalid');
  const bound =
    mode === 'text-only' || mode === 'closure-tools'
      ? CLI_RECOMMENDATION_TIMEOUT_MS
      : httpTimeoutMs;
  return Math.min(callerTimeoutMs ?? bound, bound);
}

export interface RecommendationDeadlineCall {
  modelRef: ModelRef | undefined;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Main resolves the actual protocol; names/catalog labels are not route evidence. */
  resolveExternalTurnMode?: NativeDialoguePorts['resolveExternalTurnMode'];
}

export async function withRecommendationDeadline<T>(
  call: RecommendationDeadlineCall,
  httpTimeoutMs: number,
  run: (signal: AbortSignal, remainingTimeoutMs: number) => Promise<T>,
): Promise<{ value: T | undefined; timeoutMs: number; timedOut: boolean }> {
  const started = Date.now();
  call.signal?.throwIfAborted();
  // Until main has resolved a CLI route, only the HTTP/default bound is proven.
  // Route resolution itself must neither outlive Stop nor hang before the timer.
  let timeoutMs = resolveRecommendationTimeoutMs(undefined, httpTimeoutMs, call.timeoutMs);
  if (timeoutMs <= 0) return { value: undefined, timeoutMs, timedOut: true };
  const controller = new AbortController();
  const timeout = Symbol('recommendation-timeout'),
    cancelled = Symbol('recommendation-cancelled');
  let expire!: (value: typeof timeout) => void, cancel!: (value: typeof cancelled) => void;
  const timeoutPromise = new Promise<typeof timeout>((resolve) => {
    expire = resolve;
  });
  const cancelledPromise = new Promise<typeof cancelled>((resolve) => {
    cancel = resolve;
  });
  const onAbort = () => {
    controller.abort(call.signal?.reason);
    cancel(cancelled);
  };
  call.signal?.addEventListener('abort', onAbort, { once: true });
  const onTimeout = () => {
    controller.abort(new DOMException('Recommendation deadline exceeded', 'AbortError'));
    expire(timeout);
  };
  let timer = setTimeout(onTimeout, timeoutMs);
  try {
    if (call.signal?.aborted) onAbort();
    const resolveAndRun = async () => {
      const mode = call.resolveExternalTurnMode
        ? await call.resolveExternalTurnMode(call.modelRef, false)
        : undefined;
      if (controller.signal.aborted) return undefined;
      timeoutMs = resolveRecommendationTimeoutMs(mode, httpTimeoutMs, call.timeoutMs);
      clearTimeout(timer);
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining <= 0) {
        onTimeout();
        return undefined;
      }
      timer = setTimeout(onTimeout, remaining);
      return run(controller.signal, remaining);
    };
    const value = await Promise.race([resolveAndRun(), timeoutPromise, cancelledPromise]);
    return {
      value:
        value === timeout || value === cancelled || controller.signal.aborted ? undefined : value,
      timeoutMs,
      timedOut: value === timeout,
    };
  } finally {
    clearTimeout(timer);
    call.signal?.removeEventListener('abort', onAbort);
  }
}

export function isRecommendationControlFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const reason = error.message
    .replace(/^pi (?:one-shot|operation):\s*/, '')
    .replace(/^unanswered: faulted: model request admission denied:\s*/, '');
  return (
    error.name === 'AbortError' ||
    reason === 'unanswered: aborted' ||
    /^(?:native-|admission-|authority-|turn-parent-|run-budget-|cli-observed-|aborted$)/.test(
      reason,
    )
  );
}
