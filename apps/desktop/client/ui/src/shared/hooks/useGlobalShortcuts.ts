import { useEffect } from 'react';
import { isPrimaryMod, isTabCycleShortcut, matchesKeyCode } from '../platform/macosShortcuts';
import { useConfirmStore } from '../store/confirmStore';
import { hasActiveBlockingModal } from '../store/modalStackStore';
import { isImeComposingEvent } from './useScopedHotkey';

export type ShortcutMap = Record<string, (() => void) | undefined>;

// Undo/Redo belong to whichever text editor currently holds focus (Tiptap,
// textarea, input). Never intercept them there, or the global handler would
// swallow Ctrl+Z before the editor ever sees it.
const EDITOR_OWNED_KEYS = new Set(['z', 'Shift+z', 'y']);

// Workspace / competing-modal shortcuts must be blocked whenever a modal dialog
// or alertdialog is open, preventing accidental tab closes (Ctrl+W), stacked
// modals (Ctrl+N/O/P), or background undo/redo (Ctrl+Z/Y) over an active
// Settings / Export / Confirm dialog (M-P1-16 / Round 13 Micro P2-1).
const MODAL_BLOCKED_KEYS = new Set([
  'n',
  'o',
  'w',
  'Shift+t',
  'tab',
  'Shift+tab',
  'p',
  'Shift+p',
  'k',
  'b',
  'j',
  'Shift+a',
  'Shift+m',
  's',
  'Shift+s',
  'z',
  'Shift+z',
  'y',
]);

function isEditableTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === 'TEXTAREA' || tag === 'INPUT' || el.isContentEditable;
}

function resolveShortcutKey(e: KeyboardEvent, shortcuts: ShortcutMap): string | null {
  if (isTabCycleShortcut(e)) {
    return e.shiftKey ? 'Shift+tab' : 'tab';
  }
  const lowerKey = typeof e.key === 'string' ? e.key.toLowerCase() : '';
  // Never hijack macOS system Cmd+Tab; tab cycling is strictly Ctrl+Tab across platforms.
  if (lowerKey === 'tab' || e.code === 'Tab') return null;

  if (!isPrimaryMod(e) || e.altKey) return null;

  const shiftPrefix = e.shiftKey ? 'Shift+' : '';
  const directKey = `${shiftPrefix}${lowerKey}`;
  if (Object.prototype.hasOwnProperty.call(shortcuts, directKey)) {
    return directKey;
  }

  for (const registered of Object.keys(shortcuts)) {
    const wantsShift = registered.startsWith('Shift+');
    if (wantsShift !== e.shiftKey) continue;
    const base = wantsShift ? registered.slice(6) : registered;
    if (base.length === 1 && /^[a-z]$/i.test(base) && matchesKeyCode(e, base)) {
      return registered;
    }
  }
  return directKey;
}

export function useGlobalShortcuts(shortcuts: ShortcutMap) {
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposingEvent(e)) return;
      const key = resolveShortcutKey(e, shortcuts);
      if (!key) return;
      const normalizedKey = key.startsWith('Shift+')
        ? `Shift+${key.slice(6).toLowerCase()}`
        : key.toLowerCase();

      // Let the active editor handle its own undo/redo natively.
      if (EDITOR_OWNED_KEYS.has(normalizedKey) && isEditableTarget(e.target)) return;

      // Guard against triggering workspace actions or spawning competing modals
      // while a modal dialog/alertdialog is open. Allow Ctrl+Shift+M to toggle-close
      // NotificationCenter and palette shortcuts to toggle/switch CommandPalette
      // when no other blocking modal is active.
      if (MODAL_BLOCKED_KEYS.has(normalizedKey)) {
        const isPaletteShortcut =
          normalizedKey === 'Shift+p' || normalizedKey === 'k' || normalizedKey === 'p';
        const blocked =
          useConfirmStore.getState().confirmOpen ||
          (normalizedKey === 'Shift+m'
            ? hasActiveBlockingModal({
                excludeSelector: '.notification-dropdown',
                excludeId: 'notification-center',
              })
            : isPaletteShortcut
              ? hasActiveBlockingModal({
                  excludeId: 'command-palette',
                  excludeSelector: '.cmd-palette',
                })
              : hasActiveBlockingModal());
        if (blocked) return;
      }

      const action = shortcuts[key];
      if (action) {
        e.preventDefault();
        action();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [shortcuts]);
}
