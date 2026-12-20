import type { PreWriteFailedCheck } from '@closure/shared-contracts';
import { Button, FluentIcon } from '../../shared/components/fluent';
import { InlineNotice } from '../../shared/components/feedback';
import { requestConfirm } from '../../shared/components/shells';
import '../writing-rules/exemplars/styleExemplars.css';

export function isUnskippablePreWriteCheck(
  check: Pick<PreWriteFailedCheck, 'checkId' | 'details'>,
): boolean {
  if (check.checkId === 'foundation.text_model_configured') return true;
  if (check.details && typeof check.details === 'object') {
    const rec = check.details as Record<string, unknown>;
    if (rec.unskippable === true) return true;
  }
  return false;
}

export interface PreWriteSkipConfirmSectionProps {
  checks: readonly PreWriteFailedCheck[];
  isSandbox?: boolean;
  disabled?: boolean;
  onConfirmSkip: () => void | Promise<void>;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export function PreWriteSkipConfirmSection({
  checks,
  isSandbox = false,
  disabled = false,
  onConfirmSkip,
  t,
}: PreWriteSkipConfirmSectionProps) {
  const hasUnskippable = checks.some((check) => isUnskippablePreWriteCheck(check));
  const blocked = isSandbox || hasUnskippable;

  const handleClick = async () => {
    if (blocked || disabled) return;
    const confirmed = await requestConfirm({
      title: t('outlinePage.readinessValve.skipWithRiskConfirmTitle'),
      message: t('outlinePage.readinessValve.skipWithRiskConfirmBody', {
        count: checks.length,
      }),
      confirmLabel: t('outlinePage.readinessValve.skipWithRiskBtn'),
      variant: 'warning',
    });
    if (!confirmed) return;
    await onConfirmSkip();
  };

  return (
    <div className="se-skip-section" data-testid="prewrite-skip-confirm-section">
      {blocked ? (
        <InlineNotice intent="warning" compact data-testid="prewrite-skip-disabled-reason">
          {t(
            isSandbox
              ? 'outlinePage.readinessValve.skipDisabledSandbox'
              : 'outlinePage.readinessValve.skipDisabledNoModel',
          )}
        </InlineNotice>
      ) : (
        <span className="se-card-meta">{t('outlinePage.readinessValve.skipWithRiskHint')}</span>
      )}
      <Button
        size="small"
        appearance="subtle"
        icon={<FluentIcon name="warning" />}
        disabled={blocked || disabled}
        data-testid="prewrite-skip-with-risk-btn"
        onClick={() => {
          void handleClick();
        }}
      >
        {t('outlinePage.readinessValve.skipWithRiskBtn')}
      </Button>
    </div>
  );
}
