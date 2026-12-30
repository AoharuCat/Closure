import type { Usage } from '@earendil-works/pi-ai';
import type {
  ModelRef,
  PiBudgetUsageSummary,
  PiNativeOperationRef,
  PiNativeOperationUsage,
  PiNativeOperationUsageAttempt,
  PiNativeUsage,
  PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import {
  isPlainObject,
  parseAttemptRunBudgetHold,
  RUN_BUDGET_DOMAIN_ACCOUNT_MAX_PAGES,
  RUN_BUDGET_DOMAIN_ACCOUNT_PAGE,
  usageConsumedTokens,
} from './runBudget';
import {
  addBudgetUsage,
  emptyBudgetUsage,
  multiUnitUsage,
  sameBudgetScope,
} from './multiUnitBudget';
import {
  type ClassifyAmbiguousPassCache,
  getOrCreateClassifyAmbiguousTxCache,
} from './classifyOperationProjectionAmbiguous';
import { isRetiredSourceUpdateAttempt } from './sourceUpdateResumeFacts';

export interface NativeOperationAttemptRow {
  rowid: number;
  attempt_id: string;
  conversation_id: string;
  task_id: string | null;
  phase: string;
  carrier_attempt: number | null;
  model_provider: string;
  model_id: string;
  actor: string;
  status: string;
  denial_reason: string | null;
  usage_json: string | null;
  outcome_json: string | null;
}
const refuse = (reason: string): never => {
  throw new Error(`native-operation-usage-${reason}`);
};
const sum = (left: number, right: number): number => {
  const total = left + right;
  if (!Number.isSafeInteger(total) || total < 0) return refuse('total-overflow');
  return total;
};

function usageProjection(
  text: string | null,
  tokens: number | undefined,
): { usage: PiNativeUsage; observedTokens?: number } | undefined {
  if (text === null) {
    if (tokens !== undefined) return refuse('settled-usage-missing');
    return undefined;
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return refuse('usage-corrupt');
  }
  if (!isPlainObject(value)) return refuse('usage-corrupt');
  for (const key of ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite', 'totalTokens']) {
    const part = value[key];
    if (part !== undefined && (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0))
      return refuse('usage-corrupt');
  }
  const consumed = usageConsumedTokens(value as unknown as Usage);
  if (tokens !== undefined && consumed !== tokens) return refuse('settled-usage-mismatch');
  return {
    ...(consumed === undefined ? {} : { observedTokens: consumed }),
    usage: {
      ...(value.input === undefined ? {} : { promptTokens: value.input as number }),
      ...(value.output === undefined ? {} : { completionTokens: value.output as number }),
      ...(value.totalTokens === undefined ? {} : { totalTokens: value.totalTokens as number }),
      ...(value.reasoning === undefined ? {} : { thinkingTokens: value.reasoning as number }),
      ...(value.cacheRead === undefined ? {} : { cacheReadTokens: value.cacheRead as number }),
      ...(value.cacheWrite === undefined ? {} : { cacheWriteTokens: value.cacheWrite as number }),
    },
  };
}

/** One fenced snapshot, complete keyset scan, all distinct physical attempt rows.
 * Call keys group presentation; they never deduplicate charges or repair missing facts. */
export function readNativeOperationUsageInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    operations: readonly PiNativeOperationRef[];
    domains: ReadonlyMap<string, PiRunBudgetBindingBlock>;
    qualify: (
      row: NativeOperationAttemptRow,
      block: PiRunBudgetBindingBlock,
    ) => {
      callKey: string;
      modelRef: ModelRef;
      physicalTarget?: PiNativeOperationUsageAttempt['physicalTarget'];
    };
    classifyAmbiguous: (
      row: NativeOperationAttemptRow,
      block: PiRunBudgetBindingBlock,
      passCache?: ClassifyAmbiguousPassCache,
    ) => string | undefined;
    isFamilyBudgetRef?: (budgetRef: string) => boolean;
    isFamilyAttempt?: (row: NativeOperationAttemptRow) => boolean;
  },
): PiNativeOperationUsage {
  const groups = new Map<
    string,
    {
      callKey: string;
      totalTokens: number;
      calls: number;
      heldTokens: number;
      hasUnknown: boolean;
      hasViolation: boolean;
      budgetUnits: PiBudgetUsageSummary;
      attempts: PiNativeOperationUsageAttempt[];
    }
  >();
  const ambiguousPassCache = getOrCreateClassifyAmbiguousTxCache(tx);
  let cursor = Number.MAX_SAFE_INTEGER;
  let complete = false;
  for (let pageNo = 0; pageNo < RUN_BUDGET_DOMAIN_ACCOUNT_MAX_PAGES; pageNo++) {
    const rows = tx.allSync<NativeOperationAttemptRow>(
      `SELECT rowid,* FROM closure_pi_attempts WHERE rowid<? ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_ACCOUNT_PAGE}`,
      cursor,
    );
    for (const row of rows) {
      let value: unknown;
      try {
        value = row.outcome_json === null ? undefined : JSON.parse(row.outcome_json);
      } catch {
        return refuse('outcome-corrupt');
      }
      if (value !== undefined && !isPlainObject(value)) return refuse('outcome-corrupt');
      const hold = parseAttemptRunBudgetHold(isPlainObject(value) ? value.runBudget : undefined);
      if (hold === undefined) {
        if (isPlainObject(value) && value.runBudget !== undefined && value.runBudget !== null)
          return refuse('hold-corrupt');
        if (row.status === 'denied' && row.denial_reason !== null) continue;
        const obs =
          isPlainObject(value) && isPlainObject(value.runBudgetObservation)
            ? value.runBudgetObservation
            : undefined;
        if (
          obs !== undefined &&
          typeof obs.budgetRef === 'string' &&
          obs.budgetRef !== '' &&
          obs.reason === 'request-bound-unavailable'
        ) {
          const block = input.domains.get(obs.budgetRef);
          if (block === undefined) {
            if (input.isFamilyBudgetRef?.(obs.budgetRef))
              return refuse('family-original-root-unavailable');
            continue;
          }
          if (block.multiUnit !== undefined) return refuse('run-budget-accounting-indeterminable');
          if (!['admitted', 'dispatching', 'settled', 'unknown', 'aborted'].includes(row.status))
            return refuse('hold-identity-unsupported');
          const provenance = input.qualify(row, block);
          const reported = usageProjection(row.usage_json, undefined);
          const usage = reported?.usage;
          const observedTokens = reported?.observedTokens;
          const budgetUnits = {
            known: observedTokens === undefined ? {} : { tokens: observedTokens },
            held: {},
            hasUnknown: true,
            hasViolation: false,
          };
          const attempt: PiNativeOperationUsageAttempt = {
            attemptId: row.attempt_id,
            conversationId: row.conversation_id,
            taskId: row.task_id!,
            phase: row.phase,
            ...(row.carrier_attempt === null ? {} : { ordinal: row.carrier_attempt }),
            modelRef: provenance.modelRef,
            providerId: row.model_provider,
            status: row.status,
            ...(provenance.physicalTarget === undefined
              ? {}
              : { physicalTarget: provenance.physicalTarget }),
            ...(usage === undefined ? {} : { usage }),
            ...(observedTokens === undefined ? {} : { observedTokens }),
            reservedTokens: 0,
            heldTokens: 0,
            budgetUnits,
          };
          let group = groups.get(provenance.callKey);
          if (group === undefined) {
            group = {
              callKey: provenance.callKey,
              totalTokens: 0,
              calls: 0,
              heldTokens: 0,
              hasUnknown: false,
              hasViolation: false,
              budgetUnits: emptyBudgetUsage(),
              attempts: [],
            };
            groups.set(provenance.callKey, group);
          }
          group.calls++;
          group.totalTokens = sum(group.totalTokens, observedTokens ?? 0);
          group.budgetUnits = addBudgetUsage(group.budgetUnits, budgetUnits);
          group.hasUnknown = true;
          group.attempts.push(attempt);
          continue;
        }
        if (input.isFamilyAttempt?.(row)) return refuse('family-original-charge-unavailable');
        for (const block of input.domains.values()) {
          const reason = input.classifyAmbiguous(row, block, ambiguousPassCache);
          if (reason !== undefined) return refuse(reason);
        }
        continue;
      }
      const block = input.domains.get(hold.budgetRef);
      if (block === undefined) {
        if (input.isFamilyBudgetRef?.(hold.budgetRef))
          return refuse('family-original-root-unavailable');
        continue;
      }
      if (hold.multiUnit && (!block.multiUnit || !sameBudgetScope(hold.multiUnit, block.multiUnit)))
        continue;
      if (
        (!hold.multiUnit && hold.ceilingTokens !== block.ceilingTokens) ||
        !['admitted', 'dispatching', 'settled', 'unknown', 'aborted'].includes(row.status)
      )
        return refuse('hold-identity-unsupported');
      const provenance = input.qualify(row, block);
      const reported = usageProjection(
        row.usage_json,
        hold.multiUnit
          ? undefined
          : hold.bound.source === 'cli-observed'
            ? (hold.settledTokens ?? hold.observedTokens)
            : hold.settledTokens,
      );
      const usage = reported?.usage;
      const observedTokens =
        hold.observedTokens ??
        (hold.settledTokens === undefined ? reported?.observedTokens : undefined);
      const inFlight = row.status === 'admitted' || row.status === 'dispatching';
      const held = hold.settledTokens === undefined && inFlight ? hold.reservedTokens : 0;
      const rawMultiUnits = hold.multiUnit ? multiUnitUsage(hold.multiUnit) : undefined;
      const budgetUnits = rawMultiUnits
        ? inFlight
          ? rawMultiUnits
          : { ...rawMultiUnits, held: {} }
        : {
            known: hold.settledTokens === undefined ? {} : { tokens: hold.settledTokens },
            held: held > 0 ? { tokens: held } : {},
            hasUnknown: true,
            hasViolation: hold.violation !== undefined,
          };
      const unknown =
        hold.settledTokens === undefined ||
        (hold.multiUnit !== undefined && budgetUnits.hasUnknown) ||
        !['settled', 'aborted'].includes(row.status);
      const cliObservedRetired =
        hold.bound.source === 'cli-observed' &&
        isRetiredSourceUpdateAttempt(row.status, row.outcome_json);
      const attempt: PiNativeOperationUsageAttempt = {
        attemptId: row.attempt_id,
        conversationId: row.conversation_id,
        taskId: row.task_id!,
        phase: row.phase,
        ...(row.carrier_attempt === null ? {} : { ordinal: row.carrier_attempt }),
        modelRef: provenance.modelRef,
        providerId: row.model_provider,
        status: row.status,
        ...(provenance.physicalTarget === undefined
          ? {}
          : { physicalTarget: provenance.physicalTarget }),
        ...(usage === undefined ? {} : { usage }),
        ...(hold.settledTokens === undefined ? {} : { tokens: hold.settledTokens }),
        ...(observedTokens === undefined ? {} : { observedTokens }),
        ...(hold.bound.source === 'cli-observed' ? { budgetMode: 'cli-observed' as const } : {}),
        ...(cliObservedRetired ? { cliObservedRetired: true as const } : {}),
        reservedTokens: hold.reservedTokens,
        heldTokens: held,
        budgetUnits,
        ...(hold.violation === undefined
          ? {}
          : { violation: hold.violation as unknown as Readonly<Record<string, unknown>> }),
      };
      let group = groups.get(provenance.callKey);
      if (group === undefined) {
        group = {
          callKey: provenance.callKey,
          totalTokens: 0,
          calls: 0,
          heldTokens: 0,
          hasUnknown: false,
          hasViolation: false,
          budgetUnits: emptyBudgetUsage(),
          attempts: [],
        };
        groups.set(provenance.callKey, group);
      }
      group.calls++;
      group.totalTokens = sum(group.totalTokens, hold.settledTokens ?? observedTokens ?? 0);
      group.heldTokens = sum(group.heldTokens, held);
      group.budgetUnits = addBudgetUsage(group.budgetUnits, budgetUnits);
      group.hasUnknown ||= unknown;
      group.hasViolation ||= hold.violation !== undefined || budgetUnits.hasViolation;
      group.attempts.push(attempt);
    }
    if (rows.length < RUN_BUDGET_DOMAIN_ACCOUNT_PAGE) {
      complete = true;
      break;
    }
    cursor = rows[rows.length - 1].rowid;
  }
  if (!complete) return refuse('scan-exhausted');
  let totalTokens = 0,
    calls = 0,
    heldTokens = 0,
    hasUnknown = false,
    hasViolation = false;
  let budgetUnits = emptyBudgetUsage();
  for (const group of groups.values()) {
    totalTokens = sum(totalTokens, group.totalTokens);
    calls = sum(calls, group.calls);
    heldTokens = sum(heldTokens, group.heldTokens);
    hasUnknown ||= group.hasUnknown;
    hasViolation ||= group.hasViolation;
    budgetUnits = addBudgetUsage(budgetUnits, group.budgetUnits);
  }
  return {
    operations: input.operations,
    complete: true,
    totalTokens,
    calls,
    heldTokens,
    hasUnknown,
    hasViolation,
    estimated: hasUnknown || hasViolation,
    budgetUnits,
    byCallKey: [...groups.values()].map((group) => ({
      ...group,
      attempts: [...group.attempts].reverse(),
    })),
  };
}
