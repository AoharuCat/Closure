import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { TavernDisclaimerReceipt, TavernOverlapAssessment } from '@closure/shared-contracts';
import { Badge, Button, Checkbox, Spinner } from '../../shared/components/fluent';
import { AlertBanner } from '../../shared/components/feedback';
import { CopyIconButton } from '../../shared/components/motion';
import { AppDialog } from '../../shared/components/shells';
import { tavernMutateAsset } from '../../shared/api/tavernCompatApi';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useTavernCompatStore } from '../../shared/store/tavernCompatStore';
import {
  TAVERN_DISCLAIMER_VERSION,
  TAVERN_MODAL_IDS,
  TAVERN_MODULE_UNLOCK_TARGET_ID,
} from './tavernCompatConstants';
import { getTavernErrorMessage, getTavernPluginTierLabel } from './tavernCompatI18n';

export interface TavernDisclaimerDialogProps {
  open: boolean;
  scope: 'module_unlock' | 'script_import';
  targetId?: string;
  filename?: string;
  sha256?: string;
  overlapAssessment?: TavernOverlapAssessment | null;
  /** When false, skips `accept_disclaimer` IPC and delegates persistence to caller (e.g. `import_script`). */
  persistReceipt?: boolean;
  onAccepted: (receipt?: TavernDisclaimerReceipt) => void;
  onCancel: () => void;
}

/**
 * Mandatory first-unlock (`module_unlock`) & per-script (`script_import`) disclaimer modal.
 * Stays mounted so `AppDialog` + `useDialogMotion` exit transitions stay intact.
 */
export function TavernDisclaimerDialog({
  open,
  scope,
  targetId,
  filename,
  sha256,
  overlapAssessment,
  persistReceipt,
  onAccepted,
  onCancel,
}: TavernDisclaimerDialogProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const checkboxId = useId();

  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    if (open) {
      setChecked(false);
      setErrorMessage(null);
    }
  }, [open, scope, targetId, sha256]);

  const handleClose = useCallback(() => {
    if (busyRef.current) return;
    onCancel();
  }, [onCancel]);

  const handleConfirm = useCallback(async () => {
    if (!checked || busyRef.current) return;
    const shouldPersist =
      persistReceipt ?? (scope === 'module_unlock' || Boolean(targetId && sha256));
    if (!shouldPersist) {
      onAccepted(undefined);
      return;
    }

    busyRef.current = true;
    setBusy(true);
    setErrorMessage(null);
    try {
      const resolvedTargetId =
        scope === 'module_unlock'
          ? targetId || TAVERN_MODULE_UNLOCK_TARGET_ID
          : targetId || filename || 'script';
      const result = await tavernMutateAsset({
        action: 'accept_disclaimer',
        scope,
        targetId: resolvedTargetId,
        ...(sha256 ? { sha256 } : {}),
        disclaimerVersion: TAVERN_DISCLAIMER_VERSION,
      });
      if (!result.ok) {
        setErrorMessage(getTavernErrorMessage(t, result.code, result.error));
        return;
      }
      if (scope === 'module_unlock') {
        useTavernCompatStore.getState().setModuleUnlocked(true);
      }
      onAccepted(result.receipt);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [checked, filename, onAccepted, persistReceipt, scope, sha256, t, targetId]);

  const isModuleUnlock = scope === 'module_unlock';
  const shortSha256 = sha256 ? sha256.slice(0, 12) : '';

  return (
    <AppDialog
      modalId={TAVERN_MODAL_IDS.disclaimer}
      open={open}
      onClose={handleClose}
      priority="confirm"
      modalType="alert"
      size="md"
      tone="warning"
      iconName="shield"
      closeOnBackdropClick={false}
      closeOnEscape={false}
      showCloseButton={false}
      title={t(
        isModuleUnlock
          ? 'tavernCompat.disclaimer.moduleTitle'
          : 'tavernCompat.disclaimer.scriptTitle',
      )}
      subtitle={t('tavernCompat.disclaimer.intro')}
      data-testid="tavern-disclaimer-dialog"
      footer={
        <>
          <Button
            type="button"
            appearance="secondary"
            disabled={busy}
            data-testid="tavern-disclaimer-cancel-btn"
            onClick={handleClose}
          >
            {t('tavernCompat.disclaimer.cancel')}
          </Button>
          <Button
            type="button"
            appearance="primary"
            disabled={!checked || busy}
            data-testid="tavern-disclaimer-confirm-btn"
            icon={busy ? <Spinner size="extra-tiny" /> : undefined}
            onClick={() => void handleConfirm()}
          >
            {t(
              isModuleUnlock
                ? 'tavernCompat.disclaimer.confirmUnlock'
                : 'tavernCompat.disclaimer.confirmImport',
            )}
          </Button>
        </>
      }
    >
      <div className="closure-stack--md">
        {errorMessage ? (
          <AlertBanner intent="error" compact>
            {errorMessage}
          </AlertBanner>
        ) : null}

        {!isModuleUnlock && (filename || sha256 || overlapAssessment) ? (
          <div
            className="closure-surface--subtle closure-stack--tight"
            style={{ padding: 'var(--space-sm) var(--space-md)' }}
          >
            {filename ? (
              <div className="closure-row">
                <span className="closure-truncate">
                  {t('tavernCompat.disclaimer.scriptMetaFile', { filename })}
                </span>
              </div>
            ) : null}
            {sha256 ? (
              <div className="closure-row">
                <code className="closure-mono">
                  {t('tavernCompat.disclaimer.scriptMetaHash', { sha256: shortSha256 })}
                </code>
                <CopyIconButton
                  text={sha256}
                  label={t('tavernCompat.disclaimer.copyHashTooltip')}
                />
              </div>
            ) : null}
            {overlapAssessment ? (
              <div className="closure-row">
                <Badge
                  appearance="outline"
                  color={overlapAssessment.recommendDiscourage ? 'warning' : 'informative'}
                  size="small"
                >
                  {t('tavernCompat.disclaimer.scriptMetaTier', {
                    tier: getTavernPluginTierLabel(t, overlapAssessment.tier),
                  })}
                </Badge>
              </div>
            ) : null}
          </div>
        ) : null}

        <ul
          className="closure-stack--tight"
          style={{ margin: 0, paddingInlineStart: 'var(--space-lg)' }}
        >
          <li>{t('tavernCompat.disclaimer.bulletNoBundled')}</li>
          <li>{t('tavernCompat.disclaimer.bulletUserRisk')}</li>
          <li>{t('tavernCompat.disclaimer.bulletSandbox')}</li>
          <li>{t('tavernCompat.disclaimer.bulletShowcase')}</li>
        </ul>

        <Checkbox
          id={checkboxId}
          checked={checked}
          disabled={busy}
          data-testid="tavern-disclaimer-checkbox"
          onChange={(_, data) => setChecked(Boolean(data.checked))}
          label={t('tavernCompat.disclaimer.checkboxLabel')}
        />
      </div>
    </AppDialog>
  );
}
