import { readChapterSource } from '../../../../db/chapterChunkIndexer';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { SOURCE_UPDATE_ENHANCED_FIELDS } from '@closure/pi-runtime-host/runtime/sourceUpdates/sourceUpdateEnhancedConsumer';
import {
  readSourceUpdateStageState,
  runSourceUpdateStages,
  SOURCE_UPDATE_STAGE_ORDER,
} from '../../../sourceUpdates/sourceUpdateProducer';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { captureNativeSourceUpdateModelRetry } from '@closure/pi-runtime-host/runtime/piDurable/nativeModelRetry';
import { nativeSourceHash, nativeSourceJson } from '../../nativeOperationTool';
import {
  assertNativeSourceUpdateCurrentInTx,
  readNativeSourceUpdateInTx,
  SOURCE_UPDATE_CLAIM_KIND,
  SOURCE_UPDATE_RESULT_KIND,
  sourceUpdatePromptVariables,
} from '../../sourceUpdateActions';
import { projectNativeSourceUpdateInTx } from '../../sourceUpdateRead';
import {
  readSourceUpdateActionHistoryInTx,
  SOURCE_UPDATE_RESUME_KIND,
  SOURCE_UPDATE_RESUME_RESULT_KIND,
  type SourceUpdateResumePlan,
  sourceUpdateResumeRequestId,
} from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import {
  executeSourceUpdateExtendedReExtract,
  isExtendedStageSettledUnderOwnProjectDocReceipt,
  isWorldStageCurrentlyFresh,
} from './sourceUpdateExtendedExecution';
import { sessionRefusal } from '../types/ownerGuards';
import { loadAgentPrompt, parseAxisExtraction, renderTemplate } from '@closure/desktop-agent';
import type {
  PiNativeOperationOneShotInput,
  WorkbenchSourceUpdateView,
} from '@closure/shared-contracts';
import type { ConversationId } from '@earendil-works/pi-durable';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';
import type { ProjectHostState } from '../types/internalHostState';

