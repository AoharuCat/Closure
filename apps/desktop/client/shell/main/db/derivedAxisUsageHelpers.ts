import type { PiNativeOperationUsage } from '@closure/shared-contracts';

export function stripBudgetUnitsFromUsage(usage: PiNativeOperationUsage): PiNativeOperationUsage {
  const {
    budgetUnits: _t,
    byCallKey,
    ...rest
  } = usage as PiNativeOperationUsage & { budgetUnits?: unknown };
  return {
    ...rest,
    byCallKey: byCallKey.map(({ budgetUnits: _g, attempts, ...gRest }) => ({
      ...gRest,
      attempts: attempts.map(({ budgetUnits: _a, ...aRest }) => aRest),
    })),
  };
}

type UsageAttempt = PiNativeOperationUsage['byCallKey'][number]['attempts'][number];
const isSafeNonNegInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export const isRetiredCliObservedAttempt = (a: UsageAttempt): boolean =>
  a.budgetMode === 'cli-observed' &&
  a.cliObservedRetired === true &&
  a.status === 'unknown' &&
  isSafeNonNegInt(a.observedTokens) &&
  a.heldTokens === 0 &&
  a.violation === undefined;

const isRetiredUsageAttempt = (a: UsageAttempt): boolean =>
  a.heldTokens === 0 &&
  a.violation === undefined &&
  ((a.status === 'settled' && isSafeNonNegInt(a.tokens)) || isRetiredCliObservedAttempt(a));

export const isUsageGroupUnsettled = (
  group: PiNativeOperationUsage['byCallKey'][number],
): boolean =>
  group.hasViolation ||
  group.heldTokens !== 0 ||
  !group.attempts.length ||
  !group.attempts.every(isRetiredUsageAttempt) ||
  (group.hasUnknown && !group.attempts.some(isRetiredCliObservedAttempt));
