import {
  billableUsageSchema,
  estimateBillableUsageCost,
  pricingSchema,
  type BillableUsage,
  type GenerationUsage,
  type ModelPricing,
  type ModelProtocol,
  type ModelRef,
  type PiBudgetCostEnvelope,
  type PiBudgetUnits,
} from '@closure/shared-contracts';

/** Private Main/root DTO. Credentials never enter the budget receipt. */
export interface NativeModelBillingSnapshot {
  readonly modelRef: ModelRef;
  readonly protocol: ModelProtocol;
  readonly connectionIdentity: string;
  readonly pricing?: ModelPricing;
  readonly snapshotId: string;
}

/** Facts registered for the exact frozen target, not assertions from metadata. */
export interface NativeModelBudgetFacts {
  readonly provenance: string;
  /** Inclusive total-token bound; distinct from separately priced billing buckets. */
  readonly tokenUpperBound?: number;
  readonly usageUpperBound?: BillableUsage;
  readonly zeroOutputTokens?: true;
  readonly zeroDecisions?: true;
}

export interface NativeModelBudgetReceipt {
  readonly snapshot: NativeModelBillingSnapshot;
  readonly facts: NativeModelBudgetFacts;
}

/** Configured-price budget consumption, never an actual provider money receipt. */
export interface NativeModelPriceCalculatedSettlement {
  readonly version: 1;
  readonly basis: 'configured-price';
  readonly measurement: 'estimated';
  readonly priceSnapshotRef: string;
  /** Actual quantities, with any registered semantic zeros identified by provenance. */
  readonly usage: BillableUsage;
  readonly moneyMicros: Readonly<Record<string, number>>;
  readonly provenance: string;
}

function integer(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error('native-model-budget: invalid-count');
  return value;
}

function priceMicros(amount: number, upperBound: boolean): number {
  const value = amount * 1_000_000;
  return integer(
    Math.ceil(value + (upperBound && value !== 0 ? Number.EPSILON * Math.max(1, value) * 4 : 0)),
  );
}

function semanticUsage(usage: BillableUsage, facts: NativeModelBudgetFacts): BillableUsage {
  const checked = billableUsageSchema.parse(usage);
  if (facts.zeroOutputTokens && checked.outputTokens !== undefined && checked.outputTokens !== 0) {
    throw new Error('native-model-budget: zero-output-fact-conflict');
  }
  if (facts.zeroDecisions && checked.decisions !== undefined && checked.decisions !== 0) {
    throw new Error('native-model-budget: zero-decisions-fact-conflict');
  }
  return {
    ...checked,
    ...(facts.zeroOutputTokens ? { outputTokens: 0 } : {}),
    ...(facts.zeroDecisions ? { decisions: 0 } : {}),
  };
}

export function prepareNativeModelBudget(
  snapshot: NativeModelBillingSnapshot,
  facts: NativeModelBudgetFacts,
): PiBudgetCostEnvelope {
  if (
    !snapshot.snapshotId.trim() ||
    !snapshot.connectionIdentity.trim() ||
    !facts.provenance.trim()
  ) {
    throw new Error('native-model-budget: frozen-proof-required');
  }
  const usage = semanticUsage(facts.usageUpperBound ?? { measurement: 'estimated' }, facts);
  if (usage.measurement !== 'estimated')
    throw new Error('native-model-budget: bound-must-be-estimated');
  const upperBounds: {
    tokens?: number;
    billableRequests?: number;
    decisions?: number;
    moneyMicros?: Record<string, number>;
  } = {};
  if (facts.tokenUpperBound !== undefined) upperBounds.tokens = integer(facts.tokenUpperBound);
  if (usage.requests !== undefined) upperBounds.billableRequests = usage.requests;
  if (usage.decisions !== undefined) upperBounds.decisions = usage.decisions;
  const pricing =
    snapshot.pricing === undefined ? undefined : pricingSchema.parse(snapshot.pricing);
  if (pricing?.currency && pricing.components) {
    const price = estimateBillableUsageCost(usage, {
      currency: pricing.currency,
      components: pricing.components,
    });
    if (price.complete && price.amount !== undefined)
      upperBounds.moneyMicros = { [price.currency]: priceMicros(price.amount, true) };
  }
  return {
    version: 1,
    upperBounds,
    provenance: facts.provenance,
    priceSnapshotRef: snapshot.snapshotId,
  };
}

