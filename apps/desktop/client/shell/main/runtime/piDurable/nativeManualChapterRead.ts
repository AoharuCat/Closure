import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type {
  PiNativeManualChapterAuthorRef,
  PiNativeManualChapterView,
  PiNativeOperationRef,
} from '@closure/shared-contracts';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { readNativeChapterProjectDocumentWithSha } from '../nativeChapterSourceReceipt';
import {
  MANUAL_CHAPTER_QUESTION_KIND,
  MANUAL_CHAPTER_ANSWER_KIND,
  readNativeManualChapterInTx,
} from './nativeManualChapterAction';
import {
  captureNativeToolManifest,
  isNativeMentionInvocation,
  qualifyNativeMentionReceipt,
  parseNativeToolProducer,
  nativeToolSessionId,
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeSourceHash,
  nativeSourceJson,
} from './nativeOperationTool';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { resolveProjectWorkIdentity } from '../../fs/sourceObserver';
import {
  OPERATION_REVISION,
  parseNativeConfiguredRole,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import type { NativeDialoguePorts } from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { readNativeChapterAcceptedInputFromSnapshot } from './dialogueHost/readSelectors/detachedOwnerReaders';
import { MANUAL_CHAPTER_RESULT_KIND } from '@closure/pi-runtime-host/runtime/piDurable/nativeRecipeConstants';
export { MANUAL_CHAPTER_RESULT_KIND };
type Reader = Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>;
/** Native facts only. This projection grants/claims/resumes nothing. */
export function projectNativeManualChapterInTx(
  tx: Reader,
  operation: PiNativeOperationRef,
  actor: string,
  reference?: PiNativeManualChapterAuthorRef,
): PiNativeManualChapterView {
  const original = readNativeManualChapterInTx(tx, operation, actor, reference);
  const current = tx.getSync<{ actor: string; project_path: string; cancelled: number }>(
    "SELECT actor,project_path,cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
    original.conversationId,
  );
  if (!current || current.actor !== actor || current.project_path !== operation.projectPath)
    throw new Error('native-manual-chapter-history-authority-unavailable');
  const meta = readNativeChapterProjectDocumentWithSha(operation.projectPath).doc.meta;
  if (!isPlainObject(meta) || meta.id !== original.artifact.packet.work.workId)
    throw new Error('native-manual-chapter-history-work-mismatch');
  const checkpoint = tx.getSync<{
    run_id: string;
    revision: number;
    snapshot_hash: string;
    snapshot_json: string;
    operation_json: string;
    binding_hash: string;
    actor: string;
  }>(
    'SELECT c.run_id,c.revision,c.snapshot_hash,v.snapshot_json,v.operation_json,v.binding_hash,v.actor FROM closure_pi_chapter_current c JOIN closure_pi_chapter_checkpoints v ON v.project_path=c.project_path AND v.parent_session_id=c.parent_session_id AND v.run_id=c.run_id AND v.revision=c.revision WHERE c.project_path=? AND c.parent_session_id=?',
    operation.projectPath,
    operation.sessionId,
  );
  let saved: PiNativeManualChapterView['checkpoint'];
  if (checkpoint) {
    const snapshot: unknown = JSON.parse(checkpoint.snapshot_json);
    if (
      !isPlainObject(snapshot) ||
      snapshot.runId !== checkpoint.run_id ||
      snapshot.projectPath !== operation.projectPath ||
      checkpoint.actor !== actor ||
      checkpoint.binding_hash !== nativeSourceHash(original.binding) ||
      nativeSourceHash(snapshot) !== checkpoint.snapshot_hash ||
      nativeSourceHash(JSON.parse(checkpoint.operation_json)) !== nativeSourceHash(operation)
    )
      throw new Error('native-manual-chapter-history-checkpoint-mismatch');
    saved = {
      operation,
      snapshot,
      ref: {
        projectPath: operation.projectPath,
        parentSessionId: operation.sessionId,
        runId: checkpoint.run_id,
        revision: checkpoint.revision,
        snapshotHash: checkpoint.snapshot_hash,
      },
    };
  }
  const resultRows = tx.allSync<{ id: number; record: string }>(
    "SELECT id,record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? ORDER BY id LIMIT 2",
    Number(original.conversationId),
    MANUAL_CHAPTER_RESULT_KIND,
  );
  if (resultRows.length > 1) throw new Error('native-manual-chapter-history-result-ambiguous');
  const resultEntry: unknown = resultRows.length ? JSON.parse(resultRows[0].record) : undefined;
  if (
    resultEntry !== undefined &&
    (!isPlainObject(resultEntry) ||
      !isPlainObject(resultEntry.data) ||
      nativeSourceHash(resultEntry.data.author) !== nativeSourceHash(original.author))
  )
    throw new Error('native-manual-chapter-history-result-mismatch');
  const questionRows = tx.allSync<{ id: number; record: string }>(
    "SELECT id,record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? ORDER BY id LIMIT 65",
    Number(original.conversationId),
    MANUAL_CHAPTER_QUESTION_KIND,
  );
  if (questionRows.length > 64) throw new Error('native-manual-chapter-question-window-exhausted');
  const contentQuestions: PiNativeManualChapterView['contentQuestions'] = questionRows.map(
    (row) => {
      const entry: unknown = JSON.parse(row.record);
      const data = isPlainObject(entry) && isPlainObject(entry.data) ? entry.data : undefined;
      if (
        !data ||
        !isPlainObject(data.author) ||
        nativeSourceHash(data.author) !== nativeSourceHash(original.author) ||
        typeof data.runId !== 'string' ||
        data.questionId !== `chapter-content:${data.runId}` ||
        typeof data.text !== 'string' ||
        !Array.isArray(data.candidates) ||
        !isPlainObject(data.checkpoint) ||
        data.checkpoint.projectPath !== operation.projectPath ||
        data.checkpoint.parentSessionId !== operation.sessionId ||
        data.checkpoint.runId !== data.runId ||
        data.candidates.some(
          (candidate) => !isPlainObject(candidate) || typeof candidate.headline !== 'string',
        )
      )
        throw new Error('native-manual-chapter-question-history-mismatch');
      const version = tx.getSync<{ snapshot_hash: string }>(
        'SELECT snapshot_hash FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
        operation.projectPath,
        operation.sessionId,
        data.runId,
        Number(data.checkpoint.revision),
      );
      if (!version || version.snapshot_hash !== data.checkpoint.snapshotHash)
        throw new Error('native-manual-chapter-question-history-checkpoint-mismatch');
      const answers = tx.allSync<{ id: number; record: string }>(
        "SELECT id,record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? AND json_extract(record,'$.data.questionEntryId')=? ORDER BY id LIMIT 2",
        Number(original.conversationId),
        MANUAL_CHAPTER_ANSWER_KIND,
        String(row.id),
      );
      if (answers.length > 1) throw new Error('native-manual-chapter-answer-history-ambiguous');
      const answerEntry: unknown = answers.length ? JSON.parse(answers[0].record) : undefined;
      const answerData =
        isPlainObject(answerEntry) && isPlainObject(answerEntry.data)
          ? answerEntry.data
          : undefined;
      if (
        answerData &&
        (!isPlainObject(answerData.answer) ||
          nativeSourceHash(answerData.author) !== nativeSourceHash(original.author) ||
          answerData.questionId !== data.questionId ||
          typeof answerData.answer.text !== 'string' ||
          !['candidate', 'write'].includes(String(answerData.answer.kind)) ||
          (answerData.answer.kind === 'candidate' &&
            (!Number.isSafeInteger(answerData.answer.index) ||
              Number(answerData.answer.index) < 0 ||
              (
                data.candidates[Number(answerData.answer.index)] as
                  | { headline?: unknown }
                  | undefined
              )?.headline !== answerData.answer.text)))
      )
        throw new Error('native-manual-chapter-answer-history-mismatch');
      const point = data.checkpoint;
      if (
        typeof point.revision !== 'number' ||
        !Number.isSafeInteger(point.revision) ||
        point.revision < 1 ||
        typeof point.snapshotHash !== 'string'
      )
        throw new Error('native-manual-chapter-question-history-checkpoint-invalid');
      const candidates = data.candidates.map((candidate) => {
        if (!isPlainObject(candidate) || typeof candidate.headline !== 'string')
          throw new Error('native-manual-chapter-question-history-candidate-invalid');
        return { headline: candidate.headline };
      });
      let answer: PiNativeManualChapterView['contentQuestions'][number]['answer'];
      if (answerData) {
        const value = answerData.answer;
        if (!isPlainObject(value) || typeof value.text !== 'string')
          throw new Error('native-manual-chapter-answer-history-invalid');
        if (value.kind === 'write')
          answer = { entryId: String(answers[0].id), answer: { kind: 'write', text: value.text } };
        else if (value.kind === 'candidate' && typeof value.index === 'number')
          answer = {
            entryId: String(answers[0].id),
            answer: { kind: 'candidate', text: value.text, index: value.index },
          };
        else throw new Error('native-manual-chapter-answer-history-invalid');
      }
      return {
        entryId: String(row.id),
        question: {
          author: original.author,
          questionId: data.questionId,
          runId: data.runId,
          text: data.text,
          candidates,
        },
        checkpoint: {
          projectPath: operation.projectPath,
          parentSessionId: operation.sessionId,
          runId: data.runId,
          revision: point.revision,
          snapshotHash: point.snapshotHash,
        },
        ...(answer ? { answer } : {}),
      };
    },
  );
  return {
    author: original.author,
    request: original.artifact.packet.request,
    basis: original.artifact.basis,
    contentQuestions,
    chapterId: original.artifact.packet.chapterId,
    ...(original.artifact.packet.createPlan
      ? { createPlan: original.artifact.packet.createPlan }
      : {}),
    ...(saved ? { checkpoint: saved } : {}),
    cancelled: !!current.cancelled,
    ...(isPlainObject(resultEntry) && isPlainObject(resultEntry.data)
      ? {
          result: {
            entryId: String(resultEntry.id),
            value: nativeSourceJson(resultEntry.data.result),
            ...(typeof resultEntry.data.postCheckpointFailure === 'string'
              ? { postCheckpointFailure: resultEntry.data.postCheckpointFailure }
              : {}),
          },
        }
      : {}),
  };
}
/** Cold readonly SQLite, no host construction/recovery/claim/provider. */
export function readNativeManualChapterDetached(
  operation: PiNativeOperationRef,
  actor: string,
  author?: PiNativeManualChapterAuthorRef,
): PiNativeManualChapterView | undefined {
  return withNativeManualRead(operation, (tx) =>
    projectNativeManualChapterInTx(tx, operation, actor, author),
  );
}

/** Whole landing proof on detached readonly SQLite; no host startup/recovery. */
export async function readNativeManualChapterLandingDetached(
  input: Parameters<NonNullable<NativeDialoguePorts['readNativeManualChapterLanding']>>[0],
  actor: string,
) {
  // Resolve after the original source schemas initialize; no host is constructed.
  const { readNativeManualChapterLandingInTx } = await import('./nativeManualChapterLanding');
  return withNativeManualRead(input.author.operation, (tx) =>
    readNativeManualChapterLandingInTx(tx, input, actor),
  );
}

/** Exact original occurrence proof on a readonly snapshot. No host or recovery is constructed. */
export function readNativeMentionByteAssemblyDetached(
  input: Parameters<NonNullable<NativeDialoguePorts['readNativeMentionByteAssembly']>>[0],
  actor: string,
) {
  return withNativeReadonlySnapshot(input.operation.projectPath, (tx) => {
    const accepted = readNativeChapterAcceptedInputFromSnapshot(tx, input.operation, actor);
    const identity = resolveProjectWorkIdentity(input.operation.projectPath);
    if (!identity.ok) throw new Error('native-mention-work-mismatch');
    const row = tx.getSync<{
      occurrence_key: string;
      tool_id: string;
      origin: string;
      session_id: string;
      params_hash: string;
      manifest_revision: string;
      status: string;
      authority_json: string | null;
      evidence_json: string | null;
      result_json: string | null;
    }>(
      'SELECT occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,authority_json,evidence_json,result_json FROM closure_pi_occurrences WHERE occurrence_key=?',
      input.occurrenceKey,
    );
    if (!row || row.status !== 'confirmed') return undefined;
    const authority = JSON.parse(row.authority_json ?? 'null');
    const producer = parseNativeToolProducer(authority?.revisions?.[NATIVE_TOOL_PRODUCER_REVISION]);
    const current = tx.getSync<{ actor: string; project_path: string; revisions_json: string }>(
      "SELECT actor,project_path,revisions_json FROM closure_pi_authority WHERE scope='session' AND scope_id=?",
      row.session_id,
    );
    const binding = tx.getSync<{ binding_json: string }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
      accepted.nativeOriginal.conversationId,
      input.operation.originalRequestId,
    );
    const snapshot = parseNativeOperationSnapshot(
      JSON.parse(binding?.binding_json ?? 'null')?.authority?.revisions?.[OPERATION_REVISION],
    );
    const role = parseNativeConfiguredRole(snapshot.roles['chain-mutation']);
    const spec = captureNativeToolManifest(role.toolCandidates ?? []).find(
      (value) => value.id === 'record_episode_mentions',
    );
    if (
      row.origin !== 'native-operation-tool' ||
      row.tool_id !== 'record_episode_mentions' ||
      row.params_hash !== input.paramsHash ||
      row.manifest_revision !== input.manifestRevision ||
      authority.actor !== actor ||
      authority.projectPath !== input.operation.projectPath ||
      current?.actor !== actor ||
      current.project_path !== input.operation.projectPath ||
      JSON.parse(current.revisions_json)[NATIVE_TOOL_PRODUCER_REVISION] !==
        authority.revisions[NATIVE_TOOL_PRODUCER_REVISION] ||
      producer.conversationId !== accepted.nativeOriginal.conversationId ||
      producer.requestId !== input.operation.originalRequestId ||
      producer.role !== 'chain-mutation' ||
      nativeSourceHash(producer.operation) !== nativeSourceHash(input.operation) ||
      producer.toolOccurrence ||
      producer.rootToolOccurrence ||
      nativeSourceHash(producer.lineage) !== nativeSourceHash(accepted.nativeOriginal.lineage) ||
      nativeToolSessionId(producer) !== row.session_id ||
      row.occurrence_key !== `${row.session_id}:leaf` ||
      !spec ||
      (spec.manifestRevision ?? nativeSourceHash(spec)) !== row.manifest_revision ||
      !isNativeMentionInvocation(accepted.executionKey, producer.invocationKey)
    )
      throw new Error('native-mention-original-producer-mismatch');
    const receipt = qualifyNativeMentionReceipt(
      producer,
      JSON.parse(row.evidence_json ?? 'null'),
      JSON.parse(row.result_json ?? 'null'),
    );
    if (
      receipt.paramsHash !== row.params_hash ||
      receipt.manifestRevision !== row.manifest_revision ||
      receipt.projectId !== identity.identity.registryId ||
      receipt.episodeId !== accepted.episodeId
    )
      throw new Error('native-mention-original-scope-mismatch');
    return receipt;
  });
}
function withNativeManualRead<T>(
  operation: PiNativeOperationRef,
  read: (tx: Reader) => T,
): T | undefined {
  assertSafePath(operation.projectPath);
  const physical = realpathSync.native(path.resolve(operation.projectPath));
  const file = path.join(physical, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
  assertWithinProject(physical, file);
  if (!existsSync(file)) return undefined;
  const db = openManagedSqliteDatabase(file, { readonly: true });
  try {
    db.exec('BEGIN');
    const tx = {
      getSync: (sql: string, ...args: unknown[]) => db.prepare(sql).get(...args),
      allSync: (sql: string, ...args: unknown[]) => db.prepare(sql).all(...args),
    } as Reader;
    if (
      !tx.getSync(
        "SELECT 1 FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='session'",
        operation.projectPath,
        operation.sessionId,
      )
    )
      return undefined;
    return read(tx);
  } finally {
    db.close();
  }
}

import { registerDbRuntimePorts } from '@closure/shell-core/core/dbRuntimePorts';
import { registerNativeDialoguePorts } from '@closure/shell-core/core/nativeDialoguePorts';
registerDbRuntimePorts({
  mentionQualificationNative: {
    readNativeMentionByteAssemblyDetached: readNativeMentionByteAssemblyDetached as never,
  },
});
registerNativeDialoguePorts({
  projectNativeManualChapterInTx: projectNativeManualChapterInTx as never,
  readNativeMentionByteAssemblyDetached: readNativeMentionByteAssemblyDetached as never,
});
