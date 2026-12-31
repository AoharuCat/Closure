import type { PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import {
  workbenchChildRoundTargetSchema,
  type WorkbenchChildRoundTarget,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { qualifyNativeOriginalAnswer } from './nativeOriginalRequestWitness';
import { readRunBudgetFromBindingJson } from './runBudget';
export const workbenchChildRoundRequestId = (actionId: string) =>
  `workbench-child-round:${actionId}`;
export const WORKBENCH_CHILD_ROUND_BUDGET_REVISION = 'closure.workbench-child-round-budget-origin';
export const WORKBENCH_CHILD_ROUND_ACTION_REVISION = 'closure.workbench-child-round-action-id';
export const WORKBENCH_CHILD_ROUND_REVISION = 'closure.workbench-child-round-author-action';
const fail = (reason: string): never => {
  throw new Error(`workbench-child-round-${reason}`);
};
/** Historical cutoff only. Never reads an old checkpoint or write grant as admission. */
export function readWorkbenchChildRound(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  actor: string,
  input: {
    parentSessionId: string;
    sessionId: string;
    requestId?: string;
    target?: WorkbenchChildRoundTarget;
  },
) {
  const maps = tx.allSync<{ conversation_id: string; parent_business_id: string | null }>(
    "SELECT conversation_id,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='child'",
    projectPath,
    input.sessionId,
  );
  if (maps.length !== 1) return fail('child-unavailable');
  const own = maps[0];
  let sid = own.parent_business_id;
  const seen = new Set([input.sessionId]);
  let found = false;
  for (let depth = 0; sid && depth < 32; depth++) {
    if (seen.has(sid)) return fail('ancestry-invalid');
    seen.add(sid);
    if (sid === input.parentSessionId) found = true;
    const parent = tx.allSync<{ parent_business_id: string | null }>(
      "SELECT parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child')",
      projectPath,
      sid,
    );
    if (parent.length !== 1) return fail('ancestry-unavailable');
    sid = parent[0].parent_business_id;
  }
  if (!found || sid) return fail('foreign-child');
  const authority = tx.getSync<{
    actor: string;
    project_path: string;
    revisions_json: string;
    permissions_json: string;
  }>(
    "SELECT actor,project_path,revisions_json,permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
    own.conversation_id,
  );
  if (authority?.actor !== actor || authority.project_path !== projectPath)
    return fail('owner-unavailable');
  const permissions = JSON.parse(authority.permissions_json);
  if (
    !Array.isArray(permissions) ||
    !permissions.some((mode) =>
      ['discussion', 'execution', 'readonly', 'suggest', 'auto', '*'].includes(mode),
    )
  )
    return fail('read-denied');
  const requestId =
    input.requestId ??
    JSON.parse(JSON.parse(authority.revisions_json)['closure.turn-controls'] ?? 'null')
      ?.originRequestId;
  if (typeof requestId !== 'string') return fail('operation-unavailable');
  const row = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    own.conversation_id,
    requestId,
  );
  const binding = JSON.parse(row?.binding_json ?? 'null');
  const budget = readRunBudgetFromBindingJson(row?.binding_json);
  if (
    binding?.authority?.actor !== actor ||
    binding.authority.projectPath !== projectPath ||
    String(binding.conversationId) !== own.conversation_id ||
    binding.requestId !== requestId ||
    budget.kind !== 'block'
  )
    return fail('binding-unavailable');
  const submission = JSON.parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(own.conversation_id),
      requestId,
    )?.record ?? 'null',
  );
  if (submission?.status !== 'done' || !Number.isSafeInteger(submission.answer))
    return fail('not-completed');
  const answer = JSON.parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM entries WHERE conversation_id=? AND id=?',
      Number(own.conversation_id),
      submission.answer,
    )?.record ?? 'null',
  );
  const task = JSON.parse(
    tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', answer?.byTaskId)
      ?.record ?? 'null',
  );
  qualifyNativeOriginalAnswer({
    conversationId: own.conversation_id,
    originalRequestId: requestId,
    submission,
    answer,
    task,
  });
  const target: WorkbenchChildRoundTarget = {
    projectPath,
    leaderSessionId: input.parentSessionId,
    sessionId: input.sessionId,
    conversationId: own.conversation_id,
    requestId,
    answerEntryId: String(submission.answer),
    answerSha256: nativeSourceHash(answer),
    bindingSha256: nativeSourceHash(binding),
  };
  if (
    input.target &&
    nativeSourceHash(target) !==
      nativeSourceHash(workbenchChildRoundTargetSchema.parse(input.target))
  )
    return fail('target-changed');
  const controls = JSON.parse(binding.authority.revisions['closure.turn-controls'] ?? 'null');
  const revisions = binding.authority.revisions;
  const lineage = JSON.parse(revisions['closure.operation-lineage'] ?? 'null');
  const snapshot = JSON.parse(revisions['closure.operation'] ?? 'null');
  const budgetOrigin = Array.isArray(lineage)
    ? lineage.at(-1)
    : (snapshot?.parentLineage?.at(-1) ??
      (snapshot
        ? {
            projectPath: snapshot.projectPath,
            sessionId: snapshot.sessionId,
            originalRequestId: snapshot.originalRequestId,
          }
        : undefined));
  if (
    !budgetOrigin ||
    budgetOrigin.projectPath !== projectPath ||
    typeof budgetOrigin.sessionId !== 'string' ||
    typeof budgetOrigin.originalRequestId !== 'string'
  )
    return fail('budget-origin-unavailable');
  return {
    target,
    budgetOrigin: budgetOrigin as import('@closure/shared-contracts').PiNativeOperationRef,
    block: budget.block as PiRunBudgetBindingBlock,
    maxRounds: controls.maxRounds as number,
    role: binding.authority.role as string | undefined,
  };
}

