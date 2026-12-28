import { getPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import { assertQualifiedSourceReadsCurrent } from '../../../../fs/sourceObserver';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { assertNativeChapterSourceReceiptsCurrent } from '../../../nativeChapterSourceReceipt';
import { currentCommitSeq } from '@closure/pi-runtime-host/runtime/piDurable/hostFacts';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  executeNativeOperationTool,
  nativeSourceHash,
  nativeSourceJson,
} from '../../nativeOperationTool';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  assertNativeSourceUpdateCurrentInTx,
  type NativeSourceUpdateArtifact,
  readNativeSourceUpdateInTx,
  SOURCE_UPDATE_RESULT_KIND,
} from '../../sourceUpdateActions';
import { readSourceUpdateExtendedReceiptsInTx } from '../../sourceUpdateExtendedReceipt';
import {
  assertSourceUpdateFamilyRetiredInTx,
  readSourceUpdateActionHistoryInTx,
  SOURCE_UPDATE_RESUME_KIND,
  SOURCE_UPDATE_RESUME_RESULT_KIND,
  type SourceUpdateResumePlan,
} from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  readNativeSourceUpdateAxisCompletionsDetached,
  validateSourceUpdateRead,
} from '../readSelectors/detachedAxisCompletionsReader';
import type { ProjectHostState, SourceUpdateRecoveryIntent } from '../types/internalHostState';
import { sessionRefusal } from '../types/ownerGuards';
import type { NativeAxisCompletionPorts } from '../types/publicContracts';
import { parseAxisExtraction } from '@closure/desktop-agent';
import type { Json, PiNativeOperationRef } from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';

