import type {
  NativeExternalOwnerValidation,
  NativeToolResultReceipt,
} from '@closure/pi-runtime-host/runtime/cliBridge/nativeExternalTurn';
import {
  externalAuthorityMatches,
  externalAuthorityRowMatches,
} from '@closure/pi-runtime-host/runtime/piDurable/externalAuthoritySnapshot';
import { LIVE_TOOL_ORIGIN_SCAN_LIMIT } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { assertWorkbenchExternalSuccessor } from '@closure/pi-runtime-host/runtime/piDurable/workbenchExternalSuccessor';
import { assertNativeHttpSuccessorInTx } from '../guards/httpSuccessorGuard';
import { assertNativeToolSourceInTx } from '../guards/toolSourceGuard';
import { runWithLiveDispatchingConversationScope } from '../../syncChapterStateParentScope';
import type { ProjectHostState } from '../types/internalHostState';
import { nativeId } from '../types/ownerGuards';
import type { ToolCall } from '@earendil-works/pi-ai';
import { type ConversationId, LiveDoc } from '@earendil-works/pi-durable';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { ExecuteTurnInput } from './turnHelpersAndFollowUp';

export function createExecuteTurnOwnerValidation(kernel: HostKernel) {
  const { actor, externalTurns, projectPath, sourceValidators } = kernel;

  return function buildExternalOwnerValidation(params: {
    host: ProjectHostState;
    input: ExecuteTurnInput;
    conversationId: string;
    turnToken: ProjectHostState['activeTurns'] extends Map<string, infer V> ? V : never;
  }): NativeExternalOwnerValidation {
    const { host, input, conversationId, turnToken } = params;
    const ownerValidation: NativeExternalOwnerValidation = {
      isCurrentOwner: (owner) => {
        if (
          host.closed ||
          host.activeTurns.get(conversationId) !== turnToken ||
          externalTurns.get(conversationId) !== owner ||
          input.abort.aborted
        )
          return false;
        try {
          const original = host.externalOwnerAuthority.get(conversationId);
          const current = host.runtime.authority.adjudicateMirror('conversation', conversationId, {
            actor,
            expectedProjectPath: projectPath,
          });
          return (
            original !== undefined &&
            current.ok &&
            externalAuthorityMatches(original, current.binding)
          );
        } catch {
          return false;
        } // Unproved ownership takes the existing failure/cancel path.
      },
      assertSource: async (owner, options) => {
        if (!ownerValidation.isCurrentOwner(owner)) throw new Error('cli-native-owner-unavailable');
        input.abort.throwIfAborted();
        owner.completionSignal.throwIfAborted();
        const validate = sourceValidators.get(conversationId);
        if (validate !== undefined) {
          if (options?.allowLiveDispatchingNativeOperationTools) {
            await runWithLiveDispatchingConversationScope(conversationId, () => validate());
          } else {
            await validate();
          }
        } else if (input.sourceRevisions?.['closure.operation-source-validation'] === 'required') {
          throw new Error('native-operation-source-validator-unavailable');
        }
        if (!ownerValidation.isCurrentOwner(owner)) throw new Error('cli-native-owner-unavailable');
        input.abort.throwIfAborted();
        owner.completionSignal.throwIfAborted();
      },
      assertSupplementSuccessor: async (owner, boundary, carrier, messages) => {
        const assertOwner = () => {
          if (!ownerValidation.isCurrentOwner(owner))
            throw new Error('workbench-external-successor-owner');
          input.abort.throwIfAborted();
          owner.signal.throwIfAborted();
        };
        assertOwner();
        await sourceValidators.get(conversationId)?.();
        assertOwner();
        const live = await host.runtime.harness.snapshot(
          LiveDoc,
          nativeId(conversationId) as ConversationId,
          host.context,
        );
        await host.runtime.adapter.transactionSyncQueued((tx) => {
          assertOwner();
          const original = host.externalOwnerAuthority.get(conversationId);
          const row = tx.getSync(
            'SELECT * FROM closure_pi_authority WHERE scope=? AND scope_id=?',
            'conversation',
            conversationId,
          );
          const current = host.runtime.authority.adjudicateInTx(
            tx,
            'conversation',
            conversationId,
            { actor, expectedProjectPath: projectPath, expectedModel: carrier.model },
          );
          if (!original || !externalAuthorityRowMatches(original, row) || !current.ok)
            throw new Error('workbench-external-successor-authority');
          assertWorkbenchExternalSuccessor(tx, {
            boundary,
            carrier,
            messages,
            expectedTools:
              host.toolVisibility.get(conversationId)?.preparedTask === carrier.task
                ? host.toolVisibility.get(conversationId)!.selection
                : undefined,
            live: live?.run
              ? { taskId: Number(live.run.taskId), inputs: live.run.inputs.map(Number) }
              : undefined,
            projectPath,
            originalRequestId: input.requestId,
          });
        });
        await sourceValidators.get(conversationId)?.();
        assertOwner();
      },
      assertHttpSuccessor: async (owner, receipt, carrier, messages) => {
        const assertOwner = () => {
          if (!ownerValidation.isCurrentOwner(owner))
            throw new Error('native-http-successor-owner-unavailable');
          input.abort.throwIfAborted();
          owner.signal.throwIfAborted();
        };
        assertOwner();
        await sourceValidators.get(conversationId)?.();
        assertOwner();
        await host.runtime.adapter.transactionSyncQueued((tx) => {
          assertOwner();
          assertNativeHttpSuccessorInTx(tx, host, {
            receipt,
            carrier,
            messages,
            conversationId,
            requestId: input.requestId,
            actor,
            projectPath,
          });
        });
        // No asynchronous proof can authorize a later source or epoch.
        await sourceValidators.get(conversationId)?.();
        assertOwner();
      },
      assertToolSource: async (owner, fact, expected, call) => {
        const assertOwner = () => {
          if (!ownerValidation.isCurrentOwner(owner))
            throw new Error('cli-native-tool-source-owner-unavailable');
          input.abort.throwIfAborted();
          owner.signal.throwIfAborted();
        };
        const assertLiveTool = async () => {
          assertOwner();
          const live = await host.runtime.harness.snapshot(
            LiveDoc,
            nativeId(conversationId) as ConversationId,
            host.context,
          );
          const slot = live?.tools?.[call.callIndex!];
          if (
            String(live?.run?.taskId) !== expected.carrier.task ||
            slot?.status !== 'running' ||
            String(slot.taskId) !== fact.toolTaskId ||
            slot.callId !== call.callId ||
            slot.name !== call.toolName
          )
            throw new Error('cli-native-tool-source-live-mismatch');
          assertOwner();
        };
        await sourceValidators.get(conversationId)?.();
        await assertLiveTool();
        const assertCommittedSource = () =>
          host.runtime.adapter.transactionSyncQueued((tx) => {
            assertOwner();
            assertNativeToolSourceInTx(tx, host, {
              fact,
              expected,
              call,
              conversationId,
              actor,
              projectPath,
            });
          });
        await assertCommittedSource();
        await sourceValidators.get(conversationId)?.();
        await assertLiveTool();
        await assertCommittedSource();
        assertOwner();
      },
      readToolResults: async (owner, expected) => {
        const assertOwner = () => {
          if (!ownerValidation.isCurrentOwner(owner))
            throw new Error('cli-native-tool-result-owner-unavailable');
          input.abort.throwIfAborted();
          owner.signal.throwIfAborted();
        };
        assertOwner();
        await sourceValidators.get(conversationId)?.();
        assertOwner();
        const receipts = await host.runtime.adapter.transactionSyncQueued((tx) => {
          assertOwner();
          const generation = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM tasks WHERE id=?',
              Number(expected.carrier.task),
            )?.record ?? 'null',
          );
          const assistantId = generation?.state?.outcome?.result?.entryId;
          const calls = expected.assistant.content.filter(
            (part): part is ToolCall => part.type === 'toolCall',
          );
          const tasks = tx
            .allSync<{ record: string }>(
              `SELECT record FROM tasks WHERE conversation_id=? AND json_extract(record,'$.owner')=?
                AND json_extract(record,'$.kind')='pi.tool' LIMIT ${LIVE_TOOL_ORIGIN_SCAN_LIMIT + 1}`,
              Number(conversationId),
              Number(expected.carrier.task),
            )
            .map((row) => JSON.parse(row.record));
          if (
            !Number.isSafeInteger(assistantId) ||
            !calls.length ||
            calls.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT ||
            tasks.length !== calls.length
          ) {
            throw new Error('cli-native-tool-result-batch-mismatch');
          }
          return calls.map((call, callIndex): NativeToolResultReceipt => {
            const matches = tasks.filter((task) => task?.input?.callId === call.id);
            if (matches.length !== 1) throw new Error('cli-native-tool-result-task-mismatch');
            const fact = {
              toolTaskId: String(matches[0].id),
              assistantEntryId: String(assistantId),
              generationTaskId: expected.carrier.task,
            };
            const message = assertNativeToolSourceInTx(tx, host, {
              fact,
              expected,
              finalized: true,
              call: {
                callId: call.id,
                callIndex,
                sourceMessageId: `pi@${assistantId}`,
                toolName: call.name,
                args: call.arguments,
              },
              conversationId,
              actor,
              projectPath,
            });
            return { fact, message: message! };
          });
        });
        await sourceValidators.get(conversationId)?.();
        assertOwner();
        return receipts;
      },
    };
    return ownerValidation;
  };
}
