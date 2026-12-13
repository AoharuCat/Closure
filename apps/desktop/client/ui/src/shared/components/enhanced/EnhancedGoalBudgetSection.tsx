import { useId, useMemo } from 'react';
import type { EnhancedRuntimeBudgetUnits, EnhancedRuntimeGoal } from '@closure/shared-contracts';
import { Button, FluentIcon, Input } from '../fluent';
import { FieldError } from '../feedback';
import { CollapseMotion } from '../motion';
import type { EnhancedGoalStateInput } from './enhancedGoalState';

export type BudgetCountDimension = 'tokens' | 'billableRequests' | 'decisions';
export const BUDGET_COUNT_DIMENSIONS: readonly BudgetCountDimension[] = [
  'tokens',
  'billableRequests',
  'decisions',
];

export function hasAnyBudgetUnits(units: EnhancedRuntimeBudgetUnits | undefined): boolean {
  if (!units) return false;
  if ((units.tokens ?? 0) > 0 || (units.billableRequests ?? 0) > 0 || (units.decisions ?? 0) > 0) {
    return true;
  }
  return Object.values(units.moneyMicros ?? {}).some((v) => v > 0);
}

export function formatBudgetMoneyMicros(micros: number, locale: string): string {
  const major = micros / 1_000_000;
  try {
    return new Intl.NumberFormat(locale, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 6,
    }).format(major);
  } catch {
    return major.toFixed(2);
  }
}

export function parsePositiveSafeInt(
  raw: string,
): { state: 'empty' } | { state: 'invalid' } | { state: 'valid'; value: number } {
  const trimmed = raw.trim();
  if (trimmed === '') return { state: 'empty' };
  if (!/^[1-9]\d*$/.test(trimmed)) return { state: 'invalid' };
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) return { state: 'invalid' };
  return { state: 'valid', value: num };
}

/**
 * Exact major-currency decimal to integer micros converter (no float drift).
 * Accepts positive decimal values with up to 6 fractional digits (e.g. "0.29" -> 290000).
 */
export function parsePositiveMoneyMajorToMicros(
  raw: string,
): { state: 'empty' } | { state: 'invalid' } | { state: 'valid'; micros: number } {
  const trimmed = raw.trim();
  if (trimmed === '') return { state: 'empty' };
  const match = /^(?:(\d+)(?:\.(\d{1,6}))?|\.(\d{1,6}))$/.exec(trimmed);
  if (!match) return { state: 'invalid' };
  const wholePart = match[1] ?? '0';
  const fracPart = match[2] ?? match[3] ?? '';
  const total = BigInt(wholePart) * 1_000_000n + BigInt(fracPart.padEnd(6, '0'));
  if (total <= 0n || total > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { state: 'invalid' };
  }
  return { state: 'valid', micros: Number(total) };
}

export function extractBudgetDimensions(budget: EnhancedRuntimeGoal['budget']): {
  counts: BudgetCountDimension[];
  currencies: string[];
} {
  if (!budget) return { counts: [], currencies: [] };
  const counts = BUDGET_COUNT_DIMENSIONS.filter(
    (dim) =>
      budget.caps[dim] !== undefined ||
      budget.known[dim] !== undefined ||
      budget.held[dim] !== undefined,
  );
  const currencySet = new Set<string>([
    ...Object.keys(budget.caps.moneyMicros ?? {}),
    ...Object.keys(budget.known.moneyMicros ?? {}),
    ...Object.keys(budget.held.moneyMicros ?? {}),
  ]);
  const currencies = Array.from(currencySet)
    .filter((code) => /^[A-Z]{3}$/.test(code))
    .sort();
  return { counts, currencies };
}

export interface ParsedBudgetDelta {
  hasInvalid: boolean;
  hasInvalidCount: boolean;
  hasInvalidMoney: boolean;
  hasPositive: boolean;
  units: EnhancedRuntimeBudgetUnits;
}

