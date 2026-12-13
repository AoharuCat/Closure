import { useSyncExternalStore } from 'react';

/**
 * Reduced-motion signal for JS-driven motion (w1-seams §5).
 *
 * Single source: `html[data-motion="reduced"]` (written by the provider from the
 * user's "animation effects" preference + the system setting) OR the system
 * `prefers-reduced-motion: reduce` query as a fallback when the attribute has not
 * been written yet. jsdom without `matchMedia` counts as "not reduced".
 * Motion components/hooks read this — never the store — so the CSS switch and the
 * JS switch cannot drift apart.
 */
const REDUCED_QUERY = '(prefers-reduced-motion: reduce)';

function reducedQuery(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  try {
    return window.matchMedia(REDUCED_QUERY) ?? null;
  } catch {
    return null;
  }
}

export function isReducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement?.dataset?.motion === 'reduced')
    return true;
  return reducedQuery()?.matches === true;
}

/** `html[data-transparency="off"]` — pointer glass / blur-driven effects become no-ops. */
export function isTransparencyOff(): boolean {
  return (
    typeof document !== 'undefined' && document.documentElement?.dataset?.transparency === 'off'
  );
}

function subscribe(onChange: () => void): () => void {
  const cleanups: Array<() => void> = [];
  if (typeof document !== 'undefined' && typeof MutationObserver === 'function') {
    const observer = new MutationObserver(onChange);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-motion'],
    });
    cleanups.push(() => observer.disconnect());
  }
  const query = reducedQuery();
  if (query) {
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', onChange);
      cleanups.push(() => query.removeEventListener('change', onChange));
    } else if (typeof (query as { addListener?: unknown }).addListener === 'function') {
      query.addListener(onChange);
      cleanups.push(() => query.removeListener(onChange));
    }
  }
  return () => cleanups.forEach((fn) => fn());
}

/** Re-renders when `data-motion` or the system reduced-motion query changes. */
export function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribe, isReducedMotion, () => false);
}

/**
 * Typing reveal & gliding caret signal (`html[data-typing-reveal="on|off"]`).
 * Always vetoed by `isReducedMotion()` (user animation switch or OS prefers-reduced-motion).
 */
export function isTypingRevealEnabled(): boolean {
  if (isReducedMotion()) return false;
  if (
    typeof document !== 'undefined' &&
    document.documentElement?.dataset?.typingReveal === 'off'
  ) {
    return false;
  }
  return true;
}

function subscribeTypingReveal(onChange: () => void): () => void {
  const cleanups: Array<() => void> = [];
  if (typeof document !== 'undefined' && typeof MutationObserver === 'function') {
    const observer = new MutationObserver(onChange);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-motion', 'data-typing-reveal'],
    });
    cleanups.push(() => observer.disconnect());
  }
  const query = reducedQuery();
  if (query) {
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', onChange);
      cleanups.push(() => query.removeEventListener('change', onChange));
    } else if (typeof (query as { addListener?: unknown }).addListener === 'function') {
      query.addListener(onChange);
      cleanups.push(() => query.removeListener(onChange));
    }
  }
  return () => cleanups.forEach((fn) => fn());
}

/** Re-renders when `data-typing-reveal`, `data-motion`, or system reduced-motion changes. */
export function useTypingRevealEnabled(): boolean {
  return useSyncExternalStore(subscribeTypingReveal, isTypingRevealEnabled, () => true);
}
