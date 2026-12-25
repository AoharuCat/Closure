import type {
  PiBudgetUnits,
  PiMultiUnitBudget,
  PiRunBudgetBindingBlock,
  PiNativeEnhancedGoalRef,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import {
  addBudgetUnits,
  budgetUnitEntries,
  parseBudgetUnits,
  parseMultiUnitBudget,
} from './multiUnitBudget';
import { nativeDecisionIdentity } from './nativeDecisionIdentity';

/** Match the actual gateway refusal formats without confusing a legacy domain
 * identifier with a multi-unit dimension. Money retains its currency key. */
export function nativeEnhancedBudgetFailureDimension(message: string): string | undefined {
  const unit =
    /run-budget-exceeded:\s*(tokens|billableRequests|decisions|money:[A-Z]{3})(?=\s|$)/.exec(
      message,
    );
  if (unit) return unit[1];
  if (/run-budget-exceeded:\s*domain\s+/.test(message)) return 'tokens';
  return undefined;
}

/** Bind only an explicit captured cap to host-minted scope. No observational
 * ceiling, reservation, attempt or unknown hold is converted or amended here. */
export function bindNativeEnhancedBudget(
  limits: PiBudgetUnits | undefined,
  scope: Pick<PiMultiUnitBudget, 'rootOperationId' | 'operationId' | 'cancelGeneration'>,
): PiMultiUnitBudget | undefined {
  if (limits === undefined) return undefined;
  const budget = parseMultiUnitBudget({ ...scope, version: 1, limits });
  if (budget === undefined) throw new Error('native-enhanced-budget-explicit-scope-invalid');
  return budget;
}

/** Author amendments only. Usage and unknown reservations remain exclusively in
 * closure_pi_attempts; increasing a cap never rewrites or releases those facts. */
export function installNativeEnhancedBudgetSchema(tx: BetterSqliteTransactionContext): void {
  tx.execSync(`CREATE TABLE IF NOT EXISTS closure_pi_enhanced_budget_actions (
    action_id TEXT PRIMARY KEY,budget_ref TEXT NOT NULL,root_operation_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,cancel_generation INTEGER NOT NULL,goal_json TEXT NOT NULL,
    addition_json TEXT NOT NULL,created_at_ms INTEGER NOT NULL
  ) STRICT`);
}
const LEGACY_TOKEN_AMENDMENT_CANCEL_GENERATION = 0;

function hasBudgetActionsTable(tx: BetterSqliteTransactionContext): boolean {
  return Boolean(
    tx.getSync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_pi_enhanced_budget_actions'",
    ),
  );
}

