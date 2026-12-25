import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  isValidCloseBehavior,
  type CloseRequestAction,
  type WindowCloseRequestedPayload,
} from '@closure/shared-contracts';
import { useAppStore } from '../store/appStore';
import {
  getActiveDeepInquiryCount,
  hasActiveSourceUpdate,
  subscribeDomainActiveRuns,
} from '../store/domainActiveRunRegistry';
import { useModalStackRegistration, useModalStackStore } from '../store/modalStackStore';
import { useI18n } from '../i18n/useI18n';
import {
  Button,
  Checkbox,
  DangerButton,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  makeStyles,
} from './fluent';
import { useDialogMotion } from './settings/useDialogMotion';
import { callDesktopOptional, getDesktopNamespace } from '../api/callDesktop';

const CLOSE_BEHAVIOR_MODAL_ID = 'close-behavior-dialog';

const useStyles = makeStyles({
  bodyStack: {
    display: 'flex',
    flexDirection: 'column',
    gap: 'var(--space-md)',
  },
  rememberCheckbox: {
    alignSelf: 'flex-start',
  },
});

export interface TrayActivityRunLike {
  runId?: string;
  status?: string;
  archivedAtMs?: number | null;
}

export interface TrayActivitySourceState {
  activeSessionRunning?: boolean;
  agentRunStates?: Record<string, { phase?: string }>;
  bgTasksByChildSession?: Record<string, { status?: string }>;
  chainRunBySession?: Record<string, { status?: string }>;
  diRuns?: ReadonlyArray<TrayActivityRunLike>;
  diCurrentDetail?: { run?: TrayActivityRunLike | null } | null;
  diDetailByRunId?: Record<string, { run?: TrayActivityRunLike | null }>;
  diReadingSessions?: ReadonlyArray<{ status?: string }>;
  diCurrentReadingDetail?: { session?: { status?: string } | null } | null;
  diReadingActionBusyBySessionId?: Record<string, boolean>;
  diReadingStartingCount?: number;
}

function isUnarchivedActiveInquiryRun(run: TrayActivityRunLike | null | undefined): boolean {
  if (!run) return false;
  if (typeof run.archivedAtMs === 'number' && run.archivedAtMs > 0) return false;
  return run.status === 'running' || run.status === 'pending';
}

/**
 * Pure selector deriving whether any primary agent stream, background child task,
 * chapter chain, deep inquiry run, or deep reading session is currently active.
 */
export function selectHasActiveTrayWork(state: TrayActivitySourceState): boolean {
  if (state.activeSessionRunning) return true;
  if (state.agentRunStates) {
    for (const run of Object.values(state.agentRunStates)) {
      if (run?.phase === 'running') return true;
    }
  }
  if (state.bgTasksByChildSession) {
    for (const task of Object.values(state.bgTasksByChildSession)) {
      if (task?.status === 'running') return true;
    }
  }
  if (state.chainRunBySession) {
    for (const chain of Object.values(state.chainRunBySession)) {
      if (chain?.status === 'running') return true;
    }
  }
  const runsById = new Map<string, TrayActivityRunLike>();
  if (state.diRuns) {
    for (const run of state.diRuns) {
      if (run?.runId) runsById.set(run.runId, run);
      if (isUnarchivedActiveInquiryRun(run)) return true;
    }
  }
  const curDetailRun = state.diCurrentDetail?.run;
  const authoritativeCur =
    curDetailRun?.runId && runsById.has(curDetailRun.runId)
      ? runsById.get(curDetailRun.runId)
      : curDetailRun;
  if (isUnarchivedActiveInquiryRun(authoritativeCur)) return true;
  if (state.diDetailByRunId) {
    for (const [key, detail] of Object.entries(state.diDetailByRunId)) {
      const rid = detail?.run?.runId ?? key;
      const authoritative = runsById.has(rid) ? runsById.get(rid) : detail?.run;
      if (isUnarchivedActiveInquiryRun(authoritative)) return true;
    }
  }
  if (state.diReadingSessions?.some((sess) => sess?.status === 'running')) return true;
  if (state.diCurrentReadingDetail?.session?.status === 'running') return true;
  if (state.diReadingActionBusyBySessionId) {
    for (const busy of Object.values(state.diReadingActionBusyBySessionId)) {
      if (busy) return true;
    }
  }
  if ((state.diReadingStartingCount ?? 0) > 0) return true;
  if (getActiveDeepInquiryCount() > 0 || hasActiveSourceUpdate()) return true;
  return false;
}

/**
 * Zero-render root bridge:
 * 1. Opens SettingsDialog when main process emits `window:tray-open-settings`.
 * 2. Deduplicates active AI/chain/inquiry work state transitions and pushes
 *    `system.setTrayActivity({ running })` without re-rendering App.
 */
