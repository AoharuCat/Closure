import { readChapterSource } from '../../../../db/chapterChunkIndexer';
import { qualifySource } from '../../../../fs/sourceObserver';
import { createNativeChapterSourceValidator } from '../../../nativeChapterSourceReceipt';
import { bindNativeEnhancedBudget } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedBudget';
import {
  type NativeOperationSnapshot,
  OPERATION_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash, nativeSourceJson } from '../../nativeOperationTool';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  consumeNativeSourceUpdateCapture,
  readNativeSourceUpdateInTx,
  SOURCE_UPDATE_RESULT_KIND,
  SOURCE_UPDATE_REVISION,
  sourceUpdateOperation,
  sourceUpdatePromptVariables,
  validateNativeSourceUpdateArtifact,
} from '../../sourceUpdateActions';
import {
  findNativeSourceUpdatesDetached,
  projectNativeSourceUpdateInTx,
  readNativeSourceUpdateDetached,
  readPreparedNativeSourceUpdateDetached,
} from '../../sourceUpdateRead';
import {
  readSourceUpdateActionHistoryInTx,
  SOURCE_UPDATE_RESUME_RESULT_KIND,
  sourceUpdateResumeRequestId,
} from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import type { SourceUpdateRecoveryIntent } from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import { loadAgentPrompt, renderTemplate } from '@closure/desktop-agent';
import {
  type PiRunBudgetBindingBlock,
  workbenchSourceUpdateActionInputSchema,
} from '@closure/shared-contracts';
import type { ConversationId } from '@earendil-works/pi-durable';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';
import {
  isSettledRecoverySourceDriftedReadonly,
  isSettledRecoveryView,
  isStaleSourceUpdateDriftError,
  isTerminalOrPreparedSourceUpdateView,
  retireStaleSourceUpdate,
} from './staleSourceUpdateReconcile';

