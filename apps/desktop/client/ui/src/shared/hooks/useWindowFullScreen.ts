import { useEffect, useState } from 'react';
import { getDesktopNamespace } from '../api/callDesktop';

/**
 * Subscribe to the desktop window's native full-screen state (`isFullScreen` +
 * `onFullScreenChanged`). Safely defaults to `false` when the preload bridge or
 * full-screen APIs are absent (e.g. unit tests / non-Electron preview).
 */
export function useWindowFullScreen(): boolean {
  const [isFullScreen, setIsFullScreen] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const system = getDesktopNamespace('system');
    if (!system) {
      setIsFullScreen(false);
      return;
    }

    let active = true;
    let receivedLiveEvent = false;

    const unsubscribe = system.onFullScreenChanged?.((next) => {
      if (!active) return;
      receivedLiveEvent = true;
      setIsFullScreen(Boolean(next));
    });

    const initialPromise = system.isFullScreen?.();
    if (initialPromise && typeof initialPromise.then === 'function') {
      void initialPromise
        .then((value) => {
          if (!active || receivedLiveEvent) return;
          setIsFullScreen(Boolean(value));
        })
        .catch(() => {
          // Keep safe default false when bridge query is unavailable.
        });
    }

    return () => {
      active = false;
      unsubscribe?.();
    };
  }, []);

  return isFullScreen;
}