export function prepareNativeModelPriceSettlement(
  snapshot: NativeModelBillingSnapshot,
  usage: BillableUsage | undefined,
  facts: NativeModelBudgetFacts,
): NativeModelPriceCalculatedSettlement | undefined {
  if (!usage || usage.measurement !== 'actual') return undefined;
  const quantities = semanticUsage(usage, facts);
  const pricing =
    snapshot.pricing === undefined ? undefined : pricingSchema.parse(snapshot.pricing);
  if (!pricing?.currency || !pricing.components) return undefined;
  if (!snapshot.snapshotId.trim() || !facts.provenance.trim())
    throw new Error('native-model-budget: frozen-proof-required');
  const price = estimateBillableUsageCost(quantities, {
    currency: pricing.currency,
    components: pricing.components,
  });
  if (!price.complete || price.amount === undefined) return undefined;
  return {
    version: 1,
    basis: 'configured-price',
    measurement: 'estimated',
    priceSnapshotRef: snapshot.snapshotId,
    usage: quantities,
    moneyMicros: { [price.currency]: priceMicros(price.amount, false) },
    provenance: facts.provenance,
  };
}

/** GenerationUsage includes cache in prompt and thinking in completion. Split
 * only separately priced buckets; omitted details never become actual zero. */
export function nativeModelBillableUsage(
  snapshot: Pick<NativeModelBillingSnapshot, 'pricing'>,
  usage: GenerationUsage | undefined,
): BillableUsage | undefined {
  if (!usage) return undefined;
  const priced = new Set(snapshot.pricing?.components?.map((component) => component.unit));
  const result: BillableUsage = { measurement: 'actual' };
  if (
    usage.promptTokens !== undefined &&
    (!priced.has('cached-input-tokens') || usage.cacheReadTokens !== undefined)
  ) {
    result.inputTokens = integer(
      usage.promptTokens - (priced.has('cached-input-tokens') ? usage.cacheReadTokens! : 0),
    );
  }
  if (
    usage.completionTokens !== undefined &&
    (!priced.has('thinking-tokens') || usage.thinkingTokens !== undefined)
  ) {
    result.outputTokens = integer(
      usage.completionTokens - (priced.has('thinking-tokens') ? usage.thinkingTokens! : 0),
    );
  }
  if (priced.has('cached-input-tokens') && usage.cacheReadTokens !== undefined)
    result.cacheReadTokens = integer(usage.cacheReadTokens);
  if (priced.has('thinking-tokens') && usage.thinkingTokens !== undefined)
    result.thinkingTokens = integer(usage.thinkingTokens);
  return Object.keys(result).length > 1 ? billableUsageSchema.parse(result) : undefined;
}

/** Only a reported total or BOTH inclusive reported buckets settle tokens. */
export function nativeModelBudgetActual(
  usage: GenerationUsage | undefined,
  facts: NativeModelBudgetFacts,
): PiBudgetUnits | undefined {
  if (!usage) return undefined;
  const tokens =
    usage.totalTokens !== undefined
      ? integer(usage.totalTokens)
      : usage.promptTokens !== undefined && usage.completionTokens !== undefined
        ? integer(usage.promptTokens + usage.completionTokens)
        : undefined;
  const result: { tokens?: number; decisions?: number } = {};
  if (tokens !== undefined) result.tokens = tokens;
  if (facts.zeroDecisions) result.decisions = 0;
  return Object.keys(result).length ? result : undefined;
}
