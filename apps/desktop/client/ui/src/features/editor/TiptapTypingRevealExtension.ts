import { Decoration, Extension, type Editor } from '@tiptap/react';
import { isTypingRevealEnabled } from '../../shared/components/motion';

export const TIPTAP_TYPING_REVEAL_EXTENSION_NAME = 'closureTypingReveal';
export const TIPTAP_TYPING_REVEAL_MAX_CHARS = 12;
export const TIPTAP_TYPING_REVEAL_LIFETIME_MS = 260;
const TIPTAP_TYPING_REVEAL_BASE_DELAY_MS = 20;
const TIPTAP_TYPING_REVEAL_MAX_ACTIVE = 8;

const DEFAULT_CARET_HEIGHT = 20;
const MIN_CARET_HEIGHT = 14;
const MAX_CARET_HEIGHT = 48;

interface ReplaceStepLike {
  from?: number;
  to?: number;
  slice?: {
    openStart?: number;
    openEnd?: number;
    content?: {
      childCount?: number;
      firstChild?: {
        isText?: boolean;
        text?: string | null;
      } | null;
    };
  };
}

interface TransactionLike {
  docChanged: boolean;
  steps: readonly unknown[];
  mapping: {
    map: (pos: number, assoc?: number) => number;
  };
  getMeta: (key: string) => unknown;
}

export interface TiptapRevealEntry {
  id: number;
  from: number;
  to: number;
  bornAt: number;
  expiresAt: number;
}

export interface TiptapCaretCoords {
  x: number;
  y: number;
  height: number;
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * O(1) inspection of a ProseMirror transaction's single ReplaceStep to identify
 * a short plain-text user typing insert (`1..12` chars). Rejects pastes, drops,
 * history undo/redo, non-history external syncs, block splits, and large inserts.
 */
export function extractShortTypingInsertStep(
  tr: TransactionLike,
  docContentSize: number,
): { from: number; to: number } | null {
  if (!tr.docChanged) return null;
  if (
    tr.getMeta('paste') ||
    tr.getMeta('uiEvent') === 'paste' ||
    tr.getMeta('uiEvent') === 'drop'
  ) {
    return null;
  }
  if (
    tr.getMeta('history$') ||
    tr.getMeta('addToHistory') === false ||
    tr.getMeta('preventTypingReveal')
  ) {
    return null;
  }
  if (!Array.isArray(tr.steps) || tr.steps.length !== 1) return null;

  const step = tr.steps[0] as ReplaceStepLike | undefined;
  if (!step || typeof step.from !== 'number' || typeof step.to !== 'number') return null;
  const slice = step.slice;
  if (!slice || slice.openStart !== 0 || slice.openEnd !== 0) return null;
  if (slice.content?.childCount !== 1) return null;
  const child = slice.content.firstChild;
  if (!child || child.isText !== true || typeof child.text !== 'string') return null;
  const len = child.text.length;
  if (len < 1 || len > TIPTAP_TYPING_REVEAL_MAX_CHARS) return null;

  const from = step.from;
  const to = from + len;
  if (from < 0 || to > docContentSize || to <= from) return null;
  return { from, to };
}

/**
 * Compute viewport-clipped caret coordinates inside `hostEl` from ProseMirror's
 * `view.coordsAtPos(sel.head)`. Automatically adapts height to H1–H3 headings and
 * hides cleanly if scrolled outside `hostEl` (never bleeding over `.tiptap-toolbar`).
 */
export function measureTiptapCaretCoords(
  editor: Editor,
  hostEl: HTMLElement,
): TiptapCaretCoords | null {
  if (editor.isDestroyed) return null;
  const { selection } = editor.state;
  if (!selection.empty) return null;

  const hostRect = hostEl.getBoundingClientRect();
  if (hostRect.width <= 0 && hostRect.height <= 0) return null;

  let rawCoords: { left: number; right: number; top: number; bottom: number };
  try {
    rawCoords = editor.view.coordsAtPos(selection.head);
  } catch {
    return null;
  }

  const rawHeight = rawCoords.bottom - rawCoords.top;
  if (!Number.isFinite(rawHeight) || rawHeight <= 0) return null;

  const clampedRaw = Math.max(
    MIN_CARET_HEIGHT,
    Math.min(MAX_CARET_HEIGHT, Math.round(rawHeight || DEFAULT_CARET_HEIGHT)),
  );
  const resolvedHeight = Math.max(MIN_CARET_HEIGHT, Math.round(clampedRaw * 0.92));
  const verticalOffset = clampedRaw > resolvedHeight ? (clampedRaw - resolvedHeight) / 2 : 0;

  const x = Math.round((rawCoords.left - hostRect.left) * 10) / 10;
  const y = Math.round((rawCoords.top - hostRect.top + verticalOffset) * 10) / 10;

  // Clip strictly inside the prose viewport so scrolled carets never bleed over the toolbar.
  if (hostRect.height > 0 && (y + resolvedHeight < 0 || y > hostRect.height)) {
    return null;
  }
  if (hostRect.width > 0 && (x < -4 || x > hostRect.width + 4)) {
    return null;
  }

  return {
    x: Math.max(0, x),
    y: Math.max(0, y),
    height: resolvedHeight,
  };
}

export interface TiptapTypingRevealOptions {
  /** Ref-backed predicate returning true during CJK IME composition. */
  isComposing: () => boolean;
}

/**
 * Zero-dependency Tiptap v3 native Extension using built-in `addDecorations()` +
 * `Decoration.Inline` for ephemeral L->R typing reveal (`~260ms`, auto-pruned to
 * zero decorations at rest, zero document/undo/Markdown footprint, zero full-doc scan).
 */
export function createTiptapTypingRevealExtension(options: TiptapTypingRevealOptions) {
  let nextId = 1;
  let activeEntries: TiptapRevealEntry[] = [];
  let cleanupTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (cleanupTimer !== null) {
      clearTimeout(cleanupTimer);
      cleanupTimer = null;
    }
  };

