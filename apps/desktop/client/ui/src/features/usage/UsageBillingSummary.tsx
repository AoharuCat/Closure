import type {
  BillableUsage,
  UsageBillingSummary,
  UsageCurrencyCost,
  UsagePriceComponent,
} from '@closure/shared-contracts';
import { Tooltip } from '../../shared/components/Tooltip';
import { formatTokenCount } from '../../shared/utils/numberFormat';

export type UsageTranslateFn = (key: string, vars?: Record<string, string | number>) => string;

/**
 * 判定是否存在可展示的新域计费数据（含已定价币种分组或未配组件单价的新域调用）。
 * 纯 legacy 调用无 `billing`，返回 false，保证空台账与纯 legacy 零新增区块。
 */
export function hasBillingSummary(
  billing: UsageBillingSummary | undefined,
): billing is UsageBillingSummary {
  return billing !== undefined && (billing.byCurrency.length > 0 || billing.unpricedCalls > 0);
}

/** 缺失计费单元列表格式化（双语分隔符，未知枚举值安全回落原文）。 */
export function formatMissingUnits(
  units: readonly UsagePriceComponent['unit'][],
  t: UsageTranslateFn,
): string {
  const sep = t('usageBilling.listSeparator');
  const joiner = sep === 'usageBilling.listSeparator' ? ', ' : sep;
  return units
    .map((unit) => {
      const key = `usageBilling.units.${unit}`;
      const label = t(key);
      return label === key ? unit : label;
    })
    .join(joiner);
}

