import { describe, expect, it } from 'vitest';
import { bindNativeEnhancedBudget } from '../../main/runtime/piDurable/nativeEnhancedBudget';

const scope = {
  rootOperationId: 'original-root',
  operationId: 'original-operation',
  cancelGeneration: 4,
};

describe('explicit budget binding to the original native operation', () => {
  it('keeps an absent configuration absent', () => {
    expect(bindNativeEnhancedBudget(undefined, scope)).toBeUndefined();
  });

  it('copies only configured caps into the exact host-minted scope without inferring tokens', () => {
    const limits = { billableRequests: 0, decisions: 3, moneyMicros: { USD: 12, EUR: 34 } };
    const bound = bindNativeEnhancedBudget(limits, scope)!;
    expect(bound).toEqual({ version: 1, ...scope, limits });
    expect(bound.limits.tokens).toBeUndefined();
    limits.decisions = 9;
    limits.moneyMicros.USD = 999;
    expect(bound.limits).toEqual({
      billableRequests: 0,
      decisions: 3,
      moneyMicros: { USD: 12, EUR: 34 },
    });
  });

  it.each([
    { ...scope, rootOperationId: '' },
    { ...scope, operationId: '' },
    { ...scope, cancelGeneration: -1 },
    { ...scope, cancelGeneration: 1.5 },
  ])('refuses invalid original scope for an explicit cap: %j', (invalid) => {
    expect(() => bindNativeEnhancedBudget({ decisions: 3 }, invalid)).toThrow(
      'native-enhanced-budget-explicit-scope-invalid',
    );
  });

  it('refuses empty explicit caps instead of silently creating an observational block', () => {
    expect(() => bindNativeEnhancedBudget({}, scope)).toThrow(
      'native-enhanced-budget-explicit-scope-invalid',
    );
  });
});
