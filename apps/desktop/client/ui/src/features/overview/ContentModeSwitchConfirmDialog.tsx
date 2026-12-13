import type { BookDistributionProfile } from '@closure/shared-contracts';
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  FluentIcon,
  MessageBar,
  MessageBarBody,
} from '../../shared/components/fluent';
import { useDialogMotion } from '../../shared/components/settings/useDialogMotion';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useModalStackRegistration } from '../../shared/store/modalStackStore';

export type ContentModeSwitchConfirmDialogProps = {
  open: boolean;
  fromProfile: BookDistributionProfile;
  toProfile: BookDistributionProfile;
  existingChapterCount: number;
  submitting?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
};

export function ContentModeSwitchConfirmDialog({
  open,
  fromProfile,
  toProfile,
  existingChapterCount,
  submitting = false,
  onCancel,
  onConfirm,
}: ContentModeSwitchConfirmDialogProps) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const motion = useDialogMotion(open);
  useModalStackRegistration('content-mode-switch-confirm-dialog', open, 'confirm', () => {
    if (!submitting) onCancel();
  });

  const switchingToR18 = toProfile === 'adult_native_r18';
  const fromLabel = t(`overviewSetup.profile_${fromProfile}`);
  const toLabel = t(`overviewSetup.profile_${toProfile}`);

  const impacts = switchingToR18
    ? [
        t('overviewSetup.switchImpactToR18_1'),
        t('overviewSetup.switchImpactToR18_2'),
        t('overviewSetup.switchImpactToR18_3', { count: existingChapterCount }),
      ]
    : [
        t('overviewSetup.switchImpactToAllAges_1'),
        t('overviewSetup.switchImpactToAllAges_2'),
        t('overviewSetup.switchImpactToAllAges_3', { count: existingChapterCount }),
      ];

  return (
    <Dialog
      open={open}
      modalType="alert"
      onOpenChange={(_, data) => {
        if (!data.open && !submitting) onCancel();
      }}
      {...motion.dialog}
    >
      <DialogSurface
        className="closure-global-dialog closure-global-dialog--md content-mode-switch-dialog"
        {...motion.surface}
      >
        <DialogBody>
          <DialogTitle
            action={
              <Button
                appearance="subtle"
                icon={<FluentIcon name="close" />}
                aria-label={t('overviewSetup.switchCancel')}
                onClick={onCancel}
                disabled={submitting}
              />
            }
          >
            {t(
              switchingToR18
                ? 'overviewSetup.switchToR18Title'
                : 'overviewSetup.switchToAllAgesTitle',
            )}
          </DialogTitle>

          <DialogContent className="content-mode-switch-dialog__content">
            <p className="content-mode-switch-dialog__lead">
              {t(
                switchingToR18
                  ? 'overviewSetup.switchLeadToR18'
                  : 'overviewSetup.switchLeadToAllAges',
                {
                  fromLabel,
                  toLabel,
                },
              )}
            </p>

            <ul className="content-mode-switch-dialog__impacts">
              {impacts.map((line, index) => (
                <li key={index} className="content-mode-switch-dialog__impact-item">
                  {line}
                </li>
              ))}
            </ul>

            <MessageBar intent="info" className="content-mode-switch-dialog__promise">
              <MessageBarBody>
                {t('overviewSetup.switchChapterSafePromise', { count: existingChapterCount })}
              </MessageBarBody>
            </MessageBar>
          </DialogContent>

          <DialogActions>
            <Button
              appearance="secondary"
              onClick={onCancel}
              disabled={submitting}
              data-testid="cancel-content-mode-switch"
            >
              {t('overviewSetup.switchCancel')}
            </Button>
            <Button
              appearance="primary"
              onClick={onConfirm}
              disabled={submitting}
              data-testid="confirm-content-mode-switch"
            >
              {t(
                switchingToR18
                  ? 'overviewSetup.switchConfirmToR18'
                  : 'overviewSetup.switchConfirmToAllAges',
              )}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