export function createSourceUpdateResumeAndPublish(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
) {
  const {
    actor,
    assertProject,
    ensureHost,
    exactOperationBindingInTx,
    nativeOwnerContext,
    now,
    options,
    projectPath,
    qualifySourceUpdateProducerInTx,
    readOperationSourceReceiptsInTx,
    sourceUpdateAdmissions,
    sourceUpdateAnswerInTx,
    sourceUpdateClaimInTx,
    sourceUpdateExecutions,
    sourceUpdatePublicationInTx,
    sourceUpdateRecoveryConfigHash,
    sourceUpdateRecoveryHistoryHash,
    sourceUpdateStepFamilyInTx,
  } = kernel;
  const { readConfiguredOriginInTx } = enhanced;
  const sourceUpdateResumePlanInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    packetHash: string,
  ): SourceUpdateResumePlan => {
    const original = assertNativeSourceUpdateCurrentInTx(tx, {
      operation,
      expectedPacketHash: packetHash,
      actor,
    });
    assertSourceUpdateFamilyRetiredInTx(tx, operation, actor);
    sourceUpdateRecoveryConfigHash(original.artifact);
    return {
      steps: original.artifact.packet.steps.map((step) => {
        const found = sourceUpdateStepFamilyInTx(tx, operation, original.artifact, step);
        let usable = false;
        if (found.answer) {
          try {
            parseAxisExtraction(found.answer.raw, step.axis);
            usable = true;
          } catch {
            /* A known settled but invalid response needs a distinct author attempt. */
          }
        }
        return {
          stepId: step.id,
          answerEntryId: usable ? found.answer!.entryId : null,
          retry: found.admitted && !usable,
        };
      }),
    };
  };
  // Arm only this closed native resume write. Its native submission/entry and
  // exact still-current plan are checked in the SDK's real commit transaction.
  const sourceUpdateResumeWriters = new WeakSet<object>();
  const sourceUpdateResumeIntents = new Map<
    string,
    { operation: PiNativeOperationRef; data: Record<string, unknown> }
  >();
  const installSourceUpdateResumeWriter = (host: ProjectHostState) => {
    if (sourceUpdateResumeWriters.has(host.runtime.adapter)) return;
    sourceUpdateResumeWriters.add(host.runtime.adapter);
    host.runtime.adapter.appendBeforeCommitHook((tx) => {
      for (const [requestId, intent] of sourceUpdateResumeIntents) {
        const original = readNativeSourceUpdateInTx(tx, { operation: intent.operation, actor });
        const row = tx.getSync<{ record: string; commit_seq: number }>(
          "SELECT e.record,e.commit_seq FROM entries e JOIN submissions s ON json_extract(s.record,'$.entry')=e.id WHERE s.conversation_id=? AND s.request_id=?",
          Number(original.conversationId),
          requestId,
        );
        if (!row) continue;
        if (host.runtime.services.isLatched())
          return sessionRefusal('native-source-update-resume-admission-latched');
        const entry: unknown = JSON.parse(row.record);
        if (
          !isPlainObject(entry) ||
          entry.kind !== SOURCE_UPDATE_RESUME_KIND ||
          nativeSourceHash(entry.data) !== nativeSourceHash(intent.data) ||
          row.commit_seq !== currentCommitSeq(tx)
        )
          return sessionRefusal('native-source-update-resume-write-conflict');
        const history = readSourceUpdateActionHistoryInTx(tx, intent.operation, actor);
        if (
          !history.latest ||
          history.latest.id !== entry.id ||
          history.latest.data.nonce !== intent.data.nonce ||
          history.terminal
        )
          return sessionRefusal('native-source-update-resume-write-not-owner');
        if (
          nativeSourceHash(
            sourceUpdateResumePlanInTx(tx, intent.operation, original.packetHash),
          ) !== nativeSourceHash(intent.data.plan)
        )
          return sessionRefusal('native-source-update-resume-plan-changed');
      }
    });
  };
  const sourceUpdateValidate =
    (artifact: NativeSourceUpdateArtifact, operation: PiNativeOperationRef) => async () =>
      validateSourceUpdateRead(
        artifact,
        operation,
        async (input) => {
          const host = await ensureHost();
          return host.runtime.adapter.transactionSyncQueued((tx) =>
            artifact.modelCapture
              ? readOperationSourceReceiptsInTx(
                  host,
                  tx,
                  input.operation,
                  input.expectedSourceRevisions,
                )
              : readSourceUpdateExtendedReceiptsInTx(tx, {
                  operation: input.operation,
                  actor,
                  projectPath,
                  qualifySourceUpdateProducerInTx,
                }),
          );
        },
        options.resolveExternalModel ?? resolveModel,
      );
  const readSourceUpdateAxisCompletions: NativeAxisCompletionPorts['readNativeSourceUpdateAxisCompletions'] =
    async (input, captureFinalRead) => {
      assertProject(input.operation.projectPath);
      const host = await ensureHost();
      return readNativeSourceUpdateAxisCompletionsDetached(
        input,
        actor,
        captureFinalRead,
        options.resolveExternalModel ?? resolveModel,
        (tx) => {
          if (
            host.closed ||
            host.runtime.services.isLatched() ||
            sourceUpdateExecutions.has(nativeSourceHash(input.operation)) ||
            sourceUpdateAdmissions.has(input.operation.sessionId)
          )
            return sessionRefusal('native-source-update-axis-read-in-progress');
          host.runtime.owner.guard(tx);
        },
        nativeOwnerContext(host),
      );
    };
  const assertSourceUpdateRecoveryInTx = (
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    packetHash: string,
  ) => {
    if (host.closed || host.runtime.services.isLatched())
      return sessionRefusal('native-source-update-reconcile-owner-unavailable');
    host.runtime.owner.guard(tx);
    if (
      sourceUpdateExecutions.has(nativeSourceHash(operation)) ||
      sourceUpdateAdmissions.has(operation.sessionId) ||
      host.activeTurns.size
    )
      return sessionRefusal('native-source-update-reconcile-in-progress');
    const plan = sourceUpdateResumePlanInTx(tx, operation, packetHash);
    const history = readSourceUpdateActionHistoryInTx(tx, operation, actor);
    const authority = history.original.binding.authority;
    if (!isPlainObject(authority) || !isPlainObject(authority.revisions))
      return sessionRefusal('native-source-update-reconcile-authority-unavailable');
    const revisions = authority.revisions as Record<string, string>;
    assertNativeChapterSourceReceiptsCurrent(
      projectPath,
      revisions,
      history.original.artifact.modelCapture
        ? readOperationSourceReceiptsInTx(host, tx, operation, revisions)
        : [],
    );
    return { history, plan, configHash: sourceUpdateRecoveryConfigHash(history.original.artifact) };
  };

  const sourceUpdateRecoveryIntents = new Map<string, SourceUpdateRecoveryIntent>();
  const sourceUpdateRecoveryWriters = new WeakSet<object>();
  const installSourceUpdateRecoveryWriter = (host: ProjectHostState) => {
    if (sourceUpdateRecoveryWriters.has(host.runtime.adapter)) return;
    sourceUpdateRecoveryWriters.add(host.runtime.adapter);
    host.runtime.adapter.appendBeforeCommitHook((tx) => {
      for (const intent of sourceUpdateRecoveryIntents.values()) {
        const row = tx.getSync<{ record: string; commit_seq: number }>(
          "SELECT e.record,e.commit_seq FROM entries e JOIN submissions s ON json_extract(s.record,'$.entry')=e.id WHERE s.conversation_id=? AND s.request_id=?",
          Number(intent.conversationId),
          intent.requestId,
        );
        if (!row || row.commit_seq !== currentCommitSeq(tx)) continue;
        const history = readSourceUpdateActionHistoryInTx(tx, intent.operation, actor);
        const entry: unknown = JSON.parse(row.record);
        if (
          !isPlainObject(entry) ||
          entry.kind !==
            (intent.data.resumeActionId === undefined
              ? SOURCE_UPDATE_RESULT_KIND
              : SOURCE_UPDATE_RESUME_RESULT_KIND) ||
          nativeSourceHash(entry.data) !== nativeSourceHash(intent.data) ||
          history.terminal?.id !== entry.id ||
          sourceUpdateRecoveryHistoryHash(history) !== intent.historyHash
        )
          return sessionRefusal('native-source-update-reconcile-write-conflict');
        const current = assertSourceUpdateRecoveryInTx(
          host,
          tx,
          intent.operation,
          history.original.packetHash,
        );
        if (
          current.configHash !== intent.configHash ||
          nativeSourceHash(current.plan) !== nativeSourceHash(intent.plan)
        )
          return sessionRefusal('native-source-update-reconcile-facts-changed');
        assertQualifiedSourceReadsCurrent(intent.qualifications);
      }
    });
  };
  const sourceUpdatePublish = async (
    host: ProjectHostState,
    operation: PiNativeOperationRef,
    artifact: NativeSourceUpdateArtifact,
    chapterId: string,
    enhanced?: { goalKey: string; candidateSha256: string },
  ) => {
    const producer = await host.runtime.adapter.transactionSyncQueued((tx) => {
      const current = sourceUpdateClaimInTx(tx, operation, nativeSourceHash(artifact), true);
      assertNativeSourceUpdateCurrentInTx(tx, {
        operation,
        actor,
        expectedPacketHash: current.original.packetHash,
      });
      if (enhanced) {
        const goal = readNativeEnhancedGoalState(tx, {
          operation,
          goalKey: enhanced.goalKey,
        })?.state;
        if (
          !goal ||
          goal.completed ||
          goal.stage === 'cancelled' ||
          goal.publication.status !== 'dispatching' ||
          goal.candidate?.hash !== enhanced.candidateSha256
        )
          return sessionRefusal('native-source-update-enhanced-candidate-not-dispatching');
      }
      const params = nativeSourceJson(
        sourceUpdatePublicationInTx(tx, operation, artifact, chapterId, enhanced),
      );
      const spec = artifact.worldManifest!;
      return {
        version: 1 as const,
        operation,
        conversationId: current.original.conversationId,
        requestId: operation.originalRequestId,
        role: 'source-update-world-generation',
        toolId: 'write_world_events',
        invocationKey: enhanced
          ? `world:${chapterId}:${enhanced.candidateSha256}`
          : `world:${chapterId}`,
        lineage: [operation],
        params,
        paramsHash: nativeSourceHash(params),
        manifestRevision: spec.manifestRevision ?? nativeSourceHash(spec),
        sourceUpdateSource: {
          version: 1,
          packetHash: current.original.packetHash,
          nonce: (current.claim.data as Record<string, unknown>).nonce,
          chapterId,
          ...(enhanced ? { enhanced } : {}),
        } as Json,
      };
    });
    const validateSource = sourceUpdateValidate(artifact, operation);
    return executeNativeOperationTool({
      adapter: host.runtime.adapter,
      authority: host.runtime.authority,
      services: host.runtime.services,
      actor,
      projectPath,
      producer,
      params: producer.params,
      validateSource,
      qualify: (tx) => {
        qualifySourceUpdateProducerInTx(tx, producer);
        sourceUpdateClaimInTx(tx, operation, nativeSourceHash(artifact), true);
        assertNativeSourceUpdateCurrentInTx(tx, {
          operation,
          actor,
          expectedPacketHash: nativeSourceHash(artifact),
        });
      },
      execute: async (occurrence) => {
        const writeWorldEvents = getPiDurableHostPorts().worldEventsWrite?.writeWorldEventsHandler;
        if (typeof writeWorldEvents !== 'function')
          throw new Error(
            'core-port-unregistered:piDurableHostPorts.worldEventsWrite.writeWorldEventsHandler',
          );
        const result = (await writeWorldEvents({
          params: producer.params as Record<string, unknown>,
          projectDir: projectPath,
          sessionId: operation.sessionId,
          abort: new AbortController().signal,
        })) as { output?: string; metadata?: Record<string, unknown> };
        const mutation = result.metadata?.nativeChapterSourceMutation;
        if (
          result.metadata?.ok !== true ||
          result.metadata.published !== true ||
          mutation === undefined
        )
          throw new Error(`native-source-update-publication-unconfirmed:${result.output}`);
        // The actual producer records progress before returning. The existing leaf
        // settles only when this receipt exactly equals that committed progress.
        return {
          ...result,
          metadata: {
            ...result.metadata,
            nativeLeafDisposition: {
              status: 'confirmed',
              evidence: {
                kind: 'native-chapter-source-mutation',
                version: 1,
                operation,
                occurrenceKey: occurrence.occurrenceKey,
                toolId: producer.toolId,
                paramsHash: producer.paramsHash,
                manifestRevision: producer.manifestRevision,
                mutation,
              },
            },
          },
        };
      },
    });
  };
  return {
    sourceUpdateResumePlanInTx,
    sourceUpdateResumeIntents,
    installSourceUpdateResumeWriter,
    sourceUpdateValidate,
    readSourceUpdateAxisCompletions,
    assertSourceUpdateRecoveryInTx,
    sourceUpdateRecoveryIntents,
    installSourceUpdateRecoveryWriter,
    sourceUpdatePublish,
  };
}
