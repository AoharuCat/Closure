import { getLogger } from '@closure/shell-core/logger';
import { readChapterSource } from '../../../../db/chapterChunkIndexer';
import { latestWorldGeneration } from '../../../../db/worldStateRepository';
import type { NativeChapterSourceOccurrenceRow } from '../../../nativeChapterSourceReceipt';
import { createSourceUpdateEnhancedConsumer } from '@closure/pi-runtime-host/runtime/sourceUpdates/sourceUpdateEnhancedConsumer';
import { consumeNativeEnhancedAttempt } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedAttempts';
import { readNativeEnhancedChapterMaterial } from '../../nativeEnhancedChapter';
import {
  nativeEnhancedGoalId,
  readNativeEnhancedGoalState,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeSourceHash,
  nativeSourceJson,
  nativeToolSessionId,
  parseNativeToolProducer,
} from '../../nativeOperationTool';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { readNativeSourceUpdateInTx, sourceUpdatePromptVariables } from '../../sourceUpdateActions';
import { readSourceUpdateActionHistoryInTx } from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import type { ProjectHostState } from '../types/internalHostState';
import {
  extractJson,
  loadAgentPrompt,
  parseAxisExtraction,
  renderTemplate,
} from '@closure/desktop-agent';
import type {
  Json,
  PiNativeEnhancedGoalRunInput,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';
import type { createSourceUpdateResumeAndPublish } from './sourceUpdateResumeAndPublish';

const logger = getLogger();

export function createEnhancedWorldConsumer(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
  deps: {
    sourceUpdateValidate: ReturnType<
      typeof createSourceUpdateResumeAndPublish
    >['sourceUpdateValidate'];
    sourceUpdatePublish: ReturnType<
      typeof createSourceUpdateResumeAndPublish
    >['sourceUpdatePublish'];
  },
) {
  const {
    actor,
    exactOperationBindingInTx,
    late,
    now,
    projectPath,
    qualifySourceUpdateProducerInTx,
    readOperationSourceReceiptsInTx,
    sourceUpdateAnswerInTx,
    sourceUpdateClaimInTx,
    sourceUpdateExecutions,
    sourceUpdatePublicationInTx,
    sourceUpdateRecoveryConfigHash,
    sourceUpdateRecoveryHistoryHash,
  } = kernel;
  const { selectedRoleCall } = enhanced;
  const { sourceUpdateValidate, sourceUpdatePublish } = deps;
  const buildEnhancedWorldConsumer = async (
    host: ProjectHostState,
    operation: PiNativeOperationRef,
    chapterId: string,
    signal: AbortSignal,
  ) => {
    const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
      readNativeSourceUpdateInTx(tx, { operation, actor }),
    );
    const artifact = original.artifact,
      ref = { operation, goalKey: `world:${chapterId}` };
    const parseCompleteAxis = (
      text: string,
      axis: Parameters<typeof parseAxisExtraction>[1],
      prose: string,
    ) => {
      const raw = JSON.parse(extractJson(text));
      if (
        !isPlainObject(raw) ||
        !Number.isInteger(raw.storyTime) ||
        typeof raw.title !== 'string' ||
        !raw.title.length ||
        !Array.isArray(raw.subjects) ||
        !Array.isArray(raw.patches)
      )
        throw new Error('native-source-update-enhanced-axis-incomplete');
      return nativeSourceJson(parseAxisExtraction(text, axis, prose));
    };
    const selected = artifact.packet.selections.find((item) => item.chapterId === chapterId);
    if (!selected || !artifact.modelCapture?.enhancedGeneration)
      throw new Error('native-source-update-enhanced-original-unavailable');
    const validateSource = sourceUpdateValidate(artifact, operation);
    const readMaterial = async (
      source: PiNativeEnhancedGoalRunInput['materials'][number]['source'],
    ) => {
      signal.throwIfAborted();
      await validateSource();
      if (!selected.sourceRefs.some((ref) => nativeSourceHash(ref) === nativeSourceHash(source)))
        throw new Error('native-source-update-material-outside-selection');
      const material = await readNativeEnhancedChapterMaterial({ ref, source });
      await validateSource();
      return material;
    };
    const readPublication = async (
      data: Readonly<Record<string, Json>>,
      candidateSha256: string,
      receipt?: Json,
    ) => {
      signal.throwIfAborted();
      const observed = await host.runtime.adapter.transactionSyncQueued((tx) => {
        exactOperationBindingInTx(host, tx, operation, 'history');
        const spec = artifact.worldManifest!;
        const invocationKey = `world:${chapterId}:${candidateSha256}`;
        const sessionId = `native-operation-tool:${original.conversationId}:${operation.originalRequestId}:source-update-world-generation:write_world_events:${invocationKey}`;
        const row = tx.getSync<NativeChapterSourceOccurrenceRow>(
          'SELECT occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,authority_json,evidence_json,result_json FROM closure_pi_occurrences WHERE occurrence_key=?',
          `${sessionId}:leaf`,
        );
        if (!row || row.status !== 'confirmed' || !row.result_json || row.session_id !== sessionId)
          return undefined;
        const authority = JSON.parse(row.authority_json ?? 'null');
        const producer = parseNativeToolProducer(
          authority?.revisions?.[NATIVE_TOOL_PRODUCER_REVISION],
        );
        qualifySourceUpdateProducerInTx(tx, producer);
        if (
          nativeToolSessionId(producer) !== sessionId ||
          nativeSourceHash(producer.operation) !== nativeSourceHash(operation) ||
          producer.paramsHash !== row.params_hash ||
          producer.manifestRevision !== (spec.manifestRevision ?? nativeSourceHash(spec))
        )
          throw new Error('native-source-update-enhanced-receipt-mismatch');
        const result = JSON.parse(row.result_json) as Json;
        if (receipt !== undefined && nativeSourceHash(receipt) !== nativeSourceHash(result))
          return undefined;
        const params = sourceUpdatePublicationInTx(tx, operation, artifact, chapterId, {
          goalKey: ref.goalKey,
          candidateSha256,
        });
        if (
          nativeSourceHash(producer.params) !== nativeSourceHash(params) ||
          nativeSourceHash(data) !== candidateSha256
        )
          return undefined;
        return { result, params };
      });
      if (!observed) return { status: 'unknown' as const };
      const metadata = isPlainObject(observed.result) ? observed.result.metadata : undefined;
      const actual = latestWorldGeneration(artifact.packet.work.registryId, selected.episodeId);
      if (
        !isPlainObject(metadata) ||
        metadata.ok !== true ||
        metadata.published !== true ||
        metadata.generationStatus !== 'published' ||
        !actual ||
        actual.status !== 'published' ||
        metadata.generation !== actual.generation ||
        metadata.episodeId !== selected.episodeId ||
        nativeSourceHash(actual.recipe) !== nativeSourceHash(observed.params.generation.recipe) ||
        nativeSourceHash(actual.axisOutcomes) !==
          nativeSourceHash(observed.params.generation.axisOutcomes)
      )
        return { status: 'unknown' as const };
      await validateSource();
      return { status: 'confirmed' as const, receipt: observed.result };
    };
    const consumer = createSourceUpdateEnhancedConsumer({
      readMaterial,
      executeTool: async () => {
        throw new Error('native-source-update-original-tool-manifest-empty');
      },
      runAxisNormal: async (attempt) => {
        signal.throwIfAborted();
        await validateSource();
        const state = await host.runtime.adapter.transactionSyncQueued(
          (tx) => readNativeEnhancedGoalState(tx, ref)?.state,
        );
        if (!state) throw new Error('native-source-update-enhanced-goal-unavailable');
        const data: Record<string, Json> = {};
        let member: PiNativeOperationRef | undefined;
        for (const step of artifact.packet.steps.filter((item) => item.chapterId === chapterId)) {
          const prompt = await loadAgentPrompt(`event-extractor-${step.axis}`),
            prose = readChapterSource(projectPath, chapterId);
          if (prose === undefined) throw new Error('native-source-update-chapter-unavailable');
          const user = renderTemplate(
            prompt.userTemplate,
            sourceUpdatePromptVariables(
              prose,
              selected.episodeId,
              artifact.basis,
              artifact.annotationIdentities,
            ),
          );
          const initial = state.normalAttempts === 1 && attempt.strategy === 'normal';
          const planned = initial
            ? sourceUpdateExecutions
                .get(nativeSourceHash(operation))
                ?.plan?.steps.find((item) => item.stepId === step.id)
            : undefined;
          if (planned?.answerEntryId) {
            const answer = await host.runtime.adapter.transactionSyncQueued((tx) =>
              sourceUpdateAnswerInTx(tx, operation, artifact, step),
            );
            if (!answer || answer.entryId !== planned.answerEntryId)
              throw new Error('native-source-update-retained-answer-changed');
            try {
              data[step.axis] = parseCompleteAxis(answer.raw, step.axis, prose);
            } catch (err) {
              logger.warn(
                {
                  chapterId,
                  axis: step.axis,
                  reason: err instanceof Error ? err.message : String(err),
                },
                'enhanced-world: retained axis extraction parse failed',
              );
              return { kind: 'failed' };
            }
            const mapping = await host.runtime.adapter.transactionSyncQueued((tx) =>
              tx.getSync<{ business_id: string; request_id: string }>(
                `SELECT m.business_id,b.request_id FROM entries e JOIN closure_pi_session_map m ON m.conversation_id=CAST(e.conversation_id AS TEXT) JOIN closure_pi_bindings b ON b.conversation_id=m.conversation_id WHERE e.id=? AND m.project_path=? LIMIT 1`,
                Number(answer.entryId),
                projectPath,
              ),
            );
            if (!mapping) throw new Error('native-source-update-retained-operation-unavailable');
            member = {
              projectPath,
              sessionId: mapping.business_id,
              originalRequestId: mapping.request_id,
            };
            continue;
          }
          const answer = initial
            ? await late.ports.runNativeOperationOneShot!({
                operation,
                source: 'source-update',
                invocationKey: step.invocationKey,
                attempt: 1,
                role: step.role,
                systemPrompt: prompt.system,
                userContent: user,
                abort: signal,
                ...(planned?.retry
                  ? {
                      modelRetryCapture: sourceUpdateExecutions.get(nativeSourceHash(operation))
                        ?.retryCapture,
                    }
                  : {}),
              })
            : await selectedRoleCall(
                host,
                {
                  operation,
                  source: 'source-update-enhanced-normal',
                  invocationKey: `${nativeEnhancedGoalId(ref)}:${state.normalAttempts}:${step.axis}`,
                  attempt: 1,
                  role: step.role,
                  systemPrompt: prompt.system,
                  userContent: user,
                  abort: signal,
                  validateSource,
                },
                {
                  kind: 'operation',
                  operation,
                  role: step.role,
                  ...(attempt.attempt
                    ? {
                        enhanced: consumeNativeEnhancedAttempt(
                          attempt.attempt,
                          operation,
                          step.role,
                        ),
                      }
                    : {}),
                },
              );
          signal.throwIfAborted();
          try {
            data[step.axis] = parseCompleteAxis(answer.content, step.axis, prose);
          } catch (err) {
            logger.warn(
              {
                chapterId,
                axis: step.axis,
                reason: err instanceof Error ? err.message : String(err),
              },
              'enhanced-world: axis extraction parse failed',
            );
            return { kind: 'failed' };
          }
          member = answer.operation;
        }
        return { kind: 'candidate', data, ...(member ? { operation: member } : {}) };
      },
      publish: async ({ candidateSha256 }) =>
        nativeSourceJson(
          await sourceUpdatePublish(host, operation, artifact, chapterId, {
            goalKey: ref.goalKey,
            candidateSha256,
          }),
        ),
      validatePublished: async ({ data, receipt }) =>
        (await readPublication(data, nativeSourceHash(data), receipt)).status === 'confirmed',
      reconcilePublication: ({ data, candidateSha256 }) => readPublication(data, candidateSha256),
      preparePublishedRevision: async ({ data, candidateSha256, receipt }) =>
        (await readPublication(data, candidateSha256, receipt)).status === 'confirmed',
    });
    consumer.continueAfterCompleted = async () => {
      const state = await host.runtime.adapter.transactionSyncQueued(
        (tx) => readNativeEnhancedGoalState(tx, ref)?.state,
      );
      const history = await host.runtime.adapter.transactionSyncQueued((tx) =>
        readSourceUpdateActionHistoryInTx(tx, operation, actor),
      );
      if (state?.completed && history.terminal?.data.state === 'recovery')
        await late.ports.startNativeSourceUpdate!({
          operation,
          expectedPacketHash: original.packetHash,
          resumeActionId: `enhanced:${nativeEnhancedGoalId(ref)}:${state.continueActionIds.at(-1)}`,
        });
    };
    return { ref, consumer, validateSource, readMaterial, selected };
  };
  return buildEnhancedWorldConsumer;
}
