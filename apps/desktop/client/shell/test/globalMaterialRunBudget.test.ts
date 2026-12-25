import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGlobalMaterialRunBudget } from '@closure/pi-runtime-host/model/globalMaterialRunBudget';
import { createFileRunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
vi.mock('@closure/shell-core/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));

let fixtureRoot: string;
let userData: string;
let file: string;
beforeEach(() => {
  fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'global-budget09-'));
  userData = path.join(fixtureRoot, 'app-user-data');
  file = path.join(
    userData,
    'settings',
    'global-material-rebuild',
    '.closure',
    'run-budget-plans.json',
  );
});
afterEach(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
});
function save(raw: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, raw);
}
function configured(ceilingTokens = 12345) {
  return {
    schema: 1,
    defaultPlanId: 'configured-global',
    plans: {
      'configured-global': { ceilingTokens, note: 'keep selected metadata' },
      'another-task': { ceilingTokens: 77, arbitrary: ['keep'] },
    },
    custom: { untouched: true },
  };
}

it('budget09 constructor, settings read and arbitrary plan resolution never initialize policy', () => {
  const budget = createGlobalMaterialRunBudget(userData, () => {});
  expect(budget.read()).toEqual({
    scope: 'application-global-material-rebuild',
    phase: 'unconfigured',
    ceilingTokens: null,
    revision: 'missing',
  });
  expect(budget.plans.resolveDefaultPlanId()).toBeUndefined();
  expect(budget.plans.resolve('ordinary-default-v1')).toBeUndefined();
  expect(existsSync(path.join(userData, 'settings'))).toBe(false);
});
it('budget09 only explicit current rebuild enters actual ordinary initializer and persists8M in the app domain', () => {
  const budget = createGlobalMaterialRunBudget(userData, () => {}),
    current = vi.fn();
  const assertPlan = budget.prepareForRebuild(current);
  assertPlan();
  expect(current).toHaveBeenCalled();
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
    schema: 1,
    defaultPlanId: 'ordinary-default-v1',
    plans: { 'ordinary-default-v1': { ceilingTokens: 8_000_000 } },
  });
  const actualStore = createFileRunBudgetPlanStore(
    path.join(userData, 'settings', 'global-material-rebuild'),
    () => {},
  );
  expect(actualStore.resolveDefaultPlanId()).toEqual({ planId: 'ordinary-default-v1' });
  expect(actualStore.resolve('ordinary-default-v1')).toEqual({ ceilingTokens: 8_000_000 });
});
it('budget09 app-global domain neither borrows project/work policy nor writes their roots', () => {
  const project = path.join(fixtureRoot, 'project', '.closure');
  mkdirSync(project, { recursive: true });
  const projectFile = path.join(project, 'run-budget-plans.json'),
    original = JSON.stringify(configured(555));
  writeFileSync(projectFile, original);
  const budget = createGlobalMaterialRunBudget(userData, () => {});
  expect(budget.plans.resolveDefaultPlanId()).toBeUndefined();
  budget.prepareForRebuild(() => {});
  expect(budget.read().ceilingTokens).toBe(8_000_000);
  expect(readFileSync(projectFile, 'utf8')).toBe(original);
  expect(existsSync(path.join(fixtureRoot, 'materials'))).toBe(false);
});
it('budget09 configured values, selected plan and unrelated content survive repeat rebuilds and restart unchanged', () => {
  const original = JSON.stringify(configured(123456), null, 3) + '\n';
  save(original);
  const budget = createGlobalMaterialRunBudget(userData, () => {});
  budget.prepareForRebuild(() => {});
  budget.prepareForRebuild(() => {});
  const restarted = createGlobalMaterialRunBudget(userData, () => {});
  restarted.prepareForRebuild(() => {});
  expect(restarted.read().ceilingTokens).toBe(123456);
  expect(readFileSync(file, 'utf8')).toBe(original);
});
it.each([
  ['json', '{broken'],
  ['schema', JSON.stringify({ ...configured(), schema: 2 })],
  ['missing-default', JSON.stringify({ schema: 1, plans: configured().plans })],
  ['missing-plan', JSON.stringify({ ...configured(), defaultPlanId: 'absent' })],
  ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null].map((value) => [
    'cap-' + value,
    JSON.stringify({ schema: 1, defaultPlanId: 'bad', plans: { bad: { ceilingTokens: value } } }),
  ]),
])(
  'budget09 invalid existing %s refuses initialization and adjustment without reset',
  (_kind, raw) => {
    save(raw!);
    const budget = createGlobalMaterialRunBudget(userData, () => {});
    const before = budget.read();
    expect(before.phase).toBe('invalid');
    expect(() => budget.prepareForRebuild(() => {})).toThrow(
      'Configured global indexing run plan is unavailable',
    );
    expect(
      budget.update({ ceilingTokens: 55, expectedRevision: before.revision }, () => {}),
    ).toMatchObject({ ok: false, error: 'run-budget-plan-unresolvable' });
    expect(readFileSync(file, 'utf8')).toBe(raw);
  },
);
it('budget09 settings update before first rebuild refuses without initializing or creating a directory', () => {
  const budget = createGlobalMaterialRunBudget(userData, () => {});
  expect(
    budget.update({ ceilingTokens: 900, expectedRevision: 'missing' }, () => {}),
  ).toMatchObject({ ok: false, error: 'budget-not-initialized' });
  expect(existsSync(path.join(userData, 'settings'))).toBe(false);
});
it('budget09 adjustment persists finite selected cap, keeps other values and invalidates the captured old policy', () => {
  const original = configured();
  save(JSON.stringify(original));
  const budget = createGlobalMaterialRunBudget(userData, () => {}),
    assertOld = budget.prepareForRebuild(() => {}),
    before = budget.read();
  const result = budget.update(
    { ceilingTokens: 7654321, expectedRevision: before.revision },
    () => {},
  );
  expect(result).toMatchObject({
    ok: true,
    status: { phase: 'configured', ceilingTokens: 7654321 },
  });
  expect(result.status.revision).not.toBe(before.revision);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
    ...original,
    plans: {
      ...original.plans,
      'configured-global': { ...original.plans['configured-global'], ceilingTokens: 7654321 },
    },
  });
  expect(() => assertOld()).toThrow('Application-global rebuild budget changed');
  const restarted = createGlobalMaterialRunBudget(userData, () => {});
  expect(restarted.plans.resolve('configured-global')).toEqual({ ceilingTokens: 7654321 });
  restarted.prepareForRebuild(() => {});
  expect(restarted.read().ceilingTokens).toBe(7654321);
});
it('budget09 stale expected revision never replaces a newer configured value', () => {
  save(JSON.stringify(configured()));
  const budget = createGlobalMaterialRunBudget(userData, () => {}),
    old = budget.read();
  const external = JSON.stringify(configured(456));
  save(external);
  expect(
    budget.update({ ceilingTokens: 999, expectedRevision: old.revision }, () => {}),
  ).toMatchObject({ ok: false, error: 'budget-changed' });
  expect(readFileSync(file, 'utf8')).toBe(external);
  expect(budget.plans.resolve('configured-global')).toEqual({ ceilingTokens: 456 });
});
it('budget09 stale author before first genuine rebuild cannot initialize', () => {
  const budget = createGlobalMaterialRunBudget(userData, () => {}),
    failure = new Error('actual-author-expired');
  expect(() =>
    budget.prepareForRebuild(() => {
      throw failure;
    }),
  ).toThrow(failure);
  expect(existsSync(file)).toBe(false);
});
it('budget09 changed application context refuses reads, plan lookup, prepare and writes', () => {
  let current = true;
  const failure = new Error('actual-app-context-changed');
  const budget = createGlobalMaterialRunBudget(userData, () => {
    if (!current) throw failure;
  });
  budget.prepareForRebuild(() => {});
  const original = readFileSync(file, 'utf8'),
    status = budget.read();
  current = false;
  expect(() => budget.read()).toThrow(failure);
  expect(() => budget.plans.resolveDefaultPlanId()).toThrow(failure);
  expect(() => budget.plans.resolve('ordinary-default-v1')).toThrow(failure);
  expect(() => budget.prepareForRebuild(() => {})).toThrow(failure);
  expect(() =>
    budget.update({ ceilingTokens: 1, expectedRevision: status.revision }, () => {}),
  ).toThrow(failure);
  expect(readFileSync(file, 'utf8')).toBe(original);
});
it('budget09 sender authorization is rechecked immediately before the settings write', () => {
  save(JSON.stringify(configured()));
  const budget = createGlobalMaterialRunBudget(userData, () => {}),
    status = budget.read();
  const original = readFileSync(file, 'utf8'),
    failure = new Error('actual-main-frame-replaced');
  let entries = 0;
  expect(() =>
    budget.update({ ceilingTokens: 900, expectedRevision: status.revision }, () => {
      if (++entries > 1) throw failure;
    }),
  ).toThrow(failure);
  expect(readFileSync(file, 'utf8')).toBe(original);
});
