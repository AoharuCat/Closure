import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { readSourceUpdateActionHistoryInTx } from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import {
  queryChildBindingsByParentSessionInTx,
  queryOccurrencesByProducerSessionInTx,
  type BindingMemberRow,
} from '@closure/pi-runtime-host/runtime/piDurable/hostSchemaIndexes';
import { projectSourceUpdateLastResult } from './sourceUpdateResultProjection';
import { MODEL_RETRY_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeModelRetry';
import { openNativeReadonlyStorage } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  workbenchSourceUpdatePrepareInputSchema,
  workbenchSourceUpdateFindInputSchema,
  workbenchSourceUpdateFindResultSchema,
  workbenchSourceUpdateReadInputSchema,
  workbenchSourceUpdateViewSchema,
  type WorkbenchSourceUpdatePrepareInput,
  type WorkbenchSourceUpdateFindInput,
  type WorkbenchSourceUpdateFindResult,
  type WorkbenchSourceUpdateReadInput,
  type WorkbenchSourceUpdateView,
} from '@closure/shared-contracts';
import { assertSafePath, normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import { readNativeChapterProjectDocumentWithSha } from '../nativeChapterSourceReceipt';
import { nativeSourceHash, nativeSourceJson } from '@closure/shell-core/core/storeRuntimeCore';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  OPERATION_REVISION,
  OPERATION_ORIGIN_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { readNativeSourceUpdateInTx, SOURCE_UPDATE_ACTION_KIND } from './sourceUpdateActions';
import { qualifySourceUpdateEnhancedMemberInTx } from './sourceUpdateEnhancedMemberRead';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';

const fail = (reason: string): never => {
  throw new Error(`native-source-update-${reason}`);
};
type Reader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;
// Use the same locale-independent ordinal comparison for sorting and cursors.
const compareFactOrder = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function openRead(projectPath: string) {
  const opened = openNativeReadonlyStorage(projectPath);
  const tx = {
    getSync: (sql: string, ...args: unknown[]) => opened.db.prepare(sql).get(...args),
    allSync: (sql: string, ...args: unknown[]) => opened.db.prepare(sql).all(...args),
  } as Reader;
  return { ...opened, tx };
}

interface SourceUpdateBatchReadCache {
  readonly bindings: readonly BindingMemberRow[];
  readonly effects: readonly ({ occurrence_key: string; authority_json: string } & Record<
    string,
    unknown
  >)[];
}

/** Exact original and factual native members only. Callers own the read snapshot. */
export function projectNativeSourceUpdateInTx(
  tx: Reader,
  input: WorkbenchSourceUpdateReadInput,
  actor: string,
  batchCache?: SourceUpdateBatchReadCache,
): WorkbenchSourceUpdateView {
  const original = readNativeSourceUpdateInTx(tx, { operation: input.operation, actor });
  const { artifact, conversationId, packetHash, submission, entry } = original;
  const authority = tx.getSync<{ cancelled: number; actor: string; project_path: string }>(
    "SELECT cancelled,actor,project_path FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
    conversationId,
  );
  if (
    !authority ||
    authority.actor !== actor ||
    authority.project_path !== input.operation.projectPath
  )
    return fail('history-authority-unavailable');
  const document = readNativeChapterProjectDocumentWithSha(input.operation.projectPath).doc;
  const meta = isPlainObject(document.meta) ? document.meta : undefined;
  if (meta?.id !== artifact.packet.work.workId) return fail('history-work-mismatch');
  const history = readSourceUpdateActionHistoryInTx(tx, input.operation, actor);
  const result = history.terminal;
  const latestResume = history.resumes.at(-1);
  const lastResult = projectSourceUpdateLastResult(artifact.packet, history.lastResult);
  // The root write itself is not a model task. Child memberships are selected
  // through their frozen original parent-operation binding before facts page.
  const memberIds = new Set([conversationId]);
  const bindings =
    batchCache?.bindings ??
    queryChildBindingsByParentSessionInTx(tx, [input.operation.sessionId], {
      includeOriginMembers: true,
      limit: 32769,
    });
  if (bindings.length > 32768) return fail('history-membership-window-exhausted');
  for (const row of bindings) {
    const binding: unknown = JSON.parse(row.binding_json);
    const revisions =
      isPlainObject(binding) &&
      isPlainObject(binding.authority) &&
      isPlainObject(binding.authority.revisions)
        ? binding.authority.revisions
        : undefined;
    if (!revisions) continue;
    const snapshot: unknown =
      typeof revisions?.[OPERATION_REVISION] === 'string'
        ? JSON.parse(revisions[OPERATION_REVISION])
        : undefined;
    const origin: unknown =
      typeof revisions?.[OPERATION_ORIGIN_REVISION] === 'string'
        ? JSON.parse(revisions[OPERATION_ORIGIN_REVISION])
        : undefined;
    if (
      qualifySourceUpdateEnhancedMemberInTx({
        tx,
        operation: input.operation,
        actor,
        conversationId,
        original,
        row,
        binding,
        revisions,
        snapshot,
        origin,
      })
    ) {
      continue; // Qualified private member, deliberately outside public facts.
    }
    if (
      isPlainObject(snapshot) &&
      isPlainObject(snapshot.parentOperation) &&
      nativeSourceHash(snapshot.parentOperation.operation) === nativeSourceHash(input.operation)
    ) {
      const parentRole = snapshot.parentOperation.role;
      const step = artifact.packet.steps.find(
        (item) =>
          item.role === parentRole &&
          (item.invocationKey === snapshot.rootInvocationKey ||
            (typeof snapshot.rootInvocationKey === 'string' &&
              snapshot.rootInvocationKey ===
                `${item.invocationKey}:author-attempt:${snapshot.rootAttempt}`)),
      );
      if (step && snapshot.rootAttempt !== 1) {
        const retry: unknown =
          typeof revisions[MODEL_RETRY_REVISION] === 'string'
            ? JSON.parse(revisions[MODEL_RETRY_REVISION])
            : undefined;
        if (
          !isPlainObject(retry) ||
          retry.logicalInvocationKey !== step.invocationKey ||
          retry.baseAttempt !== snapshot.rootAttempt ||
          retry.relativeAttempt !== 1 ||
          !history.resumes.some((item) => item.data.resumeActionId === retry.actionId)
        )
          return fail('history-retry-mismatch');
      }
      if (
        !step ||
        !isPlainObject(binding) ||
        !isPlainObject(binding.authority) ||
        binding.authority.actor !== actor ||
        binding.authority.projectPath !== input.operation.projectPath
      )
        throw new Error('native-source-update-history-step-mismatch', {
          cause: {
            conversationId: row.conversation_id,
            requestId: row.request_id,
            invocationKey: snapshot.rootInvocationKey,
            parentRole,
          },
        });
      // Armed normal drafts are candidates too. Keep their original native
      // records for accounting/recovery without publishing them as history.
      if (!artifact.modelCapture?.enhancedGeneration) memberIds.add(row.conversation_id);
    }
  }
  const scope = [...memberIds];
  const placeholders = scope.map(() => '?').join(',');
  const all: Array<{ order: string; fact: WorkbenchSourceUpdateView['facts'][number] }> = [];
  const add = (
    kind: WorkbenchSourceUpdateView['facts'][number]['kind'],
    key: string,
    owner: string,
    raw: unknown,
  ) => {
    if (Buffer.byteLength(JSON.stringify(raw), 'utf8') > 16 * 1024 * 1024)
      return fail('history-fact-window-exhausted');
    all.push({
      order: `${kind}:${key.padStart(20, '0')}`,
      fact: { kind, key, conversationId: owner, raw: nativeSourceJson(raw) },
    });
  };
  for (const table of ['entries', 'submissions', 'tasks'] as const) {
    const rows = tx.allSync<{ id: number; conversation_id: number; record: string }>(
      `SELECT id,conversation_id,record FROM ${table} WHERE conversation_id IN (${placeholders}) ORDER BY id LIMIT 32769`,
      ...scope.map(Number),
    );
    if (rows.length > 32768) return fail('history-facts-window-exhausted');
    for (const row of rows)
      add(
        table === 'entries' ? 'entry' : table === 'submissions' ? 'submission' : 'task',
        String(row.id),
        String(row.conversation_id),
        JSON.parse(row.record),
      );
  }
  const attempts = tx.allSync<
    { attempt_id: string; conversation_id: string } & Record<string, unknown>
  >(
    `SELECT * FROM closure_pi_attempts WHERE conversation_id IN (${placeholders}) ORDER BY admitted_at_ms,attempt_id LIMIT 32769`,
    ...scope,
  );
  if (attempts.length > 32768) return fail('history-attempts-window-exhausted');
  for (const row of attempts) {
    const outcome: unknown =
      typeof row.outcome_json === 'string' ? JSON.parse(row.outcome_json) : undefined;
    if (isPlainObject(outcome) && Object.hasOwn(outcome, 'nativeDecision')) continue;
    add('attempt', row.attempt_id, row.conversation_id, row);
  }
  const effects =
    batchCache?.effects ??
    queryOccurrencesByProducerSessionInTx<
      { occurrence_key: string; authority_json: string } & Record<string, unknown>
    >(tx, [input.operation.sessionId], { limit: 32769 });
  if (effects.length > 32768 || all.length > 131072)
    return fail('history-effects-window-exhausted');
  for (const row of effects) {
    const authority = JSON.parse(row.authority_json);
    const producer =
      typeof authority?.revisions?.['closure.native-tool-producer'] === 'string'
        ? JSON.parse(authority.revisions['closure.native-tool-producer'])
        : undefined;
    if (
      isPlainObject(producer) &&
      nativeSourceHash(producer.operation) === nativeSourceHash(input.operation)
    )
      add('effect', row.occurrence_key, conversationId, row);
  }
  all.sort((left, right) => compareFactOrder(left.order, right.order));
  const filterHash = nativeSourceHash({ operation: input.operation, packetHash });
  let after = '';
  if (input.cursor) {
    const cursor: unknown = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
    if (
      !isPlainObject(cursor) ||
      cursor.filterHash !== filterHash ||
      typeof cursor.after !== 'string'
    )
      return fail('history-cursor-mismatch');
    after = cursor.after;
  }
  const remaining = all.filter((item) => compareFactOrder(item.order, after) > 0);
  const limit = input.limit ?? 100;
  const selected = remaining.slice(0, limit);
  let state: WorkbenchSourceUpdateView['state'] = authority.cancelled
    ? 'stopped'
    : history.initial
      ? 'recovery'
      : artifact.packet.unavailableStages.length && !artifact.packet.steps.length
        ? 'blocked'
        : 'prepared';
  if (
    !authority.cancelled &&
    isPlainObject(result) &&
    isPlainObject(result.data) &&
    ['completed', 'stopped', 'recovery', 'blocked'].includes(String(result.data.state))
  )
    state = result.data.state as typeof state;
  const view = workbenchSourceUpdateViewSchema.parse({
    operation: input.operation,
    conversationId,
    submissionId: String(submission.id),
    inputEntryId: String(entry.id),
    packetHash,
    packet: artifact.packet,
    state,
    facts: selected.map((item) => item.fact),
    ...(lastResult === undefined ? {} : { lastResult }),
    ...(latestResume
      ? {
          latestResume: {
            actionId: latestResume.data.resumeActionId,
            state:
              result && result.data.resumeActionId === latestResume.data.resumeActionId
                ? result.data.state
                : 'unfinished',
          },
        }
      : {}),
    ...(isPlainObject(result) &&
    isPlainObject(result.data) &&
    typeof result.data.reason === 'string'
      ? { reason: result.data.reason.slice(0, 4096) }
      : {}),
    ...(remaining.length > limit
      ? {
          nextCursor: Buffer.from(
            JSON.stringify({ filterHash, after: selected[selected.length - 1].order }),
          ).toString('base64url'),
        }
      : {}),
  });
  if (Buffer.byteLength(JSON.stringify(view), 'utf8') > 4 * 1024 * 1024)
    return fail('history-page-byte-limit');
  return view;
}

/** Cold readonly storage only: no ensureHost, recovery/claim, authority or replay. */
export function readNativeSourceUpdateDetached(
  input: WorkbenchSourceUpdateReadInput,
  actor: string,
): WorkbenchSourceUpdateView {
  workbenchSourceUpdateReadInputSchema.parse(input);
  const opened = openRead(input.operation.projectPath);
  try {
    opened.db.exec('BEGIN');
    const result = projectNativeSourceUpdateInTx(opened.tx, input, actor);
    opened.assertCurrent();
    opened.db.exec('COMMIT');
    opened.assertCurrent();
    return result;
  } finally {
    opened.close();
  }
}

export function findNativeSourceUpdatesDetached(
  input: WorkbenchSourceUpdateFindInput,
  actor: string,
): WorkbenchSourceUpdateFindResult {
  workbenchSourceUpdateFindInputSchema.parse(input);
  const opened = openRead(input.projectPath);
  try {
    opened.db.exec('BEGIN');
    const filterHash = nativeSourceHash({
      projectKey: normalizeProjectKey(opened.physical),
      actionId: input.actionId ?? null,
      chapterIds: input.chapterIds ?? null,
    });
    let before = Number.MAX_SAFE_INTEGER;
    if (input.cursor) {
      const cursor: unknown = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8'));
      if (
        !isPlainObject(cursor) ||
        cursor.filterHash !== filterHash ||
        !Number.isSafeInteger(cursor.before) ||
        Number(cursor.before) < 1
      )
        return fail('find-cursor-mismatch');
      before = Number(cursor.before);
    }
    const clauses = [
      `json_extract(e.record,'$.kind')='${SOURCE_UPDATE_ACTION_KIND}'`,
      'e.id<?',
      'm.project_path=?',
      "m.map_kind='oneshot'",
    ];
    const params: Array<string | number> = [before, input.projectPath];
    if (input.actionId) {
      clauses.push("json_extract(e.record,'$.data.packet.actionId')=?");
      params.push(input.actionId);
    }
    if (input.chapterIds) {
      clauses.push(
        `EXISTS(SELECT 1 FROM json_each(e.record,'$.data.packet.selections') s WHERE json_extract(s.value,'$.chapterId') IN (${input.chapterIds.map(() => '?').join(',')}))`,
      );
      params.push(...input.chapterIds);
    }
    const limit = input.limit ?? 20;
    const rows = opened.tx.allSync<{ id: number; business_id: string; request_id: string }>(
      `SELECT e.id,m.business_id,s.request_id FROM entries e CROSS JOIN closure_pi_session_map m ON m.conversation_id=CAST(e.conversation_id AS TEXT) CROSS JOIN submissions s ON json_extract(s.record,'$.entry')=+e.id WHERE ${clauses.join(' AND ')} ORDER BY e.id DESC LIMIT ?`,
      ...params,
      limit + 1,
    );
    const pageRows = rows.slice(0, limit);
    const pageSessionIds = [...new Set(pageRows.map((row) => row.business_id))];
    const sharedBindings = queryChildBindingsByParentSessionInTx(opened.tx, pageSessionIds, {
      includeOriginMembers: true,
      limit: 32769,
    });
    const sharedEffects = queryOccurrencesByProducerSessionInTx<
      { occurrence_key: string; authority_json: string } & Record<string, unknown>
    >(opened.tx, pageSessionIds, { limit: 32769 });
    const batchCache: SourceUpdateBatchReadCache | undefined =
      sharedBindings.length <= 32768 && sharedEffects.length <= 32768
        ? { bindings: sharedBindings, effects: sharedEffects }
        : undefined;
    const items = pageRows.map((row) => {
      const requestId: unknown = row.request_id;
      if (typeof requestId !== 'string') return fail('find-original-corrupt');
      const {
        facts: _facts,
        nextCursor: _next,
        ...view
      } = projectNativeSourceUpdateInTx(
        opened.tx,
        {
          operation: {
            projectPath: input.projectPath,
            sessionId: row.business_id,
            originalRequestId: requestId,
          },
          limit: 1,
        },
        actor,
        batchCache,
      );
      return view;
    });
    opened.assertCurrent();
    opened.db.exec('COMMIT');
    opened.assertCurrent();
    const page = workbenchSourceUpdateFindResultSchema.parse({
      items,
      ...(rows.length > limit
        ? {
            nextCursor: Buffer.from(
              JSON.stringify({ filterHash, before: rows[limit - 1].id }),
            ).toString('base64url'),
          }
        : {}),
    });
    if (Buffer.byteLength(JSON.stringify(page), 'utf8') > 4 * 1024 * 1024)
      return fail('find-page-byte-limit');
    return page;
  } finally {
    opened.close();
  }
}

/** Idempotent author resend checks native originals before capture/host opening.
 * A known original is historical truth even when its acknowledgement was lost;
 * it does not recapture models, permissions or a different post-state. */
export function readPreparedNativeSourceUpdateDetached(
  input: WorkbenchSourceUpdatePrepareInput,
  actor: string,
): WorkbenchSourceUpdateView | undefined {
  workbenchSourceUpdatePrepareInputSchema.parse(input);
  assertSafePath(input.projectPath);
  const physical = realpathSync.native(path.resolve(input.projectPath));
  if (!existsSync(path.join(physical, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite')))
    return undefined;
  const found = findNativeSourceUpdatesDetached(
    { projectPath: input.projectPath, actionId: input.actionId, limit: 2 },
    actor,
  );
  if (!found.items.length) return undefined;
  if (found.items.length !== 1) return fail('prepare-original-ambiguous');
  const prior = found.items[0];
  if (
    nativeSourceHash(prior.packet.selections.map((item) => item.chapterId)) !==
      nativeSourceHash(input.chapterIds) ||
    nativeSourceHash(prior.packet.stages) !== nativeSourceHash(input.stages)
  )
    return fail('action-conflict');
  return readNativeSourceUpdateDetached({ operation: prior.operation, limit: 1 }, actor);
}

export function findSourceUpdateResumeDetached(
  operation: WorkbenchSourceUpdateReadInput['operation'],
  resumeActionId: string | undefined,
  actor: string,
): boolean {
  const opened = openRead(operation.projectPath);
  try {
    opened.db.exec('BEGIN');
    const history = readSourceUpdateActionHistoryInTx(opened.tx, operation, actor);
    const known =
      resumeActionId === undefined
        ? history.initial !== undefined
        : history.resumes.some((item) => item.data.resumeActionId === resumeActionId);
    if (resumeActionId !== undefined && !known && (!history.initial || !history.terminal))
      return fail('resume-unclosed-original');
    opened.assertCurrent();
    opened.db.exec('COMMIT');
    opened.assertCurrent();
    return known;
  } finally {
    opened.close();
  }
}
