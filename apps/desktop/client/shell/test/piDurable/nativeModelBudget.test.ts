import { describe, expect, it } from 'vitest';
import {
  nativeModelBillableUsage,
  nativeModelBudgetActual,
  prepareNativeModelBudget,
  prepareNativeModelPriceSettlement,
  type NativeModelBillingSnapshot,
  type NativeModelBudgetFacts,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeModelBudget';
import { nativeDecisionBudgetActual } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionBudget';
import { nativeDecisionBillingReceipt } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionBudget';
import { prepareDecisionRequest, parseDecisionUsage } from '@closure/model-protocols';

const snapshot: NativeModelBillingSnapshot = {
  modelRef: { keyId: 'private-key', modelId: 'qualified-model' },
  protocol: 'openai-compatible',
  connectionIdentity: 'frozen-connection',
  snapshotId: 'root-price-v1',
  pricing: {
    currency: 'USD',
    components: [
      { unit: 'input-tokens', per: 1_000_000, amount: 2 },
      { unit: 'output-tokens', per: 1_000_000, amount: 4 },
    ],
  },
};
const facts: NativeModelBudgetFacts = {
  provenance: 'explicit-fixture-contract',
  tokenUpperBound: 150,
  usageUpperBound: { measurement: 'estimated', inputTokens: 100, outputTokens: 50 },
  zeroDecisions: true,
};

describe('native model configured-price budget projections', () => {
  it('uses the independent hard total and original price snapshot without inventing request counts', () => {
    const envelope = prepareNativeModelBudget(snapshot, facts);
    expect(envelope).toMatchObject({
      version: 1,
      priceSnapshotRef: 'root-price-v1',
      upperBounds: { tokens: 150, decisions: 0 },
    });
    expect(envelope.upperBounds.moneyMicros!.USD).toBeGreaterThanOrEqual(400);
    expect(envelope.upperBounds).not.toHaveProperty('billableRequests');
  });
  it('keeps every unproved dimension absent, including total tokens and money', () => {
    const envelope = prepareNativeModelBudget(snapshot, {
      provenance: 'partial',
      usageUpperBound: { measurement: 'estimated', inputTokens: 100 },
    });
    expect(envelope.upperBounds).toEqual({});
  });
  it('accepts only explicitly registered estimated billable-request bounds', () => {
    expect(
      prepareNativeModelBudget(snapshot, {
        ...facts,
        usageUpperBound: { ...facts.usageUpperBound!, requests: 1 },
      }).upperBounds.billableRequests,
    ).toBe(1);
    expect(() =>
      prepareNativeModelBudget(snapshot, {
        ...facts,
        usageUpperBound: { measurement: 'actual', requests: 1 },
      }),
    ).toThrow('bound-must-be-estimated');
  });
  it('settles configured-price consumption separately from actual quantities', () => {
    const usage = { measurement: 'actual' as const, inputTokens: 10, outputTokens: 5 };
    const price = prepareNativeModelPriceSettlement(snapshot, usage, facts)!;
    expect(price).toMatchObject({
      basis: 'configured-price',
      measurement: 'estimated',
      priceSnapshotRef: snapshot.snapshotId,
      usage,
      moneyMicros: { USD: 40 },
    });
    expect(price.moneyMicros.USD).toBeLessThanOrEqual(
      prepareNativeModelBudget(snapshot, facts).upperBounds.moneyMicros!.USD,
    );
    expect(usage).toEqual({ measurement: 'actual', inputTokens: 10, outputTokens: 5 });
  });
  it('retains unknown holds when usage is absent, estimated, or missing a priced bucket', () => {
    expect(prepareNativeModelPriceSettlement(snapshot, undefined, facts)).toBeUndefined();
    expect(
      prepareNativeModelPriceSettlement(
        snapshot,
        { measurement: 'estimated', inputTokens: 10, outputTokens: 5 },
        facts,
      ),
    ).toBeUndefined();
    expect(
      prepareNativeModelPriceSettlement(
        snapshot,
        { measurement: 'actual', inputTokens: 10 },
        facts,
      ),
    ).toBeUndefined();
    expect(nativeModelBudgetActual({ promptTokens: 10 }, facts)).toEqual({ decisions: 0 });
    expect(nativeModelBudgetActual(undefined, facts)).toBeUndefined();
  });
  it('keeps currencies independent and refuses to infer legacy currency', () => {
    const eur = {
      ...snapshot,
      pricing: { ...snapshot.pricing!, currency: 'EUR' },
      snapshotId: 'root-eur',
    };
    expect(
      prepareNativeModelPriceSettlement(
        eur,
        { measurement: 'actual', inputTokens: 10, outputTokens: 5 },
        facts,
      )!.moneyMicros,
    ).toEqual({ EUR: 40 });
    expect(
      prepareNativeModelBudget({ ...snapshot, pricing: { inputPerMillion: 2 } }, facts).upperBounds,
    ).not.toHaveProperty('moneyMicros');
  });
  it('splits separately priced cached/thinking counters without double counting', () => {
    const priced = {
      ...snapshot,
      pricing: {
        currency: 'USD',
        components: [
          ...snapshot.pricing!.components!,
          { unit: 'cached-input-tokens' as const, per: 1_000_000, amount: 1 },
          { unit: 'thinking-tokens' as const, per: 1_000_000, amount: 8 },
        ],
      },
    };
    const reported = {
      promptTokens: 100,
      completionTokens: 30,
      cacheReadTokens: 20,
      thinkingTokens: 10,
      totalTokens: 130,
    };
    expect(nativeModelBillableUsage(priced, reported)).toEqual({
      measurement: 'actual',
      inputTokens: 80,
      outputTokens: 20,
      cacheReadTokens: 20,
      thinkingTokens: 10,
    });
    expect(nativeModelBudgetActual(reported, facts)).toEqual({ tokens: 130, decisions: 0 });
    expect(
      nativeModelBillableUsage(priced, { promptTokens: 100, completionTokens: 30 }),
    ).toBeUndefined();
  });
  it('does not label a computed total or HTTP count as a billable-request receipt', () => {
    const actual = nativeModelBudgetActual(
      { promptTokens: 10, completionTokens: 5 },
      { provenance: 'qualified' },
    );
    expect(actual).toEqual({ tokens: 15 });
    expect(actual).not.toHaveProperty('billableRequests');
  });
  it('rejects overflow and contradictory registered semantic facts', () => {
    expect(() =>
      prepareNativeModelBudget(snapshot, {
        ...facts,
        tokenUpperBound: Number.MAX_SAFE_INTEGER + 1,
      }),
    ).toThrow('invalid-count');
    expect(() =>
      prepareNativeModelPriceSettlement(
        snapshot,
        { measurement: 'actual', inputTokens: 1, outputTokens: 1 },
        { ...facts, zeroOutputTokens: true },
      ),
    ).toThrow('zero-output-fact-conflict');
  });
});

describe('registered decision zero output is budget evidence, not wire usage', () => {
  it('projects the exact Google wire counter through one frozen decision receipt', () => {
    const selection = {
      modelRef: { keyId: 'google', modelId: 'gemini-decision-1' },
      connection: {
        backend: 'google-decisions' as const,
        endpoint: 'https://generativelanguage.googleapis.com/v1beta/decisions',
      },
      pricing: snapshot.pricing,
    };
    const request = {
      requestId: 'google-wire',
      backend: 'google-decisions' as const,
      purpose: 'assertion-check' as const,
      model: selection.modelRef,
      rubricVersion: 'v1',
      adapterVersion: 'v1',
      input: [{ type: 'text' as const, text: 'Original evidence.' }],
      questions: [
        {
          id: 'answer',
          type: 'choice' as const,
          instructions: 'Select the category.',
          choices: ['yes', 'no'],
        },
      ],
    };
    const prepared = prepareDecisionRequest(request, {
      id: 'google',
      protocol: 'openai-compatible',
      apiKey: 'fixture-only',
      decision: selection.connection,
    });
    const receipt = nativeDecisionBillingReceipt(
      prepared,
      selection,
      'registered-google',
      undefined,
      { provenance: 'google-zero-generative-output', zeroOutputTokens: true },
    );
    const envelope = prepareNativeModelBudget(receipt.snapshot, receipt.facts);
    expect(envelope.upperBounds.tokens).toBe(262144);
    expect(envelope.priceSnapshotRef).toBe(receipt.snapshot.snapshotId);
    expect(envelope.upperBounds).not.toHaveProperty('billableRequests');
    const usage = parseDecisionUsage('google-decisions', { usage: { total_input_tokens: 23 } });
    expect(nativeDecisionBudgetActual(usage, receipt.facts)).toEqual({ tokens: 23 });
    expect(prepareNativeModelPriceSettlement(receipt.snapshot, usage, receipt.facts)).toMatchObject(
      {
        basis: 'configured-price',
        measurement: 'estimated',
        usage: { measurement: 'actual', inputTokens: 23, outputTokens: 0 },
      },
    );
    expect(usage).toEqual({ measurement: 'actual', inputTokens: 23 });
    expect(
      prepareNativeModelPriceSettlement(receipt.snapshot, undefined, receipt.facts),
    ).toBeUndefined();
  });
  it('settles an input-only actual report only with explicit zero-output registration', () => {
    const usage = { measurement: 'actual' as const, inputTokens: 23 };
    expect(nativeDecisionBudgetActual(usage)).toBeUndefined();
    expect(
      nativeDecisionBudgetActual(usage, {
        provenance: 'exact-google-protocol',
        zeroOutputTokens: true,
      }),
    ).toEqual({ tokens: 23 });
    expect(usage).not.toHaveProperty('outputTokens');
    expect(
      nativeDecisionBudgetActual(undefined, {
        provenance: 'exact-google-protocol',
        zeroOutputTokens: true,
      }),
    ).toBeUndefined();
  });
  it('does not promote an estimated zero or replace a contradictory reported output', () => {
    const registered = { provenance: 'exact-google-protocol', zeroOutputTokens: true as const };
    expect(
      nativeDecisionBudgetActual(
        { measurement: 'estimated', inputTokens: 23, outputTokens: 0 },
        registered,
      ),
    ).toBeUndefined();
    expect(() =>
      nativeDecisionBudgetActual(
        { measurement: 'actual', inputTokens: 23, outputTokens: 1 },
        registered,
      ),
    ).toThrow('registered-zero-output-conflict');
  });
});
