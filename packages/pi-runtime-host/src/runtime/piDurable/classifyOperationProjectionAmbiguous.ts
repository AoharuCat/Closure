import type { PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import {
  type ConversationDomainScan,
  isPlainObject,
  readRunBudgetFromBindingJson,
  resolveSameTaskBudgetRef,
  RUN_BUDGET_DOMAIN_SCAN_LIMIT,
  RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
  scanConversationRunBudgetDomains,
} from './runBudget';
import { cachedBindingRunBudget } from './dialogueHost/readSelectors/bindingJsonCache';

export type DoneSubmissionSummary = { requestId: unknown; answer: unknown };
export type DoneSubmissionsByConversationMap = Map<string, DoneSubmissionSummary[] | 'saturated'>;
export type ConversationDomainsByConversationMap = Map<string, ConversationDomainScan>;

export interface ClassifyAmbiguousPassCache {
  readonly doneSubmissionsByConversation: DoneSubmissionsByConversationMap;
  readonly conversationDomainsByConversation: ConversationDomainsByConversationMap;
}

export function createClassifyAmbiguousPassCache(): ClassifyAmbiguousPassCache {
  return {
    doneSubmissionsByConversation: new Map(),
    conversationDomainsByConversation: new Map(),
  };
}

const txAmbiguousPassCaches = new WeakMap<
  BetterSqliteTransactionContext,
  ClassifyAmbiguousPassCache
>();

/** Transaction-scoped pass cache shared across rows/domains within a single read snapshot. */
export function getOrCreateClassifyAmbiguousTxCache(
  tx: BetterSqliteTransactionContext,
): ClassifyAmbiguousPassCache {
  let cache = txAmbiguousPassCaches.get(tx);
  if (cache === undefined) {
    cache = createClassifyAmbiguousPassCache();
    txAmbiguousPassCaches.set(tx, cache);
  }
  return cache;
}

function parseVendorNumericId(raw: string | null): number | undefined {
  if (raw === null || !/^[1-9][0-9]*$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function readCachedRequestBudget(
  bindingJson: string | null,
  payloadHash: string | null | undefined,
): ReturnType<typeof readRunBudgetFromBindingJson> {
  if (typeof bindingJson !== 'string' || bindingJson === '') {
    return readRunBudgetFromBindingJson(bindingJson);
  }
  try {
    return cachedBindingRunBudget(bindingJson, payloadHash ?? undefined);
  } catch {
    return readRunBudgetFromBindingJson(bindingJson);
  }
}

export function classifyNativeOperationProjectionAmbiguousInTx(
  tx: BetterSqliteTransactionContext,
  row: {
    attempt_id: string;
    conversation_id: string;
    task_id: string | null;
    status: string;
    denial_reason: string | null;
  },
  binding: PiRunBudgetBindingBlock,
  doneSubmissionsByConversation?: DoneSubmissionsByConversationMap,
  conversationDomainsByConversation?: ConversationDomainsByConversationMap,
): string | undefined {
  // J1 denied: attempts born denied with an explicit denial_reason carry no budget hold.
  if (row.status === 'denied' && row.denial_reason !== null) return undefined;

  // J2 same-task holds: sibling rows on the same task prove exact originating domain.
  if (row.task_id !== null) {
    const sameTaskRows = tx.allSync<{ outcome_json: string }>(
      `SELECT outcome_json FROM closure_pi_attempts
         WHERE task_id = ? AND attempt_id != ? AND outcome_json IS NOT NULL
         ORDER BY rowid DESC LIMIT ${RUN_BUDGET_TASK_HOLD_SCAN_LIMIT + 1}`,
      row.task_id,
      row.attempt_id,
    );
    const sameTask = resolveSameTaskBudgetRef(
      sameTaskRows.map((candidate) => candidate.outcome_json),
      RUN_BUDGET_TASK_HOLD_SCAN_LIMIT,
    );
    if (sameTask.kind === 'exact') {
      return sameTask.budgetRef === binding.budgetRef
        ? `run-budget-accounting-indeterminable: attempt ${row.attempt_id} outcome_json lost its ORIGINAL runBudget hold; same-task holds prove domain ${sameTask.budgetRef} membership — original charge unrecoverable from qualified original facts (requested domain ${binding.budgetRef})`
        : undefined;
    }
    if (sameTask.kind === 'ambiguous') {
      return `run-budget-accounting-indeterminable: attempt ${row.attempt_id} outcome_json lost its ORIGINAL runBudget hold and same-task holds are ambiguous (${sameTask.distinctRefs} distinct domains)`;
    }
    if (sameTask.kind === 'corrupt') {
      return `run-budget-binding-corrupt: attempt ${row.attempt_id} same-task hold evidence corrupt; domain ${binding.budgetRef} membership indeterminable`;
    }
    if (sameTask.kind === 'exhausted') {
      return `run-budget-scan-exhausted: attempt ${row.attempt_id} same-task hold window saturated (limit ${sameTask.windowLimit}) while classifying lost outcome_json; domain ${binding.budgetRef} membership indeterminable`;
    }
  }

  // J3 conversation binding history: zero frozen domains proves the conversation was never budgeted.
  const domainMap =
    conversationDomainsByConversation ??
    getOrCreateClassifyAmbiguousTxCache(tx).conversationDomainsByConversation;
  let domainScan = domainMap.get(row.conversation_id);
  if (domainScan === undefined) {
    const bindingRows = tx.allSync<{ binding_json: string | null }>(
      `SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ?
         ORDER BY rowid DESC LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT + 1}`,
      row.conversation_id,
    );
    domainScan = scanConversationRunBudgetDomains(
      bindingRows.map((candidate) => candidate.binding_json),
      RUN_BUDGET_DOMAIN_SCAN_LIMIT,
    );
    domainMap.set(row.conversation_id, domainScan);
  }
  if (domainScan.kind === 'none') return undefined;
  if (domainScan.kind === 'corrupt') {
    return `run-budget-binding-corrupt: attempt ${row.attempt_id} conversation binding history corrupt; domain ${binding.budgetRef} membership indeterminable`;
  }
  if (domainScan.kind === 'exhausted') {
    return `run-budget-scan-exhausted: attempt ${row.attempt_id} conversation binding-history window saturated (limit ${domainScan.windowLimit}) while classifying lost outcome_json; domain ${binding.budgetRef} membership indeterminable`;
  }

  // J4 native request witness: completed task result.entryId -> done submission -> exact binding.
  const unprovable = (detail: string): string =>
    `run-budget-identity-unprovable: attempt ${row.attempt_id} outcome_json lost its ORIGINAL runBudget hold and its original budget identity cannot be proven from existing facts (${detail}); zero-charge absence is not qualified for domain ${binding.budgetRef}`;
  const taskId = parseVendorNumericId(row.task_id);
  if (taskId === undefined) return unprovable('attempt task_id is not a numeric vendor task id');
  const taskRow = tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id = ?', taskId);
  if (taskRow === undefined) return unprovable(`no vendor task row for id ${taskId}`);
  let taskRecord: unknown;
  try {
    taskRecord = JSON.parse(taskRow.record);
  } catch {
    return unprovable(`vendor task ${taskId} record unparseable`);
  }
  const taskState =
    isPlainObject(taskRecord) && isPlainObject(taskRecord.state) ? taskRecord.state : undefined;
  const taskOutcome =
    taskState !== undefined && isPlainObject(taskState.outcome)
      ? (taskState.outcome as Record<string, unknown>)
      : undefined;
  if (
    taskState === undefined ||
    taskState.status !== 'terminal' ||
    taskOutcome === undefined ||
    taskOutcome.status !== 'completed'
  ) {
    return unprovable(
      `vendor task ${taskId} is not completed-terminal (${JSON.stringify(taskState?.status ?? null)}/${JSON.stringify(taskOutcome?.status ?? null)}; failed/unanswered/handover tasks keep no durable request witness — exact unsupported case)`,
    );
  }
  const taskResult = isPlainObject(taskOutcome.result) ? taskOutcome.result : undefined;
  const entryId = taskResult?.entryId;
  if (typeof entryId !== 'number' || !Number.isSafeInteger(entryId)) {
    return unprovable(`vendor task ${taskId} completed outcome lacks a finite result.entryId`);
  }
  const conversationIdNum = parseVendorNumericId(row.conversation_id);
  if (conversationIdNum === undefined)
    return unprovable('attempt conversation_id is not a numeric vendor conversation id');
  const doneSubmissionsCache =
    doneSubmissionsByConversation ??
    getOrCreateClassifyAmbiguousTxCache(tx).doneSubmissionsByConversation;
  let doneSubmissions = doneSubmissionsCache.get(row.conversation_id);
  if (doneSubmissions === undefined) {
    const submissionRows = tx.allSync<{ record: string }>(
      `SELECT record FROM submissions WHERE conversation_id = ? AND status = 'done'
         LIMIT ${RUN_BUDGET_DOMAIN_SCAN_LIMIT + 1}`,
      conversationIdNum,
    );
    if (submissionRows.length > RUN_BUDGET_DOMAIN_SCAN_LIMIT) {
      doneSubmissions = 'saturated';
    } else {
      doneSubmissions = [];
      for (const submission of submissionRows) {
        let record: unknown;
        try {
          record = JSON.parse(submission.record);
        } catch {
          continue;
        }
        if (!isPlainObject(record)) continue;
        doneSubmissions.push({ requestId: record.requestId, answer: record.answer });
      }
    }
    doneSubmissionsCache.set(row.conversation_id, doneSubmissions);
  }
  if (doneSubmissions === 'saturated') {
    return `run-budget-scan-exhausted: attempt ${row.attempt_id} conversation done-submission window saturated (limit ${RUN_BUDGET_DOMAIN_SCAN_LIMIT}) while resolving native request witness; domain ${binding.budgetRef} membership indeterminable`;
  }
  const matches = doneSubmissions.filter((submission) => submission.answer === entryId);
  if (matches.length === 0) {
    return unprovable(`no done submission answers completed task ${taskId} entry ${entryId}`);
  }
  if (matches.length > 1) {
    return unprovable(
      `multiple done submissions answer completed task ${taskId} entry ${entryId} — request identity ambiguous`,
    );
  }
  const requestId = matches[0]!.requestId;
  if (typeof requestId !== 'string' || requestId === '') {
    return unprovable(
      `done submission for task ${taskId} entry ${entryId} lacks a usable requestId`,
    );
  }
  const requestBindingRow = tx.getSync<{
    binding_json: string | null;
    payload_hash: string | null;
  }>(
    'SELECT binding_json, payload_hash FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
    row.conversation_id,
    requestId,
  );
  if (requestBindingRow === undefined) {
    return unprovable(
      `no closure_pi_bindings row for request ${requestId} (native request witness ends without frozen budget evidence)`,
    );
  }
  const requestBudgetRead = readCachedRequestBudget(
    requestBindingRow.binding_json,
    requestBindingRow.payload_hash,
  );
  if (requestBudgetRead.kind === 'corrupt') {
    return `run-budget-binding-corrupt: attempt ${row.attempt_id} request ${requestId} binding_json corrupt; domain ${binding.budgetRef} membership indeterminable`;
  }
  if (requestBudgetRead.kind === 'absent') return undefined;
  return requestBudgetRead.block.budgetRef === binding.budgetRef
    ? `run-budget-accounting-indeterminable: attempt ${row.attempt_id} outcome_json lost its ORIGINAL runBudget hold; native request witness (task ${taskId} → entry ${entryId} → submission request ${requestId} → binding) proves domain ${requestBudgetRead.block.budgetRef} membership — original charge unrecoverable from qualified original facts (requested domain ${binding.budgetRef})`
    : undefined;
}
