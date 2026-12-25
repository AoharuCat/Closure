import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import {
  createFileRunBudgetPlanStore,
  parseRunBudgetPlan,
  prepareNativeAuthorRunPlan,
} from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';

const projects: string[] = [];
afterEach(() => {
  for (const project of projects.splice(0)) rmSync(project, { recursive: true, force: true });
});
function fixture() {
  const project = mkdtempSync(join(tmpdir(), 'explicit-run-plan-'));
  projects.push(project);
  const directory = join(project, WORKSPACE_DIRECTORY_NAME);
  mkdirSync(directory);
  const path = join(directory, 'run-budget-plans.json');
  const write = (entry: unknown) =>
    writeFileSync(
      path,
      JSON.stringify({ schema: 1, defaultPlanId: 'selected', plans: { selected: entry } }),
    );
  return { project, path, write, store: createFileRunBudgetPlanStore(project, () => {}) };
}

describe('explicit native run-plan limits', () => {
  it('keeps legacy plans observational and the generated default free of hard caps', () => {
    const f = fixture();
    f.write({ ceilingTokens: 91 });
    expect(f.store.resolve('selected')).toEqual({ ceilingTokens: 91 });
    rmSync(f.path);
    expect(prepareNativeAuthorRunPlan(f.project, f.store)).toEqual({
      planId: 'ordinary-default-v1',
    });
    expect(f.store.resolve('ordinary-default-v1')).toEqual({ ceilingTokens: 8_000_000 });
    expect(readFileSync(f.path, 'utf8')).not.toContain('multiUnit');
  });

  it('reads only explicit independent units, preserves zeros and currencies, and observes the next file version', () => {
    const f = fixture();
    const limits = {
      tokens: 23,
      billableRequests: 0,
      decisions: 4,
      moneyMicros: { USD: 200, EUR: 300 },
    };
    f.write({ ceilingTokens: 91, multiUnitLimits: limits, rootOperationId: 'not-authority' });
    const resolved = f.store.resolve('selected')!;
    expect(resolved).toEqual({ ceilingTokens: 91, multiUnitLimits: limits });
    (resolved.multiUnitLimits!.moneyMicros as Record<string, number>).USD = 999;
    expect(f.store.resolve('selected')!.multiUnitLimits!.moneyMicros!.USD).toBe(200);
    f.write({ ceilingTokens: 91, multiUnitLimits: { decisions: 9 } });
    expect(f.store.resolve('selected')).toEqual({
      ceilingTokens: 91,
      multiUnitLimits: { decisions: 9 },
    });
  });

  it.each(
    [
      null,
      {},
      [],
      { tokens: -1 },
      { tokens: 1.5 },
      { tokens: Number.MAX_SAFE_INTEGER + 1 },
      { requests: 1 },
      { rootOperationId: 'forged', tokens: 5 },
      { moneyMicros: {} },
      { moneyMicros: { usd: 1 } },
      { moneyMicros: { USD: -1 } },
    ].map((limits) => ({ limits })),
  )(
    'refuses malformed explicit limits rather than falling back to observational: %j',
    ({ limits }) => {
      const f = fixture();
      f.write({ ceilingTokens: 91, multiUnitLimits: limits });
      expect(f.store.resolve('selected')).toBeUndefined();
      const original = readFileSync(f.path, 'utf8');
      expect(() => prepareNativeAuthorRunPlan(f.project, f.store)).toThrow(
        'native-operation-plan-unresolvable',
      );
      expect(readFileSync(f.path, 'utf8')).toBe(original);
    },
  );

  it('does not infer missing dimensions from the observational ceiling', () => {
    expect(
      parseRunBudgetPlan({ ceilingTokens: 91, multiUnitLimits: { moneyMicros: { USD: 0 } } }),
    ).toEqual({ ceilingTokens: 91, multiUnitLimits: { moneyMicros: { USD: 0 } } });
  });
});
