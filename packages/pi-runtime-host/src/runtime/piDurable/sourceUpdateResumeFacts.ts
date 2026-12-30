import { createHash } from 'node:crypto';
import type { PiNativeOperationRef } from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import { isPlainObject } from './runBudget';
import {
  queryChildBindingsByParentSessionInTx,
  queryOccurrencesByProducerSessionInTx,
} from './hostSchemaIndexes';
import {
  readNativeSourceUpdateInTx,
  SOURCE_UPDATE_CLAIM_KIND,
  SOURCE_UPDATE_RESULT_KIND,
} from './sourceUpdateKinds';

export const SOURCE_UPDATE_RESUME_KIND = 'closure.source-update-resume';
export const SOURCE_UPDATE_RESUME_RESULT_KIND = 'closure.source-update-resume-result';
type Reader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;
const fail = (reason: string): never => {
  throw new Error(`native-source-update-${reason}`);
};
export const sourceUpdateResumeRequestId = (actionId: string) =>
  `source-update-resume:${createHash('sha256').update(actionId).digest('hex')}`;
export interface SourceUpdateResumePlan {
  steps: { stepId: string; answerEntryId: string | null; retry: boolean }[];
}
export interface SourceUpdateActionFact {
  id: number;
  data: Record<string, unknown>;
}
export interface SourceUpdateResultFact extends SourceUpdateActionFact {
  kind: 'initial' | 'resume';
}

/** Existing native write facts, with exact stable request and submission/entry
 * correspondence. A partial native commit is never adopted as a fresh claim. */
export function readSourceUpdateActionHistoryInTx(
  tx: Reader,
  operation: PiNativeOperationRef,
  actor: string,
) {
  const original = readNativeSourceUpdateInTx(tx, { operation, actor });
  const rows = tx.allSync<{ id: number; record: string }>(
    `SELECT id,record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind') IN (?,?,?,?) ORDER BY id LIMIT 259`,
    Number(original.conversationId),
    SOURCE_UPDATE_CLAIM_KIND,
    SOURCE_UPDATE_RESULT_KIND,
    SOURCE_UPDATE_RESUME_KIND,
    SOURCE_UPDATE_RESUME_RESULT_KIND,
  );
  if (rows.length > 258) return fail('resume-history-window-exhausted');
  let initial: SourceUpdateActionFact | undefined, latest: SourceUpdateActionFact | undefined;
  let terminal: SourceUpdateActionFact | undefined;
  let lastResult: SourceUpdateResultFact | undefined;
  const resumes: SourceUpdateActionFact[] = [];
  for (const row of rows) {
    const entry: unknown = JSON.parse(row.record);
    if (
      !isPlainObject(entry) ||
      !isPlainObject(entry.data) ||
      !Number.isSafeInteger(entry.id) ||
      Number(entry.id) < 1 ||
      entry.id !== row.id ||
      String(entry.conversationId) !== original.conversationId
    )
      return fail('resume-history-corrupt');
    const data = entry.data;
    if (
      data.version !== 1 ||
      data.packetHash !== original.packetHash ||
      nativeSourceHash(data.operation) !== nativeSourceHash(operation) ||
      typeof data.nonce !== 'string' ||
      !data.nonce
    )
      return fail('resume-history-mismatch');
    const isResume =
      entry.kind === SOURCE_UPDATE_RESUME_KIND || entry.kind === SOURCE_UPDATE_RESUME_RESULT_KIND;
    if (
      isResume &&
      (typeof data.resumeActionId !== 'string' ||
        !data.resumeActionId ||
        data.resumeActionId.length > 256)
    )
      return fail('resume-history-action-invalid');
    const isResult =
      entry.kind === SOURCE_UPDATE_RESULT_KIND || entry.kind === SOURCE_UPDATE_RESUME_RESULT_KIND;
    const requestId = isResume
      ? sourceUpdateResumeRequestId(data.resumeActionId as string) + (isResult ? ':result' : '')
      : `source-update-${isResult ? 'result' : 'claim'}:${operation.originalRequestId}`;
    const sub: unknown = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(original.conversationId),
        requestId,
      )?.record ?? 'null',
    );
    if (
      !isPlainObject(sub) ||
      sub.type !== 'write' ||
      sub.status !== 'done' ||
      sub.requestId !== requestId ||
      sub.entry !== entry.id ||
      String(sub.conversationId) !== original.conversationId
    )
      return fail('resume-history-native-write-mismatch');
    const fact = { id: entry.id as number, data };
    if (!isResult) {
      if (latest && !terminal) return fail('resume-history-unclosed-claim');
      if (isResume) {
        if (
          !initial ||
          !terminal ||
          resumes.some((item) => item.data.resumeActionId === data.resumeActionId) ||
          data.inputEntryId !== String(original.entry.id) ||
          data.previousResultEntryId !== String(terminal.id) ||
          !isPlainObject(data.plan) ||
          !Array.isArray(data.plan.steps)
        )
          return fail('resume-history-chain-mismatch');
        resumes.push(fact);
      } else {
        if (initial || data.inputEntryId !== String(original.entry.id))
          return fail('resume-history-initial-mismatch');
        initial = fact;
      }
      latest = fact;
      terminal = undefined;
    } else {
      if (
        !latest ||
        terminal ||
        data.nonce !== latest.data.nonce ||
        data.resumeActionId !== latest.data.resumeActionId ||
        !['completed', 'recovery', 'stopped', 'blocked'].includes(String(data.state))
      )
        return fail('resume-history-result-mismatch');
      terminal = fact;
      lastResult = { ...fact, kind: isResume ? 'resume' : 'initial' };
    }
  }
  return { original, initial, latest, terminal, lastResult, resumes };
}

