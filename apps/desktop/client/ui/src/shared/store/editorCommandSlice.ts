import type { StateCreator } from 'zustand';
import { registerProjectReset } from './resetRegistry';

export type EditorFindMode = 'find' | 'replace';
export type EditorHistoryAction = 'undo' | 'redo';

type RegisteredFindTarget = {
  id: symbol;
  getContainer: () => HTMLElement | null;
  lastFocusedAt: number;
};

const findTargets = new Map<symbol, RegisteredFindTarget>();
let findFocusClock = 0;

/**
 * Register a mounted find-capable editor container so external `requestFind`
 * commands (menu bar, command palette, writing toolbar) only open the find bar
 * in the active/most-recently-focused editor instead of every split/outline pane.
 */
export function registerEditorFindTarget(getContainer: () => HTMLElement | null): {
  id: symbol;
  unregister: () => void;
} {
  const id = Symbol('editor-find-target');
  const entry: RegisteredFindTarget = { id, getContainer, lastFocusedAt: 0 };
  findTargets.set(id, entry);

  const container = getContainer();
  const markFocused = () => {
    entry.lastFocusedAt = ++findFocusClock;
  };
  if (container) {
    if (
      typeof document !== 'undefined' &&
      document.activeElement &&
      (container === document.activeElement || container.contains(document.activeElement))
    ) {
      markFocused();
    }
    container.addEventListener('focus', markFocused, true);
    container.addEventListener('pointerdown', markFocused, true);
    container.addEventListener('mousedown', markFocused, true);
  }

  return {
    id,
    unregister: () => {
      if (container) {
        container.removeEventListener('focus', markFocused, true);
        container.removeEventListener('pointerdown', markFocused, true);
        container.removeEventListener('mousedown', markFocused, true);
      }
      findTargets.delete(id);
    },
  };
}

function resolveActiveEditorFindTargetId(): symbol | null {
  const connected: RegisteredFindTarget[] = [];
  for (const target of findTargets.values()) {
    const el = target.getContainer();
    if (el && el.isConnected) connected.push(target);
  }
  if (connected.length === 0) return null;

  if (typeof document !== 'undefined' && document.activeElement) {
    const activeEl = document.activeElement;
    for (const target of connected) {
      const el = target.getContainer();
      if (el && (el === activeEl || el.contains(activeEl))) {
        return target.id;
      }
    }
  }

  let best: RegisteredFindTarget | null = null;
  for (const target of connected) {
    if (target.lastFocusedAt > 0 && (!best || target.lastFocusedAt > best.lastFocusedAt)) {
      best = target;
    }
  }
  return best ? best.id : connected[0]!.id;
}

/** Returns true iff `id` owns the current external `findRequest` dispatch. */
export function isActiveEditorFindTarget(id: symbol | null): boolean {
  if (id === null) return false;
  return resolveActiveEditorFindTargetId() === id;
}

export type EditorHistoryHandler = {
  getContainer?: () => HTMLElement | null;
  /**
   * Optional ownership/availability guard evaluated before invoking the handler.
   * Returning `false` skips this handler for the current target/dispatch.
   */
  canHandle?: (action: EditorHistoryAction, target: HTMLElement | null) => boolean;
  /**
   * Whether invoking this handler should focus a nested `.tiptap` or native form
   * field first. Defaults to `true` for leaf editors (`TiptapEditor`/`CodeEditor`);
   * page/canvas handlers (`OutlineEditor`/`AtlasEditor`) set `false`.
   */
  focusOnInvoke?: boolean;
  /**
   * When `true`, `invokeHistoryHandler` propagates the boolean returned by
   * `undo()`/`redo()`. Defaults to `false` so leaf editors that return `false`
   * on an empty stack keep ownership instead of falling through to `execCommand`.
   */
  respectReturnValue?: boolean;
  undo: () => boolean;
  redo: () => boolean;
};

/** Backwards-compatible alias for TiptapEditor callers. */
export type TiptapHistoryHandler = EditorHistoryHandler;

type RegisteredHistoryEntry = {
  handler: EditorHistoryHandler;
  lastFocusedAt: number;
  cleanupFocusListeners?: () => void;
};

const editorHistoryHandlers = new Map<EditorHistoryHandler, RegisteredHistoryEntry>();
let historyFocusClock = 0;

function attachHistoryFocusListeners(entry: RegisteredHistoryEntry): void {
  const container = entry.handler.getContainer?.() ?? null;
  if (!container) return;
  const markFocused = () => {
    entry.lastFocusedAt = ++historyFocusClock;
  };
  if (
    typeof document !== 'undefined' &&
    document.activeElement &&
    (container === document.activeElement || container.contains(document.activeElement))
  ) {
    markFocused();
  }
  container.addEventListener('focus', markFocused, true);
  container.addEventListener('pointerdown', markFocused, true);
  container.addEventListener('mousedown', markFocused, true);
  entry.cleanupFocusListeners = () => {
    container.removeEventListener('focus', markFocused, true);
    container.removeEventListener('pointerdown', markFocused, true);
    container.removeEventListener('mousedown', markFocused, true);
  };
}

/** Register a mounted editable editor (Tiptap / CodeEditor) for TopBar/command undo & redo routing. */
export function registerEditorHistoryHandler(handler: EditorHistoryHandler): () => void {
  const entry: RegisteredHistoryEntry = { handler, lastFocusedAt: 0 };
  editorHistoryHandlers.set(handler, entry);
  attachHistoryFocusListeners(entry);
  return () => {
    entry.cleanupFocusListeners?.();
    editorHistoryHandlers.delete(handler);
  };
}

/** Backwards-compatible alias for TiptapEditor callers. */
export const registerTiptapHistoryHandler = registerEditorHistoryHandler;

