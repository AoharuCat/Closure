import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type RefObject,
} from 'react';
import {
  motionTokens,
  type DialogProps,
  type DialogSurfaceProps,
} from '@fluentui/react-components';
import { ENTER_FALLBACK_BUFFER_MS, isDocumentHidden } from '../../shared/components/motion/motions';
import { useReducedMotion } from '../../shared/components/motion/reducedMotion';
import { useAppStore } from '../../shared/store/appStore';
import { useModalStackRegistration, useModalStackStore } from '../../shared/store/modalStackStore';

export const PALETTE_MOTION_FALLBACK_MS = motionTokens.durationGentle + ENTER_FALLBACK_BUFFER_MS;
const PALETTE_MOTION_SELECTOR = '.cmd-palette, .cmd-palette-backdrop';

type DialogSnapshot = {
  settings: boolean;
  newProject: boolean;
  exportDialog: boolean;
  guide: boolean;
};

type PendingFocusRestore = {
  trigger: HTMLElement;
  before: DialogSnapshot | null;
  viaEscape: boolean;
};

function snapshotDialogs(): DialogSnapshot {
  const s = useAppStore.getState();
  return {
    settings: Boolean(s.settingsDialogOpen),
    newProject: Boolean(s.newProjectDialogOpen),
    exportDialog: Boolean(s.exportDialogOpen),
    guide: Boolean(s.guideOpen),
  };
}

function openedAnotherDialog(before: DialogSnapshot | null): boolean {
  if (!before) return false;
  const now = snapshotDialogs();
  return (
    (!before.settings && now.settings) ||
    (!before.newProject && now.newProject) ||
    (!before.exportDialog && now.exportDialog) ||
    (!before.guide && now.guide)
  );
}

function flushStalledPaletteAnimations(clearHiddenOpacity: boolean): void {
  if (typeof document === 'undefined') return;
  const nodes = document.querySelectorAll<HTMLElement>(PALETTE_MOTION_SELECTOR);
  for (const el of nodes) {
    if (!el.isConnected) continue;
    try {
      const animations = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
      for (const anim of animations) {
        if (anim.playState === 'running' || anim.pending) {
          try {
            anim.finish();
          } catch {
            try {
              anim.cancel();
            } catch {
              // ignore
            }
          }
        }
      }
    } catch {
      // environments without Web Animations API
    }
    if (clearHiddenOpacity && el.style.opacity === '0') {
      el.style.opacity = '';
    }
  }
}

export interface CommandPaletteMotionSlots {
  surfaceMotion: DialogProps['surfaceMotion'];
  backdropMotion: DialogSurfaceProps['backdropMotion'];
}

/**
 * Owns CommandPalette modal-stack registration, capture-phase Escape dismissal,
 * hidden/reduced motion bypass + WAAPI stall fallback, delayed input focus
 * (with teardown on rapid toggle), and post-unmount trigger focus return.
 */
