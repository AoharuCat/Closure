import { useEffect } from 'react';
import { useAppStore } from '../../shared/store/appStore';

let invoking: HTMLElement | null = null;
let fallbackTrigger: HTMLElement | null = null;
let invokingSurface: HTMLElement | null = null;
let capturedExplicitly = false;
let restoreEpoch = 0;
let storeSubscribed = false;

const LANDING_SELECTORS = [
  'input:not([disabled]):not([type=hidden])',
  'button:not([disabled])',
  '[tabindex]:not([tabindex="-1"]):not([disabled]):not([data-tabster-dummy])',
];

function defaultFocusableIn(surface: HTMLElement): HTMLElement | null {
  for (const selector of LANDING_SELECTORS) {
    const el = surface.querySelector<HTMLElement>(selector);
    if (el) return el;
  }
  return null;
}

function clearOrphanAriaHiddenChain(element: HTMLElement | null): void {
  let current = element;
  while (current && current !== document.body && current !== document.documentElement) {
    if (current.getAttribute('aria-hidden') === 'true') {
      current.removeAttribute('aria-hidden');
    }
    current = current.parentElement;
  }
}

/**
 * Capture the control (and any enclosing modal surface such as `SettingsDialog` or `GuideHub`)
 * that opened `DiagnosticReportDialog` before Fluent's modalizer takes focus.
 *
 * Mirrors `confirmFocus.ts`: sibling Fluent `<Dialog>` portals hide earlier open dialog portals
 * with `aria-hidden="true"`. Restoring focus programmatically after `DiagnosticReportDialog`'s
 * surface unmounts re-activates the surviving outer modal's Tabster modalizer and clears any
 * orphan `aria-hidden="true"` left on that outer dialog's surface/portal chain.
 */
export function rememberDiagnosticInvokingFocus(explicitTarget?: HTMLElement | null): void {
  restoreEpoch += 1;
  capturedExplicitly = explicitTarget instanceof HTMLElement;
  const raw =
    explicitTarget instanceof HTMLElement
      ? explicitTarget
      : document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

  if (!raw || raw === document.body || raw.closest('.observability-report-dialog')) {
    invoking = null;
    fallbackTrigger = null;
    invokingSurface = null;
    return;
  }

  const notificationCenter = raw.closest<HTMLElement>('.notification-center');
  if (notificationCenter) {
    invoking = raw;
    fallbackTrigger = notificationCenter.querySelector<HTMLElement>('.notification-bell');
    // `.notification-dropdown` closes immediately before opening DiagnosticReportDialog,
    // so do not treat that transient flyout as a persistent modal surface.
    invokingSurface = null;
    return;
  }

  invoking = raw;
  fallbackTrigger = null;
  invokingSurface = raw.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]');
}

export function ensureDiagnosticFocusSubscription(): void {
  if (storeSubscribed) return;
  storeSubscribed = true;
  useAppStore.subscribe((state, prevState) => {
    if (state.reportDialogOpen && !prevState.reportDialogOpen) {
      if (capturedExplicitly) {
        capturedExplicitly = false;
      } else {
        rememberDiagnosticInvokingFocus();
      }
    } else if (!state.reportDialogOpen && prevState.reportDialogOpen) {
      capturedExplicitly = false;
    }
  });
}

export function restoreDiagnosticInvokingFocus(): void {
  const target = invoking;
  const fallback = fallbackTrigger;
  const surface = invokingSurface;
  invoking = null;
  fallbackTrigger = null;
  invokingSurface = null;

  if (!target && !fallback && !surface) return;

  const epoch = restoreEpoch;
  requestAnimationFrame(() => {
    if (epoch !== restoreEpoch) return;
    if (useAppStore.getState().reportDialogOpen) return;

    const liveTarget =
      target && target.isConnected && !target.matches(':disabled')
        ? target
        : fallback && fallback.isConnected && !fallback.matches(':disabled')
          ? fallback
          : null;

    if (liveTarget) {
      const targetSurface = liveTarget.closest<HTMLElement>(
        '[role="dialog"], [role="alertdialog"]',
      );
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active !== liveTarget &&
        !active.closest('.observability-report-dialog') &&
        !(targetSurface && targetSurface.contains(active)) &&
        active.closest('[role="dialog"], [role="alertdialog"]')
      ) {
        return;
      }
      if (targetSurface) {
        clearOrphanAriaHiddenChain(targetSurface);
      }
      if (document.activeElement !== liveTarget) {
        liveTarget.focus();
      }
      return;
    }

    if (!surface || !surface.isConnected) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      !surface.contains(active) &&
      !active.closest('.observability-report-dialog') &&
      active.closest('[role="dialog"], [role="alertdialog"]')
    ) {
      return;
    }
    clearOrphanAriaHiddenChain(surface);
    defaultFocusableIn(surface)?.focus();
  });
}

/**
 * Rendered inside `<DialogSurface>` of `DiagnosticReportDialog` so focus restoration
 * fires at the exact commit when the surface leaves the DOM (immediately under reduced
 * motion, or right after Fluent's exit animation completes under full motion).
 */
export function DiagnosticSurfaceFocusLifecycle() {
  useEffect(() => {
    return () => {
      if (!useAppStore.getState().reportDialogOpen) {
        restoreDiagnosticInvokingFocus();
      }
    };
  }, []);
  return null;
}
