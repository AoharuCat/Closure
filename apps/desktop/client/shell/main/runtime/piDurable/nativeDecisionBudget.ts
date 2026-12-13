import {
  billableUsageSchema,
  type BillableUsage,
  type PiBudgetCostEnvelope,
  type PiBudgetUnits,
} from '@closure/shared-contracts';
import type { PreparedDecisionRequest } from '@closure/model-protocols';
import type { FrozenDecisionSelection } from './nativeEnhancedCapture';
import { nativeDecisionIdentity as nativeSourceHash } from './nativeDecisionIdentity';
import { NativeDecisionExecutionError } from './nativeDecisionHttp';
import {
  prepareNativeModelBudget,
  type NativeModelBudgetFacts,
  type NativeModelBudgetReceipt,
} from './nativeModelBudget';

export type NativeDecisionBillingFacts = Pick<
  NativeModelBudgetFacts,
  'provenance' | 'zeroOutputTokens'
>;

export interface NativeDecisionUsageBound {
  /** Host-qualified bound, including prompt/criteria/media overhead. */
  readonly scope: 'request' | 'question';
  readonly usage: BillableUsage;
}
function integer(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new NativeDecisionExecutionError('budget-bound-overflow');
  return value;
}

export function nativeDecisionBillingReceipt(
  prepared: PreparedDecisionRequest,
  selection: FrozenDecisionSelection,
  provenance: string,
  bound?: NativeDecisionUsageBound,
  facts?: NativeDecisionBillingFacts,
): NativeModelBudgetReceipt {
  if (!provenance.trim())
    throw new NativeDecisionExecutionError('qualified-bound-provenance-required');
  if (facts?.zeroOutputTokens && !facts.provenance.trim())
    throw new NativeDecisionExecutionError('qualified-bound-provenance-required');
  const usage = { ...prepared.billing.upperBound };
  if (bound) {
    const checked = billableUsageSchema.parse(bound.usage);
    if (checked.measurement !== 'estimated')
      throw new NativeDecisionExecutionError('qualified-bound-must-be-estimate');
    const multiple = bound.scope === 'question' ? prepared.billing.questionCount : 1;
    for (const field of [
      'inputTokens',
      'outputTokens',
      'thinkingTokens',
      'cacheReadTokens',
      'requests',
      'decisions',
    ] as const) {
      if (checked[field] !== undefined) {
        const amount = integer(checked[field] * multiple);
        if (field === 'decisions' && amount < prepared.billing.questionCount)
          throw new NativeDecisionExecutionError('decision-count-underbound');
        usage[field] = usage[field] === undefined ? amount : Math.min(usage[field], amount);
      }
    }
  }
  if (facts?.zeroOutputTokens && usage.outputTokens !== undefined && usage.outputTokens !== 0) {
    throw new NativeDecisionExecutionError('registered-zero-output-conflict');
  }
  const output = usage.outputTokens ?? (facts?.zeroOutputTokens ? 0 : undefined);
  return {
    snapshot: {
      modelRef: selection.modelRef,
      protocol: 'openai-compatible',
      connectionIdentity: nativeSourceHash(selection.connection),
      ...(selection.pricing === undefined ? {} : { pricing: selection.pricing }),
      snapshotId: `decision-pricing:${nativeSourceHash(selection.pricing ?? null)}`,
    },
    facts: {
      provenance: facts ? `${provenance};registered:${facts.provenance}` : provenance,
      usageUpperBound: usage,
      ...(usage.inputTokens !== undefined && output !== undefined
        ? { tokenUpperBound: integer(usage.inputTokens + output) }
        : {}),
      ...(facts?.zeroOutputTokens ? { zeroOutputTokens: true } : {}),
    },
  };
}

export function nativeDecisionBudgetEnvelope(
  prepared: PreparedDecisionRequest,
  selection: FrozenDecisionSelection,
  provenance: string,
  bound?: NativeDecisionUsageBound,
  facts?: NativeDecisionBillingFacts,
): PiBudgetCostEnvelope {
  const receipt = nativeDecisionBillingReceipt(prepared, selection, provenance, bound, facts);
  return prepareNativeModelBudget(receipt.snapshot, receipt.facts);
}

/** Only final reported counters release their dimension. A rate-based cost
 * estimate is not a provider money receipt. Late actual charges use the same
 * existing settleBudgetAttemptQueued API, not a second accounting store. */
export function nativeDecisionBudgetActual(
  usage: BillableUsage | undefined,
  facts?: NativeDecisionBillingFacts,
): PiBudgetUnits | undefined {
  if (!usage || usage.measurement !== 'actual') return undefined;
  const checked = billableUsageSchema.parse(usage);
  const result: { tokens?: number; billableRequests?: number; decisions?: number } = {};
  if (
    facts?.zeroOutputTokens &&
    (!facts.provenance.trim() || (checked.outputTokens !== undefined && checked.outputTokens !== 0))
  ) {
    throw new NativeDecisionExecutionError('registered-zero-output-conflict');
  }
  const output = checked.outputTokens ?? (facts?.zeroOutputTokens ? 0 : undefined);
  if (checked.inputTokens !== undefined && output !== undefined)
    result.tokens = integer(checked.inputTokens + output);
  if (checked.requests !== undefined) result.billableRequests = checked.requests;
  if (checked.decisions !== undefined) result.decisions = checked.decisions;
  return Object.keys(result).length ? result : undefined;
}
