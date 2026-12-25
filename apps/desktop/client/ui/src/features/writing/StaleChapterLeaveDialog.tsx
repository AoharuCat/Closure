import { useCallback, useRef } from 'react';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  useId,
} from '../../shared/components/fluent';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { FieldError } from '../../shared/components/feedback';

/**
 * 2A Layer 2: modal confirmation when leaving the writing page or switching chapters
 * while the current chapter has unsynced post-edit derivation changes (with 10-minute
 * per-chapter cooldown managed by chapterDerivationSlice).
 */
export function StaleChapterLeaveDialog() {
  const prompt = useAppStore((s) => s.pendingStaleLeavePrompt);
  const syncingIds = useAppStore((s) => s.syncingStaleChapterIds);
  const resolvePrompt = useAppStore((s) => s.resolveStaleLeavePrompt);
  const locale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(locale);

  const lastPromptRef = useRef(prompt);
  if (prompt) lastPromptRef.current = prompt;
  const visible = prompt ?? lastPromptRef.current;

  const open = prompt !== null;
  const syncing = Boolean(prompt && syncingIds.includes(prompt.chapterId));
  const titleId = useId('stale-leave-title');
  const descId = useId('stale-leave-desc');
  const motion = useDialogMotion(open);

  const handleDismiss = useCallback(() => {
    if (syncing) return;
    void resolvePrompt('cancel');
  }, [resolvePrompt, syncing]);

  useModalStackRegistration('stale-chapter-leave-dialog', open, 'confirm', handleDismiss);

  return (
    <Dialog
      open={open}
      modalType="alert"
      onOpenChange={(_, data) => {
        if (!data.open && !syncing) {
          void resolvePrompt('cancel');
        }
      }}
      {...motion.dialog}
    >
      <DialogSurface
        layer="confirm"
        className="closure-global-dialog closure-global-dialog--sm stale-leave-dialog"
        data-testid="stale-chapter-leave-dialog"
        aria-labelledby={titleId}
        aria-describedby={descId}
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle id={titleId}>
            <span className="stale-leave-dialog__title">
              <FluentIcon name="refresh" width={16} height={16} />
              <span>{t('writing.staleLeave.title')}</span>
            </span>
          </DialogTitle>
          <DialogContent id={descId} className="closure-dialog-description">
            <p className="stale-leave-dialog__message">
              {t('writing.staleLeave.message', { title: visible?.chapterTitle ?? '' })}
            </p>
            {visible?.syncError ? (
              <FieldError
                className="stale-leave-dialog__error"
                role="alert"
                data-testid="stale-leave-sync-error"
              >
                <FluentIcon name="warning" width={14} height={14} />
                <span>{visible.syncError}</span>
              </FieldError>
            ) : null}
          </DialogContent>
          <DialogActions>
            <Button
              appearance="secondary"
              disabled={syncing}
              data-testid="stale-leave-later-btn"
              onClick={() => {
                void resolvePrompt('later');
              }}
            >
              {t('writing.staleLeave.leaveLater')}
            </Button>
            <Button
              appearance="primary"
              disabled={syncing}
              aria-busy={syncing || undefined}
              data-testid="stale-leave-sync-btn"
              onClick={() => {
                void resolvePrompt('sync');
              }}
            >
              {t(
                syncing
                  ? 'writing.staleLeave.syncing'
                  : visible?.syncError
                    ? 'writing.staleLeave.retrySync'
                    : 'writing.staleLeave.syncAndLeave',
              )}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