export function parseBudgetDeltaInputs(
  editableDimensions: { counts: BudgetCountDimension[]; currencies: string[] },
  deltaInputs: Record<string, string>,
): ParsedBudgetDelta {
  let hasInvalidCount = false;
  let hasInvalidMoney = false;
  let hasPositive = false;
  const units: EnhancedRuntimeBudgetUnits = {};
  const moneyMicros: Record<string, number> = {};

  for (const dim of editableDimensions.counts) {
    const res = parsePositiveSafeInt(deltaInputs[dim] ?? '');
    if (res.state === 'invalid') hasInvalidCount = true;
    else if (res.state === 'valid') {
      units[dim] = res.value;
      hasPositive = true;
    }
  }
  for (const currency of editableDimensions.currencies) {
    const res = parsePositiveMoneyMajorToMicros(deltaInputs[`money:${currency}`] ?? '');
    if (res.state === 'invalid') hasInvalidMoney = true;
    else if (res.state === 'valid') {
      moneyMicros[currency] = res.micros;
      hasPositive = true;
    }
  }
  if (Object.keys(moneyMicros).length > 0) units.moneyMicros = moneyMicros;

  return {
    hasInvalid: hasInvalidCount || hasInvalidMoney,
    hasInvalidCount,
    hasInvalidMoney,
    hasPositive,
    units,
  };
}