export function TraySystemBridge() {
  useEffect(() => {
    const systemApi = getDesktopNamespace('system');
    const unsubOpenSettings = systemApi?.onTrayOpenSettings?.(() => {
      useAppStore.getState().setSettingsDialogOpen(true);
    });

    let lastSent: boolean | null = null;
    const syncActivity = (running: boolean) => {
      if (lastSent === running) return;
      lastSent = running;
      try {
        callDesktopOptional('system', 'setTrayActivity', { running });
      } catch {
        // Ignore bridge errors so background activity sync never disrupts the UI.
      }
    };

    syncActivity(selectHasActiveTrayWork(useAppStore.getState()));
    const unsubStore = useAppStore.subscribe((state) => {
      syncActivity(selectHasActiveTrayWork(state));
    });
    const unsubDomainRuns = subscribeDomainActiveRuns(() => {
      syncActivity(selectHasActiveTrayWork(useAppStore.getState()));
    });

    return () => {
      unsubOpenSettings?.();
      unsubStore();
      unsubDomainRuns();
    };
  }, []);

  return null;
}

type FinalCloseAction = Exclude<CloseRequestAction, 'ack'>;

/**
 * Win11 ContentDialog prompted when clicking window close while `closeBehavior === 'ask'`.
 * Immediately acknowledges (`{ action: 'ack' }`) upon receiving `window:close-requested`
 * to disarm main's 1500ms anti-deadlock watchdog, then resolves user choice and syncs
 * any persisted `closeBehavior` back into the renderer store.
 */
export function CloseBehaviorDialog() {
  const styles = useStyles();
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const [open, setOpen] = useState(false);
  const [payload, setPayload] = useState<WindowCloseRequestedPayload | null>(null);
  const [remember, setRemember] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const titleId = useId();
  const descriptionId = useId();
  const motion = useDialogMotion(open);

  const openRef = useRef(open);
  openRef.current = open;
  const rememberRef = useRef(remember);
  rememberRef.current = remember;
  const submittingRef = useRef(false);

  const handleDecision = useCallback(async (action: FinalCloseAction) => {
    if (!openRef.current || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setOpen(false);
    const shouldRemember = action === 'cancel' ? false : rememberRef.current;
    try {
      const result = await callDesktopOptional('system', 'resolveCloseRequest', {
        action,
        remember: shouldRemember,
      });
      if (result?.persistedCloseBehavior && isValidCloseBehavior(result.persistedCloseBehavior)) {
        useAppStore.getState().syncCloseBehavior(result.persistedCloseBehavior);
      }
    } catch {
      // Main process handles fallback/lifecycle; keep renderer clean.
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, []);

  const handleCancel = useCallback(() => {
    void handleDecision('cancel');
  }, [handleDecision]);

  useModalStackRegistration(CLOSE_BEHAVIOR_MODAL_ID, open, 'dialog', handleCancel);

  useEffect(() => {
    const unsubscribe = callDesktopOptional('system', 'onCloseRequested', (incoming) => {
      // Immediately disarm main's 1500ms dead-renderer watchdog before waiting on user choice.
      try {
        const ack = callDesktopOptional('system', 'resolveCloseRequest', { action: 'ack' });
        if (ack && typeof ack.catch === 'function') {
          void ack.catch(() => {});
        }
      } catch {
        // Ignore bridge errors so dialog still renders cleanly.
      }
      submittingRef.current = false;
      setSubmitting(false);
      setRemember(false);
      setPayload(incoming);
      setOpen(true);
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (!useModalStackStore.getState().isTopModal(CLOSE_BEHAVIOR_MODAL_ID)) return;
      if (document.querySelector('[role="alertdialog"], [role="listbox"], [role="menu"]')) return;
      event.preventDefault();
      event.stopPropagation();
      handleCancel();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleCancel, open]);

  return (
    <Dialog
      open={open}
      modalType="modal"
      onOpenChange={(_, data) => {
        if (!data.open) handleCancel();
      }}
      {...motion.dialog}
    >
      <DialogSurface
        className="closure-global-dialog closure-global-dialog--sm closure-close-behavior-dialog"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle
            id={titleId}
            action={
              <Button
                appearance="subtle"
                icon={<FluentIcon name="close" />}
                onClick={handleCancel}
                aria-label={t('common.cancel')}
              />
            }
          >
            {t('settings.closeDialogTitle')}
          </DialogTitle>
          <DialogContent className={styles.bodyStack}>
            <p id={descriptionId} className="closure-dialog-description">
              {payload?.hasActiveBackgroundWork || selectHasActiveTrayWork(useAppStore.getState())
                ? t('settings.closeDialogDescActiveWork')
                : t('settings.closeDialogDescIdle')}
            </p>
            <Checkbox
              className={styles.rememberCheckbox}
              checked={remember}
              disabled={submitting}
              onChange={(_, data) => setRemember(Boolean(data.checked))}
              label={t('settings.closeDialogRemember')}
            />
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" disabled={submitting} onClick={handleCancel}>
              {t('common.cancel')}
            </Button>
            <DangerButton
              appearance="secondary"
              disabled={submitting}
              onClick={() => {
                void handleDecision('quit');
              }}
            >
              {t('settings.closeDialogQuit')}
            </DangerButton>
            <Button
              appearance="primary"
              disabled={submitting || payload?.trayAvailable === false}
              onClick={() => {
                void handleDecision('minimize-to-tray');
              }}
            >
              {t('settings.closeDialogMinimizeToTray')}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
