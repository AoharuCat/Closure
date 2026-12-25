import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { getLogger } from '@closure/shell-core/logger';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import {
  createFileRunBudgetPlanStore,
  prepareNativeAuthorRunPlan,
  type RunBudgetPlanStore,
} from '../runtime/piDurable/runPlanStore';

import type {
  GlobalMaterialRunBudgetSnapshot,
  GlobalMaterialRunBudgetUpdate,
  GlobalMaterialRunBudgetResult,
} from '@closure/shared-contracts';

const objectSchema = z.record(z.string(), z.unknown());
const changed = () =>
  Object.assign(new Error('Application-global rebuild budget changed'), { code: 'budget-changed' });

/** Application-owned policy domain. No project/material/registry path is accepted. */
export function createGlobalMaterialRunBudget(
  userData: string,
  assertApplicationCurrent: () => void,
) {
  const root = path.join(userData, 'settings', 'global-material-rebuild');
  const file = path.join(root, WORKSPACE_DIRECTORY_NAME, 'run-budget-plans.json');
  const store = createFileRunBudgetPlanStore(root, (message) => getLogger().warn(message));
  const plans: RunBudgetPlanStore = {
    resolve(planId) {
      assertApplicationCurrent();
      const result = store.resolve(planId);
      assertApplicationCurrent();
      return result;
    },
    resolveDefaultPlanId() {
      assertApplicationCurrent();
      const result = store.resolveDefaultPlanId();
      assertApplicationCurrent();
      return result;
    },
  };
  const readRaw = (): string | undefined => {
    try {
      return readFileSync(file, 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw error;
    }
  };
  const inspect = () => {
    assertApplicationCurrent();
    const raw = readRaw();
    const revision =
      raw === undefined ? 'missing' : 'sha256:' + createHash('sha256').update(raw).digest('hex');
    const status: GlobalMaterialRunBudgetSnapshot = {
      scope: 'application-global-material-rebuild',
      phase: raw === undefined ? 'unconfigured' : 'invalid',
      ceilingTokens: null,
      revision,
    };
    if (raw === undefined) return { status };
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      return { status };
    }
    const document = objectSchema.safeParse(decoded);
    if (!document.success) return { status };
    const planEntries = objectSchema.safeParse(document.data.plans);
    const selected = plans.resolveDefaultPlanId();
    const plan = selected && plans.resolve(selected.planId);
    if (readRaw() !== raw) throw changed();
    if (
      !selected ||
      !plan ||
      !planEntries.success ||
      document.data.defaultPlanId !== selected.planId
    )
      return { status };
    const entry = objectSchema.safeParse(planEntries.data[selected.planId]);
    if (!entry.success || entry.data.ceilingTokens !== plan.ceilingTokens) return { status };
    status.phase = 'configured';
    status.ceilingTokens = plan.ceilingTokens;
    return {
      status,
      raw,
      document: document.data,
      planEntries: planEntries.data,
      entry: entry.data,
      planId: selected.planId,
    };
  };
  return {
    plans,
    read(): GlobalMaterialRunBudgetSnapshot {
      return inspect().status;
    },
    prepareForRebuild(assertExecutionCurrent: () => void): () => void {
      assertApplicationCurrent();
      assertExecutionCurrent();
      if (inspect().status.phase === 'invalid') {
        throw Object.assign(new Error('Configured global indexing run plan is unavailable'), {
          code: 'run-budget-plan-unresolvable',
        });
      }
      // The actual ordinary default initializer is only entered for this genuine
      // explicit rebuild. It uses ENOENT/wx and never replaces existing policy.
      assertApplicationCurrent();
      assertExecutionCurrent();
      prepareNativeAuthorRunPlan(root, plans);
      const captured = inspect();
      if (captured.status.phase !== 'configured')
        throw new Error('native-operation-plan-unresolvable');
      const assertCurrent = () => {
        assertApplicationCurrent();
        assertExecutionCurrent();
        if (readRaw() !== captured.raw) throw changed();
      };
      assertCurrent();
      return assertCurrent;
    },
    update(
      input: GlobalMaterialRunBudgetUpdate,
      assertAuthorized: () => void,
    ): GlobalMaterialRunBudgetResult {
      assertApplicationCurrent();
      assertAuthorized();
      const captured = inspect();
      if (captured.status.phase === 'unconfigured')
        return { ok: false, error: 'budget-not-initialized', status: captured.status };
      if (!captured.document || !captured.planEntries || !captured.entry || !captured.planId) {
        return { ok: false, error: 'run-budget-plan-unresolvable', status: captured.status };
      }
      if (input.expectedRevision !== captured.status.revision)
        return { ok: false, error: 'budget-changed', status: captured.status };
      const updated = {
        ...captured.document,
        plans: {
          ...captured.planEntries,
          [captured.planId]: { ...captured.entry, ceilingTokens: input.ceilingTokens },
        },
      };
      assertApplicationCurrent();
      assertAuthorized();
      if (readRaw() !== captured.raw)
        return { ok: false, error: 'budget-changed', status: inspect().status };
      atomicWriteFileSync(file, JSON.stringify(updated, null, 2) + '\n');
      assertApplicationCurrent();
      assertAuthorized();
      return { ok: true, status: inspect().status };
    },
  };
}
export type GlobalMaterialRunBudget = ReturnType<typeof createGlobalMaterialRunBudget>;
