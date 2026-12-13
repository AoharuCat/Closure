import { cleanup, render, screen } from '@testing-library/react';
import type { DeconCost } from '@closure/shared-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeconCostSummary } from '../src/features/decon/DeconCostSummary';

vi.mock('../src/shared/i18n/useI18n', () => ({
  useI18n: () => ({
    t: (key: string, values?: Record<string, unknown>) => `${key}:${JSON.stringify(values ?? {})}`,
  }),
}));

afterEach(cleanup);

function cost(overrides: Partial<NonNullable<DeconCost['nativeAccounting']>> = {}): DeconCost {
  return {
    totalTokens: 0,
    calls: 1,
    estimated: false,
    byPass: {},
    nativeAccounting: {
      complete: true,
      knownSettledTokens: 0,
      heldTokens: 0,
      hasUnknown: false,
      hasViolation: false,
      nativeOperations: [],
      ...overrides,
    },
  };
}

describe('native decon cost presentation', () => {
  it('does not present unknown zero usage as a completed free request', () => {
    render(
      <DeconCostSummary cost={cost({ hasUnknown: true, heldTokens: 150000 })} locale="zh-CN" />,
    );
    expect(screen.getByText(/^decon.nativeUsageUnknown:/)).toBeTruthy();
    expect(screen.getByText(/^decon.reservedTokens:/)).toBeTruthy();
    expect(screen.queryByText(/^decon.costLabel:/)).toBeNull();
    expect(screen.getByText(/^decon.nativeAttempts:/)).toBeTruthy();
  });

  it('keeps settled usage separate from reservations', () => {
    render(
      <DeconCostSummary
        cost={{ ...cost({ knownSettledTokens: 42, heldTokens: 100 }), totalTokens: 42 }}
        locale="zh-CN"
      />,
    );
    expect(screen.getByText('decon.knownCostLabel:{"tokens":"42"}')).toBeTruthy();
    expect(screen.getByText('decon.reservedTokens:{"tokens":"100"}')).toBeTruthy();
  });

  it('shows failed verification and retained violations', () => {
    render(
      <DeconCostSummary cost={cost({ hasViolation: true })} verificationFailed locale="zh-CN" />,
    );
    expect(screen.getByText(/^decon.nativeUsageUnknown:/)).toBeTruthy();
    expect(screen.getByText(/^decon.nativeUsageViolation:/)).toBeTruthy();
  });

  it('has localized labels for every native cost state', async () => {
    const { translate } = await vi.importActual<typeof import('../src/shared/i18n/useI18n')>(
      '../src/shared/i18n/useI18n',
    );
    for (const locale of ['zh-CN', 'en-US']) {
      for (const key of [
        'knownCostLabel',
        'nativeAttempts',
        'reservedTokens',
        'nativeUsageUnknown',
        'nativeUsageViolation',
      ]) {
        const fullKey = `decon.${key}`;
        expect(translate(locale, fullKey, { tokens: 1, count: 1 })).not.toBe(fullKey);
      }
    }
  });
});
