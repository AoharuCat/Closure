import {
  CHAPTER_AUTHOR_CONTINUATION,
  type NativeChapterAuthorContinuation,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterAuthorContinuation';
import { OPERATION_REVISION, parseNativeOperationSnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash } from '../../nativeOperationTool';
import {
  LIVE_TOOL_ORIGIN_SCAN_LIMIT,
  parseNativeLiveToolOccurrence,
  qualifyNativeConfiguredRoleToolProducer,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { sessionRefusal } from '../types/ownerGuards';
import type { PiNativeOperationRef } from '@closure/shared-contracts';
import type { HostKernel } from '../kernel/kernelSessionMappings';
import type { SupportState } from './supportState';
import type { createChapterWitnessAndCapture } from './chapterWitnessAndCapture';

export function createChapterAuthorProof(
  kernel: HostKernel,
  state: SupportState,
  deps: {
    chapterAuthorBinding: ReturnType<typeof createChapterWitnessAndCapture>['chapterAuthorBinding'];
  },
) {
  const { projectPath } = kernel;
  const {
    chapterAuthorActive,
    chapterAuthorIntakes,
    chapterOperationKey,
    chapterExecutionRevision,
    chapterRecord,
    isResumableAuthorCheckpointSnapshot,
  } = state;
  const { chapterAuthorBinding } = deps;
  const chapterAuthorProof = (
    tx: BetterSqliteTransactionContext,
    operation: PiNativeOperationRef,
    parentSessionId: string,
    value: unknown,
  ): NativeChapterAuthorContinuation | undefined => {
    if (!isPlainObject(value) || !isPlainObject(value.artifacts))
      return sessionRefusal('native-chapter-author-snapshot-invalid');
    const intake = chapterAuthorIntakes.at(-1);
    let raw: unknown =
      chapterAuthorActive.get(chapterOperationKey(operation)) ??
      value.artifacts[CHAPTER_AUTHOR_CONTINUATION];
    if (intake) {
      if (intake.parentSessionId !== parentSessionId || !isResumableAuthorCheckpointSnapshot(value))
        return sessionRefusal('native-chapter-author-not-paused');
      const local = chapterAuthorBinding(tx, operation);
      const captured = parseNativeOperationSnapshot(local.revisions[OPERATION_REVISION]);
      const parent = captured.parentOperation;
      const episode = value.artifacts.chapter_brief_input;
      const previousAuthor = value.artifacts[CHAPTER_AUTHOR_CONTINUATION];
      if (
        isPlainObject(previousAuthor) &&
        isPlainObject(previousAuthor.author) &&
        previousAuthor.author.originalRequestId === intake.author.originalRequestId &&
        nativeSourceHash(previousAuthor.author.toolOccurrence) ===
          nativeSourceHash(intake.author.toolOccurrence)
      )
        return sessionRefusal('native-chapter-author-already-consumed');
      if (
        captured.rootSource !== 'chapter-chain' ||
        local.revisions[chapterExecutionRevision] === undefined ||
        !parent?.toolOccurrence ||
        parent.operation.sessionId !== parentSessionId ||
        parent.toolOccurrence.toolName !== 'write_chapter' ||
        !isPlainObject(episode) ||
        typeof episode.episodeId !== 'string' ||
        !isPlainObject(intake.author.params) ||
        intake.author.params.episodeId !== episode.episodeId
      )
        return sessionRefusal('native-chapter-author-episode-mismatch');
      const old = chapterAuthorBinding(tx, parent.operation);
      const author = chapterAuthorBinding(tx, {
        ...parent.operation,
        originalRequestId: intake.author.originalRequestId,
      });
      const occurrence = parseNativeLiveToolOccurrence(intake.author.toolOccurrence);
      if (
        occurrence.toolName !== 'write_chapter' ||
        occurrence.sourceMessageId === parent.toolOccurrence.sourceMessageId
      )
        return sessionRefusal('native-chapter-author-occurrence-invalid');
      const submission = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(author.conversationId),
          intake.author.originalRequestId,
        )?.record ?? 'null',
      );
      const assistant = chapterRecord(tx, 'entries', Number(occurrence.sourceMessageId.slice(3)));
      const generation = isPlainObject(assistant)
        ? chapterRecord(tx, 'tasks', Number(assistant.byTaskId))
        : undefined;
      const checkpoint =
        isPlainObject(generation) && isPlainObject(generation.state)
          ? generation.state.checkpoint
          : undefined;
      const tools =
        isPlainObject(checkpoint) && Array.isArray(checkpoint.tools) ? checkpoint.tools : [];
      if (
        tools.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT ||
        !isPlainObject(submission) ||
        typeof submission.entry !== 'number' ||
        submission.entry <= Number(parent.toolOccurrence.sourceMessageId.slice(3))
      )
        return sessionRefusal('native-chapter-author-input-order-invalid');
      const producer = qualifyNativeConfiguredRoleToolProducer({
        conversationId: author.conversationId,
        originalRequestId: intake.author.originalRequestId,
        occurrence,
        submission,
        inputEntry: chapterRecord(tx, 'entries', submission.entry),
        assistant,
        generation,
        tools: tools.map((id) => chapterRecord(tx, 'tasks', Number(id))),
      });
      if (producer.paramsHash !== nativeSourceHash(intake.author.params))
        return sessionRefusal('native-chapter-author-params-mismatch');
      const current = tx.getSync<{
        run_id: string;
        revision: number;
        snapshot_hash: string;
        status: string;
      }>(
        'SELECT run_id,revision,snapshot_hash,status FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
        projectPath,
        parentSessionId,
      );
      if (
        !current ||
        !['paused', 'error', 'aborted', 'interrupted', 'running'].includes(current.status) ||
        current.run_id !== value.runId
      )
        return sessionRefusal('native-chapter-author-current-mismatch');
      raw = {
        version: 1,
        checkpoint: {
          projectPath,
          parentSessionId,
          runId: current.run_id,
          revision: current.revision,
          snapshotHash: current.snapshot_hash,
        },
        operation: { ...operation },
        parent: { ...parent.operation },
        originalBindingHash: nativeSourceHash(old.binding),
        author: structuredClone(intake.author),
        authorBindingHash: nativeSourceHash(author.binding),
        conversationId: author.conversationId,
        submissionId: producer.submissionId,
        inputEntryId: submission.entry,
        taskId: producer.taskId,
        toolTaskId: producer.toolTaskId,
        paramsHash: producer.paramsHash,
        episodeId: episode.episodeId,
      } satisfies NativeChapterAuthorContinuation;
    }
    if (raw === undefined) return undefined;
    const keysOnly = (object: Record<string, unknown>, keys: readonly string[]) =>
      Object.keys(object).length === keys.length && keys.every((key) => Object.hasOwn(object, key));
    if (
      !isPlainObject(raw) ||
      !keysOnly(raw, [
        'version',
        'checkpoint',
        'operation',
        'parent',
        'originalBindingHash',
        'author',
        'authorBindingHash',
        'conversationId',
        'submissionId',
        'inputEntryId',
        'taskId',
        'toolTaskId',
        'paramsHash',
        'episodeId',
      ]) ||
      raw.version !== 1 ||
      !isPlainObject(raw.checkpoint) ||
      !keysOnly(raw.checkpoint, [
        'projectPath',
        'parentSessionId',
        'runId',
        'revision',
        'snapshotHash',
      ]) ||
      !isPlainObject(raw.operation) ||
      !keysOnly(raw.operation, ['projectPath', 'sessionId', 'originalRequestId']) ||
      !isPlainObject(raw.parent) ||
      !keysOnly(raw.parent, ['projectPath', 'sessionId', 'originalRequestId']) ||
      !isPlainObject(raw.author) ||
      !isPlainObject(raw.author.params) ||
      typeof raw.episodeId !== 'string' ||
      !raw.episodeId ||
      !keysOnly(raw.author, ['originalRequestId', 'toolOccurrence', 'params']) ||
      raw.author.params.episodeId !== raw.episodeId ||
      typeof raw.author.originalRequestId !== 'string' ||
      ![
        raw.submissionId,
        raw.inputEntryId,
        raw.taskId,
        raw.toolTaskId,
        raw.checkpoint.revision,
      ].every((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ||
      ![
        raw.originalBindingHash,
        raw.authorBindingHash,
        raw.paramsHash,
        raw.checkpoint.snapshotHash,
      ].every((hash) => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)) ||
      typeof raw.conversationId !== 'string' ||
      !/^[1-9][0-9]*$/.test(raw.conversationId) ||
      raw.checkpoint.projectPath !== projectPath ||
      raw.checkpoint.parentSessionId !== parentSessionId ||
      nativeSourceHash(raw.operation) !== nativeSourceHash(operation) ||
      raw.parent.projectPath !== projectPath ||
      raw.parent.sessionId !== parentSessionId ||
      raw.author.originalRequestId === raw.parent.originalRequestId
    )
      return sessionRefusal('native-chapter-author-proof-invalid');
    const proof = raw as unknown as NativeChapterAuthorContinuation;
    parseNativeLiveToolOccurrence(proof.author.toolOccurrence);
    const previous = tx.getSync<{
      snapshot_json: string;
      snapshot_hash: string;
      operation_json: string;
    }>(
      'SELECT snapshot_json,snapshot_hash,operation_json FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
      projectPath,
      parentSessionId,
      proof.checkpoint.runId,
      proof.checkpoint.revision,
    );
    const prior = JSON.parse(previous?.snapshot_json ?? 'null') as unknown;
    const local = chapterAuthorBinding(tx, operation);
    const parent = parseNativeOperationSnapshot(
      local.revisions[OPERATION_REVISION],
    ).parentOperation;
    if (
      !previous ||
      !isPlainObject(prior) ||
      !isResumableAuthorCheckpointSnapshot(prior) ||
      prior.runId !== proof.checkpoint.runId ||
      previous.snapshot_hash !== proof.checkpoint.snapshotHash ||
      nativeSourceHash(prior) !== proof.checkpoint.snapshotHash ||
      nativeSourceHash(JSON.parse(previous.operation_json)) !== nativeSourceHash(operation) ||
      !parent?.toolOccurrence ||
      nativeSourceHash(parent.operation) !== nativeSourceHash(proof.parent) ||
      !isPlainObject(value.artifacts.chapter_brief_input) ||
      value.artifacts.chapter_brief_input.episodeId !== proof.episodeId
    )
      return sessionRefusal('native-chapter-author-checkpoint-mismatch');
    const oldAssistant = chapterRecord(
      tx,
      'entries',
      Number(parent.toolOccurrence.sourceMessageId.slice(3)),
    );
    const message =
      isPlainObject(oldAssistant) && Array.isArray(oldAssistant.model)
        ? oldAssistant.model[0]
        : undefined;
    const calls =
      isPlainObject(message) && Array.isArray(message.content)
        ? message.content.filter((part) => isPlainObject(part) && part.type === 'toolCall')
        : [];
    const oldCall = calls[parent.toolOccurrence.callIndex];
    if (
      !isPlainObject(oldCall) ||
      !isPlainObject(oldCall.arguments) ||
      oldCall.arguments.episodeId !== proof.episodeId
    )
      return sessionRefusal('native-chapter-author-original-episode-mismatch');
    const authorParams = proof.author.params as Record<string, unknown>;
    for (const key of ['chapterId', 'sceneIds'])
      if (
        nativeSourceHash(oldCall.arguments[key] ?? null) !==
        nativeSourceHash(authorParams[key] ?? null)
      )
        return sessionRefusal('native-chapter-author-target-changed');
    if (intake) intake.proof = proof;
    return proof;
  };
  return chapterAuthorProof;
}
