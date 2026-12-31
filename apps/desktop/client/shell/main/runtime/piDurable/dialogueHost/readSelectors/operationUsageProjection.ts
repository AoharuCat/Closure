import type {
  PiNativeOperationRef,
  PiNativeOperationUsageAttempt,
} from '@closure/shared-contracts';
import { externalTargetMatchesSelection } from '@closure/pi-runtime-host/runtime/piDurable/externalInvocationFacts';
import { realKeyIdOf } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { nativeDecisionIdentity } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionIdentity';
import { OPERATION_CALL_KEY_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import {
  type NativeOperationAttemptRow,
  readNativeOperationUsageInTx,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperationUsage';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { resolveGenericWorkbenchTaskRequestId } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterPreparedOrigin';
import {
  isPlainObject,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { type NativeTurnControls, TURN_CONTROLS_REVISION } from '../types/internalHostState';
import { type NativeOwnerReadContext, sessionRefusal } from '../types/ownerGuards';
import type { ExactOperationBinding } from './operationBindingSelectors';
import { createOperationUsageOriginHelpers } from './operationUsageOriginHelpers';

export function createOperationUsageProjection(deps: {
  projectPath: string;
  actor: string;
  exactOperationBindingInTx: (
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    ref: PiNativeOperationRef,
    forCancellation?: boolean | 'history',
  ) => ExactOperationBinding;
}) {
  const { projectPath, actor, exactOperationBindingInTx } = deps;

  return function projectOperationUsageInTx(
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    operations: readonly PiNativeOperationRef[],
    familyPrefix?: string,
  ) {
    const roots = operations.map((operation) => ({
      operation,
      ...exactOperationBindingInTx(host, tx, operation, 'history'),
    }));
    const domains = new Map(roots.map((root) => [root.block.budgetRef, root.block]));
    const { inputBinding, attemptOrigin, belongs } = createOperationUsageOriginHelpers({
      projectPath,
      actor,
      host,
      tx,
      roots,
      exactOperationBindingInTx,
    });

    return readNativeOperationUsageInTx(tx, {
      operations: roots.map((root) => root.operation),
      domains,
      ...(familyPrefix === undefined
        ? {}
        : {
            isFamilyBudgetRef: (ref: string) => ref.includes(`oneshot:decon:${familyPrefix}`),
            isFamilyAttempt: (row: NativeOperationAttemptRow) => {
              if (row.task_id === null)
                return sessionRefusal('native-operation-family-attempt-identity-unprovable');
              const task = JSON.parse(
                tx.getSync<{ record: string }>(
                  'SELECT record FROM tasks WHERE id=?',
                  Number(row.task_id),
                )?.record ?? '',
              ) as unknown;
              if (
                !isPlainObject(task) ||
                String(task.id) !== row.task_id ||
                String(task.conversationId) !== row.conversation_id
              )
                return sessionRefusal('native-operation-family-attempt-identity-unprovable');
              const memo = isPlainObject(task.memos)
                ? (task.memos[PREPARATION_ORIGIN_MEMO] ?? task.memos['closure.tool-error-origin'])
                : undefined;
              let requestId: string;
              if (
                isPlainObject(memo) &&
                typeof memo.requestId === 'string' &&
                String(memo.conversationId) === row.conversation_id &&
                String(memo.taskId) === row.task_id
              )
                requestId = memo.requestId;
              else if (isPlainObject(memo) && memo.kind === 'generic') {
                const resolved = resolveGenericWorkbenchTaskRequestId(tx, {
                  conversationId: row.conversation_id,
                  taskId: row.task_id,
                  memo,
                  projectPath,
                });
                if (!resolved)
                  return sessionRefusal('native-operation-family-attempt-identity-unprovable');
                requestId = resolved;
              } else {
                if (
                  !isPlainObject(task.state) ||
                  task.state.status !== 'terminal' ||
                  !isPlainObject(task.state.outcome)
                )
                  return sessionRefusal('native-operation-family-attempt-identity-unprovable');
                if (task.state.outcome.status !== 'completed') {
                  const inputs = tx.allSync<{ id: number; record: string }>(
                    "SELECT id,record FROM submissions WHERE conversation_id=? AND json_extract(record,'$.type')='input' LIMIT 129",
                    Number(row.conversation_id),
                  );
                  const originals = tx.allSync<{ request_id: string; binding_json: string }>(
                    'SELECT request_id,binding_json FROM closure_pi_bindings WHERE conversation_id=? LIMIT 129',
                    row.conversation_id,
                  );
                  if (inputs.length === 0 || inputs.length > 128 || originals.length > 128)
                    return sessionRefusal('native-operation-family-attempt-origin-exhausted');
                  const requests = new Set<string>();
                  for (const input of inputs) {
                    const submission = JSON.parse(input.record) as unknown;
                    if (
                      !isPlainObject(submission) ||
                      submission.id !== input.id ||
                      submission.type !== 'input' ||
                      String(submission.conversationId) !== row.conversation_id ||
                      typeof submission.requestId !== 'string' ||
                      typeof submission.entry !== 'number' ||
                      !Number.isSafeInteger(submission.entry)
                    )
                      return sessionRefusal('native-operation-family-attempt-input-unavailable');
                    const entry = JSON.parse(
                      tx.getSync<{ record: string }>(
                        'SELECT record FROM entries WHERE id=?',
                        submission.entry,
                      )?.record ?? 'null',
                    ) as unknown;
                    if (
                      !isPlainObject(entry) ||
                      entry.id !== submission.entry ||
                      entry.kind !== 'pi.user' ||
                      String(entry.conversationId) !== row.conversation_id
                    )
                      return sessionRefusal('native-operation-family-attempt-input-unavailable');
                    if (submission.requestId.startsWith(`oneshot:decon:${familyPrefix}`))
                      return true;
                    requests.add(submission.requestId);
                  }
                  if (originals.length !== requests.size)
                    return sessionRefusal('native-operation-family-attempt-original-unavailable');
                  for (const original of originals) {
                    const binding = JSON.parse(original.binding_json) as unknown;
                    const budget = readRunBudgetFromBindingJson(original.binding_json);
                    if (
                      !requests.has(original.request_id) ||
                      !isPlainObject(binding) ||
                      binding.requestId !== original.request_id ||
                      String(binding.conversationId) !== row.conversation_id ||
                      !isPlainObject(binding.authority) ||
                      binding.authority.actor !== actor ||
                      binding.authority.projectPath !== projectPath ||
                      budget.kind === 'corrupt'
                    )
                      return sessionRefusal('native-operation-family-attempt-original-unavailable');
                    if (
                      budget.kind === 'block' &&
                      budget.block.budgetRef.includes(`oneshot:decon:${familyPrefix}`)
                    )
                      return true;
                  }
                  return false;
                }
                if (
                  !isPlainObject(task.state.outcome.result) ||
                  typeof task.state.outcome.result.entryId !== 'number'
                )
                  return sessionRefusal('native-operation-family-attempt-identity-unprovable');
                const submissions = tx.allSync<{ record: string }>(
                  "SELECT record FROM submissions WHERE conversation_id=? AND status='done' LIMIT 129",
                  Number(row.conversation_id),
                );
                if (submissions.length > 128)
                  return sessionRefusal('native-operation-family-attempt-origin-exhausted');
                const matches = submissions
                  .map((submission) => JSON.parse(submission.record) as Record<string, unknown>)
                  .filter(
                    (submission) =>
                      submission.answer ===
                      (task.state as { outcome: { result: { entryId: number } } }).outcome.result
                        .entryId,
                  );
                if (matches.length !== 1 || typeof matches[0].requestId !== 'string')
                  return sessionRefusal('native-operation-family-attempt-identity-unprovable');
                requestId = matches[0].requestId;
              }
              if (requestId.startsWith(`oneshot:decon:${familyPrefix}`)) return true;
              const original = tx.getSync<{ binding_json: string }>(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
                row.conversation_id,
                requestId,
              );
              const budget = readRunBudgetFromBindingJson(original?.binding_json);
              if (original === undefined || budget.kind === 'corrupt')
                return sessionRefusal('native-operation-family-attempt-original-unavailable');
              return (
                budget.kind === 'block' &&
                budget.block.budgetRef.includes(`oneshot:decon:${familyPrefix}`)
              );
            },
          }),
      classifyAmbiguous: (row, block) => host.classifyAmbiguous(tx, row, block),
      qualify: (row: NativeOperationAttemptRow, block) => {
        if (
          row.actor !== actor ||
          (row.task_id === null && !row.phase.startsWith('enhanced-decision:'))
        )
          return sessionRefusal('native-operation-usage-attempt-actor-or-task-unsupported');
        if (row.phase.startsWith('enhanced-decision:')) {
          const outcome: unknown = JSON.parse(row.outcome_json ?? 'null');
          const proof = isPlainObject(outcome) ? outcome.nativeDecision : undefined;
          if (
            !isPlainObject(proof) ||
            proof.version !== 1 ||
            typeof proof.originalRequestId !== 'string' ||
            !isPlainObject(proof.operation) ||
            typeof proof.requestId !== 'string' ||
            row.phase !== `enhanced-decision:${proof.purpose}`
          )
            return sessionRefusal('native-operation-usage-decision-origin-corrupt');
          const operation = proof.operation as unknown as PiNativeOperationRef;
          const root = exactOperationBindingInTx(host, tx, operation, 'history');
          const own = inputBinding(row.conversation_id, proof.originalRequestId);
          const enhanced = root.snapshot.enhancedGeneration;
          const selection =
            proof.purpose === 'content-rating' ? enhanced?.classifier : enhanced?.evaluator;
          const taskValid =
            row.task_id === null
              ? isPlainObject(proof.producer) &&
                typeof proof.producer.inputEntryId === 'number' &&
                (() => {
                  const submission = JSON.parse(
                    tx.getSync<{ record: string }>(
                      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
                      Number(row.conversation_id),
                      proof.originalRequestId,
                    )?.record ?? 'null',
                  );
                  return (
                    isPlainObject(submission) &&
                    submission.type === 'input' &&
                    submission.entry === proof.producer.inputEntryId
                  );
                })()
              : (() => {
                  const task = JSON.parse(
                    tx.getSync<{ record: string }>(
                      'SELECT record FROM tasks WHERE id=?',
                      Number(row.task_id),
                    )?.record ?? 'null',
                  );
                  return (
                    isPlainObject(task) &&
                    task.kind === 'pi.generation' &&
                    String(task.conversationId) === row.conversation_id
                  );
                })();
          if (
            !selection ||
            nativeDecisionIdentity(selection) !== proof.selectionIdentity ||
            selection.modelRef.keyId !== row.model_provider ||
            selection.modelRef.modelId !== row.model_id ||
            !belongs(own, block) ||
            root.conversationId !== row.conversation_id ||
            nativeDecisionIdentity(own.authority) !== proof.originalAuthoritySha256 ||
            proof.budgetRef !== block.budgetRef ||
            !taskValid
          )
            return sessionRefusal('native-operation-usage-decision-origin-mismatch');
          return { callKey: `enhanced-decision:${proof.requestId}`, modelRef: selection.modelRef };
        }
        if (row.phase === 'sdk-nwm-embedding') {
          const outcome: unknown = JSON.parse(row.outcome_json ?? 'null');
          const proof = isPlainObject(outcome) ? outcome.sdkNwmEmbedding : undefined;
          if (
            !isPlainObject(proof) ||
            proof.version !== 1 ||
            proof.kind !== 'query' ||
            typeof proof.originalRequestId !== 'string' ||
            !isPlainObject(proof.operation) ||
            typeof proof.role !== 'string' ||
            typeof proof.requestId !== 'string' ||
            !isPlainObject(proof.modelRef) ||
            proof.modelRef.keyId !== row.model_provider ||
            proof.modelRef.modelId !== row.model_id
          ) {
            return sessionRefusal('native-operation-usage-embedding-origin-corrupt');
          }
          const own = inputBinding(row.conversation_id, proof.originalRequestId);
          const root = exactOperationBindingInTx(
            host,
            tx,
            proof.operation as unknown as PiNativeOperationRef,
            'history',
          );
          const task = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM tasks WHERE id=?',
              Number(row.task_id),
            )?.record ?? 'null',
          );
          const submission = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
              Number(row.conversation_id),
              proof.originalRequestId,
            )?.record ?? 'null',
          );
          if (
            nativeSourceHash(own.binding) !== proof.originalBindingSha256 ||
            !belongs(own, block) ||
            !sameRunBudgetBindingBlock(root.block, block) ||
            !Object.hasOwn(root.snapshot.roles, proof.role) ||
            !isPlainObject(task) ||
            String(task.id) !== row.task_id ||
            String(task.conversationId) !== row.conversation_id ||
            !isPlainObject(submission) ||
            String(submission.entry) !== proof.inputEntryId
          ) {
            return sessionRefusal('native-operation-usage-embedding-origin-mismatch');
          }
          return {
            callKey: `sdk-embedding:${proof.requestId}`,
            modelRef: { keyId: row.model_provider, modelId: row.model_id },
          };
        }
        const own = attemptOrigin(row);
        if (!belongs(own, block))
          return sessionRefusal('native-operation-usage-domain-original-mismatch');
        const controls = JSON.parse(own.revisions[TURN_CONTROLS_REVISION]) as NativeTurnControls;
        const model = own.authority.model;
        if (
          !isPlainObject(model) ||
          model.provider !== row.model_provider ||
          model.modelId !== row.model_id ||
          controls.version !== 1 ||
          controls.budgetRef !== block.budgetRef ||
          !controls.modelRef ||
          typeof controls.modelRef.keyId !== 'string' ||
          typeof controls.modelRef.modelId !== 'string' ||
          realKeyIdOf(row.model_provider) !== controls.modelRef.keyId ||
          row.model_id !== controls.modelRef.modelId ||
          typeof own.revisions[OPERATION_CALL_KEY_REVISION] !== 'string' ||
          !own.revisions[OPERATION_CALL_KEY_REVISION]
        )
          return sessionRefusal('native-operation-usage-assignment-or-call-key-unsupported');
        const outcome: unknown = JSON.parse(row.outcome_json ?? 'null');
        let physicalTarget: PiNativeOperationUsageAttempt['physicalTarget'];
        if (isPlainObject(outcome) && outcome.cliInvocation !== undefined) {
          const invocation = outcome.cliInvocation;
          if (
            !isPlainObject(invocation) ||
            !externalTargetMatchesSelection(invocation.target, controls)
          )
            return sessionRefusal('native-operation-usage-target-unqualified');
          const target = invocation.target;
          physicalTarget = {
            protocol: target.protocol,
            modelRef: { ...target.modelRef },
            fallbackIndex: target.fallbackIndex,
          };
        }
        return {
          callKey: own.revisions[OPERATION_CALL_KEY_REVISION],
          modelRef: controls.modelRef,
          ...(physicalTarget === undefined ? {} : { physicalTarget }),
        };
      },
    });
  };
}