/** 最近调用表的非 Token 计费单元紧凑摘要（仅 requests / decisions 有值时返回非空串）。 */
export function formatNonTokenBillableUnits(
  billableUsage: BillableUsage | undefined,
  t: UsageTranslateFn,
): string | null {
  if (!billableUsage) return null;
  const parts: string[] = [];
  if (billableUsage.requests !== undefined) {
    parts.push(
      t('usageBilling.unitCounts.requests', {
        count: formatTokenCount(billableUsage.requests),
      }),
    );
  }
  if (billableUsage.decisions !== undefined) {
    parts.push(
      t('usageBilling.unitCounts.decisions', {
        count: formatTokenCount(billableUsage.decisions),
      }),
    );
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function MeasurementBadge({
  t,
  measurement,
}: {
  t: UsageTranslateFn;
  measurement: UsageCurrencyCost['usageMeasurement'];
}) {
  if (measurement === 'unknown') {
    return (
      <Tooltip label={t('usageBilling.measurementUnknownTooltip')} multiline>
        <span className="usage-billing-badge is-unknown">
          {t('usageBilling.measurementUnknown')}
        </span>
      </Tooltip>
    );
  }
  if (measurement === 'estimated') {
    return (
      <Tooltip label={t('usageBilling.measurementEstimatedTooltip')} multiline>
        <span className="usage-billing-badge is-estimated">
          {t('usageBilling.measurementEstimated')}
        </span>
      </Tooltip>
    );
  }
  return (
    <Tooltip label={t('usageBilling.measurementActualTooltip')} multiline>
      <span className="usage-billing-badge is-actual">{t('usageBilling.measurementActual')}</span>
    </Tooltip>
  );
}

/**
 * 单条 `(currency, usageMeasurement)` 费用项渲染（严格三分支契约）：
 * 1. `unknown`：仅显示币种 +「数量未报」+ 调用次数/缺项，不读取 knownSubtotal，绝不渲染 0；
 * 2. `!complete`（actual | estimated）：仅作为「已知小计」呈现，附缺失单元列表；
 * 3. `complete`（actual | estimated）：显示配置单价推算金额（实报 0 用量合法显示 ≈ 0）。
 */
export function UsageCurrencyCostItem({
  t,
  cost,
  formatAmount,
  showCalls,
  compact = false,
}: {
  t: UsageTranslateFn;
  cost: UsageCurrencyCost;
  formatAmount: (n: number) => string;
  showCalls: boolean;
  compact?: boolean;
}) {
  const callsNode = showCalls ? (
    <span className="usage-billing-calls">
      {t('usageBilling.callsSuffix', { n: formatTokenCount(cost.calls) })}
    </span>
  ) : null;

  const missingNode =
    cost.missingUnits.length > 0 ? (
      <span className="usage-billing-missing">
        {t('usageBilling.missingUnitsBadge', {
          units: formatMissingUnits(cost.missingUnits, t),
        })}
      </span>
    ) : null;

  if (cost.usageMeasurement === 'unknown') {
    return (
      <div
        className={`usage-billing-item is-unknown${compact ? ' is-compact' : ''}`}
        data-measurement="unknown"
        data-complete="false"
      >
        <span className="usage-billing-item-main">
          <span className="usage-billing-currency">{cost.currency}</span>
          <MeasurementBadge t={t} measurement="unknown" />
          {callsNode}
        </span>
        {missingNode}
      </div>
    );
  }

  if (!cost.complete) {
    return (
      <div
        className={`usage-billing-item is-partial${compact ? ' is-compact' : ''}`}
        data-measurement={cost.usageMeasurement}
        data-complete="false"
      >
        <span className="usage-billing-item-main">
          <Tooltip label={t('usageBilling.partialSubtotalTooltip')} multiline>
            <span className="usage-billing-amount is-partial">
              {t('usageBilling.partialSubtotal', {
                currency: cost.currency,
                amount: formatAmount(cost.knownSubtotal),
              })}
            </span>
          </Tooltip>
          <MeasurementBadge t={t} measurement={cost.usageMeasurement} />
          {callsNode}
        </span>
        {missingNode}
      </div>
    );
  }

  return (
    <div
      className={`usage-billing-item is-complete${compact ? ' is-compact' : ''}`}
      data-measurement={cost.usageMeasurement}
      data-complete="true"
    >
      <span className="usage-billing-item-main">
        <span className="usage-billing-amount">
          {t('usageBilling.completeEstimate', {
            currency: cost.currency,
            amount: formatAmount(cost.knownSubtotal),
          })}
        </span>
        <MeasurementBadge t={t} measurement={cost.usageMeasurement} />
        {callsNode}
      </span>
    </div>
  );
}

/**
 * 窗口瓦片与 `byModel` 行共用的新域计费列表。
 * 各 `(currency, usageMeasurement)` 严格保持独立行，绝不跨组相加。
 */
export function UsageBillingSummaryBlock({
  t,
  billing,
  formatAmount,
  showHeader = false,
  compact = false,
}: {
  t: UsageTranslateFn;
  billing: UsageBillingSummary;
  formatAmount: (n: number) => string;
  showHeader?: boolean;
  compact?: boolean;
}) {
  return (
    <div
      className={`usage-billing-group${compact ? ' is-compact' : ''}`}
      data-testid="usage-billing-group"
    >
      {showHeader ? (
        <div className="usage-billing-header">
          <span className="usage-billing-heading">{t('usageBilling.sectionTitle')}</span>
          <Tooltip label={t('usageBilling.sectionTooltip')} multiline>
            <span className="usage-billing-disclaimer-tag" tabIndex={0}>
              {t('usageBilling.priceDerivedTag')}
            </span>
          </Tooltip>
        </div>
      ) : null}
      {billing.byCurrency.length > 0 ? (
        <div className="usage-billing-list">
          {billing.byCurrency.map((cost) => (
            <UsageCurrencyCostItem
              key={`${cost.currency}:${cost.usageMeasurement}`}
              t={t}
              cost={cost}
              formatAmount={formatAmount}
              showCalls
              compact={compact}
            />
          ))}
        </div>
      ) : null}
      {billing.unpricedCalls > 0 ? (
        <span className="usage-billing-unpriced">
          {billing.byCurrency.length > 0
            ? t('usageBilling.unpricedCallsAdditional', {
                n: formatTokenCount(billing.unpricedCalls),
              })
            : t('usageBilling.unpricedCallsOnly', {
                n: formatTokenCount(billing.unpricedCalls),
              })}
        </span>
      ) : null}
    </div>
  );
}
