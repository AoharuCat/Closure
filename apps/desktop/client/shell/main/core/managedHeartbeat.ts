/**
 * Managed elapsed-progress heartbeat timer with AbortSignal cleanup and `unref()`
 * so background progress ticks never leak or block main-process shutdown.
 */
export interface ManagedHeartbeat {
  stop(): void;
}

export function createManagedHeartbeat(
  intervalMs: number,
  onTick: () => void,
  signal?: AbortSignal,
): ManagedHeartbeat {
  if (signal?.aborted) {
    return { stop() {} };
  }
  let stopped = false;
  // interval-guard-allow: distill elapsed progress heartbeat
  const timer = setInterval(() => {
    if (stopped || signal?.aborted) {
      stop();
      return;
    }
    onTick();
  }, intervalMs);
  timer.unref?.();

  const onAbort = () => stop();
  signal?.addEventListener('abort', onAbort, { once: true });

  function stop(): void {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    signal?.removeEventListener('abort', onAbort);
  }

  return { stop };
}