export function useCommandPaletteLifecycle(params: {
  open: boolean;
  mode: 'commands' | 'files';
  onClose: () => void;
  inputRef: RefObject<HTMLInputElement | null>;
  skipFocusRestoreRef?: MutableRefObject<boolean>;
  onExitComplete?: () => void;
}): CommandPaletteMotionSlots {
  const { open, mode, onClose, inputRef, skipFocusRestoreRef, onExitComplete } = params;
  useModalStackRegistration('command-palette', open, 'palette', onClose);

  const reduced = useReducedMotion();
  const skipMotionLatchRef = useRef<{ open: boolean; skip: boolean } | null>(null);
  const currentSkip = reduced || isDocumentHidden();
  if (skipMotionLatchRef.current === null || (open && !skipMotionLatchRef.current.open)) {
    skipMotionLatchRef.current = { open, skip: currentSkip };
  } else if (!open) {
    skipMotionLatchRef.current = {
      open: false,
      skip: skipMotionLatchRef.current.open
        ? skipMotionLatchRef.current.skip || currentSkip
        : currentSkip,
    };
  }
  const skipMotion = skipMotionLatchRef.current.skip;

  const openRef = useRef(open);
  openRef.current = open;
  const onExitCompleteRef = useRef(onExitComplete);
  onExitCompleteRef.current = onExitComplete;
  const skipFocusRestoreRefLatest = useRef(skipFocusRestoreRef);
  skipFocusRestoreRefLatest.current = skipFocusRestoreRef;

  const lastTriggerRef = useRef<HTMLElement | null>(null);
  const openingDialogsRef = useRef<DialogSnapshot | null>(null);
  const closingViaEscapeRef = useRef(false);
  const wasOpenRef = useRef(false);
  const pendingFocusRestoreRef = useRef<PendingFocusRestore | null>(null);
  const focusVerifyRafRef = useRef<number | null>(null);
  const motionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [exitCommitSeq, setExitCommitSeq] = useState(0);

  // Capture invoking trigger on the closed->open render edge BEFORE React commits
  // `<DialogSurface>` / `<Input autoFocus>` and moves `document.activeElement` inside `.cmd-palette`.
  if (open && !wasOpenRef.current && typeof document !== 'undefined') {
    const active = document.activeElement;
    if (active instanceof HTMLElement && !active.closest('.cmd-palette')) {
      lastTriggerRef.current = active;
    }
  }

  const clearMotionTimer = useCallback(() => {
    if (motionTimerRef.current !== null) {
      clearTimeout(motionTimerRef.current);
      motionTimerRef.current = null;
    }
  }, []);

  const cancelFocusVerify = useCallback(() => {
    if (focusVerifyRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(focusVerifyRafRef.current);
      focusVerifyRafRef.current = null;
    }
  }, []);

  const canRestoreFocus = useCallback((pending: PendingFocusRestore): boolean => {
    if (openRef.current) return false;
    if (skipFocusRestoreRefLatest.current?.current) return false;
    if (openedAnotherDialog(pending.before)) return false;
    if (!pending.trigger.isConnected) return false;
    const active = document.activeElement;
    if (!pending.viaEscape) {
      const movedElsewhere =
        active instanceof HTMLElement &&
        active !== document.body &&
        !active.closest('.cmd-palette');
      if (movedElsewhere) return false;
    } else if (
      active instanceof HTMLElement &&
      active !== document.body &&
      !active.closest('.cmd-palette') &&
      active.closest('[role="dialog"], [role="alertdialog"]')
    ) {
      return false;
    }
    return true;
  }, []);

  const applyFocusRestore = useCallback(
    (pending: PendingFocusRestore) => {
      cancelFocusVerify();
      if (!canRestoreFocus(pending)) return;
      pending.trigger.focus();
      const verifyStillFocused = () => {
        if (openRef.current) return;
        if (skipFocusRestoreRefLatest.current?.current) return;
        if (openedAnotherDialog(pending.before)) return;
        if (!pending.trigger.isConnected) return;
        const active = document.activeElement;
        if (
          active === null ||
          active === document.body ||
          (active instanceof HTMLElement && Boolean(active.closest('.cmd-palette')))
        ) {
          pending.trigger.focus();
        }
      };
      queueMicrotask(verifyStillFocused);
      if (typeof requestAnimationFrame === 'function') {
        focusVerifyRafRef.current = requestAnimationFrame(() => {
          focusVerifyRafRef.current = null;
          verifyStillFocused();
        });
      }
    },
    [cancelFocusVerify, canRestoreFocus],
  );

  const handleExitMotionFinish = useCallback(() => {
    clearMotionTimer();
    onExitCompleteRef.current?.();
    setExitCommitSeq((seq) => seq + 1);
  }, [clearMotionTimer]);

  const surfaceMotion = useMemo<DialogProps['surfaceMotion']>(
    () =>
      skipMotion
        ? null
        : {
            onMotionFinish: (_, data) => {
              if (data.direction === 'exit') handleExitMotionFinish();
            },
          },
    [handleExitMotionFinish, skipMotion],
  );
  const backdropMotion: DialogSurfaceProps['backdropMotion'] = skipMotion ? null : undefined;

  useEffect(() => {
    if (exitCommitSeq === 0) return;
    const pending = pendingFocusRestoreRef.current;
    if (!pending) return;
    pendingFocusRestoreRef.current = null;
    applyFocusRestore(pending);
  }, [exitCommitSeq, applyFocusRestore]);

  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!wasOpen && open) {
      clearMotionTimer();
      cancelFocusVerify();
      closingViaEscapeRef.current = false;
      const active = document.activeElement;
      const fallbackTrigger = pendingFocusRestoreRef.current?.trigger ?? null;
      pendingFocusRestoreRef.current = null;
      if (!lastTriggerRef.current?.isConnected) {
        lastTriggerRef.current =
          active instanceof HTMLElement && !active.closest('.cmd-palette')
            ? active
            : fallbackTrigger?.isConnected
              ? fallbackTrigger
              : null;
      }
      openingDialogsRef.current = snapshotDialogs();
      if (!skipMotion) {
        motionTimerRef.current = setTimeout(() => {
          motionTimerRef.current = null;
          flushStalledPaletteAnimations(true);
        }, PALETTE_MOTION_FALLBACK_MS);
      }
      return;
    }
    if (wasOpen && !open) {
      clearMotionTimer();
      const trigger = lastTriggerRef.current;
      const before = openingDialogsRef.current;
      const viaEscape = closingViaEscapeRef.current;
      lastTriggerRef.current = null;
      openingDialogsRef.current = null;
      closingViaEscapeRef.current = false;
      if (skipMotion) {
        onExitCompleteRef.current?.();
      } else {
        motionTimerRef.current = setTimeout(() => {
          motionTimerRef.current = null;
          flushStalledPaletteAnimations(false);
          if (!document.querySelector('.cmd-palette') && pendingFocusRestoreRef.current) {
            setExitCommitSeq((seq) => seq + 1);
          }
        }, PALETTE_MOTION_FALLBACK_MS);
      }
      if (skipFocusRestoreRef?.current || openedAnotherDialog(before)) return;
      if (!viaEscape) {
        const active = document.activeElement;
        const movedElsewhere =
          active instanceof HTMLElement &&
          active !== document.body &&
          !active.closest('.cmd-palette');
        if (movedElsewhere) return;
      }
      if (!trigger?.isConnected) return;
      const pending: PendingFocusRestore = { trigger, before, viaEscape };
      if (!document.querySelector('.cmd-palette')) {
        applyFocusRestore(pending);
      } else {
        pendingFocusRestoreRef.current = pending;
      }
    }
  }, [
    open,
    skipMotion,
    skipFocusRestoreRef,
    clearMotionTimer,
    cancelFocusVerify,
    applyFocusRestore,
  ]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibilityChange = () => {
      if (!isDocumentHidden()) return;
      flushStalledPaletteAnimations(openRef.current);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  useEffect(() => {
    return () => {
      clearMotionTimer();
      cancelFocusVerify();
    };
  }, [clearMotionTimer, cancelFocusVerify]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      if (!useModalStackStore.getState().isTopModal('command-palette')) return;
      closingViaEscapeRef.current = true;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    const focusInput = () => {
      const el = inputRef.current;
      if (el && document.activeElement !== el) {
        el.focus();
      }
    };
    focusInput();
    const raf = requestAnimationFrame(focusInput);
    const timer = window.setTimeout(focusInput, 40);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [open, mode, inputRef]);

  return { surfaceMotion, backdropMotion };
}
