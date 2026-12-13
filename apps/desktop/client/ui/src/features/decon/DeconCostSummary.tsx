import type { DeconCost } from '@closure/shared-contracts';
import { useI18n } from '../../shared/i18n/useI18n';

export function DeconCostSummary({
  cost,
  verificationFailed = false,
  locale,
}: {
  cost: DeconCost;
  verificationFailed?: boolean;
  locale: string;
}) {
  const { t } = useI18n(locale);
  const accounting = cost.nativeAccounting;
  const unresolved = verificationFailed || accounting?.hasUnknown === true;
  return (
    <>
      <span className="materials-chip materials-chip--muted decon-cost-chip">
        {t(accounting ? 'decon.knownCostLabel' : 'decon.costLabel', {
          tokens: cost.totalTokens.toLocaleString(),
        })}
      </span>
      {accounting && (
        <span className="materials-chip materials-chip--muted decon-cost-chip">
          {t('decon.nativeAttempts', { count: cost.calls })}
        </span>
      )}
      {accounting && accounting.heldTokens > 0 && (
        <span className="materials-chip materials-chip--muted decon-cost-chip">
          {t('decon.reservedTokens', { tokens: accounting.heldTokens.toLocaleString() })}
        </span>
      )}
      {unresolved && (
        <span
          className="materials-chip decon-cost-chip decon-cost-chip--warn"
          data-decon-usage-unknown="true"
        >
          {t('decon.nativeUsageUnknown')}
        </span>
      )}
      {accounting?.hasViolation && (
        <span className="materials-chip decon-cost-chip decon-cost-chip--warn">
          {t('decon.nativeUsageViolation')}
        </span>
      )}
    </>
  );
}