export async function executeSourceUpdateRun(params: {
  deps: DomainPortsDeps;
  host: ProjectHostState;
  input: Parameters<NonNullable<DialogueHostAllPorts['startNativeSourceUpdate']>>[0];
  original: ReturnType<typeof readSourceUpdateActionHistoryInTx>['original'];
  initial: {
    plan?: SourceUpdateResumePlan;
    previousResultEntryId?: string;
  };
  nonce: string;
  key: string;
  owner: {
    nonce: string;
    packetHash: string;
    resumeActionId?: string;
    plan?: SourceUpdateResumePlan;
    retryCapture?: PiNativeOperationOneShotInput['modelRetryCapture'];
    promise?: Promise<WorkbenchSourceUpdateView>;
  };
  validate: () => Promise<void>;
}): Promise<WorkbenchSourceUpdateView> {
  const { deps, host, input, original, initial, nonce, key, owner, validate } = params;
  const { actor, late, projectPath, sourceUpdateAnswerInTx, sourceUpdateClaimInTx } = deps.kernel;
  const { enhancedDecisionLifetime } = deps.enhanced;
  const {
    buildEnhancedWorldConsumer,
    installSourceUpdateResumeWriter,
    sourceUpdatePublish,
    sourceUpdateResumeIntents,
  } = deps.workflow;
  const conversation = await host.runtime.harness.conversation(
    Number(original.conversationId) as ConversationId,
    host.context,
  );
  if (!conversation) return sessionRefusal('native-source-update-owner-unavailable');
  if (input.resumeActionId !== undefined) {
    const requestId = sourceUpdateResumeRequestId(input.resumeActionId);
    const data = {
      version: 1,
      operation: input.operation,
      packetHash: original.packetHash,
      inputEntryId: String(original.entry.id),
      nonce,
      resumeActionId: input.resumeActionId,
      previousResultEntryId: initial.previousResultEntryId,
      plan: initial.plan,
    };
    installSourceUpdateResumeWriter(host);
    if (sourceUpdateResumeIntents.has(requestId))
      return sessionRefusal('native-source-update-resume-already-armed');
    sourceUpdateResumeIntents.set(requestId, { operation: input.operation, data });
    try {
      const submitted = await conversation.submit(
        {
          type: 'write',
          requestId,
          entry: { kind: SOURCE_UPDATE_RESUME_KIND, data: nativeSourceJson(data) },
        },
        host.context,
      );
      const status = await submitted.status(host.context);
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        const claim = sourceUpdateClaimInTx(tx, input.operation, original.packetHash, true);
        const history = readSourceUpdateActionHistoryInTx(tx, input.operation, actor);
        if (
          history.latest?.id !== status.entry ||
          nativeSourceHash(claim.claim.data) !== nativeSourceHash(data)
        )
          return sessionRefusal('native-source-update-resume-committed-owner-mismatch');
      });
    } finally {
      sourceUpdateResumeIntents.delete(requestId);
    }
    const retrySteps = initial
      .plan!.steps.filter((item) => item.retry)
      .map(
        (item) =>
          original.artifact.packet.steps.find((step) => step.id === item.stepId)!.invocationKey,
      );
    if (retrySteps.length)
      owner.retryCapture = captureNativeSourceUpdateModelRetry({
        projectPath,
        rootInvocationKey: input.operation.sessionId,
        resumeActionId: input.resumeActionId,
        stepKeys: retrySteps,
      });
  } else {
    const existing = await host.runtime.adapter.transactionSyncQueued((tx) =>
      tx.getSync(
        "SELECT 1 FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? LIMIT 1",
        Number(original.conversationId),
        SOURCE_UPDATE_CLAIM_KIND,
      ),
    );
    if (existing)
      return host.runtime.adapter.transactionSyncQueued((tx) =>
        projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor),
      );
    const submitted = await conversation.submit(
      {
        type: 'write',
        requestId: `source-update-claim:${input.operation.originalRequestId}`,
        entry: {
          kind: SOURCE_UPDATE_CLAIM_KIND,
          data: nativeSourceJson({
            version: 1,
            operation: input.operation,
            packetHash: original.packetHash,
            inputEntryId: String(original.entry.id),
            nonce,
          }),
        },
      },
      host.context,
    );
    await submitted.status(host.context);
  }
  await host.runtime.adapter.transactionSyncQueued((tx) => {
    sourceUpdateClaimInTx(tx, input.operation, original.packetHash, true);
    assertNativeSourceUpdateCurrentInTx(tx, { ...input, actor });
  });
  let state: 'completed' | 'recovery' | 'stopped' | 'blocked' = 'completed';
  let results: unknown;
  let reason: string | undefined;
  let stageError: unknown;
  try {
    const stageResults: Array<
      Awaited<ReturnType<typeof runSourceUpdateStages>>[number] & { qualification?: unknown }
    > = [];
    results = stageResults;
    const reExtractedChapterIds = new Set<string>();
    const worldVerifiedEpisodes = new Set<string>();
    const worldSimSettledSkippedEpisodes = new Set<string>();
    for (const stage of SOURCE_UPDATE_STAGE_ORDER.filter((item) =>
      original.artifact.packet.stages.includes(item),
    ))
      for (const selectedStage of original.artifact.packet.selections) {
        const executeStage = async () => {
          await validate();
          await host.runtime.adapter.transactionSyncQueued((tx) => {
            sourceUpdateClaimInTx(tx, input.operation, original.packetHash, true);
            assertNativeSourceUpdateCurrentInTx(tx, { ...input, actor });
          });
          if (
            stage !== 'world' &&
            original.artifact.packet.stages.includes('world') &&
            !(
              worldVerifiedEpisodes.has(selectedStage.episodeId) &&
              reExtractedChapterIds.has(selectedStage.chapterId)
            )
          ) {
            const current = await readSourceUpdateStageState(
              projectPath,
              original.artifact.packet.work.registryId,
              [selectedStage.episodeId],
            );
            if (current[0]?.world.status !== 'current')
              return [
                {
                  episodeId: selectedStage.episodeId,
                  stage,
                  outcome: 'failed' as const,
                  detail: 'required-world-stage-not-current',
                  qualification: current[0]?.world,
                },
              ];
          }
          const stageResult = await runSourceUpdateStages(
            projectPath,
            original.artifact.packet.work.registryId,
            {
              episodeIds: [selectedStage.episodeId],
              stages: [stage],
              deps: {
                chapterReindex: { resolveModel: () => null },
                runExtendedStage: async (request) => {
                  if (
                    request.projectPath !== projectPath ||
                    request.projectId !== original.artifact.packet.work.registryId ||
                    request.episodeId !== selectedStage.episodeId
                  )
                    return sessionRefusal('native-source-update-stage-target-mismatch');
                  if (request.stage === 'world-sim') {
                    const { runWorldSimTickForSourceUpdate } = await import(
                      '../../../../ipc/worldSimV2Ipc'
                    );
                    const simRes = await runWorldSimTickForSourceUpdate({
                      projectPath,
                      projectId: request.projectId,
                      episodeId: request.episodeId,
                      ...(request.signal ? { signal: request.signal } : {}),
                    });
                    if (!simRes.ok) {
                      return { ok: false, detail: simRes.error ?? 'world-sim tick failed' };
                    }
                    if (simRes.skipped) {
                      worldSimSettledSkippedEpisodes.add(request.episodeId);
                      return { ok: true, detail: simRes.detail ?? 'world-sim skipped' };
                    }
                    return { ok: true, detail: `world-sim tick (${simRes.tickId ?? 'ok'})` };
                  }
                  const targetChapterId = request.chapterId ?? selectedStage.chapterId;
                  if (reExtractedChapterIds.has(targetChapterId)) {
                    return { ok: true, detail: `${request.stage} merged re-extract` };
                  }
                  const worldAlreadyFresh = await isWorldStageCurrentlyFresh(
                    projectPath,
                    original.artifact.packet.work.registryId,
                    selectedStage.episodeId,
                    original.artifact,
                  );
                  const extendedRes = await executeSourceUpdateExtendedReExtract({
                    deps,
                    host,
                    operation: input.operation,
                    artifact: original.artifact,
                    packetHash: original.packetHash,
                    conversationId: original.conversationId,
                    nonce,
                    stage: request.stage,
                    chapterId: targetChapterId,
                    episodeId: selectedStage.episodeId,
                    ...(request.signal ? { signal: request.signal } : {}),
                    validate,
                    worldAlreadyFresh,
                  });
                  if (extendedRes.ok) reExtractedChapterIds.add(targetChapterId);
                  return extendedRes;
                },
                runWorldExtraction: async (request) => {
                  if (
                    request.projectPath !== projectPath ||
                    request.projectId !== original.artifact.packet.work.registryId ||
                    request.episodeIds.length !== 1
                  )
                    return sessionRefusal('native-source-update-stage-target-mismatch');
                  const selected = original.artifact.packet.selections.find(
                    (item) => item.episodeId === request.episodeIds[0],
                  );
                  if (!selected)
                    return sessionRefusal('native-source-update-stage-target-mismatch');
                  if (original.artifact.modelCapture?.enhancedGeneration) {
                    // P2 cleanup: execute runNativeEnhancedGoal once (reusing frozen materials on resume).
                    const prepared = await buildEnhancedWorldConsumer(
                      host,
                      input.operation,
                      selected.chapterId,
                      enhancedDecisionLifetime.signal,
                    );
                    const saved = await host.runtime.adapter.transactionSyncQueued((tx) =>
                      readNativeEnhancedGoalState(tx, prepared.ref),
                    );
                    const materials =
                      saved?.state.input?.materials ??
                      (await Promise.all(
                        selected.sourceRefs.map(async (source) => {
                          const material = await prepared.readMaterial(source);
                          return { source: material.source, text: material.text };
                        }),
                      ));
                    const result = await late.ports.runNativeEnhancedGoal!(
                      {
                        ref: prepared.ref,
                        family: 'world-extraction',
                        role: 'source-update-world',
                        fields: SOURCE_UPDATE_ENHANCED_FIELDS,
                        materials,
                        abort: enhancedDecisionLifetime.signal,
                        validateSource: prepared.validateSource,
                      },
                      prepared.consumer,
                    );
                    if (!result.view.completed)
                      throw new Error('native-source-update-enhanced-goal-pending');
                    await validate();
                    return;
                  }
                  for (const step of original.artifact.packet.steps.filter(
                    (item) => item.chapterId === selected.chapterId,
                  )) {
                    await validate();
                    await host.runtime.adapter.transactionSyncQueued((tx) =>
                      sourceUpdateClaimInTx(tx, input.operation, original.packetHash, true),
                    );
                    const prompt = await loadAgentPrompt(`event-extractor-${step.axis}`);
                    const prose = readChapterSource(projectPath, selected.chapterId);
                    if (prose === undefined)
                      return sessionRefusal('native-source-update-chapter-unavailable');
                    const user = renderTemplate(
                      prompt.userTemplate,
                      sourceUpdatePromptVariables(
                        prose,
                        selected.episodeId,
                        original.artifact.basis,
                        original.artifact.annotationIdentities,
                      ),
                    );
                    const planned = owner.plan?.steps.find((item) => item.stepId === step.id);
                    if (planned?.answerEntryId) {
                      const retained = await host.runtime.adapter.transactionSyncQueued((tx) =>
                        sourceUpdateAnswerInTx(tx, input.operation, original.artifact, step),
                      );
                      if (!retained || retained.entryId !== planned.answerEntryId)
                        return sessionRefusal('native-source-update-retained-answer-changed');
                      parseAxisExtraction(retained.raw, step.axis, prose);
                      continue;
                    }
                    await late.ports.runNativeOperationOneShot!({
                      operation: input.operation,
                      source: 'source-update',
                      invocationKey: step.invocationKey,
                      attempt: 1,
                      role: step.role,
                      systemPrompt: prompt.system,
                      userContent: user,
                      ...(planned?.retry ? { modelRetryCapture: owner.retryCapture } : {}),
                    });
                    const answered = await host.runtime.adapter.transactionSyncQueued((tx) =>
                      sourceUpdateAnswerInTx(tx, input.operation, original.artifact, step),
                    );
                    if (!answered)
                      return sessionRefusal('native-source-update-step-answer-missing');
                    parseAxisExtraction(answered.raw, step.axis, prose);
                  }
                  await sourceUpdatePublish(
                    host,
                    input.operation,
                    original.artifact,
                    selected.chapterId,
                  );
                  await validate();
                },
              },
            },
          );
          await validate();
          const qualification = await readSourceUpdateStageState(
            projectPath,
            original.artifact.packet.work.registryId,
            [selectedStage.episodeId],
          );
          if (stage === 'world' && qualification[0]?.world.status === 'current') {
            worldVerifiedEpisodes.add(selectedStage.episodeId);
          }
          const worldSimLegitimatelySkipped =
            stage === 'world-sim' && worldSimSettledSkippedEpisodes.has(selectedStage.episodeId);
          const extendedSettledUnderOwnReceipt = isExtendedStageSettledUnderOwnProjectDocReceipt({
            stage,
            reExtracted: reExtractedChapterIds.has(selectedStage.chapterId),
            qualification: qualification[0],
            stageResult,
          });
          if (
            qualification[0]?.[stage].status !== 'current' &&
            !worldSimLegitimatelySkipped &&
            !extendedSettledUnderOwnReceipt
          ) {
            state = 'blocked';
            reason = `${selectedStage.episodeId}:${stage}:${qualification[0]?.[stage].status ?? 'unavailable'}`;
          }
          return stageResult.map((item) => ({
            ...item,
            qualification: qualification[0]?.[stage],
          }));
        };
        const needsOuterProjectLock = stage === 'summary' || stage === 'index';
        const landed = await (needsOuterProjectLock
          ? withProjectLock(projectPath, executeStage)
          : executeStage());
        stageResults.push(...landed);
        if (landed.some((item) => !['rebuilt', 'current-reused'].includes(item.outcome)))
          throw new Error(
            `native-source-update-stage-not-settled:${selectedStage.episodeId}:${stage}`,
          );
      }
    results = stageResults;
    const outcomes = results as { outcome: string }[];
    if (outcomes.some((item) => !['rebuilt', 'current-reused'].includes(item.outcome)))
      state = 'recovery';
  } catch (error) {
    stageError = error;
    state = 'recovery';
    reason = error instanceof Error ? error.message : String(error);
  }
  // Close the stage claim without depending on child history projection; preserve original failure.
  const cancelled = await host.runtime.adapter.transactionSyncQueued((tx) => {
    const current = readNativeSourceUpdateInTx(tx, { operation: input.operation, actor });
    const authority = tx.getSync<{ actor: string; project_path: string; cancelled: number }>(
      "SELECT actor,project_path,cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
      current.conversationId,
    );
    if (!authority || authority.actor !== actor || authority.project_path !== projectPath)
      return sessionRefusal('native-source-update-history-authority-unavailable');
    return authority.cancelled;
  });
  if (cancelled) state = 'stopped';
  const result = await conversation.submit(
    {
      type: 'write',
      requestId:
        input.resumeActionId === undefined
          ? `source-update-result:${input.operation.originalRequestId}`
          : sourceUpdateResumeRequestId(input.resumeActionId) + ':result',
      entry: {
        kind:
          input.resumeActionId === undefined
            ? SOURCE_UPDATE_RESULT_KIND
            : SOURCE_UPDATE_RESUME_RESULT_KIND,
        data: nativeSourceJson({
          version: 1,
          operation: input.operation,
          packetHash: original.packetHash,
          nonce,
          ...(input.resumeActionId === undefined ? {} : { resumeActionId: input.resumeActionId }),
          state,
          results: results ?? null,
          ...(reason ? { reason } : {}),
        }),
      },
    },
    host.context,
  );
  await result.status(host.context);
  try {
    return await host.runtime.adapter.transactionSyncQueued((tx) =>
      projectNativeSourceUpdateInTx(tx, { operation: input.operation }, actor),
    );
  } catch (error) {
    if (stageError !== undefined)
      throw new Error(error instanceof Error ? error.message : String(error), {
        cause: { stageError, projectionError: error },
      });
    throw error;
  }
}