export interface EnhancedGoalBudgetSectionProps {
  goal: EnhancedGoalStateInput;
  refIdentity: string;
  activeLocale: string;
  compact: boolean;
  busy: 'continue' | 'cancel' | null;
  isBudgetPaused: boolean;
  showBudgetMetrics: boolean;
  canExpandBudgetDelta: boolean;
  manualBudgetExpand: boolean;
  showBudgetDeltaForm: boolean;
  budgetAdditionRequired: boolean;
  budgetDimensions: { counts: BudgetCountDimension[]; currencies: string[] };
  editableDimensions: { counts: BudgetCountDimension[]; currencies: string[] };
  deltaInputs: Record<string, string>;
  parsedDelta: ParsedBudgetDelta;
  onToggleManualExpand: () => void;
  onChangeDeltaInput: (fieldKey: string, value: string) => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export function EnhancedGoalBudgetSection({
  goal,
  refIdentity,
  activeLocale,
  compact,
  busy,
  isBudgetPaused,
  showBudgetMetrics,
  canExpandBudgetDelta,
  manualBudgetExpand,
  showBudgetDeltaForm,
  budgetAdditionRequired,
  budgetDimensions,
  editableDimensions,
  deltaInputs,
  parsedDelta,
  onToggleManualExpand,
  onChangeDeltaInput,
  t,
}: EnhancedGoalBudgetSectionProps) {
  const budgetAddId = useId();
  const isTokenOnlyFallback = useMemo(() => {
    if (!showBudgetDeltaForm) return false;
    const hasExplicitMultiUnit = Boolean(
      goal.budget?.caps.billableRequests !== undefined ||
        goal.budget?.caps.decisions !== undefined ||
        Object.keys(goal.budget?.caps.moneyMicros ?? {}).length > 0,
    );
    return (
      !hasExplicitMultiUnit &&
      editableDimensions.currencies.length === 0 &&
      editableDimensions.counts.length === 1 &&
      editableDimensions.counts[0] === 'tokens'
    );
  }, [showBudgetDeltaForm, goal.budget, editableDimensions]);

  const formatMetricText = (
    label: string,
    knownFormatted: string | null,
    capFormatted: string | null,
    hasUnknown: boolean,
  ): string => {
    if (knownFormatted !== null) {
      if (capFormatted !== null) {
        return t(
          hasUnknown
            ? 'enhancedRuntime.budget.usageSubtotalItem'
            : 'enhancedRuntime.budget.usageItem',
          { label, known: knownFormatted, cap: capFormatted },
        );
      }
      return t(
        hasUnknown
          ? 'enhancedRuntime.budget.knownSubtotalOnlyItem'
          : 'enhancedRuntime.budget.knownOnlyItem',
        { label, known: knownFormatted },
      );
    }
    return capFormatted !== null
      ? t('enhancedRuntime.budget.unknownCapItem', { label, cap: capFormatted })
      : t('enhancedRuntime.budget.unknownOnlyItem', { label });
  };

  return (
    <div className="enhanced-goal-strip__budget" data-testid="enhanced-goal-budget">
      {showBudgetMetrics && goal.budget && (
        <>
          <div className="enhanced-goal-strip__budget-head">
            <span className="enhanced-goal-strip__budget-title">
              {t('enhancedRuntime.budget.title')}
            </span>
            {goal.budget.hasViolation && (
              <span className="enhanced-goal-strip__budget-violation">
                {t('enhancedRuntime.budget.violationBadge')}
              </span>
            )}
            {canExpandBudgetDelta && !isBudgetPaused && !compact && (
              <Button
                appearance="subtle"
                size="small"
                className="enhanced-goal-strip__budget-toggle"
                icon={
                  <FluentIcon
                    name="chevronDown"
                    className={`enhanced-goal-strip__budget-chevron${manualBudgetExpand ? ' is-open' : ''}`}
                  />
                }
                iconPosition="after"
                aria-expanded={manualBudgetExpand}
                aria-controls={showBudgetDeltaForm && !compact ? budgetAddId : undefined}
                onClick={onToggleManualExpand}
              >
                {t(
                  manualBudgetExpand
                    ? 'enhancedRuntime.budget.hideAddAction'
                    : 'enhancedRuntime.budget.showAddAction',
                )}
              </Button>
            )}
          </div>
          {(budgetDimensions.counts.length > 0 || budgetDimensions.currencies.length > 0) && (
            <div className="enhanced-goal-strip__budget-metrics">
              {budgetDimensions.counts.map((dim) => {
                const label = t(`enhancedRuntime.budget.dimensions.${dim}`);
                const knownVal = goal.budget!.known[dim];
                const cap = goal.budget!.caps[dim];
                const held = goal.budget!.held[dim] ?? 0;
                const itemText = formatMetricText(
                  label,
                  knownVal !== undefined ? knownVal.toLocaleString(activeLocale) : null,
                  cap !== undefined ? cap.toLocaleString(activeLocale) : null,
                  goal.budget!.hasUnknown,
                );
                return (
                  <span key={dim} className="enhanced-goal-strip__budget-metric">
                    <span>{itemText}</span>
                    {held > 0 && (
                      <span className="enhanced-goal-strip__budget-held">
                        {t('enhancedRuntime.budget.heldTag', {
                          held: held.toLocaleString(activeLocale),
                        })}
                      </span>
                    )}
                  </span>
                );
              })}
              {budgetDimensions.currencies.map((currency) => {
                const label = t('enhancedRuntime.budget.dimensions.money', { currency });
                const knownRaw = goal.budget!.known.moneyMicros?.[currency];
                const capRaw = goal.budget!.caps.moneyMicros?.[currency];
                const heldRaw = goal.budget!.held.moneyMicros?.[currency] ?? 0;
                const itemText = formatMetricText(
                  label,
                  knownRaw !== undefined ? formatBudgetMoneyMicros(knownRaw, activeLocale) : null,
                  capRaw !== undefined ? formatBudgetMoneyMicros(capRaw, activeLocale) : null,
                  goal.budget!.hasUnknown,
                );
                return (
                  <span key={`money:${currency}`} className="enhanced-goal-strip__budget-metric">
                    <span>{itemText}</span>
                    {heldRaw > 0 && (
                      <span className="enhanced-goal-strip__budget-held">
                        {t('enhancedRuntime.budget.heldTag', {
                          held: formatBudgetMoneyMicros(heldRaw, activeLocale),
                        })}
                      </span>
                    )}
                  </span>
                );
              })}
            </div>
          )}
        </>
      )}

      <CollapseMotion visible={Boolean(showBudgetDeltaForm && !compact)}>
        <div id={budgetAddId} className="enhanced-collapse-motion">
          <div className="enhanced-goal-strip__budget-add">
            <span className="enhanced-goal-strip__budget-add-label">
              {t('enhancedRuntime.budget.addSectionLabel')}
            </span>
            <div className="enhanced-goal-strip__budget-inputs">
              {editableDimensions.counts.map((dim) => {
                const dimLabel = t(`enhancedRuntime.budget.dimensions.${dim}`);
                const fieldLabel = t('enhancedRuntime.budget.addFieldLabel', { label: dimLabel });
                const rawVal = deltaInputs[dim] ?? '';
                const parsed = parsePositiveSafeInt(rawVal);
                const currentCap = goal.budget?.caps[dim];
                return (
                  <div key={`add-${dim}`} className="enhanced-goal-strip__budget-field">
                    <label
                      className="enhanced-goal-strip__budget-field-label"
                      htmlFor={`enhanced-add-${refIdentity}-${dim}`}
                    >
                      {fieldLabel}
                    </label>
                    <Input
                      id={`enhanced-add-${refIdentity}-${dim}`}
                      size="small"
                      type="text"
                      inputMode="numeric"
                      aria-label={fieldLabel}
                      placeholder={t('enhancedRuntime.budget.addPlaceholder')}
                      value={rawVal}
                      disabled={busy !== null}
                      onChange={(_, data) => onChangeDeltaInput(dim, data.value)}
                    />
                    {parsed.state === 'valid' && currentCap !== undefined && (
                      <span className="enhanced-goal-strip__budget-preview">
                        {t('enhancedRuntime.budget.newCapPreview', {
                          cap: currentCap.toLocaleString(activeLocale),
                          delta: parsed.value.toLocaleString(activeLocale),
                          next: (currentCap + parsed.value).toLocaleString(activeLocale),
                        })}
                      </span>
                    )}
                  </div>
                );
              })}
              {editableDimensions.currencies.map((currency) => {
                const dimLabel = t('enhancedRuntime.budget.dimensions.money', { currency });
                const fieldLabel = t('enhancedRuntime.budget.addFieldLabel', { label: dimLabel });
                const fieldKey = `money:${currency}`;
                const rawVal = deltaInputs[fieldKey] ?? '';
                const parsed = parsePositiveMoneyMajorToMicros(rawVal);
                const currentCap = goal.budget?.caps.moneyMicros?.[currency];
                return (
                  <div key={`add-${fieldKey}`} className="enhanced-goal-strip__budget-field">
                    <label
                      className="enhanced-goal-strip__budget-field-label"
                      htmlFor={`enhanced-add-${refIdentity}-${fieldKey}`}
                    >
                      {fieldLabel}
                    </label>
                    <Input
                      id={`enhanced-add-${refIdentity}-${fieldKey}`}
                      size="small"
                      type="text"
                      inputMode="decimal"
                      aria-label={fieldLabel}
                      placeholder={t('enhancedRuntime.budget.addMoneyPlaceholder')}
                      value={rawVal}
                      disabled={busy !== null}
                      onChange={(_, data) => onChangeDeltaInput(fieldKey, data.value)}
                    />
                    <span className="enhanced-goal-strip__budget-field-label">
                      {t('enhancedRuntime.budget.addMoneyMajorHint', { currency })}
                    </span>
                    {parsed.state === 'valid' && currentCap !== undefined && (
                      <span className="enhanced-goal-strip__budget-preview">
                        {t('enhancedRuntime.budget.newCapPreview', {
                          cap: formatBudgetMoneyMicros(currentCap, activeLocale),
                          delta: formatBudgetMoneyMicros(parsed.micros, activeLocale),
                          next: formatBudgetMoneyMicros(currentCap + parsed.micros, activeLocale),
                        })}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
            {isTokenOnlyFallback && budgetAdditionRequired && (
              <span className="enhanced-goal-strip__budget-add-label">
                {t('enhancedRuntime.budget.tokenOnlyFallbackHint')}
              </span>
            )}
            {parsedDelta.hasInvalid && (
              <FieldError className="enhanced-goal-strip__budget-error">
                {t(
                  parsedDelta.hasInvalidCount
                    ? 'enhancedRuntime.budget.invalidDelta'
                    : 'enhancedRuntime.budget.invalidMoneyDelta',
                )}
              </FieldError>
            )}
          </div>
        </div>
      </CollapseMotion>
    </div>
  );
}
