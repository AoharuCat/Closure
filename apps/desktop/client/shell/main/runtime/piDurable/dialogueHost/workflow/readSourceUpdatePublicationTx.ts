import type { DerivedAxisUsageNativeCompletions } from '../../../../db/derivedAxisUsage';
import { latestWorldGeneration } from '../../../../db/worldStateRepository';
import { resolveProjectWorkIdentity } from '../../../../fs/sourceObserver';
import {
  type NativeChapterSourceOccurrenceRow,
  readNativeChapterSourceReceiptsInTx,
} from '../../../nativeChapterSourceReceipt';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeSourceHash,
  nativeToolSessionId,
  parseNativeToolProducer,
} from '../../nativeOperationTool';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { readNativeSourceUpdateInTx, sourceUpdateOperation } from '../../sourceUpdateActions';
import {
  assertSourceUpdateFamilyRetiredInTx,
  readSourceUpdateActionHistoryInTx,
} from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { ProjectHostState } from '../types/internalHostState';
import { permitsNativeMode, sessionRefusal } from '../types/ownerGuards';
import {
  chapterReadEligibility,
  type NativeReadContext,
  type PiNativeOperationRef,
  type SourceRef,
  worldPatchAxisSchema,
} from '@closure/shared-contracts';
import { createHash } from 'node:crypto';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { HostEnhancedAndChapterSupport } from '../support/createEnhancedAndChapterSupport';