export function createSourceUpdatePrepareAndReconcilePorts(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  | 'prepareNativeSourceUpdate'
  | 'readNativeSourceUpdate'
  | 'findNativeSourceUpdates'
  | 'cancelNativeSourceUpdate'
  | 'reconcileNativeSourceUpdate'
> {
  const {
    actor,
    assertProject,
    ensureHost,
    late,
    options,
    projectPath,
    resolveConversation,
    sourceUpdateAdmissions,
    sourceUpdateExecutions,
    sourceUpdateReconciliations,
    sourceUpdateRecoveryHistoryHash,
  } = deps.kernel;
  const { chapterRecord } = deps.enhanced;
  const {
    assertSourceUpdateRecoveryInTx,
    installSourceUpdateRecoveryWriter,
    sourceUpdateRecoveryIntents,
    sourceUpdateValidate,
  } = deps.workflow;
  return {
    async prepareNativeSourceUpdate(input) {
      assertProject(input.projectPath);
      const artifact = consumeNativeSourceUpdateCapture(input);
      const prepared = readPreparedNativeSourceUpdateDetached(input, actor);
      if (prepared) return prepared;
      const operation = sourceUpdateOperation(projectPath, artifact.packet.actionId);
      const previous = sourceUpdateAdmissions.get(operation.sessionId) ?? Promise.resolve();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = previous.then(() => held);
      sourceUpdateAdmissions.set(operation.sessionId, tail);
      await previous;
      try {
        await validateNativeSourceUpdateArtifact(artifact, undefined, options.resolveExternalModel);
        const host = await ensureHost();
        const conversation = await resolveConversation(host, 'oneshot', operation.sessionId);
        const conversationId = String(conversation.id);
        const prior = await host.runtime.adapter.get<{ binding_json: string }>(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          conversationId,
          operation.originalRequestId,
        );
        if (prior) {
          return host.runtime.adapter.transactionSyncQueued((tx) => {
            const original = readNativeSourceUpdateInTx(tx, { operation, actor });
            const incoming = structuredClone(artifact);
            incoming.packet.capturedAtMs = original.artifact.packet.capturedAtMs;
            if (nativeSourceHash(incoming) !== original.packetHash)
              return sessionRefusal('native-source-update-action-conflict');
            return projectNativeSourceUpdateInTx(tx, { operation }, actor);
          });
        }
        const source = await createNativeChapterSourceValidator({
          projectPath,
          basis: artifact.basis,
          readReceipts: async () => [],
        });
        await source.validateSource();
        const packetHash = nativeSourceHash(artifact);
        const model = artifact.modelCapture;
        const snapshot: NativeOperationSnapshot | undefined = model
          ? {
              version: 1,
              ...model,
              sessionId: operation.sessionId,
              originalRequestId: operation.originalRequestId,
              rootKind: 'source-update',
              rootRole: 'source-update-world',
              rootCallKey: 'source-update:original#1',
              rootSource: 'source-update',
              rootInvocationKey: operation.sessionId,
              rootAttempt: 1,
            }
          : undefined;
        const worldInputs: Record<string, string> = {};
        if (model?.enhancedGeneration)
          for (const selected of artifact.packet.selections) {
            const prose = readChapterSource(projectPath, selected.chapterId);
            if (prose === undefined) throw new Error('native-source-update-chapter-unavailable');
            const tasks = [];
            for (const step of artifact.packet.steps.filter(
              (item) => item.chapterId === selected.chapterId,
            )) {
              const prompt = await loadAgentPrompt(`event-extractor-${step.axis}`);
              const content = renderTemplate(
                prompt.userTemplate,
                sourceUpdatePromptVariables(
                  prose,
                  selected.episodeId,
                  artifact.basis,
                  artifact.annotationIdentities,
                ),
              );
              if (
                createHash('sha256').update(content).digest('hex') !== step.inputSha256 ||
                createHash('sha256').update(prompt.system).digest('hex') !== step.systemSha256
              )
                throw new Error('native-source-update-step-payload-mismatch');
              tasks.push({ axis: step.axis, systemPrompt: prompt.system, content });
            }
            worldInputs[`world:${selected.chapterId}`] = JSON.stringify({
              systemPrompt:
                'Complete all five original extraction tasks for this selected chapter and publish their source-bound world generation through the original authorized native effect.',
              content: JSON.stringify({ selection: selected, tasks }),
              history: [],
            });
          }
        const revisions = {
          ...source.sourceRevisions,
          [SOURCE_UPDATE_REVISION]: packetHash,
          ...(model?.enhancedGeneration
            ? {
                'closure.enhanced-original-input': JSON.stringify({
                  systemPrompt:
                    'Extract and publish the requested five world-state axes from the original selected complete chapter sources. Preserve all source-bound annotation and publication requirements.',
                  content: artifact.packet,
                  history: [],
                }),
              }
            : {}),
          ...(model?.enhancedGeneration
            ? { 'closure.enhanced-world-inputs': JSON.stringify(worldInputs) }
            : {}),
          'closure.operation-source-validation': 'required',
          ...(snapshot ? { [OPERATION_REVISION]: JSON.stringify(snapshot) } : {}),
        };
        const issued = await host.runtime.authority.issueTurnAuthorityQueued(
          {
            scope: 'conversation',
            scopeId: conversationId,
            actor,
            projectPath,
            permissions: ['readonly'],
            role: 'source-update',
            revisions,
          },
          (tx) => {
            const existing = tx.getSync<{
              actor: string;
              project_path: string;
              revisions_json: string;
              permissions_json: string;
              role: string | null;
              model_json: string | null;
              media_json: string | null;
              workbench_json: string | null;
              policy_ceiling: string | null;
              cancelled: number;
              input_revision: number;
              cancel_generation: number;
            }>(
              "SELECT * FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
              conversationId,
            );
            if (existing) {
              if (
                existing.actor !== actor ||
                existing.project_path !== projectPath ||
                existing.cancelled
              )
                return sessionRefusal('native-source-update-uncommitted-authority-conflict');
              if (
                nativeSourceHash(JSON.parse(existing.revisions_json)) ===
                nativeSourceHash(revisions)
              )
                return false;
              const pristine =
                existing.input_revision === 1 &&
                existing.cancel_generation === 0 &&
                existing.revisions_json === '{}' &&
                existing.permissions_json === '[]' &&
                existing.role === null &&
                existing.model_json === null &&
                existing.media_json === null &&
                existing.workbench_json === null &&
                existing.policy_ceiling === null;
              if (!pristine)
                return sessionRefusal('native-source-update-uncommitted-authority-conflict');
            }
            if (
              tx.getSync(
                'SELECT 1 FROM submissions WHERE conversation_id=? LIMIT 1',
                Number(conversationId),
              ) ||
              tx.getSync(
                'SELECT 1 FROM entries WHERE conversation_id=? LIMIT 1',
                Number(conversationId),
              ) ||
              tx.getSync(
                'SELECT 1 FROM tasks WHERE conversation_id=? LIMIT 1',
                Number(conversationId),
              ) ||
              tx.getSync(
                'SELECT 1 FROM closure_pi_bindings WHERE conversation_id=? LIMIT 1',
                conversationId,
              ) ||
              tx.getSync(
                'SELECT 1 FROM closure_pi_attempts WHERE conversation_id=? LIMIT 1',
                conversationId,
              )
            )
              return sessionRefusal('native-source-update-original-unavailable');
          },
        );
        if (!issued) return sessionRefusal('native-source-update-authority-unavailable');
        const block: PiRunBudgetBindingBlock | undefined = model
          ? {
              version: 1,
              unit: 'total-tokens',
              budgetRef: `run-budget:${conversationId}:${operation.originalRequestId}`,
              ceilingTokens: model.ceilingTokens,
              source: 'ordinary-run-plan',
              sourceRef: model.planId,
              boundPolicy: { source: 'validated-hard-model-limits', version: 1 },
              ...(() => {
                const id = `run-budget:${conversationId}:${operation.originalRequestId}`;
                const multiUnit = bindNativeEnhancedBudget(model.multiUnitLimits, {
                  rootOperationId: id,
                  operationId: id,
                  cancelGeneration: issued.cancelGeneration,
                });
                return multiUnit ? { multiUnit } : {};
              })(),
            }
          : undefined;
        host.activeRunBudget.set(conversationId, block ?? null);
        try {
          await validateNativeSourceUpdateArtifact(
            artifact,
            undefined,
            options.resolveExternalModel,
          );
          await source.validateSource();
          await host.authorActionWriter.write(
            {
              purpose: 'source-update',
              conversation,
              requestId: operation.originalRequestId,
              artifact: nativeSourceJson(artifact),
              expectedAuthority: issued,
              runBudget: block,
            },
            host.context,
          );
        } finally {
          host.activeRunBudget.delete(conversationId);
        }
        return host.runtime.adapter.transactionSyncQueued((tx) =>
          projectNativeSourceUpdateInTx(tx, { operation }, actor),
        );
      } finally {
        release();
        if (sourceUpdateAdmissions.get(operation.sessionId) === tail)
          sourceUpdateAdmissions.delete(operation.sessionId);
      }
    },
    async readNativeSourceUpdate(input) {
      assertProject(input.operation.projectPath);
      return readNativeSourceUpdateDetached(input, actor);
    },
    async findNativeSourceUpdates(input) {
      assertProject(input.projectPath);
      return findNativeSourceUpdatesDetached(input, actor);
    },
    async cancelNativeSourceUpdate(input) {
      workbenchSourceUpdateActionInputSchema.parse(input);
      assertProject(input.operation.projectPath);
      const host = await ensureHost();
      const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
        readNativeSourceUpdateInTx(tx, { operation: input.operation, actor }),
      );
      if (original.packetHash !== input.expectedPacketHash)
        return sessionRefusal('native-source-update-packet-conflict');
      if (original.artifact.modelCapture) {
        if (!late.ports.cancelNativeOperation)
          return sessionRefusal('native-source-update-cancel-unavailable');
        await late.ports.cancelNativeOperation({ operation: input.operation });
      } else {
        await host.runtime.authority.cancelAuthorityQueued(
          'conversation',
          original.conversationId,
          (tx) => {
            const current = readNativeSourceUpdateInTx(tx, { operation: input.operation, actor });
            if (current.packetHash !== input.expectedPacketHash)
              return sessionRefusal('native-source-update-packet-conflict');
          },
        );
      }
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor),
      );
    },
    async reconcileNativeSourceUpdate(input) {
      workbenchSourceUpdateActionInputSchema.parse(input);
      assertProject(input.operation.projectPath);
      input = structuredClone(input);
      const view = readNativeSourceUpdateDetached({ operation: input.operation }, actor);
      if (view.packetHash !== input.expectedPacketHash)
        return sessionRefusal('native-source-update-packet-conflict');
      const key = nativeSourceHash(input.operation);
      if (sourceUpdateExecutions.has(key) || sourceUpdateAdmissions.has(input.operation.sessionId))
        return sessionRefusal('native-source-update-reconcile-in-progress');
      const pending = sourceUpdateReconciliations.get(key);
      if (pending) {
        if (pending.packetHash !== input.expectedPacketHash)
          return sessionRefusal('native-source-update-packet-conflict');
        return pending.promise;
      }
      if (isTerminalOrPreparedSourceUpdateView(view)) return view;
      const settledRecovery = isSettledRecoveryView(view);
      if (
        settledRecovery &&
        !(await isSettledRecoverySourceDriftedReadonly({
          operation: input.operation,
          actor,
        }))
      )
        return view;
      const recover = async () => {
        const host = await ensureHost();
        const retireIfDrifted = () =>
          retireStaleSourceUpdate({
            host,
            operation: input.operation,
            expectedPacketHash: input.expectedPacketHash,
            actor,
            sourceUpdateExecutions,
            sourceUpdateAdmissions,
            cancelNativeOperation: late.ports.cancelNativeOperation,
          });
        if (settledRecovery) return retireIfDrifted();
        let initial: ReturnType<typeof assertSourceUpdateRecoveryInTx>;
        try {
          initial = await host.runtime.adapter.transactionSyncQueued((tx) =>
            assertSourceUpdateRecoveryInTx(host, tx, input.operation, input.expectedPacketHash),
          );
          if (initial.history.terminal || !initial.history.latest)
            return host.runtime.adapter.transactionSyncQueued((tx) =>
              projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor),
            );
          await sourceUpdateValidate(initial.history.original.artifact, input.operation)();
        } catch (err) {
          if (isStaleSourceUpdateDriftError(err)) return retireIfDrifted();
          throw err;
        }
        const qualifications = await Promise.all(
          initial.history.original.artifact.packet.selections
            .flatMap((item) => item.sourceRefs)
            .map((ref) => qualifySource({ projectPath, ref })),
        );
        const claim = initial.history.latest;
        const resumeActionId = claim.data.resumeActionId;
        const requestId =
          resumeActionId === undefined
            ? `source-update-result:${input.operation.originalRequestId}`
            : `${sourceUpdateResumeRequestId(String(resumeActionId))}:result`;
        const resultKind =
          resumeActionId === undefined
            ? SOURCE_UPDATE_RESULT_KIND
            : SOURCE_UPDATE_RESUME_RESULT_KIND;
        const intent: SourceUpdateRecoveryIntent = {
          operation: input.operation,
          conversationId: initial.history.original.conversationId,
          requestId,
          historyHash: sourceUpdateRecoveryHistoryHash(initial.history),
          plan: initial.plan,
          configHash: initial.configHash,
          qualifications,
          data: {
            version: 1,
            operation: input.operation,
            packetHash: input.expectedPacketHash,
            nonce: claim.data.nonce,
            ...(resumeActionId === undefined ? {} : { resumeActionId }),
            state: 'recovery',
            results: null,
            reason: 'native-source-update-interrupted-claim-reconciled',
          },
        };
        const conversation = await host.runtime.harness.conversation(
          Number(initial.history.original.conversationId) as ConversationId,
          host.context,
        );
        if (!conversation) return sessionRefusal('native-source-update-owner-unavailable');
        installSourceUpdateRecoveryWriter(host);
        const intentKey = `${intent.conversationId}\0${requestId}`;
        if (sourceUpdateRecoveryIntents.has(intentKey))
          return sessionRefusal('native-source-update-reconcile-already-armed');
        sourceUpdateRecoveryIntents.set(intentKey, intent);
        try {
          const submitted = await conversation.submit(
            {
              type: 'write',
              requestId,
              entry: { kind: resultKind, data: nativeSourceJson(intent.data) },
            },
            host.context,
          );
          const status = await submitted.status(host.context);
          sourceUpdateRecoveryIntents.delete(intentKey);
          return await host.runtime.adapter.transactionSyncQueued((tx) => {
            const history = readSourceUpdateActionHistoryInTx(tx, input.operation, actor);
            const terminal = chapterRecord(tx, 'entries', Number(status.entry));
            const retained = [history.initial, ...history.resumes].find(
              (item) => item?.id === claim.id,
            );
            if (
              !retained ||
              !isPlainObject(terminal) ||
              String(terminal.conversationId) !== intent.conversationId ||
              terminal.kind !== resultKind ||
              nativeSourceHash(terminal.data) !== nativeSourceHash(intent.data) ||
              sourceUpdateRecoveryHistoryHash({
                ...history,
                latest: retained,
                resumes: history.resumes.filter((item) => item.id <= retained.id),
              }) !== intent.historyHash
            )
              return sessionRefusal('native-source-update-reconcile-result-conflict');
            return projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor);
          });
        } finally {
          sourceUpdateRecoveryIntents.delete(intentKey);
        }
      };
      const owner = { packetHash: input.expectedPacketHash, promise: recover() };
      sourceUpdateReconciliations.set(key, owner);
      try {
        return await owner.promise;
      } finally {
        if (sourceUpdateReconciliations.get(key) === owner) sourceUpdateReconciliations.delete(key);
      }
    },
  };
}
