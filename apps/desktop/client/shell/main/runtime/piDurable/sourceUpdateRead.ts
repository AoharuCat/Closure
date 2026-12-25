import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { readSourceUpdateActionHistoryInTx } from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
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
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  OPERATION_REVISION,
  OPERATION_ORIGIN_REVISION,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { readTurnControls } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import { nativeEnhancedRole, type NativeEnhancedAttemptBinding } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAttempts';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { readNativeSourceUpdateInTx, SOURCE_UPDATE_ACTION_KIND } from './sourceUpdateActions';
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

/** Exact original and factual native members only. Callers own the read snapshot. */
export function projectNativeSourceUpdateInTx(
  tx: Reader,
  input: WorkbenchSourceUpdateReadInput,
  actor: string,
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
  const bindings = tx.allSync<{
    conversation_id: string;
    request_id: string;
    binding_json: string;
  }>('SELECT conversation_id,request_id,binding_json FROM closure_pi_bindings LIMIT 32769');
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
      isPlainObject(origin) &&
      origin.kind === 'operation' &&
      origin.enhanced !== undefined &&
      nativeSourceHash(origin.operation) === nativeSourceHash(input.operation)
    ) {
      // Admission already issued this private selection under the original
      // operation. A history read proves its persisted goal, map, assignment and
      // account; it neither reissues authority nor makes its records public.
      const reject = (): never => {
        throw new Error('native-source-update-history-enhanced-member-mismatch', {
          cause: {
            conversationId: row.conversation_id,
            requestId: row.request_id,
            invocationKey: isPlainObject(snapshot) ? snapshot.rootInvocationKey : undefined,
          },
        });
      };
      const capture = artifact.modelCapture?.enhancedGeneration;
      const enhancement = origin.enhanced;
      if (!capture || !isPlainObject(enhancement) || !isPlainObject(enhancement.ref))
        return reject();
      const ref = enhancement.ref;
      if (
        nativeSourceHash(ref.operation) !== nativeSourceHash(input.operation) ||
        !artifact.packet.selections.some((item) => ref.goalKey === `world:${item.chapterId}`) ||
        origin.role !== 'source-update-world' ||
        enhancement.role !== origin.role ||
        origin.toolOccurrence !== undefined ||
        !isPlainObject(binding) ||
        binding.conversationId !== row.conversation_id ||
        binding.requestId !== row.request_id ||
        !isPlainObject(binding.authority) ||
        binding.authority.actor !== actor ||
        binding.authority.projectPath !== input.operation.projectPath
      )
        return reject();
      const attempt = enhancement as unknown as NativeEnhancedAttemptBinding;
      const goal = readNativeEnhancedGoalState(tx, attempt.ref)?.state;
      const block = readRunBudgetFromBindingJson(row.binding_json);
      const rootBlock = readRunBudgetFromBindingJson(JSON.stringify(original.binding));
      if (
        !goal ||
        goal.family !== 'world-extraction' ||
        goal.input?.role !== origin.role ||
        block.kind !== 'block' ||
        rootBlock.kind !== 'block' ||
        !sameRunBudgetBindingBlock(block.block, rootBlock.block) ||
        !revisions ||
        revisions['origin-parent-conversation'] !== conversationId
      )
        return reject();
      const selected = nativeEnhancedRole(
        artifact.modelCapture!.roles['source-update-world'],
        capture,
        attempt,
      );
      const expected =
        attempt.phase === 'tvd'
          ? {
              ...selected,
              toolCandidates: [...(selected.toolCandidates ?? []), ...(goal.solverTools ?? [])],
            }
          : selected;
      const controls: unknown =
        typeof revisions['closure.turn-controls'] === 'string'
          ? readTurnControls(revisions['closure.turn-controls'], {
              projectPath: input.operation.projectPath,
            })
          : undefined;
      if (
        !isPlainObject(controls) ||
        nativeSourceHash(controls.modelRef ?? null) !== nativeSourceHash(selected.modelRef) ||
        nativeSourceHash(controls.generation ?? null) !== nativeSourceHash(selected.generation) ||
        nativeSourceHash(controls.fallbacks ?? null) !== nativeSourceHash(selected.fallbacks) ||
        controls.thinkingLevel !== selected.thinkingLevel ||
        controls.permissionMode !== selected.permissionMode ||
        (attempt.phase === 'tvd' && !goal.solverTools) ||
        !Array.isArray(controls.toolManifest) ||
        controls.toolManifest.some(
          (tool) =>
            !expected.toolCandidates?.some(
              (candidate) => nativeSourceHash(candidate) === nativeSourceHash(tool),
            ),
        )
      )
        return reject();
      const mapping = tx.allSync<{
        business_id: string;
        parent_business_id: string | null;
        map_kind: string;
      }>(
        "SELECT business_id,parent_business_id,map_kind FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('oneshot','child')",
        input.operation.projectPath,
        row.conversation_id,
      );
      if (mapping.length !== 1) return reject();
      if (snapshot !== undefined) {
        const member = parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
        if (
          member.sessionId !== mapping[0].business_id ||
          member.originalRequestId !== row.request_id ||
          member.rootRole !== origin.role ||
          nativeSourceHash(member.parentOperation ?? null) !==
            nativeSourceHash({ operation: input.operation, role: origin.role }) ||
          nativeSourceHash(member.enhancedGeneration ?? null) !== nativeSourceHash(capture) ||
          nativeSourceHash(member.roles[origin.role] ?? null) !== nativeSourceHash(expected)
        )
          return reject();
      } else if (
        attempt.phase !== 'tvd' ||
        mapping[0].map_kind !== 'child' ||
        mapping[0].parent_business_id !== input.operation.sessionId
      )
        return reject();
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
  const effects = tx.allSync<
    { occurrence_key: string; authority_json: string } & Record<string, unknown>
  >('SELECT * FROM closure_pi_occurrences LIMIT 32769');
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
      "json_extract(e.record,'$.kind')=?",
      'e.id<?',
      'm.project_path=?',
      "m.map_kind='oneshot'",
    ];
    const params: Array<string | number> = [SOURCE_UPDATE_ACTION_KIND, before, input.projectPath];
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
    // Selection happens in SQLite before paging, including chapters past the
    // first twenty. This is the existing entries/map store, not another index.
    const rows = opened.tx.allSync<{ id: number; business_id: string; request_id: string }>(
      `SELECT e.id,m.business_id,s.request_id FROM entries e JOIN closure_pi_session_map m ON m.conversation_id=CAST(e.conversation_id AS TEXT) JOIN submissions s ON json_extract(s.record,'$.entry')=e.id WHERE ${clauses.join(' AND ')} ORDER BY e.id DESC LIMIT ?`,
      ...params,
      limit + 1,
    );
    const items = rows.slice(0, limit).map((row) => {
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
