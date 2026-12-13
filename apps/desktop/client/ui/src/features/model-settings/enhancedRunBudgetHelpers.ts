import type { PiBudgetUnits } from '@closure/shared-contracts';

export const DEFAULT_RUN_PLAN_ID = 'ordinary-default-v1';
export const DEFAULT_RUN_CEILING_TOKENS = 8_000_000;

export type RunBudgetPlanDoc = {
  schema: 1;
  defaultPlanId: string;
  plans: Record<
    string,
    {
      ceilingTokens: number;
      multiUnitLimits?: PiBudgetUnits;
      [key: string]: unknown;
    }
  >;
  [key: string]: unknown;
};

export type BudgetCapDraft = {
  enabled: boolean;
  tokensText: string;
  usdText: string;
};

export function runBudgetPlanFilePath(projectPath: string): string {
  const sep = projectPath.includes('\\') && !projectPath.includes('/') ? '\\' : '/';
  return `${projectPath.replace(/[\\/]+$/, '')}${sep}.closure${sep}run-budget-plans.json`;
}

export function formatUsdMicros(micros: number): string {
  return (micros / 1_000_000)
    .toFixed(6)
    .replace(/(\.\d*?)0+$/, '$1')
    .replace(/\.$/, '');
}

export function parseRunBudgetDocument(raw: string): {
  doc: RunBudgetPlanDoc;
  draft: BudgetCapDraft;
} | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== 1) {
      return null;
    }
    const planId =
      typeof parsed.defaultPlanId === 'string' && parsed.defaultPlanId.trim().length > 0
        ? parsed.defaultPlanId
        : DEFAULT_RUN_PLAN_ID;
    const rawPlans =
      parsed.plans && typeof parsed.plans === 'object' && !Array.isArray(parsed.plans)
        ? (parsed.plans as Record<string, unknown>)
        : {};
    const plans: RunBudgetPlanDoc['plans'] = {};
    for (const [id, entry] of Object.entries(rawPlans)) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const record = entry as Record<string, unknown>;
        const ceiling =
          typeof record.ceilingTokens === 'number' &&
          Number.isInteger(record.ceilingTokens) &&
          record.ceilingTokens > 0
            ? record.ceilingTokens
            : DEFAULT_RUN_CEILING_TOKENS;
        plans[id] = {
          ...(record as Record<string, unknown>),
          ceilingTokens: ceiling,
        };
      }
    }
    if (!plans[planId]) {
      plans[planId] = { ceilingTokens: DEFAULT_RUN_CEILING_TOKENS };
    }
    const activePlan = plans[planId]!;
    const limits = activePlan.multiUnitLimits;
    const tokensText =
      typeof limits?.tokens === 'number' && Number.isInteger(limits.tokens) && limits.tokens > 0
        ? String(limits.tokens)
        : '';
    const usdMicros = limits?.moneyMicros?.USD;
    const usdText =
      typeof usdMicros === 'number' && Number.isInteger(usdMicros) && usdMicros > 0
        ? formatUsdMicros(usdMicros)
        : '';
    const enabled = Boolean(
      limits &&
        (tokensText ||
          usdText ||
          limits.billableRequests ||
          limits.decisions ||
          (limits.moneyMicros && Object.keys(limits.moneyMicros).length > 0)),
    );
    return {
      doc: {
        ...(parsed as Record<string, unknown>),
        schema: 1,
        defaultPlanId: planId,
        plans,
      },
      draft: { enabled, tokensText, usdText },
    };
  } catch {
    return null;
  }
}

export function defaultRunBudgetDoc(): RunBudgetPlanDoc {
  return {
    schema: 1,
    defaultPlanId: DEFAULT_RUN_PLAN_ID,
    plans: {
      [DEFAULT_RUN_PLAN_ID]: { ceilingTokens: DEFAULT_RUN_CEILING_TOKENS },
    },
  };
}

export function emptyBudgetDraft(): BudgetCapDraft {
  return { enabled: false, tokensText: '', usdText: '' };
}
