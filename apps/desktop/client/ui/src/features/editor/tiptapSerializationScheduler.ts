/**
 * Lazy dirty-tracked serialization scheduler for `TiptapEditor`.
 *
 * Eliminates expensive 200ms full-document `getHTML()` + Turndown runs during
 * active typing by marking the editor dirty immediately and deferring markdown
 * serialization until blur, Cmd/Ctrl+S, explicit flush, unmount, or an idle
 * debounce window (`>= 1200ms`, extended to `2000ms` in `> 500KB` large-doc safe mode)
 * paired with `requestIdleCallback` when available.
 */
import { LARGE_DOC_SAFE_MODE_CHARS } from '../../shared/store/documentBufferRegistry';

export const TIPTAP_IDLE_FLUSH_MS = 1200;
export const TIPTAP_LARGE_DOC_IDLE_FLUSH_MS = 2000;
export const TIPTAP_LARGE_DOC_THRESHOLD_CHARS = LARGE_DOC_SAFE_MODE_CHARS;
const IDLE_CALLBACK_TIMEOUT_MS = 500;

export function isLargeDocumentSafeMode(charCount: number): boolean {
  return charCount > TIPTAP_LARGE_DOC_THRESHOLD_CHARS;
}

export function resolveTiptapIdleDebounceMs(largeDocSafeMode: boolean): number {
  return largeDocSafeMode ? TIPTAP_LARGE_DOC_IDLE_FLUSH_MS : TIPTAP_IDLE_FLUSH_MS;
}

interface IdleWindowLike {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
}

export interface LazySerializationScheduler {
  readonly isDirty: () => boolean;
  readonly schedule: (runner: () => void, largeDocSafeMode?: boolean) => void;
  readonly flushNow: () => void;
  readonly cancel: () => void;
}

export function createLazySerializationScheduler(): LazySerializationScheduler {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let idleId: number | null = null;
  let pendingRunner: (() => void) | null = null;

  const clearScheduled = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (idleId !== null) {
      const win = typeof window !== 'undefined' ? (window as unknown as IdleWindowLike) : null;
      win?.cancelIdleCallback?.(idleId);
      idleId = null;
    }
  };

  const flushNow = () => {
    clearScheduled();
    const run = pendingRunner;
    pendingRunner = null;
    run?.();
  };

  const schedule = (runner: () => void, largeDocSafeMode = false) => {
    pendingRunner = runner;
    clearScheduled();
    const delayMs = resolveTiptapIdleDebounceMs(largeDocSafeMode);
    timer = setTimeout(() => {
      timer = null;
      const win = typeof window !== 'undefined' ? (window as unknown as IdleWindowLike) : null;
      if (typeof win?.requestIdleCallback === 'function') {
        idleId = win.requestIdleCallback(
          () => {
            idleId = null;
            flushNow();
          },
          { timeout: IDLE_CALLBACK_TIMEOUT_MS },
        );
      } else {
        flushNow();
      }
    }, delayMs);
  };

  const cancel = () => {
    clearScheduled();
    pendingRunner = null;
  };

  return {
    isDirty: () => pendingRunner !== null,
    schedule,
    flushNow,
    cancel,
  };
}
