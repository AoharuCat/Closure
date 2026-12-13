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
import { useModalStackRegistration } from '../store/modalStackStore';
import { isMacPlatform } from '../platform/macosShortcuts';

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
  const motion = useDialogMotion(open && !!result);
  useModalStackRegistration('update-available-dialog', open && !!result, 'dialog', () => {
    if (phase !== 'downloading') dismiss();
  });
  if (!open || !result) return null;

  const openDownload = (url: string) => {
    if (!isSafeHttpsDownloadUrl(url)) return;
    const safeUrl = url.trim();
    if (window.closureDesktop?.system?.openExternal) {
      try {
        void Promise.resolve(window.closureDesktop.system.openExternal(safeUrl)).catch(() => {});
      } catch {
        /* best-effort */
      }
    } else {
      window.open(safeUrl, '_blank', 'noopener,noreferrer');
    }
  };
  const showMacManualGuide =
    result.status === 'available' && Boolean(result.manual) && isMacPlatform();
  const safeDownloadUrl =
    result.status === 'available' && isSafeHttpsDownloadUrl(result.downloadUrl)
      ? result.downloadUrl.trim()
      : null;

  let title = t('update.title');
  let description: string;
  let actions: React.ReactNode;
  if (result.status === 'available') {
    title = result.isMajor ? t('update.newMajor') : t('update.available');
    description = t('update.availableDesc', {
      current: result.currentVersion,
      latest: result.latestVersion,
    });
    if (result.manual) {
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
        <div className="update-progress" role="status">
          <ProgressBar
            value={Math.max(0, Math.min(1, percent / 100))}
            aria-label={t('update.downloadProgress', { percent })}
          />
          <span>{t('update.downloadProgress', { percent })}</span>
        </div>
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
  } else if (result.status === 'up-to-date') {
    title = t('update.upToDate');
    description = t('update.upToDateDesc', { current: result.currentVersion });
    actions = (
      <Button appearance="primary" onClick={dismiss}>
        {t('update.ok')}
      </Button>
    );
  } else if (result.status === 'dev') {
    description = t('update.devDesc', { current: result.currentVersion });
    actions = (
      <Button appearance="primary" onClick={dismiss}>
        {t('update.ok')}
      </Button>
    );
  } else if (result.status === 'not-configured') {
    title = t('update.notConfigured');
    description = t('update.notConfiguredDesc');
    actions = (
      <Button appearance="primary" onClick={dismiss}>
        {t('update.ok')}
      </Button>
    );
  } else {
    title = t('update.error');
    description = result.message;
    actions = (
      <Button appearance="primary" onClick={dismiss}>
        {t('update.ok')}
      </Button>
    );
  }

  return (
    <Dialog
      open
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
            {result.status === 'available' && result.isMajor && (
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
            {result.status === 'available' && result.releaseNotes && (
              <pre className="update-release-notes">{result.releaseNotes}</pre>
            )}
          </DialogContent>
          <DialogActions>{actions}</DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