export function nativeEnhancedBudgetInTx(
  tx: BetterSqliteTransactionContext,
  block: PiRunBudgetBindingBlock,
): PiRunBudgetBindingBlock {
  if (!block.multiUnit) {
    // P0-5: Support in-place token-only additions on legacy ceilingTokens-only plans.
    if (!hasBudgetActionsTable(tx)) return block;
    const rows = tx.allSync<{ addition_json: string }>(
      `SELECT addition_json FROM closure_pi_enhanced_budget_actions
      WHERE budget_ref=? AND root_operation_id=? AND operation_id=? AND cancel_generation=? ORDER BY rowid`,
      block.budgetRef,
      block.budgetRef,
      block.budgetRef,
      LEGACY_TOKEN_AMENDMENT_CANCEL_GENERATION,
    );
    if (!rows.length) return block;
    let ceilingTokens = block.ceilingTokens;
    for (const row of rows) {
      const addition = parseBudgetUnits(JSON.parse(row.addition_json));
      if (
        !addition ||
        addition.tokens === undefined ||
        !Number.isSafeInteger(addition.tokens) ||
        addition.tokens <= 0
      ) {
        throw new Error('native-enhanced-budget-amendment-corrupt');
      }
      const nextCeiling = ceilingTokens + addition.tokens;
      if (!Number.isSafeInteger(nextCeiling))
        throw new Error('native-enhanced-budget-amendment-corrupt');
      ceilingTokens = nextCeiling;
    }
    return { ...block, ceilingTokens };
  }
  const scope = block.multiUnit;
  const rows = tx.allSync<{ addition_json: string }>(
    `SELECT addition_json FROM closure_pi_enhanced_budget_actions
    WHERE budget_ref=? AND root_operation_id=? AND operation_id=? AND cancel_generation=? ORDER BY rowid`,
    block.budgetRef,
    scope.rootOperationId,
    scope.operationId,
    scope.cancelGeneration,
  );
  let limits = scope.limits;
  for (const row of rows) {
    const addition = parseBudgetUnits(JSON.parse(row.addition_json));
    if (!addition) throw new Error('native-enhanced-budget-amendment-corrupt');
    limits = addBudgetUnits(limits, addition);
  }
  return { ...block, multiUnit: { ...scope, limits } };
}
export function addNativeEnhancedBudgetInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    ref: PiNativeEnhancedGoalRef;
    actionId: string;
    block: PiRunBudgetBindingBlock;
    addition: PiBudgetUnits;
    nowMs: number;
  },
): void {
  installNativeEnhancedBudgetSchema(tx);
  const scope = input.block.multiUnit;
  const addition = parseBudgetUnits(input.addition);
  if (!scope) {
    // P0-5: Legacy token-only plan allows positive `{ tokens }` addition in place;
    // requesting non-token dimensions still requires explicit multi-unit limits.
    if (!addition) throw new Error('native-enhanced-budget-addition-invalid');
    const entries = budgetUnitEntries(addition);
    if (entries.some(([unit]) => unit !== 'tokens'))
      throw new Error('native-enhanced-budget-explicit-multi-unit-required');
    if (!addition.tokens || !Number.isSafeInteger(addition.tokens) || addition.tokens <= 0)
      throw new Error('native-enhanced-budget-addition-invalid');
    const previous = tx.getSync<{ goal_json: string; addition_json: string }>(
      'SELECT goal_json,addition_json FROM closure_pi_enhanced_budget_actions WHERE action_id=?',
      input.actionId,
    );
    if (previous) {
      if (
        nativeDecisionIdentity(JSON.parse(previous.goal_json)) !==
          nativeDecisionIdentity(input.ref) ||
        nativeDecisionIdentity(JSON.parse(previous.addition_json)) !==
          nativeDecisionIdentity(addition)
      )
        throw new Error('native-enhanced-budget-action-conflict');
      return;
    }
    const effective = nativeEnhancedBudgetInTx(tx, input.block);
    const nextCeiling = effective.ceilingTokens + addition.tokens;
    if (!Number.isSafeInteger(nextCeiling))
      throw new Error('native-enhanced-budget-addition-overflow');
    tx.runSync(
      `INSERT INTO closure_pi_enhanced_budget_actions(action_id,budget_ref,root_operation_id,operation_id,cancel_generation,goal_json,addition_json,created_at_ms)
      VALUES(?,?,?,?,?,?,?,?)`,
      input.actionId,
      input.block.budgetRef,
      input.block.budgetRef,
      input.block.budgetRef,
      LEGACY_TOKEN_AMENDMENT_CANCEL_GENERATION,
      JSON.stringify(input.ref),
      JSON.stringify(addition),
      input.nowMs,
    );
    return;
  }
  const configured = new Set(budgetUnitEntries(scope.limits).map(([unit]) => unit));
  if (
    !addition ||
    !budgetUnitEntries(addition).some(([, amount]) => amount > 0) ||
    budgetUnitEntries(addition).some(([unit]) => !configured.has(unit))
  )
    throw new Error('native-enhanced-budget-addition-invalid');
  const previous = tx.getSync<{ goal_json: string; addition_json: string }>(
    'SELECT goal_json,addition_json FROM closure_pi_enhanced_budget_actions WHERE action_id=?',
    input.actionId,
  );
  if (previous) {
    if (
      nativeDecisionIdentity(JSON.parse(previous.goal_json)) !==
        nativeDecisionIdentity(input.ref) ||
      nativeDecisionIdentity(JSON.parse(previous.addition_json)) !==
        nativeDecisionIdentity(addition)
    )
      throw new Error('native-enhanced-budget-action-conflict');
    return;
  }
  // Check arithmetic before committing author intent.
  addBudgetUnits(nativeEnhancedBudgetInTx(tx, input.block).multiUnit!.limits, addition);
  tx.runSync(
    `INSERT INTO closure_pi_enhanced_budget_actions(action_id,budget_ref,root_operation_id,operation_id,cancel_generation,goal_json,addition_json,created_at_ms)
    VALUES(?,?,?,?,?,?,?,?)`,
    input.actionId,
    input.block.budgetRef,
    scope.rootOperationId,
    scope.operationId,
    scope.cancelGeneration,
    JSON.stringify(input.ref),
    JSON.stringify(addition),
    input.nowMs,
  );
}
