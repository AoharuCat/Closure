import { resolveGenerationUsageProjectId } from '@closure/model-protocols';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { createNativeDecisionExecutor } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionExecutor';
import { assertNativeEnhancedDecisionModelsCurrent } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import { nativeEnhancedDecisionOperationId } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedDecisionAdmission';
import { qualifyNativeEnhancedDecision } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedDecisionQualification';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { nativeSourceHash } from '../../nativeOperationTool';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { sessionRefusal } from '../types/ownerGuards';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { join } from 'node:path';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';

export function createEnhancedDecisionPort(
  deps: DomainPortsDeps,
): Pick<DialogueHostAllPorts, 'runNativeEnhancedDecision'> {
  const { actor, assertProject, ensureHost, exactOperationBindingInTx, options, projectPath } =
    deps.kernel;
  const {
    enhancedDecisionContinuations,
    enhancedDecisionLifetime,
    enhancedPublishedDecisions,
    retainEnhancedActivity,
  } = deps.enhanced;
  return {
    async runNativeEnhancedDecision(input) {
      assertProject(input.operation.projectPath);
      const continuation = enhancedDecisionContinuations.get(input.request);
      const publication = enhancedPublishedDecisions.get(input.request);
      input = {
        ...input,
        operation: Object.freeze({ ...input.operation }),
        request: structuredClone(input.request),
        abort: AbortSignal.any([input.abort, enhancedDecisionLifetime.signal]),
      };
      const host = await ensureHost();
      const revalidate = async () => {
        input.abort.throwIfAborted();
        await input.validateSource?.();
        input.abort.throwIfAborted();
      };
      const read = (tx: BetterSqliteTransactionContext) => {
        input.abort.throwIfAborted();
        if (publication) {
          const saved = readNativeEnhancedGoalState(tx, publication.ref)?.state;
          const matches = publication.prior
            ? saved?.publicationHistory?.some(
                (previous) =>
                  previous.candidate.hash === publication.candidateSha256 &&
                  nativeSourceHash(previous.receipt) === publication.receiptSha256,
              )
            : saved?.publication.status === 'confirmed' &&
              saved.candidate?.hash === publication.candidateSha256 &&
              nativeSourceHash(saved.publication.receipt) === publication.receiptSha256 &&
              ['goal-validation', 'content-rating'].includes(input.request.purpose);
          if (
            !saved ||
            saved.stage === 'cancelled' ||
            !matches ||
            (nativeSourceHash(input.operation) !== nativeSourceHash(publication.ref.operation) &&
              nativeSourceHash(input.operation) !== nativeSourceHash(saved.decisionOriginal))
          )
            throw new Error('native-enhanced-published-decision-binding-mismatch');
        }
        const preflightPlaced =
          !publication &&
          input.toolOccurrence === undefined &&
          input.request.purpose === 'content-rating' &&
          (() => {
            const mapping = tx.getSync<{ conversation_id: string }>(
              "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind IN ('session','child','oneshot','card')",
              projectPath,
              input.operation.sessionId,
            );
            if (!mapping) return false;
            const sub = JSON.parse(
              tx.getSync<{ record: string }>(
                'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
                Number(mapping.conversation_id),
                input.operation.originalRequestId,
              )?.record ?? 'null',
            );
            return isPlainObject(sub) && sub.status === 'placed' && sub.answer === undefined;
          })();
        const root = exactOperationBindingInTx(
          host,
          tx,
          input.operation,
          publication ? 'history' : preflightPlaced ? true : false,
          input.toolOccurrence,
        );
        const capture = root.snapshot.enhancedGeneration;
        if (!capture) return sessionRefusal('native-enhanced-decision-not-armed');
        assertNativeEnhancedDecisionModelsCurrent(capture, readModelConfigFromDisk());
        const selection =
          input.request.purpose === 'content-rating' ? capture.classifier : capture.evaluator;
        if (
          !selection ||
          input.request.model.keyId !== selection.modelRef.keyId ||
          input.request.model.modelId !== selection.modelRef.modelId ||
          input.request.backend !== selection.connection.backend
        )
          return sessionRefusal('native-enhanced-decision-role-mismatch');
        const verdict = host.runtime.authority.adjudicateInTx(
          tx,
          'conversation',
          root.conversationId,
          { actor, expectedProjectPath: projectPath },
        );
        if (!verdict.ok) return sessionRefusal(`native-enhanced-decision-${verdict.code}`);
        const submission = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
            Number(root.conversationId),
            input.operation.originalRequestId,
          )?.record ?? 'null',
        );
        if (
          input.toolOccurrence === undefined &&
          (submission?.status === 'unanswered' ||
            (input.request.purpose === 'content-rating' &&
              submission?.status === 'placed' &&
              submission?.answer === undefined))
        ) {
          const inputEntry =
            typeof submission?.entry === 'number'
              ? JSON.parse(
                  tx.getSync<{ record: string }>(
                    'SELECT record FROM entries WHERE id=? AND conversation_id=?',
                    submission.entry,
                    Number(root.conversationId),
                  )?.record ?? 'null',
                )
              : null;
          if (
            !isPlainObject(submission) ||
            submission.type !== 'input' ||
            String(submission.conversationId) !== root.conversationId ||
            submission.requestId !== input.operation.originalRequestId ||
            !isPlainObject(inputEntry) ||
            inputEntry.kind !== 'pi.user' ||
            inputEntry.id !== submission.entry
          )
            return sessionRefusal('native-enhanced-decision-original-completion-required');
          return {
            root,
            capture,
            selection,
            authority: verdict.binding,
            taskId: undefined as string | undefined,
            assistantEntryId: undefined as number | undefined,
          };
        }
        const answerId = input.toolOccurrence
          ? Number(input.toolOccurrence.sourceMessageId.slice(3))
          : submission?.status === 'done'
            ? submission.answer
            : undefined;
        const answer =
          answerId === undefined
            ? undefined
            : JSON.parse(
                tx.getSync<{ record: string }>(
                  'SELECT record FROM entries WHERE id=? AND conversation_id=?',
                  answerId,
                  Number(root.conversationId),
                )?.record ?? 'null',
              );
        if (
          !isPlainObject(answer) ||
          answer.id !== answerId ||
          answer.kind !== 'pi.assistant' ||
          typeof answer.byTaskId !== 'number' ||
          !Number.isSafeInteger(answer.byTaskId)
        )
          return sessionRefusal('native-enhanced-decision-original-completion-required');
        const task = JSON.parse(
          tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', answer.byTaskId)
            ?.record ?? 'null',
        );
        if (
          !isPlainObject(task) ||
          task.kind !== 'pi.generation' ||
          String(task.conversationId) !== root.conversationId ||
          task.abortRequested !== false
        )
          return sessionRefusal('native-enhanced-decision-original-task-required');
        return {
          root,
          capture,
          selection,
          authority: verdict.binding,
          taskId: String(answer.byTaskId) as string | undefined,
          assistantEntryId: answerId as number | undefined,
        };
      };
      await revalidate();
      const original = await host.runtime.adapter.transactionSyncQueued(read);
      const localRuntime = options.resolveLocalDecisionRuntime
        ? options.resolveLocalDecisionRuntime()
        : options.localDecisionRuntime;
      const qualification = (
        options.enhancedDecisionQualification ?? qualifyNativeEnhancedDecision
      )({
        selection: original.selection,
        request: input.request,
        ...(localRuntime ? { localRuntime } : {}),
      });
      const budget = original.root.rawBlock;
      const context = {
        operationId: nativeEnhancedDecisionOperationId(budget),
        budgetRef: budget.budgetRef,
        cancelGeneration: original.authority.cancelGeneration,
        signal: input.abort,
      };
      const projectId = resolveGenerationUsageProjectId(projectPath);
      const executor = createNativeDecisionExecutor({
        services: host.runtime.services,
        selection: original.selection,
        qualification,
        ...(localRuntime ? { localRuntime } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
        readModelConfig: readModelConfigFromDisk,
        privateRoot: join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'enhanced-private'),
        assertCurrent: (_request, scope) => {
          input.abort.throwIfAborted();
          if (
            scope.signal !== input.abort ||
            scope.operationId !== context.operationId ||
            scope.budgetRef !== context.budgetRef ||
            scope.cancelGeneration !== context.cancelGeneration
          )
            throw new Error('native-enhanced-decision-context-mismatch');
          assertNativeEnhancedDecisionModelsCurrent(original.capture, readModelConfigFromDisk());
        },
        revalidate: async () => {
          await revalidate();
          await host.runtime.adapter.transactionSyncQueued(read);
        },
        admit: (physical) =>
          host.runtime.services.beginNativeDecisionAttemptQueued({
            ...physical,
            operation: input.operation,
            conversationId: original.root.conversationId,
            originalRequestId: input.operation.originalRequestId,
            ...(original.taskId === undefined ? {} : { nativeTaskId: original.taskId }),
            ...(original.assistantEntryId === undefined
              ? {}
              : { assistantEntryId: original.assistantEntryId }),
            expectedAuthority: original.authority,
            block: original.root.rawBlock,
            selection: original.selection,
            purpose: input.request.purpose,
            ...(continuation ? { continuation } : {}),
            qualify: (tx, call) => {
              const current = read(tx);
              if (
                nativeSourceHash(current.root.rawBlock) !==
                  nativeSourceHash(original.root.rawBlock) ||
                current.taskId !== original.taskId ||
                current.assistantEntryId !== original.assistantEntryId ||
                nativeSourceHash(current.authority) !== nativeSourceHash(original.authority) ||
                nativeSourceHash(call.request) !== nativeSourceHash(input.request)
              )
                throw new Error('native-enhanced-decision-original-changed');
            },
          }),
      });
      const releaseActivity = retainEnhancedActivity();
      try {
        return await executor(input.request, context);
      } finally {
        releaseActivity();
      }
    },
  };
}
