import { useEffect, useRef } from 'react';

export const SOURCE_UPDATE_AUTO_POLL_INTERVAL_MS = 5000;

export function shouldAutoPollSourceUpdates(params: {
  readonly projectPath: string | undefined;
  readonly viewState: string | undefined;
  readonly latestResumeState: string | undefined;
  readonly hasRunningGoal: boolean;
  readonly hasRunningTask: boolean;
  readonly busy: boolean;
  readonly error: string | null;
}): boolean {
  if (!params.projectPath) return false;
  return (
    params.viewState === 'running' ||
    params.latestResumeState === 'unfinished' ||
    params.hasRunningGoal ||
    params.hasRunningTask ||
    params.busy ||
    params.error === 'reconcileInProgress'
  );
}

export interface UseSourceUpdateAutoPollOptions {
  readonly active: boolean;
  readonly intervalMs?: number;
  readonly onTick: () => void | Promise<unknown>;
}

/**
 * Self-scheduling timeout poller for active source-update tasks.
 * Never uses `setInterval`; skips overlapping ticks while a previous refresh
 * promise is still pending, and cancels immediately on idle or unmount.
 */
export function useSourceUpdateAutoPoll({
  active,
  intervalMs = SOURCE_UPDATE_AUTO_POLL_INTERVAL_MS,
  onTick,
}: UseSourceUpdateAutoPollOptions): void {
  const onTickRef = useRef(onTick);
  onTickRef.current = onTick;

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let inFlight = false;
    let timerId: number | undefined;

    const scheduleNext = () => {
      if (cancelled) return;
      timerId = window.setTimeout(() => {
        timerId = undefined;
        if (cancelled) return;
        if (inFlight) {
          scheduleNext();
          return;
        }
        inFlight = true;
        Promise.resolve()
          .then(() => onTickRef.current())
          .catch(() => {
            // Tick handlers own their own error state; keep polling alive while active.
          })
          .finally(() => {
            inFlight = false;
            scheduleNext();
          });
      }, intervalMs);
    };

    scheduleNext();
    return () => {
      cancelled = true;
      if (timerId !== undefined) {
        window.clearTimeout(timerId);
        timerId = undefined;
      }
    };
  }, [active, intervalMs]);
}
