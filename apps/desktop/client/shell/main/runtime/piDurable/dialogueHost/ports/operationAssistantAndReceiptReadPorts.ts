import { nativeSourceHash } from '../../nativeOperationTool';
import {
  qualifyNativeOriginalAnswer,
  readNativeWorkbenchToolInputOrigin,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { readWorkbenchInputOrigin } from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputOrigin';
import type { DialogueHostAllPorts } from '../types/publicContracts';
import type { DomainPortsDeps } from './domainPortsDeps';

export function createOperationAssistantAndReceiptReadPorts(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  'readNativeOperationAssistantText' | 'readNativeOperationSourceReceipts'
> {
  const {
    assertProject,
    ensureHost,
    exactOperationBindingInTx,
    projectPath,
    readOperationSourceReceiptsInTx,
  } = deps.kernel;
  const { enhancedConversationService } = deps.enhanced;
  return {
    async readNativeOperationAssistantText(input) {
      assertProject(input.operation.projectPath);
      const host = await ensureHost();
      if (!/^pi[@:][1-9][0-9]*$/.test(input.sourceMessageId))
        throw new Error('native-operation-assistant-identity-invalid');
      const location = await host.runtime.adapter.transactionSyncQueued(
        (tx) => exactOperationBindingInTx(host, tx, input.operation, 'history').conversationId,
      );
      const visibility = await (await enhancedConversationService(host)).readConversationVisibility(
        location,
      );
      return host.runtime.adapter.transactionSyncQueued((tx) => {
        const original = exactOperationBindingInTx(host, tx, input.operation, 'history');
        const answer = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=? AND conversation_id=?',
            Number(input.sourceMessageId.slice(3)),
            Number(original.conversationId),
          )?.record ?? 'null',
        );
        if (!answer) return undefined;
        const task = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM tasks WHERE id=? AND conversation_id=?',
            answer.byTaskId,
            Number(original.conversationId),
          )?.record ?? 'null',
        );
        if (
          answer.kind !== 'pi.assistant' ||
          task?.kind !== 'pi.generation' ||
          task.id !== answer.byTaskId
        )
          throw new Error('native-operation-assistant-producer-mismatch');
        const memo = task.memos?.[PREPARATION_ORIGIN_MEMO];
        const submission = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
            Number(original.conversationId),
            input.operation.originalRequestId,
          )?.record ?? 'null',
        );
        if (
          visibility.scopes.some(
            (scope) =>
              nativeSourceHash(scope.operation) === nativeSourceHash(input.operation) &&
              scope.taskIds.includes(task.id),
          )
        ) {
          // The helper requalified the immutable task identity captured while
          // its actual memo still existed, including after terminal cleanup.
        } else if (submission?.status === 'done' && submission.answer === answer.id) {
          qualifyNativeOriginalAnswer({
            conversationId: original.conversationId,
            originalRequestId: input.operation.originalRequestId,
            submission,
            answer,
            task,
          });
        } else if (memo?.kind === 'generic') {
          if (
            !submission ||
            memo.conversationId !== Number(original.conversationId) ||
            memo.taskId !== task.id ||
            !Array.isArray(memo.inputs) ||
            memo.inputs.length < 1
          )
            throw new Error('native-operation-assistant-origin-mismatch');
          if (!(memo.inputs.length === 1 && memo.inputs[0] === submission.id)) {
            let verifiedInputs: number[];
            try {
              verifiedInputs = readNativeWorkbenchToolInputOrigin(
                tx,
                {
                  conversationId: original.conversationId,
                  originalRequestId: input.operation.originalRequestId,
                  generation: task,
                  assistant: answer,
                },
                projectPath,
              ).inputs.map((item) => item.submissionId);
            } catch {
              throw new Error('native-operation-assistant-origin-mismatch');
            }
            if (nativeSourceHash(memo.inputs) !== nativeSourceHash(verifiedInputs))
              throw new Error('native-operation-assistant-origin-mismatch');
          }
        } else if (isPlainObject(memo) && memo.kind === undefined && memo.version === 1) {
          if (
            !submission ||
            String(memo.conversationId) !== original.conversationId ||
            memo.taskId !== task.id ||
            memo.requestId !== input.operation.originalRequestId ||
            memo.submissionId !== submission.id ||
            memo.inputEntryId !== submission.entry
          )
            throw new Error('native-operation-assistant-origin-mismatch');
        } else if (memo === undefined && task.state?.status === 'terminal') {
          try {
            readNativeWorkbenchToolInputOrigin(
              tx,
              {
                conversationId: original.conversationId,
                originalRequestId: input.operation.originalRequestId,
                generation: task,
                assistant: answer,
              },
              projectPath,
            );
          } catch {
            throw new Error('native-operation-assistant-origin-mismatch');
          }
        } else {
          const origin = readWorkbenchInputOrigin(tx, {
            conversationId: original.conversationId,
            taskId: String(task.id),
            originalRequestId: input.operation.originalRequestId,
            projectPath,
            candidate: memo,
          });
          if (!origin) throw new Error('native-operation-assistant-origin-mismatch');
        }
        return (answer.model ?? [])
          .flatMap(
            (message: { role?: string; content?: readonly { type: string; text?: string }[] }) =>
              message.role === 'assistant'
                ? (message.content ?? []).flatMap((part) =>
                    part.type === 'text' && typeof part.text === 'string' ? [part.text] : [],
                  )
                : [],
          )
          .join('');
      });
    },
    async readNativeOperationSourceReceipts(input) {
      assertProject(input.operation.projectPath);
      const operation = Object.freeze({ ...input.operation });
      const expected =
        input.expectedSourceRevisions === undefined
          ? undefined
          : { ...input.expectedSourceRevisions };
      const host = await ensureHost();
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        readOperationSourceReceiptsInTx(host, tx, operation, expected),
      );
    },
  };
}
