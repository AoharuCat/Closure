import type {
  PiAttemptRunBudgetHold,
  PiBudgetCostEnvelope,
  PiBudgetUnits,
  PiBudgetUsageSummary,
  PiMultiUnitBudget,
  PiMultiUnitBudgetHold,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';

const scalars = ['tokens', 'billableRequests', 'decisions'] as const;
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

export function parseBudgetUnits(v: unknown): PiBudgetUnits | undefined {
  if (!object(v) || Object.keys(v).some((k) => ![...scalars, 'moneyMicros'].includes(k)))
    return undefined;
  const result: {
    tokens?: number;
    billableRequests?: number;
    decisions?: number;
    moneyMicros?: Record<string, number>;
  } = {};
  for (const key of scalars)
    if (v[key] !== undefined) {
      if (!integer(v[key])) return undefined;
      result[key] = v[key];
    }
  if (v.moneyMicros !== undefined) {
    if (!object(v.moneyMicros) || Object.keys(v.moneyMicros).length === 0) return undefined;
    result.moneyMicros = {};
    for (const [currency, amount] of Object.entries(v.moneyMicros)) {
      if (!/^[A-Z]{3}$/.test(currency) || !integer(amount)) return undefined;
      result.moneyMicros[currency] = amount;
    }
  }
  return result;
}

export function parseMultiUnitBudget(v: unknown): PiMultiUnitBudget | undefined {
  if (
    !object(v) ||
    v.version !== 1 ||
    !text(v.rootOperationId) ||
    !text(v.operationId) ||
    !integer(v.cancelGeneration)
  )
    return undefined;
  const limits = parseBudgetUnits(v.limits);
  if (!limits || Object.keys(limits).length === 0) return undefined;
  return {
    version: 1,
    rootOperationId: v.rootOperationId,
    operationId: v.operationId,
    cancelGeneration: v.cancelGeneration,
    limits,
  };
}

export function parseBudgetEnvelope(v: unknown): PiBudgetCostEnvelope | undefined {
  if (
    !object(v) ||
    v.version !== 1 ||
    !text(v.provenance) ||
    (v.priceSnapshotRef !== undefined && !text(v.priceSnapshotRef))
  )
    return undefined;
  const upperBounds = parseBudgetUnits(v.upperBounds);
  if (!upperBounds || Object.keys(upperBounds).length === 0) return undefined;
  return {
    version: 1,
    upperBounds,
    provenance: v.provenance,
    ...(v.priceSnapshotRef === undefined ? {} : { priceSnapshotRef: v.priceSnapshotRef }),
  };
}

export function parseMultiUnitHold(v: unknown): PiMultiUnitBudgetHold | undefined {
  if (
    !object(v) ||
    v.version !== 1 ||
    !text(v.rootOperationId) ||
    !text(v.operationId) ||
    !integer(v.cancelGeneration)
  )
    return undefined;
  const envelope = parseBudgetEnvelope(v.envelope);
  const actual = v.actual === undefined ? undefined : parseBudgetUnits(v.actual);
  if (
    !envelope ||
    (v.actual !== undefined && !actual) ||
    (v.violations !== undefined && (!Array.isArray(v.violations) || !v.violations.every(text)))
  )
    return undefined;
  return {
    version: 1,
    rootOperationId: v.rootOperationId,
    operationId: v.operationId,
    cancelGeneration: v.cancelGeneration,
    envelope,
    ...(actual === undefined ? {} : { actual }),
    ...(v.violations === undefined ? {} : { violations: v.violations as string[] }),
  };
}

export function sameBudgetScope(
  a: Omit<PiMultiUnitBudget, 'limits'>,
  b: Omit<PiMultiUnitBudget, 'limits'>,
): boolean {
  return (
    a.rootOperationId === b.rootOperationId &&
    a.operationId === b.operationId &&
    a.cancelGeneration === b.cancelGeneration
  );
}

export function budgetUnitEntries(units: PiBudgetUnits): [string, number][] {
  return [
    ...scalars.flatMap((key) =>
      units[key] === undefined ? [] : [[key, units[key]] as [string, number]],
    ),
    ...Object.entries(units.moneyMicros ?? {}).map(([currency, amount]): [string, number] => [
      `money:${currency}`,
      amount,
    ]),
  ];
}
function unit(units: PiBudgetUnits, key: string): number | undefined {
  return key.startsWith('money:')
    ? units.moneyMicros?.[key.slice(6)]
    : units[key as (typeof scalars)[number]];
}
function fromEntries(entries: Iterable<[string, number]>): PiBudgetUnits {
  const result: {
    tokens?: number;
    billableRequests?: number;
    decisions?: number;
    moneyMicros?: Record<string, number>;
  } = {};
  for (const [key, amount] of entries) {
    if (key.startsWith('money:')) (result.moneyMicros ??= {})[key.slice(6)] = amount;
    else result[key as (typeof scalars)[number]] = amount;
  }
  return result;
}
export function addBudgetUnits(a: PiBudgetUnits, b: PiBudgetUnits): PiBudgetUnits {
  const entries = new Map(budgetUnitEntries(a));
  for (const [key, amount] of budgetUnitEntries(b)) {
    const total = (entries.get(key) ?? 0) + amount;
    if (!integer(total)) throw new Error('run-budget-accounting-indeterminable: units overflow');
    entries.set(key, total);
  }
  return fromEntries(entries);
}

export function envelopeRefusal(
  budget: PiMultiUnitBudget,
  envelope: PiBudgetCostEnvelope | undefined,
): string | undefined {
  if (!envelope) return 'run-budget-envelope-required';
  for (const [key] of budgetUnitEntries(budget.limits)) {
    if (unit(envelope.upperBounds, key) === undefined)
      return key.startsWith('money:')
        ? `run-budget-money-bound-unavailable: ${key}`
        : `run-budget-no-justifiable-request-bound: ${key}`;
  }
  if (Object.keys(budget.limits.moneyMicros ?? {}).length > 0 && !envelope.priceSnapshotRef)
    return 'run-budget-money-bound-unavailable: price snapshot required';
  // Charging a second currency cannot masquerade as coverage by the configured currency.
  if (budget.limits.moneyMicros)
    for (const [currency, amount] of Object.entries(envelope.upperBounds.moneyMicros ?? {})) {
      if (amount > 0 && budget.limits.moneyMicros[currency] === undefined)
        return `run-budget-currency-unconfigured: ${currency}`;
    }
  return undefined;
}

export function buildMultiUnitHold(
  binding: PiRunBudgetBindingBlock,
  envelope: PiBudgetCostEnvelope,
): PiAttemptRunBudgetHold {
  const budget = binding.multiUnit!;
  return {
    budgetRef: binding.budgetRef,
    version: 1,
    unit: 'total-tokens',
    ceilingTokens: binding.ceilingTokens,
    reservedTokens: envelope.upperBounds.tokens ?? 0,
    bound: {
      source: 'declared-cost-envelope',
      provenance: envelope.provenance,
      requestAmount: envelope.upperBounds.tokens ?? 0,
    },
    multiUnit: {
      version: 1,
      rootOperationId: budget.rootOperationId,
      operationId: budget.operationId,
      cancelGeneration: budget.cancelGeneration,
      envelope,
    },
  };
}

/** Partial final facts release only their own dimensions. Conflicting repeated facts refuse. */
export function settleMultiUnitHold(
  hold: PiMultiUnitBudgetHold,
  actual: PiBudgetUnits,
): PiMultiUnitBudgetHold {
  const valid = parseBudgetUnits(actual);
  if (!valid) throw new Error('run-budget-settlement-conflict: invalid actual units');
  const entries = new Map(budgetUnitEntries(hold.actual ?? {}));
  const violations = new Set(hold.violations ?? []);
  for (const [key, amount] of budgetUnitEntries(valid)) {
    const previous = entries.get(key);
    if (previous !== undefined && previous !== amount)
      throw new Error(`run-budget-settlement-conflict: ${key}`);
    entries.set(key, amount);
    const reserved = unit(hold.envelope.upperBounds, key);
    if (reserved === undefined || amount > reserved) violations.add(key);
  }
  return {
    ...hold,
    actual: fromEntries(entries),
    ...(violations.size === 0 ? {} : { violations: [...violations] }),
  };
}

export function multiUnitUsage(hold: PiMultiUnitBudgetHold): PiBudgetUsageSummary {
  const pending = budgetUnitEntries(hold.envelope.upperBounds).filter(
    ([key]) => unit(hold.actual ?? {}, key) === undefined,
  );
  return {
    known: hold.actual ?? {},
    held: fromEntries(pending),
    hasUnknown: pending.length > 0,
    hasViolation: (hold.violations?.length ?? 0) > 0,
  };
}
export function addBudgetUsage(
  a: PiBudgetUsageSummary,
  b: PiBudgetUsageSummary,
): PiBudgetUsageSummary {
  return {
    known: addBudgetUnits(a.known, b.known),
    held: addBudgetUnits(a.held, b.held),
    hasUnknown: a.hasUnknown || b.hasUnknown,
    hasViolation: a.hasViolation || b.hasViolation,
  };
}
export const emptyBudgetUsage = (): PiBudgetUsageSummary => ({
  known: {},
  held: {},
  hasUnknown: false,
  hasViolation: false,
});

export function multiUnitAdmissionRefusal(
  budget: PiMultiUnitBudget,
  usage: PiBudgetUsageSummary,
  envelope: PiBudgetCostEnvelope,
): string | undefined {
  if (usage.hasViolation) return 'run-budget-violation-pending-reconciliation';
  const occupied = addBudgetUnits(usage.known, usage.held);
  for (const [key, ceiling] of budgetUnitEntries(budget.limits)) {
    const consumed = unit(occupied, key) ?? 0;
    const request = unit(envelope.upperBounds, key)!;
    // Subtract first so an overflowing sum never becomes an admissible reservation.
    if (consumed > ceiling || request > ceiling - consumed)
      return `run-budget-exceeded: ${key} occupied ${consumed} + request ${request} > ceiling ${ceiling}`;
  }
  return undefined;
}