/**
 * Shared fail-closed retirement predicate for source-update model attempts.
 * Accepts either a settled HTTP attempt with non-negative `settledTokens` and
 * no violation, or a retired `cli-observed` attempt with full provider and
 * native completion proofs, non-negative `observedTokens`, and no violation.
 */
export function isRetiredSourceUpdateAttempt(status: string, outcomeJson: string | null): boolean {
  const facts: unknown = JSON.parse(outcomeJson ?? 'null');
  if (!isPlainObject(facts) || !isPlainObject(facts.runBudget)) return false;
  if (facts.runBudget.violation !== undefined) return false;
  if (
    status === 'settled' &&
    Number.isSafeInteger(facts.runBudget.settledTokens) &&
    Number(facts.runBudget.settledTokens) >= 0
  )
    return true;
  return (
    status === 'unknown' &&
    isPlainObject(facts.runBudget.bound) &&
    facts.runBudget.bound.mode === 'cli-observed' &&
    (facts.runBudget.bound.source === undefined ||
      facts.runBudget.bound.source === 'cli-observed') &&
    Number.isSafeInteger(facts.runBudget.observedTokens) &&
    Number(facts.runBudget.observedTokens) >= 0 &&
    isPlainObject(facts.cliProviderCompletion) &&
    isPlainObject(facts.cliNativeCompletion)
  );
}

/** All admitted physical calls and effects must be known and retired. This is
 * deliberately stricter than other purposes' explicit retry engine: an unknown
 * hold, unsettled task or possible publication can never buy another attempt. */
export function assertSourceUpdateFamilyRetiredInTx(
  tx: Reader,
  operation: PiNativeOperationRef,
  actor: string,
): void {
  const original = readNativeSourceUpdateInTx(tx, { operation, actor });
  const members = queryChildBindingsByParentSessionInTx(tx, [operation.sessionId], {
    limit: 32769,
  });
  if (members.length > 32768) return fail('resume-membership-window-exhausted');
  const ids = new Set([original.conversationId]);
  for (const row of members) {
    const binding: unknown = JSON.parse(row.binding_json);
    const refs =
      isPlainObject(binding) &&
      isPlainObject(binding.authority) &&
      isPlainObject(binding.authority.revisions)
        ? binding.authority.revisions
        : undefined;
    const snapshot: unknown =
      typeof refs?.['closure.operation'] === 'string'
        ? JSON.parse(refs['closure.operation'])
        : undefined;
    if (
      isPlainObject(snapshot) &&
      isPlainObject(snapshot.parentOperation) &&
      nativeSourceHash(snapshot.parentOperation.operation) === nativeSourceHash(operation)
    ) {
      if (
        !isPlainObject(binding) ||
        !isPlainObject(binding.authority) ||
        binding.authority.actor !== actor ||
        binding.authority.projectPath !== operation.projectPath ||
        nativeSourceHash(binding.runBudget) !== nativeSourceHash(original.binding.runBudget)
      )
        return fail('resume-family-binding-mismatch');
      ids.add(row.conversation_id);
    }
  }
  for (const id of ids) {
    const tasks = tx.allSync<{ record: string }>(
      'SELECT record FROM tasks WHERE conversation_id=? LIMIT 32769',
      Number(id),
    );
    const attempts = tx.allSync<{ status: string; outcome_json: string | null }>(
      "SELECT status,outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND status!='denied' LIMIT 32769",
      id,
    );
    if (tasks.length > 32768 || attempts.length > 32768)
      return fail('resume-family-window-exhausted');
    if (
      tasks.some((row) => {
        const task = JSON.parse(row.record);
        return task.state?.status !== 'terminal';
      })
    )
      return fail('resume-task-not-retired');
    if (attempts.some((row) => !isRetiredSourceUpdateAttempt(row.status, row.outcome_json)))
      return fail('resume-usage-unknown');
  }
  const effects = queryOccurrencesByProducerSessionInTx<{ status: string; authority_json: string }>(
    tx,
    [operation.sessionId],
    {
      columns: 'status,authority_json',
      origin: 'native-operation-tool',
      limit: 32769,
    },
  );
  if (effects.length > 32768) return fail('resume-effects-window-exhausted');
  for (const row of effects) {
    const a = JSON.parse(row.authority_json);
    const text = a?.revisions?.['closure.native-tool-producer'];
    const p = typeof text === 'string' ? JSON.parse(text) : undefined;
    if (
      isPlainObject(p) &&
      nativeSourceHash(p.operation) === nativeSourceHash(operation) &&
      !['confirmed', 'failed-no-effect'].includes(row.status)
    )
      return fail('resume-effect-unknown');
  }
}