  const scheduleCleanup = (editor: Editor) => {
    clearTimer();
    if (activeEntries.length === 0) return;
    const now = nowMs();
    const earliestExpiry = Math.min(...activeEntries.map((entry) => entry.expiresAt));
    const delay = Math.max(16, Math.ceil(earliestExpiry - now + 12));
    cleanupTimer = setTimeout(() => {
      cleanupTimer = null;
      const cutoff = nowMs();
      const before = activeEntries.length;
      activeEntries = activeEntries.filter((entry) => entry.expiresAt > cutoff);
      if (activeEntries.length !== before && !editor.isDestroyed) {
        try {
          editor.commands.updateDecorations(TIPTAP_TYPING_REVEAL_EXTENSION_NAME);
        } catch {
          // Editor may be tearing down during unmount.
        }
      }
      if (activeEntries.length > 0 && !editor.isDestroyed) {
        scheduleCleanup(editor);
      }
    }, delay);
  };

  return Extension.create({
    name: TIPTAP_TYPING_REVEAL_EXTENSION_NAME,

    onDestroy() {
      clearTimer();
      activeEntries = [];
    },

    addDecorations() {
      return {
        update: 'document',
        shouldUpdate: ({ editor, tr, newState }) => {
          const now = nowMs();
          const hadEntries = activeEntries.length > 0;
          const composing =
            options.isComposing() || Boolean(!editor.isDestroyed && editor.view?.composing);
          const enabled = editor.isEditable && isTypingRevealEnabled() && !composing;

          if (!enabled) {
            if (hadEntries) {
              clearTimer();
              activeEntries = [];
              return true;
            }
            return false;
          }

          if (!tr.docChanged) {
            if (!hadEntries) return false;
            const remaining = activeEntries.filter((entry) => entry.expiresAt > now);
            if (remaining.length !== activeEntries.length) {
              activeEntries = remaining;
              if (activeEntries.length > 0) scheduleCleanup(editor);
              else clearTimer();
              return true;
            }
            return false;
          }

          // Map surviving ephemeral entries through the transaction in O(k), k <= 8.
          const docSize = newState.doc.content.size;
          const mapped: TiptapRevealEntry[] = [];
          for (const entry of activeEntries) {
            if (entry.expiresAt <= now) continue;
            const mappedFrom = tr.mapping.map(entry.from, 1);
            const mappedTo = tr.mapping.map(entry.to, -1);
            if (mappedFrom >= 0 && mappedTo > mappedFrom && mappedTo <= docSize) {
              mapped.push({ ...entry, from: mappedFrom, to: mappedTo });
            }
          }

          const inserted = extractShortTypingInsertStep(tr as unknown as TransactionLike, docSize);
          if (inserted) {
            mapped.push({
              id: nextId++,
              from: inserted.from,
              to: inserted.to,
              bornAt: now,
              expiresAt: now + TIPTAP_TYPING_REVEAL_LIFETIME_MS,
            });
          }

          activeEntries = mapped.slice(-TIPTAP_TYPING_REVEAL_MAX_ACTIVE);
          if (activeEntries.length > 0) {
            scheduleCleanup(editor);
            return true;
          }
          clearTimer();
          return hadEntries;
        },

        create: ({ editor, state }) => {
          const composing =
            options.isComposing() || Boolean(!editor.isDestroyed && editor.view?.composing);
          if (
            !editor.isEditable ||
            !isTypingRevealEnabled() ||
            composing ||
            activeEntries.length === 0
          ) {
            return [];
          }
          const now = nowMs();
          const docSize = state.doc.content.size;
          const decorations: Decoration[] = [];
          for (const entry of activeEntries) {
            if (entry.expiresAt <= now) continue;
            if (entry.from < 0 || entry.to <= entry.from || entry.to > docSize) continue;
            const elapsed = Math.max(0, now - entry.bornAt);
            const delayMs = Math.round(TIPTAP_TYPING_REVEAL_BASE_DELAY_MS - elapsed);
            decorations.push(
              Decoration.Inline(
                entry.from,
                entry.to,
                {
                  class: 'closure-tiptap-reveal closure-stream-reveal',
                  'data-tiptap-typing-reveal': 'true',
                  style: `--closure-reveal-delay:${delayMs}ms;animation-delay:${delayMs}ms;`,
                },
                { key: `typing-reveal-${entry.id}` },
              ),
            );
          }
          return decorations;
        },
      };
    },
  });
}
