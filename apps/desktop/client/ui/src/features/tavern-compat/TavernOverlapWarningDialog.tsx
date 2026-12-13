import { useRef } from 'react';
import type { TavernOverlapAssessment } from '@closure/shared-contracts';
import { Button } from '../../shared/components/fluent';
import { useRetainedItem } from '../../shared/components/detail-pane';
import { AppDialog } from '../../shared/components/shells';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { TAVERN_MODAL_IDS } from './tavernCompatConstants';
import { getTavernOverlapKindLabel, getTavernOverlapNativeFeatureLabel } from './tavernCompatI18n';

export interface TavernOverlapWarningDialogProps {
  open: boolean;
  scriptName: string;
  assessment: TavernOverlapAssessment | null;
  onAbandon: () => void;
  onProceedAnyway: () => void;
}

export function TavernOverlapWarningDialog({
  open,
  scriptName,
  assessment,
  onAbandon,
  onProceedAnyway,
}: TavernOverlapWarningDialogProps) {
  const locale = useAppStore((s) => s.resolvedLocale ?? 'zh-CN');
  const { t } = useI18n(locale);
  const { display: retainedAssessment } = useRetainedItem<TavernOverlapAssessment>(
    open ? assessment : null,
  );
  const retainedNameRef = useRef(scriptName);
  if (scriptName) {
    retainedNameRef.current = scriptName;
  }

  const displayName = scriptName || retainedNameRef.current;
  const overlapKinds = retainedAssessment?.overlapKinds ?? [];

  return (
    <AppDialog
      modalId={TAVERN_MODAL_IDS.overlap}
      open={open}
      onClose={onAbandon}
      title={t('tavernCompat.overlap.dialogTitle')}
      iconName="warning"
      tone="warning"
      size="md"
      priority="confirm"
      modalType="alert"
      closeOnBackdropClick={false}
      showCloseButton={false}
      data-testid="tavern-overlap-warning-dialog"
      footer={
        <>
          <Button
            appearance="subtle"
            onClick={onProceedAnyway}
            data-testid="tavern-overlap-proceed-btn"
          >
            {t('tavernCompat.overlap.proceedAnywayBtn')}
          </Button>
          <Button appearance="primary" onClick={onAbandon} data-testid="tavern-overlap-abandon-btn">
            {t('tavernCompat.overlap.abandonBtn')}
          </Button>
        </>
      }
    >
      <div className="closure-stack--md">
        <p className="closure-section-subtitle">
          {t('tavernCompat.overlap.dialogDesc', { name: displayName })}
        </p>

        {overlapKinds.length > 0 ? (
          <div className="closure-stack--tight">
            <div className="closure-section-title">
              {t('tavernCompat.overlap.matchedDomainsLabel')}
            </div>
            <ul className="tavern-overlap-list">
              {overlapKinds.map((kind) => (
                <li key={kind} className="closure-surface--subtle tavern-overlap-item">
                  <span className="closure-section-title">
                    {getTavernOverlapKindLabel(t, kind)}
                  </span>
                  <span className="closure-muted">
                    {t('tavernCompat.overlap.recommendationLine', {
                      nativeFeature: getTavernOverlapNativeFeatureLabel(t, kind),
                    })}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
    </AppDialog>
  );
}
