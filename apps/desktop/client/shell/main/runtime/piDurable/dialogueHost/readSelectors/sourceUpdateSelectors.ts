import { createHash } from 'node:crypto';
import type { ModelRef, PiNativeOperationRef, ResolvedModel } from '@closure/shared-contracts';
import { readNativeBranchOrigin } from '@closure/pi-runtime-host/runtime/piDurable/nativeBranchOrigin';
import { readNativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { MODEL_RETRY_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeModelRetry';
import {
  OPERATION_REVISION,
  parseNativeConfiguredRole,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash, type NativeToolProducer } from '../../nativeOperationTool';
import {
  qualifyNativeOriginalAnswer,
  qualifyNativeOriginalConsumedSystem,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { readTurnControls } from '@closure/pi-runtime-host/runtime/piDurable/piBlobStore';
import {
  isPlainObject,
  parseAttemptRunBudgetHold,
  readRunBudgetFromBindingJson,
  sameRunBudgetBindingBlock,
} from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  type NativeSourceUpdateArtifact,
  readNativeSourceUpdateInTx,
  sourceUpdateModelConfigSha256,
} from '../../sourceUpdateActions';
import {
  isRetiredSourceUpdateAttempt,
  readSourceUpdateActionHistoryInTx,
} from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import {
  hasExtendedReExtractStages,
  readSourceUpdateExtendedReceiptsInTx,
  resolveAccountedProjectDocumentSha256,
  SOURCE_UPDATE_EXTENDED_MANIFEST_REVISION,
  SOURCE_UPDATE_EXTENDED_ROLE,
  SOURCE_UPDATE_EXTENDED_TOOL_ID,
} from '../../sourceUpdateExtendedReceipt';
import { readNativeChapterProjectDocumentWithShaReadonly } from '../../../nativeChapterSourceReceipt';
import {
  type NativeSourceUpdateAnswer,
  reconstructNativeEnhancedSourceUpdateWorld,
  reconstructNativeSourceUpdateWorld,
} from '../../sourceUpdateWorld';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { type NativeTurnControls, TURN_CONTROLS_REVISION } from '../types/internalHostState';
import { assertConfiguredRoleControls, sessionRefusal } from '../types/ownerGuards';

export function createSourceUpdateSelectors(
  projectPath: string,
  actor: string,
  resolveExternalModel: (ref: ModelRef) => ResolvedModel,
) {
  const sourceUpdateClaimFactsInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    packetHash: string,
    nonce?: string,
  ) => {
    const history = readSourceUpdateActionHistoryInTx(tx, operation, actor);
    const original = history.original;
    if (original.packetHash !== packetHash)
      return sessionRefusal('native-source-update-packet-conflict');
    const fact = nonce
      ? [history.initial, ...history.resumes].find((item) => item?.data.nonce === nonce)
      : history.latest;
    if (!fact) return sessionRefusal('native-source-update-claim-unavailable');
    return { original, claim: { data: fact.data } };
  };

  const sourceUpdateAnswerAtInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    artifact: NativeSourceUpdateArtifact,
    step: NativeSourceUpdateArtifact['packet']['steps'][number],
    ordinal: number,
  ): NativeSourceUpdateAnswer | undefined => {
    const callKey =
      ordinal === 1 ? step.invocationKey : `${step.invocationKey}:author-attempt:${ordinal}`;
    const sessionId = `oneshot:source-update:${callKey}`,
      requestId = `${sessionId}#${ordinal}`;
    const maps = tx.allSync<{ conversation_id: string }>(
      "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND business_id=? LIMIT 2",
      projectPath,
      sessionId,
    );
    if (!maps.length) return undefined;
    if (maps.length !== 1) return sessionRefusal('native-source-update-step-map-ambiguous');
    const conversationId = maps[0].conversation_id;
    const row = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      conversationId,
      requestId,
    );
    const binding: unknown = JSON.parse(row?.binding_json ?? 'null');
    const submission: unknown = JSON.parse(
      tx.getSync<{ record: string }>(
        'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(conversationId),
        requestId,
      )?.record ?? 'null',
    );
    if (
      !isPlainObject(binding) ||
      !isPlainObject(binding.authority) ||
      !isPlainObject(binding.authority.revisions) ||
      binding.authority.actor !== actor ||
      binding.authority.projectPath !== projectPath ||
      !isPlainObject(submission) ||
      submission.type !== 'input' ||
      !['done', 'unanswered'].includes(String(submission.status)) ||
      typeof submission.entry !== 'number'
    )
      return sessionRefusal('native-source-update-step-unsettled');
    const snapshot = parseNativeOperationSnapshot(binding.authority.revisions[OPERATION_REVISION]);
    if (
      snapshot.rootSource !== 'source-update' ||
      snapshot.rootInvocationKey !== callKey ||
      snapshot.rootAttempt !== ordinal ||
      snapshot.rootRole !== step.role ||
      nativeSourceHash(snapshot.parentOperation) !==
        nativeSourceHash({ operation, role: step.role }) ||
      !artifact.modelCapture ||
      nativeSourceHash(snapshot.roles) !== nativeSourceHash(artifact.modelCapture.roles)
    )
      return sessionRefusal('native-source-update-step-origin-mismatch');
    if (ordinal > 1) {
      const retry: unknown = JSON.parse(String(binding.authority.revisions[MODEL_RETRY_REVISION]));
      const history = readSourceUpdateActionHistoryInTx(tx, operation, actor);
      if (
        !isPlainObject(retry) ||
        retry.version !== 1 ||
        retry.logicalInvocationKey !== step.invocationKey ||
        retry.baseAttempt !== ordinal ||
        retry.relativeAttempt !== 1 ||
        !history.resumes.some(
          (item) =>
            item.data.resumeActionId === retry.actionId &&
            isPlainObject(item.data.plan) &&
            Array.isArray(item.data.plan.steps) &&
            item.data.plan.steps.some(
              (value) => isPlainObject(value) && value.stepId === step.id && value.retry === true,
            ),
        )
      )
        return sessionRefusal('native-source-update-step-retry-mismatch');
    }
    const selection = parseNativeConfiguredRole(artifact.modelCapture.roles[step.role]);
    const controls = readTurnControls<NativeTurnControls>(
      binding.authority.revisions[TURN_CONTROLS_REVISION],
      { projectPath },
    )!;
    assertConfiguredRoleControls(selection, controls);
    if (controls.permissionMode !== 'readonly' || (controls.toolManifest?.length ?? 0) !== 0)
      return sessionRefusal('native-source-update-step-cap-mismatch');
    const user: unknown = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', submission.entry)
        ?.record ?? 'null',
    );
    if (submission.status === 'unanswered' && submission.answer === undefined) return undefined;
    if (typeof submission.answer !== 'number')
      return sessionRefusal('native-source-update-step-answer-unavailable');
    const answer: unknown = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', submission.answer)
        ?.record ?? 'null',
    );
    const userModel =
      isPlainObject(user) && Array.isArray(user.model) && user.model.length === 1
        ? user.model[0]
        : undefined;
    const model =
      isPlainObject(answer) && Array.isArray(answer.model) && answer.model.length === 1
        ? answer.model[0]
        : undefined;
    if (
      submission.requestId !== requestId ||
      String(submission.conversationId) !== conversationId ||
      !isPlainObject(user) ||
      user.id !== submission.entry ||
      user.kind !== 'pi.user' ||
      String(user.conversationId) !== conversationId ||
      !isPlainObject(userModel) ||
      userModel.role !== 'user' ||
      typeof userModel.content !== 'string' ||
      createHash('sha256').update(userModel.content).digest('hex') !== step.inputSha256 ||
      !isPlainObject(answer) ||
      answer.kind !== 'pi.assistant' ||
      String(answer.conversationId) !== conversationId ||
      typeof answer.byTaskId !== 'number' ||
      !isPlainObject(model) ||
      model.role !== 'assistant' ||
      !Array.isArray(model.content) ||
      model.content.some(
        (part) =>
          !isPlainObject(part) ||
          !['text', 'thinking'].includes(String(part.type)) ||
          (part.type === 'text' && typeof part.text !== 'string'),
      )
    )
      return sessionRefusal('native-source-update-step-answer-mismatch');
    const origin = readNativeBranchOrigin(tx, {
      projectPath,
      actor,
      conversationId,
      entryId: String(answer.id),
    });
    const root = readNativeSourceUpdateInTx(tx, { operation, actor });
    const block = readRunBudgetFromBindingJson(JSON.stringify(root.binding));
    if (
      !origin.block ||
      block.kind !== 'block' ||
      !sameRunBudgetBindingBlock(origin.block, block.block)
    )
      return sessionRefusal('native-source-update-step-budget-mismatch');
    const attempts = tx.allSync<{
      status: string;
      outcome_json: string | null;
      task_id: string;
      phase: string;
      cutoff: string | null;
    }>(
      "SELECT status,outcome_json,task_id,phase,cutoff FROM closure_pi_attempts WHERE conversation_id=? AND status!='denied' LIMIT 129",
      conversationId,
    );
    if (
      !attempts.length ||
      attempts.length > 128 ||
      attempts.some((attempt) => {
        const facts = JSON.parse(attempt.outcome_json ?? 'null');
        const hold = parseAttemptRunBudgetHold(facts?.runBudget);
        return !hold || !isRetiredSourceUpdateAttempt(attempt.status, attempt.outcome_json);
      })
    )
      return sessionRefusal('native-source-update-step-usage-unsettled');
    const task: unknown = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', answer.byTaskId)
        ?.record ?? 'null',
    );
    qualifyNativeOriginalAnswer({
      conversationId,
      originalRequestId: requestId,
      submission,
      answer,
      task,
    });
    qualifyNativeOriginalConsumedSystem(tx, {
      conversationId,
      submission: { entry: submission.entry },
      answer: { id: Number(answer.id), byTaskId: answer.byTaskId },
      attempts,
      systemSha256: step.systemSha256,
      toolContext: false,
    });
    const raw = model.content
      .filter((part) => isPlainObject(part) && part.type === 'text')
      .map((part) => (part as { text: unknown }).text)
      .join('');
    if (!raw || Buffer.byteLength(raw, 'utf8') > 4 * 1024 * 1024)
      return sessionRefusal('native-source-update-step-output-unavailable');
    return { stepId: step.id, entryId: String(answer.id), raw };
  };

  const sourceUpdateStepFamilyInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    artifact: NativeSourceUpdateArtifact,
    step: NativeSourceUpdateArtifact['packet']['steps'][number],
  ) => {
    const base = `oneshot:source-update:${step.invocationKey}`,
      prefix = base + ':author-attempt:';
    const maps = tx.allSync<{ business_id: string }>(
      "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND (business_id=? OR substr(business_id,1,?)=?) LIMIT 129",
      projectPath,
      base,
      prefix.length,
      prefix,
    );
    if (maps.length > 128) return sessionRefusal('native-source-update-step-window-exhausted');
    const ordinals = maps
      .map((row) => (row.business_id === base ? 1 : Number(row.business_id.slice(prefix.length))))
      .sort((a, b) => a - b);
    if (
      ordinals.some((n) => !Number.isSafeInteger(n) || n < 1) ||
      new Set(ordinals).size !== ordinals.length
    )
      return sessionRefusal('native-source-update-step-map-mismatch');
    let answer: NativeSourceUpdateAnswer | undefined;
    for (const ordinal of ordinals)
      answer = sourceUpdateAnswerAtInTx(tx, operation, artifact, step, ordinal);
    return { answer, admitted: ordinals.length > 0 };
  };

  const sourceUpdateAnswerInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    artifact: NativeSourceUpdateArtifact,
    step: NativeSourceUpdateArtifact['packet']['steps'][number],
  ) => sourceUpdateStepFamilyInTx(tx, operation, artifact, step).answer;

  const sourceUpdatePublicationInTx = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    artifact: NativeSourceUpdateArtifact,
    chapterId: string,
    enhanced?: { goalKey: string; candidateSha256: string },
    accountedOriginalDoc?: { doc: Readonly<Record<string, unknown>>; sha256: string },
  ) => {
    if (enhanced) {
      const saved = readNativeEnhancedGoalState(tx, { operation, goalKey: enhanced.goalKey });
      const candidate =
        saved?.state.candidate?.hash === enhanced.candidateSha256
          ? saved.state.candidate
          : saved?.state.publicationHistory?.find(
              (item) => item.candidate.hash === enhanced.candidateSha256,
            )?.candidate;
      if (
        !saved ||
        saved.state.family !== 'world-extraction' ||
        saved.state.stage === 'cancelled' ||
        !candidate ||
        enhanced.goalKey !== `world:${chapterId}` ||
        (saved.state.publication.status === 'pending' &&
          !saved.state.publicationHistory?.some(
            (item) => item.candidate.hash === enhanced.candidateSha256,
          ))
      )
        return sessionRefusal('native-source-update-enhanced-candidate-unavailable');
      return reconstructNativeEnhancedSourceUpdateWorld(
        artifact,
        chapterId,
        candidate.data,
        enhanced,
        accountedOriginalDoc,
      );
    }
    const answers = artifact.packet.steps
      .filter((step) => step.chapterId === chapterId)
      .map((step) => sourceUpdateAnswerInTx(tx, operation, artifact, step));
    if (answers.some((answer) => answer === undefined))
      return sessionRefusal('native-source-update-publication-input-missing');
    return reconstructNativeSourceUpdateWorld(
      artifact,
      chapterId,
      answers as NativeSourceUpdateAnswer[],
      accountedOriginalDoc,
    );
  };

  const sourceUpdateRecoveryHistoryHash = (
    history: ReturnType<typeof readSourceUpdateActionHistoryInTx>,
  ) =>
    nativeSourceHash({
      original: history.original,
      initial: history.initial,
      latest: history.latest,
      resumes: history.resumes,
    });

  const sourceUpdateRecoveryConfigHash = (artifact: NativeSourceUpdateArtifact) => {
    if (!artifact.modelCapture) return nativeSourceHash(null);
    if (artifact.modelConfigSha256 === undefined)
      return sessionRefusal('native-source-update-reconcile-config-proof-unavailable');
    let current: string;
    try {
      current = sourceUpdateModelConfigSha256(artifact.modelCapture, resolveExternalModel);
    } catch {
      return sessionRefusal('native-source-update-reconcile-config-changed');
    }
    if (current !== artifact.modelConfigSha256)
      return sessionRefusal('native-source-update-reconcile-config-changed');
    return current;
  };

  const qualifySourceUpdateProducerInTx = (
    tx: BetterSqliteTransactionContext,
    producer: NativeToolProducer,
  ) => {
    const original = readNativeSourceUpdateInTx(tx, { operation: producer.operation, actor });
    const proof = producer.sourceUpdateSource;
    const claim = sourceUpdateClaimFactsInTx(
      tx,
      producer.operation,
      original.packetHash,
      isPlainObject(proof) && typeof proof.nonce === 'string' ? proof.nonce : undefined,
    );
    if (isPlainObject(proof) && proof.kind === 'extended-stage') {
      if (
        Object.keys(proof).some(
          (key) =>
            !['kind', 'version', 'packetHash', 'nonce', 'chapterId', 'episodeId'].includes(key),
        ) ||
        proof.version !== 1 ||
        proof.packetHash !== original.packetHash ||
        proof.nonce !== (claim.claim.data as Record<string, unknown>).nonce ||
        typeof proof.chapterId !== 'string' ||
        typeof proof.episodeId !== 'string' ||
        !original.artifact.packet.selections.some(
          (s) => s.chapterId === proof.chapterId && s.episodeId === proof.episodeId,
        ) ||
        !hasExtendedReExtractStages(original.artifact.packet.stages) ||
        producer.role !== SOURCE_UPDATE_EXTENDED_ROLE ||
        producer.toolId !== SOURCE_UPDATE_EXTENDED_TOOL_ID ||
        producer.conversationId !== original.conversationId ||
        producer.requestId !== producer.operation.originalRequestId ||
        nativeSourceHash(producer.lineage) !== nativeSourceHash([producer.operation]) ||
        producer.toolOccurrence !== undefined ||
        producer.invocationKey !== `extended:${proof.chapterId}:${proof.nonce}` ||
        producer.manifestRevision !== SOURCE_UPDATE_EXTENDED_MANIFEST_REVISION ||
        nativeSourceHash(producer.params) !==
          nativeSourceHash({ chapterId: proof.chapterId, episodeId: proof.episodeId }) ||
        producer.paramsHash !== nativeSourceHash(producer.params)
      )
        return sessionRefusal('native-source-update-publication-purpose-mismatch');
      return original;
    }
    if (
      !isPlainObject(proof) ||
      Object.keys(proof).some(
        (key) => !['chapterId', 'nonce', 'packetHash', 'version', 'enhanced'].includes(key),
      ) ||
      proof.version !== 1 ||
      proof.packetHash !== original.packetHash ||
      proof.nonce !== (claim.claim.data as Record<string, unknown>).nonce ||
      typeof proof.chapterId !== 'string' ||
      producer.role !== 'source-update-world-generation' ||
      producer.toolId !== 'write_world_events' ||
      producer.conversationId !== original.conversationId ||
      producer.requestId !== producer.operation.originalRequestId ||
      nativeSourceHash(producer.lineage) !== nativeSourceHash([producer.operation]) ||
      producer.toolOccurrence !== undefined ||
      producer.invocationKey !==
        (proof.enhanced && isPlainObject(proof.enhanced)
          ? `world:${proof.chapterId}:${proof.enhanced.candidateSha256}`
          : `world:${proof.chapterId}`) ||
      !original.artifact.worldManifest
    )
      return sessionRefusal('native-source-update-publication-purpose-mismatch');
    const enhanced =
      proof.enhanced === undefined
        ? undefined
        : isPlainObject(proof.enhanced) &&
            typeof proof.enhanced.goalKey === 'string' &&
            typeof proof.enhanced.candidateSha256 === 'string'
          ? { goalKey: proof.enhanced.goalKey, candidateSha256: proof.enhanced.candidateSha256 }
          : sessionRefusal('native-source-update-enhanced-candidate-binding-invalid');
    let accountedOriginalDoc:
      | { doc: Readonly<Record<string, unknown>>; sha256: string }
      | undefined;
    const origDocSha = original.artifact.basis.document?.sha256;
    if (
      hasExtendedReExtractStages(original.artifact.packet.stages) &&
      typeof origDocSha === 'string'
    ) {
      const extReceipts = readSourceUpdateExtendedReceiptsInTx(tx, {
        operation: producer.operation,
        actor,
        projectPath,
        qualifySourceUpdateProducerInTx,
      });
      const advancedSha = resolveAccountedProjectDocumentSha256(extReceipts, origDocSha);
      if (
        advancedSha !== undefined &&
        readNativeChapterProjectDocumentWithShaReadonly(projectPath).sha256 === advancedSha
      ) {
        accountedOriginalDoc = { doc: original.artifact.basis.project, sha256: origDocSha };
      }
    }
    const params = sourceUpdatePublicationInTx(
      tx,
      producer.operation,
      original.artifact,
      proof.chapterId,
      enhanced,
      accountedOriginalDoc,
    );
    const spec = original.artifact.worldManifest;
    if (
      producer.paramsHash !== nativeSourceHash(params) ||
      nativeSourceHash(producer.params) !== nativeSourceHash(params) ||
      producer.manifestRevision !== (spec.manifestRevision ?? nativeSourceHash(spec))
    )
      return sessionRefusal('native-source-update-publication-payload-mismatch');
    return original;
  };

  return {
    sourceUpdateClaimFactsInTx,
    sourceUpdateAnswerAtInTx,
    sourceUpdateStepFamilyInTx,
    sourceUpdateAnswerInTx,
    sourceUpdatePublicationInTx,
    sourceUpdateRecoveryHistoryHash,
    sourceUpdateRecoveryConfigHash,
    qualifySourceUpdateProducerInTx,
  };
}