export function createReadSourceUpdatePublicationTx(
  kernel: HostKernel,
  enhanced: HostEnhancedAndChapterSupport,
) {
  const {
    actor,
    nativeOwnerContext,
    nativeOwnerReaders,
    projectPath,
    qualifySourceUpdateProducerInTx,
  } = kernel;
  const { chapterRecord } = enhanced;

  return function readPublicationInTx(
    host: ProjectHostState,
    tx: BetterSqliteTransactionContext,
    currentContext: {
      workId: string;
      h: NativeReadContext['h'];
      presentationOrder: { orderedEpisodeIds: readonly string[] };
    },
    params: {
      expectedGeneration: { readonly episodeId: string; readonly generation: number };
      authorInput:
        | {
            expectedSource: SourceRef;
            episodeId: string;
            generation: number;
          }
        | undefined;
      work: import('../../../../db/narrativeReadQualification').NarrativeReadWork | undefined;
      nativeRead: { operation: PiNativeOperationRef } | undefined;
    },
  ) {
    const { expectedGeneration, authorInput, work, nativeRead } = params;
    const readers = nativeOwnerReaders,
      context = nativeOwnerContext(host);
    const identity = resolveProjectWorkIdentity(projectPath);
    if (!identity.ok || currentContext.workId !== identity.identity.workId)
      return sessionRefusal('native-publication-read-work-mismatch');
    work?.charge('sourceReads');
    const generation = latestWorldGeneration(
      identity.identity.registryId,
      expectedGeneration.episodeId,
    );
    if (
      !generation ||
      generation.status !== 'published' ||
      generation.generation !== expectedGeneration.generation
    )
      return sessionRefusal('native-publication-read-generation-changed');
    const detail = generation.recipe?.detail;
    if (
      generation.recipe?.taskType !== 'extraction' ||
      !isPlainObject(detail) ||
      detail.purpose !== 'source-update' ||
      typeof detail.actionId !== 'string'
    )
      return sessionRefusal('native-publication-read-publisher-unavailable');
    const publisher = sourceUpdateOperation(projectPath, detail.actionId);
    if (nativeRead && nativeSourceHash(publisher) === nativeSourceHash(nativeRead.operation))
      return sessionRefusal('native-publication-read-distinct-query-required');
    work?.charge('sourceReads');
    const source = readNativeSourceUpdateInTx(tx, { operation: publisher, actor });
    const current = source;
    // A supplies historical accepted evidence. Its present read policy still
    // applies; its old execution input/model/cancel clocks are not renewed.
    work?.charge('sourceReads');
    const readPolicy = tx.getSync<{
      actor: string;
      project_path: string;
      permissions_json: string;
    }>(
      "SELECT actor,project_path,permissions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
      source.conversationId,
    );
    const permissions: unknown = readPolicy && JSON.parse(readPolicy.permissions_json);
    if (
      !readPolicy ||
      readPolicy.actor !== actor ||
      readPolicy.project_path !== projectPath ||
      !Array.isArray(permissions) ||
      !permissions.every((item) => typeof item === 'string') ||
      !permitsNativeMode(permissions, 'readonly')
    )
      return sessionRefusal('native-publication-read-publisher-read-denied');
    work?.charge('sourceReads');
    readers.exactOperationBindingInTx(context, tx, publisher, 'history');
    work?.charge('sourceReads');
    const history = readSourceUpdateActionHistoryInTx(tx, publisher, actor);
    if (history.terminal?.data.state !== 'completed')
      return sessionRefusal('native-publication-read-publisher-uncompleted');
    work?.charge('sourceReads');
    assertSourceUpdateFamilyRetiredInTx(tx, publisher, actor);
    const selections = current.artifact.packet.selections.filter(
      (item) => item.episodeId === expectedGeneration.episodeId,
    );
    if (
      selections.length !== 1 ||
      nativeSourceHash(current.artifact.packet.work) !== nativeSourceHash(identity.identity)
    )
      return sessionRefusal('native-publication-read-selection-mismatch');
    const selected = selections[0],
      chapterId = selected.chapterId;
    const ordinal = currentContext.presentationOrder.orderedEpisodeIds.indexOf(selected.episodeId);
    if (!chapterReadEligibility(currentContext.h, ordinal).eligible)
      return sessionRefusal('native-publication-read-outside-scope');
    const steps = current.artifact.packet.steps.filter((step) => step.chapterId === chapterId);
    if (!current.artifact.modelCapture || steps.length !== worldPatchAxisSchema.options.length)
      return sessionRefusal('native-publication-read-answer-family-unavailable');
    const enhancedProof =
      detail.enhancedCandidate === undefined
        ? undefined
        : isPlainObject(detail.enhancedCandidate) &&
            detail.enhancedCandidate.goalKey === `world:${chapterId}` &&
            typeof detail.enhancedCandidate.candidateSha256 === 'string'
          ? {
              goalKey: detail.enhancedCandidate.goalKey as string,
              candidateSha256: detail.enhancedCandidate.candidateSha256,
            }
          : sessionRefusal('native-publication-read-enhanced-provenance-invalid');
    if (enhancedProof) {
      const goal = readNativeEnhancedGoalState(tx, {
        operation: publisher,
        goalKey: enhancedProof.goalKey,
      })?.state;
      if (
        !goal?.completed ||
        goal.publication.status !== 'confirmed' ||
        goal.candidate?.hash !== enhancedProof.candidateSha256
      )
        return sessionRefusal('native-publication-read-enhanced-goal-uncompleted');
    }
    const answers = steps.flatMap((step) => {
      work?.charge('sourceReads');
      const answer = readers.sourceUpdateAnswerInTx(tx, publisher, current.artifact, step);
      if (!answer)
        return enhancedProof ? [] : sessionRefusal('native-publication-read-answer-unavailable');
      work?.charge('sourceReads');
      const entry = chapterRecord(tx, 'entries', Number(answer.entryId));
      const model =
        isPlainObject(entry) && Array.isArray(entry.model) && entry.model.length === 1
          ? entry.model[0]
          : undefined;
      if (!isPlainObject(entry) || !isPlainObject(model) || model.stopReason !== 'stop')
        return sessionRefusal('native-publication-read-answer-incomplete');
      return [{ answer, conversationId: String(entry!.conversationId), step }];
    });
    work?.charge('sourceReads');
    const publicationParams = readers.sourceUpdatePublicationInTx(
      tx,
      publisher,
      current.artifact,
      chapterId,
      enhancedProof,
    );
    if (
      nativeSourceHash(generation.recipe) !==
        nativeSourceHash(publicationParams.generation.recipe) ||
      nativeSourceHash(generation.axisOutcomes) !==
        nativeSourceHash(publicationParams.generation.axisOutcomes) ||
      generation.basis?.draftSha256 !== publicationParams.generation.basis?.draftSha256 ||
      !selected.sourceRefs.every((ref) =>
        generation.basis?.sourceRefs?.some(
          (value) => nativeSourceHash(value) === nativeSourceHash(ref),
        ),
      )
    )
      return sessionRefusal('native-publication-read-generation-payload-mismatch');
    const invocationKey = enhancedProof
      ? `world:${chapterId}:${enhancedProof.candidateSha256}`
      : `world:${chapterId}`;
    const sessionId = `native-operation-tool:${source.conversationId}:${publisher.originalRequestId}:source-update-world-generation:write_world_events:${invocationKey}`;
    const occurrenceKey = `${sessionId}:leaf`;
    work?.charge('sourceReads');
    const row = tx.getSync<NativeChapterSourceOccurrenceRow>(
      'SELECT occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,authority_json,evidence_json,result_json FROM closure_pi_occurrences WHERE occurrence_key=?',
      occurrenceKey,
    );
    if (
      !row ||
      row.status !== 'confirmed' ||
      row.origin !== 'native-operation-tool' ||
      row.tool_id !== 'write_world_events' ||
      row.session_id !== sessionId
    )
      return sessionRefusal('native-publication-read-occurrence-unavailable');
    const authority = JSON.parse(row.authority_json ?? 'null');
    if (
      !isPlainObject(authority) ||
      authority.actor !== actor ||
      authority.projectPath !== projectPath ||
      !isPlainObject(authority.revisions)
    )
      return sessionRefusal('native-publication-read-occurrence-authority-mismatch');
    work?.charge('sourceReads');
    const own = tx.getSync<{ actor: string; project_path: string; revisions_json: string }>(
      "SELECT actor,project_path,revisions_json FROM closure_pi_authority WHERE scope='session' AND scope_id=?",
      sessionId,
    );
    if (
      !own ||
      own.actor !== actor ||
      own.project_path !== projectPath ||
      JSON.parse(own.revisions_json)[NATIVE_TOOL_PRODUCER_REVISION] !==
        authority.revisions[NATIVE_TOOL_PRODUCER_REVISION]
    )
      return sessionRefusal('native-publication-read-occurrence-authority-unavailable');
    const nativeProducer = parseNativeToolProducer(
      authority.revisions[NATIVE_TOOL_PRODUCER_REVISION],
    );
    work?.charge('sourceReads');
    const qualified = readers.qualifySourceUpdateProducerInTx(tx, nativeProducer);
    if (
      qualified.packetHash !== current.packetHash ||
      nativeSourceHash(nativeProducer.operation) !== nativeSourceHash(publisher) ||
      nativeToolSessionId(nativeProducer) !== sessionId ||
      nativeProducer.toolId !== row.tool_id ||
      nativeProducer.paramsHash !== row.params_hash ||
      nativeProducer.manifestRevision !== row.manifest_revision
    )
      return sessionRefusal('native-publication-read-producer-mismatch');
    work?.charge('sourceReads');
    const receipts = readNativeChapterSourceReceiptsInTx(tx, {
      operation: publisher,
      actor,
      projectPath,
      sessionIds: [sessionId],
      qualifyOccurrence: (value) => value.occurrence_key === occurrenceKey,
    });
    const receipt = receipts[0];
    if (receipts.length !== 1 || receipt.kind !== 'native-chapter-source-mutation')
      return sessionRefusal('native-publication-read-mutation-unavailable');
    const result = JSON.parse(row.result_json ?? 'null'),
      metadata = isPlainObject(result) ? result.metadata : undefined;
    if (
      !isPlainObject(metadata) ||
      metadata.ok !== true ||
      metadata.published !== true ||
      metadata.generationStatus !== 'published' ||
      metadata.episodeId !== generation.episodeId ||
      metadata.generation !== generation.generation
    )
      return sessionRefusal('native-publication-read-result-generation-mismatch');
    const completion: DerivedAxisUsageNativeCompletions = {
      operation: publisher,
      packetHash: current.packetHash,
      chapterId,
      steps: answers.map(({ answer, conversationId, step }) => ({
        stepId: step.id,
        invocationKey: step.invocationKey,
        conversationId,
        nativeEntryId: answer.entryId,
        inputSha256: step.inputSha256,
        systemSha256: step.systemSha256,
        outputSha256: createHash('sha256').update(answer.raw).digest('hex'),
      })),
    };
    return {
      artifact: current.artifact,
      generation,
      selected,
      completion,
      original: {
        entry: current.entry,
        submission: current.submission,
        binding: current.binding,
        readPolicy,
        history: readers.sourceUpdateRecoveryHistoryHash(history),
        terminal: history.terminal,
      },
      params: publicationParams,
      publication: {
        invocationKey,
        occurrenceKey,
        paramsHash: row.params_hash,
        manifestRevision: row.manifest_revision,
        receipt,
      },
      row,
      producer: nativeProducer,
    };
  };
}