function isNativeFormField(el: HTMLElement): boolean {
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
}

function isContainerAvailable(container: HTMLElement | null): container is HTMLElement {
  if (!container || !container.isConnected) return false;
  if (container.closest('[hidden], [aria-hidden="true"]')) return false;
  return true;
}

function handlerOwnsTarget(handler: EditorHistoryHandler, target: HTMLElement): boolean {
  const container = handler.getContainer?.() ?? null;
  if (!isContainerAvailable(container)) return false;
  if (container === target) return true;
  // Never let an outer editor wrapper (e.g. `.tiptap-wrapper`) hijack undo/redo
  // intended for a nested native <input>/<textarea> like FindReplaceBar.
  if (isNativeFormField(target)) return false;
  return container.contains(target);
}

function findOwningEntry(
  entries: RegisteredHistoryEntry[],
  action: EditorHistoryAction,
  target: HTMLElement,
): RegisteredHistoryEntry | null {
  let best: RegisteredHistoryEntry | null = null;
  let bestContainer: HTMLElement | null = null;
  for (const entry of entries) {
    if (!handlerOwnsTarget(entry.handler, target)) continue;
    if (entry.handler.canHandle && !entry.handler.canHandle(action, target)) continue;
    const container = entry.handler.getContainer?.() ?? null;
    if (!isContainerAvailable(container)) continue;
    if (!best) {
      best = entry;
      bestContainer = container;
      continue;
    }
    // Prefer a strictly nested (more specific) container, e.g. TiptapEditor inside OutlineEditor.
    if (bestContainer && container !== bestContainer && bestContainer.contains(container)) {
      best = entry;
      bestContainer = container;
    }
  }
  return best;
}

function invokeHistoryHandler(handler: EditorHistoryHandler, action: EditorHistoryAction): boolean {
  if (handler.focusOnInvoke !== false) {
    const container = handler.getContainer?.() ?? null;
    const focusTarget =
      container?.querySelector<HTMLElement>('.tiptap') ??
      (container && isNativeFormField(container) ? container : null);
    if (
      focusTarget &&
      typeof document !== 'undefined' &&
      document.activeElement !== focusTarget &&
      !focusTarget.contains(document.activeElement)
    ) {
      focusTarget.focus();
    }
  }
  const result = action === 'redo' ? handler.redo() : handler.undo();
  return handler.respectReturnValue ? result : true;
}

/**
 * Invoke undo/redo on the registered editor (Tiptap / CodeEditor / Outline / Atlas)
 * owning `target` (or the currently/most-recently focused mounted view when `target` is null).
 * Returns true if a registered handler owned/consumed the command.
 */
export function dispatchEditorHistoryCommand(
  action: EditorHistoryAction,
  target: HTMLElement | null = null,
): boolean {
  const entries = [...editorHistoryHandlers.values()].reverse();
  if (target) {
    const owning = findOwningEntry(entries, action, target);
    if (owning) {
      owning.lastFocusedAt = ++historyFocusClock;
      return invokeHistoryHandler(owning.handler, action);
    }
    return false;
  }

  const activeEl =
    typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
  if (activeEl) {
    const owning = findOwningEntry(entries, action, activeEl);
    if (owning) {
      owning.lastFocusedAt = ++historyFocusClock;
      if (invokeHistoryHandler(owning.handler, action)) {
        return true;
      }
    }
  }

  const connected = entries.filter((entry) => {
    if (entry.handler.canHandle && !entry.handler.canHandle(action, null)) return false;
    if (!entry.handler.getContainer) return true;
    return isContainerAvailable(entry.handler.getContainer());
  });
  if (connected.length === 0) return false;

  const ranked = [...connected].sort((a, b) => b.lastFocusedAt - a.lastFocusedAt);
  for (const candidate of ranked) {
    if (invokeHistoryHandler(candidate.handler, action)) {
      return true;
    }
  }
  return false;
}

/** Backwards-compatible alias for TiptapEditor callers. */
export const dispatchTiptapHistoryCommand = dispatchEditorHistoryCommand;

/**
 * Editor commands issued from outside the editor (menu bar, command palette).
 * The active editor (Tiptap / CodeEditor) subscribes to `findRequest` and opens
 * its own find bar when the nonce changes. Using a monotonically increasing
 * nonce (rather than a boolean) lets repeated menu clicks re-trigger the bar
 * even while it's already open — and avoids the old synthetic-KeyboardEvent
 * dispatch that never reached the editor's scoped keydown listener.
 */
export type EditorCommandSlice = {
  findRequest: { nonce: number; mode: EditorFindMode } | null;
  requestFind: (mode: EditorFindMode) => void;
  registerEditorHistoryHandler: (handler: EditorHistoryHandler) => () => void;
  runEditorHistoryCommand: (action: EditorHistoryAction, target?: HTMLElement | null) => boolean;
};

export const createEditorCommandSlice: StateCreator<
  EditorCommandSlice,
  [],
  [],
  EditorCommandSlice
> = (set) => {
  registerProjectReset(() => set({ findRequest: null }));
  let lastFindNonce = 0;
  return {
    findRequest: null,
    requestFind(mode) {
      set((s) => {
        const nextNonce = Math.max(lastFindNonce, s.findRequest?.nonce ?? 0) + 1;
        lastFindNonce = nextNonce;
        return { findRequest: { nonce: nextNonce, mode } };
      });
    },
    registerEditorHistoryHandler(handler) {
      return registerEditorHistoryHandler(handler);
    },
    runEditorHistoryCommand(action, target = null) {
      return dispatchEditorHistoryCommand(action, target);
    },
  };
};
