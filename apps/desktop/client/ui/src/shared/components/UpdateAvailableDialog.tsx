import { useShallow } from 'zustand/react/shallow';
import { useAppStore } from '../store/appStore';
import { useI18n } from '../i18n/useI18n';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  ProgressBar,
} from './fluent';
import { useDialogMotion } from './settings/useDialogMotion';
import { useRetainedOpenValue } from '../hooks/useDialogExitLifecycle';
import { useModalStackRegistration } from '../store/modalStackStore';
import { isMacPlatform } from '../platform/macosShortcuts';
import { callDesktop, getDesktopNamespace } from '../api/callDesktop';
import { InlineNotice } from './feedback';

/** Renderer-side fail-closed guard: only allow explicit `https:` release download URLs. */
export function isSafeHttpsDownloadUrl(url: string | null | undefined): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function UpdateAvailableDialog() {
  const { open, result, phase, percent, locale, dismiss, download, install } = useAppStore(
    useShallow((s) => ({
      open: s.updateDialogOpen,
      result: s.updateLastResult,
      phase: s.updatePhase,
      percent: s.downloadPercent,
      locale: s.resolvedLocale,
      dismiss: s.dismissUpdateDialog,
      download: s.downloadUpdate,
      install: s.installUpdate,
    })),
  );
  const { t } = useI18n(locale);
  const retained = useRetainedOpenValue(open ? result : null);
  const visibleResult = retained.value;
  const motion = useDialogMotion(retained.open);
  useModalStackRegistration('update-available-dialog', retained.open, 'dialog', () => {
    if (phase !== 'downloading') dismiss();
  });
  if (!retained.mounted || !visibleResult) return null;

  const openDownload = (url: string) => {
    if (!isSafeHttpsDownloadUrl(url)) return;
    const safeUrl = url.trim();
    if (getDesktopNamespace('system')?.openExternal) {
      try {
        void Promise.resolve(callDesktop('system', 'openExternal', safeUrl)).catch(() => {});
      } catch {
        /* best-effort */
      }
    } else {
      window.open(safeUrl, '_blank', 'noopener,noreferrer');
    }
  };
  const showMacManualGuide =
    visibleResult.status === 'available' && Boolean(visibleResult.manual) && isMacPlatform();
  const safeDownloadUrl =
    visibleResult.status === 'available' && isSafeHttpsDownloadUrl(visibleResult.downloadUrl)
      ? visibleResult.downloadUrl.trim()
      : null;

  let title = t('update.title');
  let description: string;
  let actions: React.ReactNode;
  if (visibleResult.status === 'available') {
    title = visibleResult.isMajor ? t('update.newMajor') : t('update.available');
    description = t('update.availableDesc', {
      current: visibleResult.currentVersion,
      latest: visibleResult.latestVersion,
    });
    if (visibleResult.manual) {
      actions = (
        <>
          <Button onClick={dismiss}>{t('update.later')}</Button>
          {safeDownloadUrl && (
            <Button
              appearance="primary"
              onClick={() => {
                openDownload(safeDownloadUrl);
                dismiss();
              }}
            >
              {t('update.download')}
            </Button>
          )}
        </>
      );
    } else if (phase === 'downloaded') {
      actions = (
        <>
          <Button onClick={dismiss}>{t('update.installLater')}</Button>
          <Button appearance="primary" onClick={() => void install()}>
            {t('update.restartInstall')}
          </Button>
        </>
      );
    } else if (phase === 'downloading') {
      actions = (
        <InlineNotice
          intent="neutral"
          icon={null}
          compact
          animated={false}
          className="update-progress"
          role="status"
        >
          <ProgressBar
            value={Math.max(0, Math.min(1, percent / 100))}
            aria-label={t('update.downloadProgress', { percent })}
          />
          <span>{t('update.downloadProgress', { percent })}</span>
        </InlineNotice>
      );
    } else {
      actions = (
        <>
          <Button onClick={dismiss}>{t('update.later')}</Button>
          <Button appearance="primary" onClick={() => void download()}>
            {t('update.download')}
          </Button>
        </>
      );
    }
  } else if (visibleResult.status === 'up-to-date') {
    title = t('update.upToDate');
    description = t('update.upToDateDesc', { current: visibleResult.currentVersion });
    actions = (
      <Button appearance="primary" onClick={dismiss}>
        {t('update.ok')}
      </Button>
    );
  } else if (visibleResult.status === 'dev') {
    description = t('update.devDesc', { current: visibleResult.currentVersion });
    actions = (
      <Button appearance="primary" onClick={dismiss}>
        {t('update.ok')}
      </Button>
    );
  } else if (visibleResult.status === 'not-configured') {
    title = t('update.notConfigured');
    description = t('update.notConfiguredDesc');
    actions = (
      <Button appearance="primary" onClick={dismiss}>
        {t('update.ok')}
      </Button>
    );
  } else {
    title = t('update.error');
    description = visibleResult.message;
    actions = (
      <Button appearance="primary" onClick={dismiss}>
        {t('update.ok')}
      </Button>
    );
  }

  return (
    <Dialog
      open={retained.open}
      onOpenChange={(_, data) => {
        if (!data.open && phase !== 'downloading') dismiss();
      }}
      {...motion.dialog}
    >
      <DialogSurface
        className="closure-global-dialog closure-global-dialog--md"
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle>{title}</DialogTitle>
          <DialogContent className="update-dialog-body">
            {visibleResult.status === 'available' && visibleResult.isMajor && (
              <p className="update-major-banner">{t('update.majorHint')}</p>
            )}
            <p className="closure-dialog-description">{description}</p>
            {showMacManualGuide && (
              <div className="update-macos-manual-guide" data-macos-manual-guide="true">
                <div className="update-macos-manual-guide__header">
                  <FluentIcon name="info" />
                  <span>{t('update.macosManualTitle')}</span>
                </div>
                <ol className="update-macos-manual-guide__steps">
                  <li>{t('update.macosManualStep1')}</li>
                  <li>{t('update.macosManualStep2')}</li>
                  <li>{t('update.macosManualStep3')}</li>
                </ol>
              </div>
            )}
            {visibleResult.status === 'available' && visibleResult.releaseNotes && (
              <pre className="update-release-notes">{visibleResult.releaseNotes}</pre>
            )}
          </DialogContent>
          <DialogActions>{actions}</DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
