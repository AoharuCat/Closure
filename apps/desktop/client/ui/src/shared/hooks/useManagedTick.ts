import { useEffect, useRef } from 'react';

/**
 * Shared visibility-aware periodic tick hook for UI clocks, countdowns, and live previews.
 * Suspends ticks while `document.hidden` is true and fires an optional catch-up tick on return.
 */
export function useManagedTick(
  intervalMs: number,
  enabled: boolean,
  onTick: () => void,
  options?: { catchUpOnVisible?: boolean },
): void {
  const onTickRef = useRef(onTick);
  onTickRef.current = onTick;
  const catchUp = options?.catchUpOnVisible ?? true;

  useEffect(() => {
    if (!enabled || intervalMs <= 0 || typeof window === 'undefined') return;
    let timer: ReturnType<typeof window.setInterval> | null = null;

    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };
    const start = () => {
      if (timer !== null) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      // interval-guard-allow: shared visibility-aware UI clock
      timer = window.setInterval(() => {
        onTickRef.current();
      }, intervalMs);
    };
    const handleVisibility = () => {
      if (typeof document === 'undefined') return;
      if (document.hidden) {
        stop();
      } else {
        if (catchUp) onTickRef.current();
        start();
      }
    };

    start();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    return () => {
      stop();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [intervalMs, enabled, catchUp]);
}