/** Bounded projection of the one existing native intake and durable plan claims; no queue/index. */
export function readWorkbenchChildRoundAction(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  actor: string,
  input: { sessionId: string; actionId: string },
  active: boolean,
  qualifyClaim: (claim: unknown) => void,
): import('@closure/shared-contracts').WorkbenchChildRoundActionReceipt {
  const requestId = workbenchChildRoundRequestId(input.actionId);
  const base = { actionId: input.actionId, requestId, children: [] };
  const maps = tx.allSync<{ conversation_id: string }>(
    "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='session'",
    projectPath,
    input.sessionId,
  );
  if (!maps.length) return { ...base, state: 'unknown' };
  if (maps.length !== 1) return fail('owner-ambiguous');
  const conversationId = maps[0].conversation_id;
  const row = tx.getSync<{ record: string }>(
    'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
    Number(conversationId),
    requestId,
  );
  if (!row) return { ...base, state: 'unknown', conversationId };
  const submission = JSON.parse(row.record);
  const bindingRow = tx.getSync<{ binding_json: string }>(
    'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
    conversationId,
    requestId,
  );
  const binding = JSON.parse(bindingRow?.binding_json ?? 'null');
  if (
    !binding?.authority ||
    binding.authority.actor !== actor ||
    binding.authority.projectPath !== projectPath ||
    binding.authority.revisions[WORKBENCH_CHILD_ROUND_ACTION_REVISION] !== input.actionId
  )
    return { ...base, state: 'recovery', conversationId };
  const target = workbenchChildRoundTargetSchema.parse(
    JSON.parse(binding.authority.revisions[WORKBENCH_CHILD_ROUND_REVISION]),
  );
  const entry = JSON.parse(
    tx.getSync<{ record: string }>(
      'SELECT record FROM entries WHERE conversation_id=? AND id=?',
      Number(conversationId),
      submission.entry,
    )?.record ?? 'null',
  );
  if (
    submission.type !== 'input' ||
    entry?.kind !== 'pi.user' ||
    String(entry.conversationId) !== conversationId
  )
    return fail('intake-unavailable');
  const claims = tx.allSync<{ record: string }>(
    "SELECT record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')='closure.workbench-discussion-claim' AND json_extract(record,'$.data.operation.originalRequestId')=? LIMIT 4",
    Number(conversationId),
    requestId,
  );
  if (claims.length > 3) return fail('claim-window-exhausted');
  const children = claims.map((row) => {
    const claim = JSON.parse(row.record).data;
    qualifyClaim(claim);
    if (
      claim.operation.sessionId !== input.sessionId ||
      claim.operation.projectPath !== projectPath
    )
      return fail('claim-owner-mismatch');
    const maps = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='child'",
      projectPath,
      claim.childSessionId,
    );
    if (maps.length > 1) return fail('child-ambiguous');
    const bound =
      maps.length === 1 &&
      !!tx.getSync(
        'SELECT 1 FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        maps[0].conversation_id,
        claim.childRequestId,
      );
    return {
      sessionId: claim.childSessionId,
      requestId: claim.childRequestId,
      memberId: claim.memberId,
      state: bound ? ('bound' as const) : ('claimed' as const),
    };
  });
  let answerEntryId: string | undefined;
  if (submission.status === 'done') {
    const answer = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM entries WHERE conversation_id=? AND id=?',
        Number(conversationId),
        submission.answer,
      )?.record ?? 'null',
    );
    const task = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', answer?.byTaskId)
        ?.record ?? 'null',
    );
    qualifyNativeOriginalAnswer({
      conversationId,
      originalRequestId: requestId,
      submission,
      answer,
      task,
    });
    answerEntryId = String(submission.answer);
  }
  return {
    ...base,
    conversationId,
    target,
    inputEntryId: String(entry.id),
    inputSha256: nativeSourceHash(entry),
    children,
    state: answerEntryId ? 'completed' : active ? 'recorded' : 'recovery',
    ...(answerEntryId ? { answerEntryId } : {}),
  };
}
