import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { loadAgentPrompt, parseAxisExtraction, renderTemplate } from '@closure/desktop-agent';
import {
  type ModelRef,
  type PiNativeOperationRef,
  type PiNativeOperationUsage,
  type ResolvedModel,
  type SourceQualification,
  workbenchSourceUpdateActionInputSchema,
  worldPatchAxisSchema,
} from '@closure/shared-contracts';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import {
  readChapterSource,
  resolveEpisodeMetaForChapter,
} from '../../../../db/chapterChunkIndexer';
import type { DerivedAxisUsageNativePorts } from '../../../../db/derivedAxisUsage';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import {
  assertQualifiedSourceReadsCurrent,
  observeSourceLive,
  qualifySource,
  resolveProjectWorkIdentity,
} from '../../../../fs/sourceObserver';
import { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import {
  assertNativeChapterSourceReceiptsCurrent,
  type createNativeChapterSourceValidator,
  readNativeChapterProjectDocumentWithShaReadonly,
} from '../../../nativeChapterSourceReceipt';
import { nativeSourceHash } from '../../nativeOperationTool';
import { qualifyNativeOriginalAnswer } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import {
  assertNativeSourceUpdateCurrentInTx,
  type NativeSourceUpdateArtifact,
  sourceUpdatePromptVariables,
  validateNativeSourceUpdateArtifact,
} from '../../sourceUpdateActions';
import {
  hasExtendedReExtractStages,
  resolveAccountedProjectDocumentSha256,
} from '../../sourceUpdateExtendedReceipt';
import {
  assertSourceUpdateFamilyRetiredInTx,
  readSourceUpdateActionHistoryInTx,
} from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { type NativeOwnerReadContext, sessionRefusal } from '../types/ownerGuards';
import {
  createDetachedOwnerReadContext,
  createNativeOwnerReadSelectors,
} from './createOwnerReadSelectors';

export function validateSourceUpdateRead(
  artifact: NativeSourceUpdateArtifact,
  operation: PiNativeOperationRef,
  readReceipts: Parameters<typeof createNativeChapterSourceValidator>[0]['readReceipts'],
  resolveExternalModel: (ref: ModelRef) => ResolvedModel,
): Promise<void> {
  return validateNativeSourceUpdateArtifact(
    artifact,
    artifact.modelCapture || hasExtendedReExtractStages(artifact.packet.stages)
      ? { operation, readReceipts }
      : undefined,
    resolveExternalModel,
  );
}

/** Detached original native completion with an idempotent, handle-free final read.
 * Every assertion reopens a fresh readonly snapshot and the same owner selectors. */
export async function readNativeSourceUpdateAxisCompletionsDetached(
  input: Parameters<
    NonNullable<DerivedAxisUsageNativePorts['readNativeSourceUpdateAxisCompletions']>
  >[0],
  actor = DEFAULT_NATIVE_DIALOGUE_ACTOR,
  captureFinalRead?: (assertCurrent: () => void, usage: PiNativeOperationUsage) => void,
  resolveExternalModel: (ref: ModelRef) => ResolvedModel = resolveModel,
  assertLive?: (tx: BetterSqliteTransactionContext) => void,
  liveReadContext?: NativeOwnerReadContext,
): Promise<
  Awaited<
    ReturnType<NonNullable<DerivedAxisUsageNativePorts['readNativeSourceUpdateAxisCompletions']>>
  >
> {
  const { operation, expectedPacketHash } = workbenchSourceUpdateActionInputSchema.parse({
    operation: input.operation,
    expectedPacketHash: input.expectedPacketHash,
  });
  const chapterId = input.chapterId;
  assertSafePath(operation.projectPath);
  const projectPath = operation.projectPath;
  const readers = createNativeOwnerReadSelectors(projectPath, actor, resolveExternalModel);
  const context = liveReadContext ?? createDetachedOwnerReadContext(projectPath, actor, readers);
  const {
    sourceUpdateRecoveryHistoryHash,
    sourceUpdateRecoveryConfigHash,
    sourceUpdateAnswerInTx,
    readOperationSourceReceiptsInTx,
    exactOperationBindingInTx,
  } = readers;
  const original = withNativeReadonlySnapshot(projectPath, (tx) => {
    assertLive?.(tx);
    const latch = tx.getSync<{ latched: number }>(
      'SELECT latched FROM closure_pi_admission_latch WHERE singleton=1',
    );
    if (!latch || latch.latched) return sessionRefusal('native-source-update-axis-read-latched');
    const current = assertNativeSourceUpdateCurrentInTx(tx, {
      operation,
      expectedPacketHash,
      actor,
    });
    const history = readSourceUpdateActionHistoryInTx(tx, operation, actor);
    if (history.terminal?.data.state !== 'completed')
      return sessionRefusal('native-source-update-axis-operation-uncompleted');
    assertSourceUpdateFamilyRetiredInTx(tx, operation, actor);
    return {
      ...current,
      historyHash: nativeSourceHash({
        history: sourceUpdateRecoveryHistoryHash(history),
        terminal: history.terminal,
      }),
      configHash: sourceUpdateRecoveryConfigHash(current.artifact),
    };
  });
  const { artifact } = original;
  const selected = artifact.packet.selections.find((item) => item.chapterId === chapterId);
  const steps = artifact.packet.steps.filter((item) => item.chapterId === chapterId);
  if (!selected || !artifact.modelCapture || steps.length !== worldPatchAxisSchema.options.length)
    return sessionRefusal('native-source-update-axis-selection-unavailable');
  let validatedReceipts: ReturnType<typeof readOperationSourceReceiptsInTx> = [];
  await validateSourceUpdateRead(
    artifact,
    operation,
    async (receiptInput) => {
      validatedReceipts = withNativeReadonlySnapshot(projectPath, (tx) =>
        readOperationSourceReceiptsInTx(
          context,
          tx,
          receiptInput.operation,
          receiptInput.expectedSourceRevisions,
        ),
      );
      return validatedReceipts;
    },
    resolveExternalModel,
  );
  const qualifications: SourceQualification[] = [];
  const refs = new Map(
    artifact.packet.selections
      .flatMap((item) => item.sourceRefs)
      .map((ref) => [nativeSourceHash(ref), ref]),
  );
  let originalProjectDocSha: string | undefined;
  let accountedProjectDocSha: string | undefined;
  for (const ref of refs.values()) {
    if (ref.domain === 'project-document') {
      originalProjectDocSha ??= ref.contentHash;
      const advancedSha = resolveAccountedProjectDocumentSha256(validatedReceipts, ref.contentHash);
      if (advancedSha !== undefined) {
        const live = observeSourceLive(projectPath, {
          work: ref.work,
          domain: 'project-document',
          sourceId: ref.sourceId,
        });
        if (!live.ok || live.observation.ref.contentHash !== advancedSha)
          return sessionRefusal('native-source-update-axis-source-not-current');
        const qualification = await qualifySource({ projectPath, ref: live.observation.ref });
        if (qualification.status !== 'current')
          return sessionRefusal('native-source-update-axis-source-not-current');
        accountedProjectDocSha = advancedSha;
        qualifications.push(qualification);
        continue;
      }
    }
    const qualification = await qualifySource({ projectPath, ref });
    if (qualification.status !== 'current')
      return sessionRefusal('native-source-update-axis-source-not-current');
    qualifications.push(qualification);
  }
  const projectDocumentWitness =
    readNativeChapterProjectDocumentWithShaReadonly(projectPath).source;
  const mapping = await resolveEpisodeMetaForChapter(projectPath, chapterId);
  if (mapping.episodeId !== selected.episodeId || mapping.episodeIndex !== selected.episodeIndex)
    return sessionRefusal('native-source-update-axis-mapping-changed');
  const prose = readChapterSource(projectPath, chapterId);
  if (prose === undefined) return sessionRefusal('native-source-update-chapter-unavailable');
  const recipes: Record<string, { system: string; userTemplate: string }> = {};
  for (const axis of worldPatchAxisSchema.options) {
    const prompt = await loadAgentPrompt(`event-extractor-${axis}`);
    const step = steps.find((item) => item.axis === axis);
    if (!prompt.system || !prompt.userTemplate || !step)
      return sessionRefusal('native-source-update-recipe-unavailable');
    recipes[axis] = prompt;
    const user = renderTemplate(
      prompt.userTemplate,
      sourceUpdatePromptVariables(
        prose,
        selected.episodeId,
        artifact.basis,
        artifact.annotationIdentities,
      ),
    );
    if (
      createHash('sha256').update(prompt.system).digest('hex') !== step.systemSha256 ||
      createHash('sha256').update(user).digest('hex') !== step.inputSha256
    )
      return sessionRefusal('native-source-update-axis-current-input-mismatch');
  }
  if (nativeSourceHash(recipes) !== artifact.packet.recipe.sha256)
    return sessionRefusal('native-source-update-recipe-changed');
  const takeFinalSnapshot = () =>
    withNativeReadonlySnapshot(projectPath, (tx, storage) => {
      assertLive?.(tx);
      const latch = tx.getSync<{ latched: number }>(
        'SELECT latched FROM closure_pi_admission_latch WHERE singleton=1',
      );
      if (!latch || latch.latched) return sessionRefusal('native-source-update-axis-read-latched');
      const fresh = assertNativeSourceUpdateCurrentInTx(tx, {
        operation,
        expectedPacketHash,
        actor,
      });
      const history = readSourceUpdateActionHistoryInTx(tx, operation, actor);
      if (
        history.terminal?.data.state !== 'completed' ||
        nativeSourceHash({
          history: sourceUpdateRecoveryHistoryHash(history),
          terminal: history.terminal,
        }) !== original.historyHash
      )
        return sessionRefusal('native-source-update-axis-history-changed');
      assertSourceUpdateFamilyRetiredInTx(tx, operation, actor);
      if (sourceUpdateRecoveryConfigHash(fresh.artifact) !== original.configHash)
        return sessionRefusal('native-source-update-axis-config-changed');
      if (nativeSourceHash(recipes) !== fresh.artifact.packet.recipe.sha256)
        return sessionRefusal('native-source-update-recipe-changed');
      const identity = resolveProjectWorkIdentity(projectPath);
      if (
        !identity.ok ||
        nativeSourceHash(identity.identity) !== nativeSourceHash(artifact.packet.work)
      )
        return sessionRefusal('native-source-update-work-drift');
      const authority = fresh.binding.authority;
      if (!isPlainObject(authority) || !isPlainObject(authority.revisions))
        return sessionRefusal('native-source-update-axis-source-unavailable');
      const revisions = authority.revisions as Record<string, string>;
      const finalReceipts = readOperationSourceReceiptsInTx(context, tx, operation, revisions);
      assertNativeChapterSourceReceiptsCurrent(projectPath, revisions, finalReceipts);
      if (
        resolveAccountedProjectDocumentSha256(finalReceipts, originalProjectDocSha) !==
        accountedProjectDocSha
      )
        return sessionRefusal('native-source-update-axis-source-not-current');
      assertQualifiedSourceReadsCurrent(qualifications);
      if (
        nativeSourceHash(readNativeChapterProjectDocumentWithShaReadonly(projectPath).source) !==
        nativeSourceHash(projectDocumentWitness)
      )
        return sessionRefusal('native-source-update-axis-mapping-document-changed');
      for (const file of artifact.files) {
        if (
          nativeSourceHash(
            readNativeConsumedFile(
              join(projectPath, 'chapters', `${file.chapterId}.md`),
              projectPath,
            ).source,
          ) !== nativeSourceHash(file.source)
        )
          return sessionRefusal('native-source-update-chapter-drift');
      }
      const completion = {
        operation,
        packetHash: fresh.packetHash,
        chapterId,
        ...(accountedProjectDocSha !== undefined
          ? { accountedProjectDocumentSha256: accountedProjectDocSha }
          : {}),
        steps: steps.map((step) => {
          const answer = sourceUpdateAnswerInTx(tx, operation, fresh.artifact, step);
          if (!answer) return sessionRefusal('native-source-update-axis-answer-unavailable');
          parseAxisExtraction(answer.raw, step.axis);
          const entry: unknown = JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM entries WHERE id=?',
              Number(answer.entryId),
            )?.record ?? 'null',
          );
          if (
            !isPlainObject(entry) ||
            typeof entry.id !== 'number' ||
            !Number.isSafeInteger(entry.id) ||
            entry.id < 1 ||
            String(entry.id) !== answer.entryId ||
            typeof entry.conversationId !== 'number' ||
            !Number.isSafeInteger(entry.conversationId) ||
            entry.conversationId < 1 ||
            typeof entry.byTaskId !== 'number'
          )
            return sessionRefusal('native-source-update-axis-answer-owner-unavailable');
          const conversationId = String(entry.conversationId);
          const submissions = tx.allSync<{ record: string }>(
            "SELECT record FROM submissions WHERE conversation_id=? AND status='done' AND json_extract(record,'$.type')='input' AND json_extract(record,'$.answer')=? LIMIT 2",
            entry.conversationId,
            entry.id,
          );
          const maps = tx.allSync<{ business_id: string }>(
            "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND map_kind='oneshot' AND conversation_id=? LIMIT 2",
            projectPath,
            conversationId,
          );
          if (submissions.length !== 1 || maps.length !== 1)
            return sessionRefusal('native-source-update-axis-answer-origin-ambiguous');
          const submission: unknown = JSON.parse(submissions[0].record);
          if (!isPlainObject(submission) || typeof submission.requestId !== 'string')
            return sessionRefusal('native-source-update-axis-input-unavailable');
          const task: unknown = JSON.parse(
            tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', entry.byTaskId)
              ?.record ?? 'null',
          );
          qualifyNativeOriginalAnswer({
            conversationId,
            originalRequestId: submission.requestId,
            submission,
            answer: entry,
            task,
          });
          const child = exactOperationBindingInTx(
            context,
            tx,
            {
              projectPath,
              sessionId: maps[0].business_id,
              originalRequestId: submission.requestId,
            },
            false,
          );
          if (child.conversationId !== conversationId)
            return sessionRefusal('native-source-update-axis-answer-origin-mismatch');
          const message =
            Array.isArray(entry.model) && entry.model.length === 1 ? entry.model[0] : undefined;
          if (!isPlainObject(message) || message.stopReason !== 'stop')
            return sessionRefusal('native-source-update-axis-answer-incomplete');
          return {
            stepId: step.id,
            invocationKey: step.invocationKey,
            conversationId,
            nativeEntryId: answer.entryId,
            inputSha256: step.inputSha256,
            systemSha256: step.systemSha256,
            outputSha256: createHash('sha256').update(answer.raw).digest('hex'),
          };
        }),
      };
      const usage = readers.projectOperationUsageInTx(context, tx, [operation]);
      return { completion, usage, storage };
    });
  const snapshot = takeFinalSnapshot();
  const expected = nativeSourceHash(snapshot);
  const assertCurrent = () => {
    if (
      nativeSourceHash(snapshot) !== expected ||
      nativeSourceHash(takeFinalSnapshot()) !== expected
    )
      return sessionRefusal('native-source-update-axis-native-facts-changed');
  };
  captureFinalRead?.(assertCurrent, snapshot.usage);
  return snapshot.completion;
}
