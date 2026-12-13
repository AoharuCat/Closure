import { useEffect, useRef } from 'react';
import { create } from 'zustand';

/**
 * Centralized modal priority stack (M-P1-16):
 *   announcement (10) < onboarding (20) < dialog (30) < palette (40) < confirm (50)
 *
 * Opening any business dialog/drawer/palette/confirm (>= dialog) automatically
 * yields non-blocking announcement overlays (such as WhatsNew) so they can
 * never cover an active drawer or modal.
 */
export type ModalPriority = 'announcement' | 'onboarding' | 'dialog' | 'palette' | 'confirm';

const PRIORITY_RANK: Record<ModalPriority, number> = {
  announcement: 10,
  onboarding: 20,
  dialog: 30,
  palette: 40,
  confirm: 50,
};

export interface ModalStackEntry {
  id: string;
  priority: ModalPriority;
  dismiss?: () => void;
}

interface ModalStackState {
  entries: ModalStackEntry[];
  pushModal: (entry: ModalStackEntry) => void;
  removeModal: (id: string) => void;
  hasHigherPriorityThan: (priority: ModalPriority, excludeId?: string) => boolean;
  /** Returns true iff `id` is registered and no higher-priority or later same-priority modal sits above it. */
  isTopModal: (id: string) => boolean;
  hasAnyModal: (excludeId?: string) => boolean;
}

function syncBodyModalClass(entries: readonly ModalStackEntry[]): void {
  if (typeof document !== 'undefined') {
    document.body?.classList.toggle('closure-has-modal', entries.length > 0);
  }
}

export const useModalStackStore = create<ModalStackState>((set, get) => ({
  entries: [],
  pushModal: (entry) => {
    const incomingRank = PRIORITY_RANK[entry.priority];
    const toDismiss: Array<() => void> = [];
    set((state) => {
      const next: ModalStackEntry[] = [];
      for (const existing of state.entries) {
        if (existing.id === entry.id) continue;
        if (incomingRank >= PRIORITY_RANK.dialog && existing.priority === 'announcement') {
          if (existing.dismiss) toDismiss.push(existing.dismiss);
          continue;
        }
        next.push(existing);
      }
      next.push(entry);
      return { entries: next };
    });
    for (const dismiss of toDismiss) {
      try {
        dismiss();
      } catch {
        // non-blocking announcement dismissal must never fail modal open
      }
    }
  },
  removeModal: (id) => {
    set((state) => {
      if (!state.entries.some((e) => e.id === id)) return state;
      return { entries: state.entries.filter((e) => e.id !== id) };
    });
  },
  hasHigherPriorityThan: (priority, excludeId) => {
    const threshold = PRIORITY_RANK[priority];
    return get().entries.some((e) => e.id !== excludeId && PRIORITY_RANK[e.priority] > threshold);
  },
  isTopModal: (id) => {
    const entries = get().entries;
    const idx = entries.findIndex((e) => e.id === id);
    if (idx < 0) return false;
    const targetRank = PRIORITY_RANK[entries[idx].priority];
    for (let i = 0; i < entries.length; i += 1) {
      if (i === idx) continue;
      const otherRank = PRIORITY_RANK[entries[i].priority];
      if (otherRank > targetRank) return false;
      if (otherRank === targetRank && i > idx) return false;
    }
    return true;
  },
  hasAnyModal: (excludeId) => get().entries.some((e) => e.id !== excludeId),
}));

useModalStackStore.subscribe((state) => {
  syncBodyModalClass(state.entries);
});

/**
 * Checks both the centralized modal stack and live DOM dialogs (covers external
 * drawers/dialogs mounted outside this module's direct registration).
 */
export function hasActiveBlockingModal(options?: {
  excludeSelector?: string;
  excludeId?: string;
}): boolean {
  const stack = useModalStackStore.getState();
  if (stack.hasAnyModal(options?.excludeId)) return true;
  if (typeof document === 'undefined') return false;
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]');
  for (const dialog of dialogs) {
    if (options?.excludeSelector && dialog.matches(options.excludeSelector)) continue;
    if (dialog.getAttribute('aria-hidden') === 'true') continue;
    if (dialog.hidden) continue;
    return true;
  }
  return false;
}

export function useModalStackRegistration(
  id: string,
  open: boolean,
  priority: ModalPriority,
  dismiss?: () => void,
): void {
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;
  const hasDismiss = typeof dismiss === 'function';
  useEffect(() => {
    if (!open) {
      useModalStackStore.getState().removeModal(id);
      return;
    }
    useModalStackStore.getState().pushModal({
      id,
      priority,
      dismiss: hasDismiss ? () => dismissRef.current?.() : undefined,
    });
    return () => {
      useModalStackStore.getState().removeModal(id);
    };
  }, [hasDismiss, id, open, priority]);
}
