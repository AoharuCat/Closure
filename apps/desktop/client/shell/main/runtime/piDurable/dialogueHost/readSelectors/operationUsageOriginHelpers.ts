import type { PiNativeOperationRef, PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import {
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import type { NativeOperationAttemptRow } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperationUsage';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { resolveGenericWorkbenchTaskRequestId } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterPreparedOrigin';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { WORKBENCH_CHILD_ROUND_BUDGET_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/workbenchChildRounds';
import { readWorkbenchInputOrigin } from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputOrigin';
import {
  type ConfiguredOrigin,
  type NativeOwnerReadContext,
  permitsNativeMode,
  sessionRefusal,
} from '../types/ownerGuards';
import {
  cachedBindingCanonicalSha256,
  cachedBindingRunBudget,
  readCachedBindingJson,
} from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/readSelectors/bindingJsonCache';
import type { ExactOperationBinding } from './operationBindingSelectors';

export interface UsageRootEntry extends ExactOperationBinding {
  operation: PiNativeOperationRef;
}

export function createOperationUsageOriginHelpers(deps: {
  projectPath: string;
  actor: string;
  host: NativeOwnerReadContext;
  tx: BetterSqliteTransactionContext;
  roots: readonly UsageRootEntry[];
  exactOperationBindingInTx: (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeOperationRef,
    forCancellation?: boolean | 'history',
  ) => ExactOperationBinding;
}) {
  const { projectPath, actor, host, tx, roots, exactOperationBindingInTx } = deps;

  const inputBinding = (conversationId: string, requestId: string) => {
    const row = tx.getSync<{ binding_json: string; payload_hash: string }>(
      'SELECT binding_json, payload_hash FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      requestId,
    );
    const binding =
      typeof row?.binding_json === 'string'
        ? readCachedBindingJson(row.binding_json, row.payload_hash).parsed
        : JSON.parse('');
    const budget =
      typeof row?.binding_json === 'string'
        ? cachedBindingRunBudget(row.binding_json, row.payload_hash)
        : readRunBudgetFromBindingJson(row?.binding_json);
    if (
      !isPlainObject(binding) ||
      String(binding.conversationId) !== conversationId ||
      binding.requestId !== requestId ||
      !isPlainObject(binding.authority) ||
      binding.authority.actor !== actor ||
      binding.authority.projectPath !== projectPath ||
      !isPlainObject(binding.authority.revisions) ||
      budget.kind !== 'block'
    )
      return sessionRefusal('native-operation-usage-original-binding-unavailable');
    const current = tx.getSync<{ actor: string; project_path: string; permissions_json: string }>(
      "SELECT actor,project_path,permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
      conversationId,
    );
    if (current?.actor !== actor || current.project_path !== projectPath)
      return sessionRefusal('native-operation-usage-read-authority-unavailable');
    const permissions = JSON.parse(current.permissions_json) as unknown;
    if (
      !Array.isArray(permissions) ||
      !permissions.every((permission) => typeof permission === 'string') ||
      !permitsNativeMode(permissions, 'readonly')
    )
      return sessionRefusal('native-operation-usage-read-denied');
    const rawBindingJson = row!.binding_json;
    const rawPayloadHash = row!.payload_hash;
    return {
      binding,
      bindingCanonicalSha256: () => cachedBindingCanonicalSha256(rawBindingJson, rawPayloadHash),
      authority: binding.authority,
      revisions: binding.authority.revisions as Record<string, string>,
      block: budget.block,
    };
  };

  const taskOrigin = (conversationId: string, taskId: string) => {
    let currentTaskId = taskId;
    const visited = new Set<string>();
    for (let depth = 0; depth < 128; depth++) {
      if (!/^[1-9][0-9]*$/.test(currentTaskId) || visited.has(currentTaskId))
        return sessionRefusal('native-operation-usage-task-origin-unsupported');
      visited.add(currentTaskId);
      const task = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(currentTaskId))
          ?.record ?? '',
      ) as unknown;
      if (
        !isPlainObject(task) ||
        String(task.id) !== currentTaskId ||
        String(task.conversationId) !== conversationId
      )
        return sessionRefusal('native-operation-usage-task-unavailable');
      const memo = isPlainObject(task.memos) ? task.memos[PREPARATION_ORIGIN_MEMO] : undefined;
      if (memo !== undefined) {
        if (isPlainObject(memo) && memo.kind === 'generic') {
          const reqId = resolveGenericWorkbenchTaskRequestId(tx, {
            conversationId,
            taskId: currentTaskId,
            memo,
            projectPath,
          });
          if (!reqId) return sessionRefusal('native-operation-usage-memo-corrupt');
          return { requestId: reqId, ...inputBinding(conversationId, reqId) };
        }
        if (
          !isPlainObject(memo) ||
          memo.version !== 1 ||
          String(memo.conversationId) !== conversationId ||
          String(memo.taskId) !== currentTaskId ||
          typeof memo.requestId !== 'string' ||
          typeof memo.submissionId !== 'number' ||
          typeof memo.inputEntryId !== 'number'
        )
          return sessionRefusal('native-operation-usage-memo-corrupt');
        const submission = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE id=?',
            memo.submissionId,
          )?.record ?? '',
        ) as unknown;
        const entry = JSON.parse(
          tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', memo.inputEntryId)
            ?.record ?? '',
        ) as unknown;
        if (
          !isPlainObject(submission) ||
          submission.type !== 'input' ||
          String(submission.conversationId) !== conversationId ||
          submission.requestId !== memo.requestId ||
          submission.entry !== memo.inputEntryId ||
          !isPlainObject(entry) ||
          entry.kind !== 'pi.user' ||
          String(entry.conversationId) !== conversationId
        )
          return sessionRefusal('native-operation-usage-input-unavailable');
        return { requestId: memo.requestId, ...inputBinding(conversationId, memo.requestId) };
      }
      if (
        isPlainObject(task.state) &&
        task.state.status === 'terminal' &&
        isPlainObject(task.state.outcome) &&
        task.state.outcome.status === 'completed' &&
        isPlainObject(task.state.outcome.result) &&
        typeof task.state.outcome.result.entryId === 'number' &&
        Number.isSafeInteger(task.state.outcome.result.entryId)
      ) {
        const resultEntry = task.state.outcome.result.entryId;
        const matches: Record<string, unknown>[] = [];
        let cursor = Number.MAX_SAFE_INTEGER,
          complete = false;
        for (let page = 0; page < 64; page++) {
          const rows = tx.allSync<{ id: number; record: string }>(
            "SELECT id,record FROM submissions WHERE conversation_id=? AND status='done' AND id<? ORDER BY id DESC LIMIT 512",
            Number(conversationId),
            cursor,
          );
          for (const row of rows) {
            const submission = JSON.parse(row.record) as unknown;
            if (!isPlainObject(submission) || String(submission.conversationId) !== conversationId)
              return sessionRefusal('native-operation-usage-terminal-submission-corrupt');
            if (submission.type === 'input' && submission.answer === resultEntry)
              matches.push(submission);
          }
          if (rows.length < 512) {
            complete = true;
            break;
          }
          cursor = rows[rows.length - 1].id;
        }
        if (!complete) return sessionRefusal('native-operation-usage-terminal-origin-exhausted');
        if (
          matches.length === 1 &&
          typeof matches[0].requestId === 'string' &&
          typeof matches[0].entry === 'number'
        ) {
          const entry = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM entries WHERE id=?',
              matches[0].entry,
            )?.record ?? '',
          ) as unknown;
          if (
            !isPlainObject(entry) ||
            entry.kind !== 'pi.user' ||
            String(entry.conversationId) !== conversationId
          )
            return sessionRefusal('native-operation-usage-terminal-input-unavailable');
          return {
            requestId: matches[0].requestId,
            ...inputBinding(conversationId, matches[0].requestId),
          };
        }
      }
      if (typeof task.owner !== 'number' || !Number.isSafeInteger(task.owner) || task.owner < 1)
        return sessionRefusal('native-operation-usage-original-task-unmappable');
      currentTaskId = String(task.owner);
    }
    return sessionRefusal('native-operation-usage-owner-scan-exhausted');
  };

  const attemptOrigin = (row: NativeOperationAttemptRow) => {
    const outcome: unknown = JSON.parse(row.outcome_json ?? 'null');
    if (isPlainObject(outcome) && outcome.workbenchInputOrigin !== undefined) {
      const invocation = outcome.cliInvocation;
      const requestId = isPlainObject(invocation)
        ? invocation.originalRequestId
        : isPlainObject(outcome.workbenchInputOrigin)
          ? outcome.workbenchInputOrigin.originalRequestId
          : undefined;
      const origin =
        typeof requestId === 'string'
          ? readWorkbenchInputOrigin(tx, {
              conversationId: row.conversation_id,
              taskId: row.task_id!,
              originalRequestId: requestId,
              candidate: outcome.workbenchInputOrigin,
              projectPath,
            })
          : undefined;
      if (!origin || row.phase !== 'generation' || row.actor !== actor)
        return sessionRefusal('native-operation-usage-workbench-origin-mismatch');
      const own = inputBinding(row.conversation_id, origin.originalRequestId);
      if (
        !isPlainObject(own.authority.model) ||
        own.authority.model.provider !== row.model_provider ||
        own.authority.model.modelId !== row.model_id
      )
        return sessionRefusal('native-operation-usage-workbench-model-mismatch');
      return { requestId: origin.originalRequestId, ...own };
    }
    if (isPlainObject(outcome) && outcome.nativeInputOrigin !== undefined) {
      const origin = outcome.nativeInputOrigin;
      const positive = (value: unknown): value is number =>
        typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
      if (
        !isPlainObject(origin) ||
        origin.version !== 1 ||
        origin.conversationId !== row.conversation_id ||
        origin.taskId !== row.task_id ||
        row.phase !== 'generation' ||
        !positive(row.carrier_attempt) ||
        row.actor !== actor ||
        typeof origin.requestId !== 'string' ||
        !origin.requestId ||
        !positive(origin.submissionId) ||
        !positive(origin.inputEntryId) ||
        typeof origin.bindingHash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(origin.bindingHash) ||
        typeof origin.inputEntryHash !== 'string' ||
        !/^[0-9a-f]{64}$/.test(origin.inputEntryHash)
      )
        return sessionRefusal('native-operation-usage-physical-origin-corrupt');
      const task = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(row.task_id))
          ?.record ?? 'null',
      );
      const submission = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE id=?',
          origin.submissionId,
        )?.record ?? 'null',
      );
      const entry = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', origin.inputEntryId)
          ?.record ?? 'null',
      );
      const own = inputBinding(row.conversation_id, origin.requestId);
      if (
        !isPlainObject(task) ||
        task.id !== Number(row.task_id) ||
        String(task.conversationId) !== row.conversation_id ||
        task.kind !== 'pi.generation' ||
        !isPlainObject(submission) ||
        submission.id !== origin.submissionId ||
        submission.type !== 'input' ||
        String(submission.conversationId) !== row.conversation_id ||
        submission.requestId !== origin.requestId ||
        submission.entry !== origin.inputEntryId ||
        !isPlainObject(entry) ||
        entry.id !== origin.inputEntryId ||
        entry.kind !== 'pi.user' ||
        String(entry.conversationId) !== row.conversation_id ||
        nativeSourceHash(entry) !== origin.inputEntryHash ||
        own.bindingCanonicalSha256() !== origin.bindingHash ||
        !isPlainObject(own.authority.model) ||
        own.authority.model.provider !== row.model_provider ||
        own.authority.model.modelId !== row.model_id
      )
        return sessionRefusal('native-operation-usage-physical-origin-mismatch');
      return { requestId: origin.requestId, ...own };
    }
    if (isPlainObject(outcome) && outcome.cliInvocation !== undefined) {
      const invocation = outcome.cliInvocation;
      if (
        !isPlainObject(invocation) ||
        invocation.version !== 1 ||
        invocation.taskId !== row.task_id ||
        typeof invocation.originalRequestId !== 'string'
      )
        return sessionRefusal('native-operation-usage-invocation-corrupt');
      const task: unknown = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', Number(row.task_id))
          ?.record ?? 'null',
      );
      const submission: unknown = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(row.conversation_id),
          invocation.originalRequestId,
        )?.record ?? 'null',
      );
      if (
        !isPlainObject(task) ||
        String(task.id) !== row.task_id ||
        String(task.conversationId) !== row.conversation_id ||
        !['pi.generation', 'pi.compaction'].includes(String(task.kind)) ||
        !isPlainObject(submission) ||
        submission.type !== 'input' ||
        String(submission.conversationId) !== row.conversation_id ||
        submission.requestId !== invocation.originalRequestId ||
        typeof submission.entry !== 'number' ||
        !Number.isSafeInteger(submission.entry)
      )
        return sessionRefusal('native-operation-usage-invocation-input-unavailable');
      const entry: unknown = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', submission.entry)
          ?.record ?? 'null',
      );
      if (
        !isPlainObject(entry) ||
        entry.id !== submission.entry ||
        entry.kind !== 'pi.user' ||
        String(entry.conversationId) !== row.conversation_id
      )
        return sessionRefusal('native-operation-usage-invocation-input-unavailable');
      return {
        requestId: invocation.originalRequestId,
        ...inputBinding(row.conversation_id, invocation.originalRequestId),
      };
    }
    return taskOrigin(row.conversation_id, row.task_id!);
  };

  const belongs = (
    own: ReturnType<typeof inputBinding>,
    block: PiRunBudgetBindingBlock,
    visited = new Set<string>(),
  ): boolean => {
    if (!sameRunBudgetBindingBlock(own.block, block)) return false;
    const key = String(own.binding.conversationId) + '\0' + String(own.binding.requestId);
    if (visited.has(key) || visited.size >= 128)
      return sessionRefusal('native-operation-usage-origin-scan-unsupported');
    visited.add(key);
    const same = (ref: PiNativeOperationRef) =>
      roots.some(
        (root) =>
          root.block.budgetRef === block.budgetRef &&
          ref.projectPath === root.operation.projectPath &&
          ref.sessionId === root.operation.sessionId &&
          ref.originalRequestId === root.operation.originalRequestId,
      );
    if (own.revisions[WORKBENCH_CHILD_ROUND_BUDGET_REVISION] !== undefined) {
      const ref = JSON.parse(
        own.revisions[WORKBENCH_CHILD_ROUND_BUDGET_REVISION],
      ) as PiNativeOperationRef;
      const prior = exactOperationBindingInTx(host, tx, ref, 'history');
      if (!sameRunBudgetBindingBlock(prior.block, own.block))
        return sessionRefusal('workbench-child-round-accounting-domain-mismatch');
      if (same(ref)) return true;
      const maps = tx.allSync<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
        projectPath,
        ref.sessionId,
      );
      if (maps.length !== 1)
        return sessionRefusal('workbench-child-round-accounting-root-unavailable');
      return belongs(inputBinding(maps[0].conversation_id, ref.originalRequestId), block, visited);
    }
    if (own.revisions[OPERATION_REVISION] !== undefined) {
      const snapshot = parseNativeOperationSnapshot(own.revisions[OPERATION_REVISION]);
      if (snapshot.parentOperation === undefined)
        return same({
          projectPath: snapshot.projectPath,
          sessionId: snapshot.sessionId,
          originalRequestId: snapshot.originalRequestId,
        });
      const ref = snapshot.parentOperation.operation;
      const maps = tx.allSync<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
        projectPath,
        ref.sessionId,
      );
      if (maps.length !== 1)
        return sessionRefusal('native-operation-usage-member-parent-unavailable');
      return belongs(inputBinding(maps[0].conversation_id, ref.originalRequestId), block, visited);
    }
    const origin = JSON.parse(
      own.revisions[OPERATION_ORIGIN_REVISION] ?? 'null',
    ) as ConfiguredOrigin | null;
    if (origin?.kind === 'operation' || origin?.kind === 'discussion') {
      let accounting = origin.operation;
      if (origin.kind === 'discussion') {
        const history = host.discussionHistory(tx, origin);
        if (origin.childRequestId !== own.binding.requestId)
          return sessionRefusal('workbench-discussion-usage-claim-mismatch');
        if (history.executionBudget) {
          if (!sameRunBudgetBindingBlock(history.executionBudget.block, own.block))
            return sessionRefusal('workbench-discussion-accounting-domain-mismatch');
          accounting = history.executionBudget.operation;
        }
      }
      if (same(accounting)) return true;
      const maps = tx.allSync<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
        projectPath,
        accounting.sessionId,
      );
      if (maps.length !== 1)
        return sessionRefusal('native-operation-usage-role-parent-unavailable');
      return belongs(
        inputBinding(maps[0].conversation_id, accounting.originalRequestId),
        block,
        visited,
      );
    }
    if (origin?.kind === 'preparation') {
      const witness = origin.witness;
      const original = tx.getSync<{
        conversation_id: string;
        task_id: string;
        phase: string;
        carrier_attempt: number;
      }>(
        'SELECT conversation_id,task_id,phase,carrier_attempt FROM closure_pi_attempts WHERE attempt_id=?',
        witness.attemptId,
      );
      if (
        original?.conversation_id !== witness.conversationId ||
        original.task_id !== witness.taskId ||
        original.phase !== witness.phase ||
        original.carrier_attempt !== witness.ordinal
      )
        return sessionRefusal('native-operation-usage-preparation-original-unavailable');
      return belongs(taskOrigin(witness.conversationId, witness.taskId), block, visited);
    }
    if (origin?.kind === 'vision') {
      const mappings = tx.allSync<{ conversation_id: string }>(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot')",
        projectPath,
        origin.sessionId,
      );
      if (mappings.length !== 1)
        return sessionRefusal('native-operation-usage-vision-original-unavailable');
      return belongs(
        inputBinding(mappings[0].conversation_id, origin.originalRequestId),
        block,
        visited,
      );
    }
    return sessionRefusal('native-operation-usage-original-unmappable');
  };

  return { inputBinding, taskOrigin, attemptOrigin, belongs };
}
