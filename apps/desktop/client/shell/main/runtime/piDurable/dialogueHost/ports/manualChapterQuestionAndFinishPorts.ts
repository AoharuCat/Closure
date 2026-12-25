import { withdrawStaleQueuedCompactions } from '@closure/pi-runtime-host/runtime/piDurable/compactionInboxHygiene';
import {
  assertNativeManualChapterCurrentInTx,
  MANUAL_CHAPTER_ANSWER_KIND,
  MANUAL_CHAPTER_QUESTION_KIND,
  MANUAL_CHAPTER_REVISION,
  readNativeManualChapterInTx,
} from '../../nativeManualChapterAction';
import { MANUAL_CHAPTER_RESULT_KIND } from '../../nativeManualChapterRead';
import { OPERATION_REVISION, parseNativeOperationSnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeSourceHash, nativeSourceJson } from '../../nativeOperationTool';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import { sessionRefusal } from '../types/ownerGuards';
import type { ConversationId } from '@earendil-works/pi-durable';
import type { DomainPortsDeps } from './domainPortsDeps';
import type { DialogueHostAllPorts } from '../types/publicContracts';

export function createManualChapterQuestionAndFinishPorts(
  deps: DomainPortsDeps,
): Pick<
  DialogueHostAllPorts,
  | 'publishNativeManualChapterQuestion'
  | 'answerNativeManualChapterQuestion'
  | 'finishNativeManualChapter'
> {
  const { actor, assertProject, ensureHost, late, now, projectPath, workbenchCheckpoints } =
    deps.kernel;
  const { chapterCheckpoints } = deps.enhanced;
  return {
    async publishNativeManualChapterQuestion(input) {
      assertProject(input.author.operation.projectPath);
      const host = await ensureHost();
      if (
        !input.runId ||
        input.questionId !== `chapter-content:${input.runId}` ||
        !input.text ||
        input.text.length > 10000 ||
        input.candidates.length < 1 ||
        input.candidates.length > 20 ||
        input.candidates.some(
          (candidate) => !candidate.headline || candidate.headline.length > 4000,
        )
      )
        return sessionRefusal('native-manual-chapter-question-invalid');
      const original = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const original = assertNativeManualChapterCurrentInTx(
          tx,
          input.author.operation,
          actor,
          input.author,
        );
        const saved = chapterCheckpoints.read(tx, {
          projectPath,
          parentSessionId: input.author.operation.sessionId,
          expectedRunId: input.runId,
          forCancellation: true,
        });
        if (!saved) return sessionRefusal('native-manual-chapter-question-checkpoint-unavailable');
        return { ...original, checkpoint: saved.ref };
      });
      const conversation = await host.runtime.harness.conversation(
        Number(original.conversationId) as ConversationId,
        host.context,
      );
      if (!conversation) return sessionRefusal('native-manual-chapter-question-owner-unavailable');
      const data = nativeSourceJson({ ...input, checkpoint: original.checkpoint });
      const submitted = await conversation.submit(
        {
          type: 'write',
          requestId: `manual-question:${input.questionId}`,
          entry: { kind: MANUAL_CHAPTER_QUESTION_KIND, data },
        },
        host.context,
      );
      const status = await submitted.status(host.context);
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        assertNativeManualChapterCurrentInTx(tx, input.author.operation, actor, input.author);
        const entry = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(status.entry),
          )?.record ?? 'null',
        );
        if (
          entry?.kind !== MANUAL_CHAPTER_QUESTION_KIND ||
          String(entry.conversationId) !== original.conversationId ||
          nativeSourceHash(entry.data) !== nativeSourceHash(data)
        )
          return sessionRefusal('native-manual-chapter-question-uncommitted');
      });
    },
    async answerNativeManualChapterQuestion(input) {
      assertProject(input.projectPath);
      const host = await ensureHost();
      const original = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const maps = tx.allSync<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='session' LIMIT 2",
          projectPath,
          input.sessionId,
        );
        if (maps.length !== 1) return undefined;
        const current = tx.getSync<{ revisions_json: string }>(
          "SELECT revisions_json FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
          maps[0].conversation_id,
        );
        const revisions = JSON.parse(current?.revisions_json ?? '{}');
        if (revisions[MANUAL_CHAPTER_REVISION] === undefined) return undefined;
        const snapshot = parseNativeOperationSnapshot(revisions[OPERATION_REVISION]);
        const original = assertNativeManualChapterCurrentInTx(
          tx,
          {
            projectPath,
            sessionId: input.sessionId,
            originalRequestId: snapshot.originalRequestId,
          },
          actor,
        );
        const rows = tx.allSync<{ record: string }>(
          "SELECT record FROM entries WHERE conversation_id=? AND json_extract(record,'$.kind')=? AND json_extract(record,'$.data.questionId')=? ORDER BY id LIMIT 2",
          Number(original.conversationId),
          MANUAL_CHAPTER_QUESTION_KIND,
          input.questionId,
        );
        if (rows.length !== 1) return sessionRefusal('native-manual-chapter-question-unavailable');
        const question = JSON.parse(rows[0].record);
        if (
          nativeSourceHash(question.data.author) !== nativeSourceHash(original.author) ||
          input.questionId !== `chapter-content:${question.data.runId}`
        )
          return sessionRefusal('native-manual-chapter-question-origin-mismatch');
        const checkpoint = chapterCheckpoints.read(tx, {
          projectPath,
          parentSessionId: input.sessionId,
          expectedRunId: question.data.runId,
          forCancellation: true,
        });
        if (
          !checkpoint ||
          nativeSourceHash(checkpoint.ref) !== nativeSourceHash(question.data.checkpoint)
        )
          return sessionRefusal('native-manual-chapter-question-stale');
        if (
          input.answer.kind === 'candidate' &&
          (!Number.isSafeInteger(input.answer.index) ||
            input.answer.index < 0 ||
            question.data.candidates[input.answer.index]?.headline !== input.answer.text)
        )
          return sessionRefusal('native-manual-chapter-answer-candidate-mismatch');
        if (!input.answer.text.trim() || input.answer.text.length > 10000)
          return sessionRefusal('native-manual-chapter-answer-invalid');
        return { ...original, questionEntryId: String(question.id) };
      });
      if (!original) return false;
      const conversation = await host.runtime.harness.conversation(
        Number(original.conversationId) as ConversationId,
        host.context,
      );
      if (!conversation) return sessionRefusal('native-manual-chapter-answer-owner-unavailable');
      const data = nativeSourceJson({
        author: original.author,
        questionId: input.questionId,
        questionEntryId: original.questionEntryId,
        answer: input.answer,
      });
      await withdrawStaleQueuedCompactions(host.runtime, conversation.id, host.context, now());
      const submitted = await conversation.submit(
        {
          type: 'write',
          requestId: `manual-answer:${input.questionId}`,
          entry: {
            kind: MANUAL_CHAPTER_ANSWER_KIND,
            data,
            model: [{ role: 'user', content: input.answer.text, timestamp: now() }],
          },
        },
        host.context,
      );
      const status = await submitted.status(host.context);
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        assertNativeManualChapterCurrentInTx(tx, original.author.operation, actor, original.author);
        const entry = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(status.entry),
          )?.record ?? 'null',
        );
        if (
          entry?.kind !== MANUAL_CHAPTER_ANSWER_KIND ||
          nativeSourceHash(entry.data) !== nativeSourceHash(data)
        )
          return sessionRefusal('native-manual-chapter-answer-conflict');
      });
      return true;
    },
    async finishNativeManualChapter(input) {
      assertProject(input.author.operation.projectPath);
      const host = await ensureHost();
      const original = await host.runtime.adapter.transactionSyncQueued((tx) =>
        readNativeManualChapterInTx(tx, input.author.operation, actor, input.author),
      );
      const conversation = await host.runtime.harness.conversation(
        Number(original.conversationId) as ConversationId,
        host.context,
      );
      if (!conversation) return sessionRefusal('native-manual-chapter-result-owner-unavailable');
      let postFailure: unknown;
      const retainedPre = await host.runtime.adapter.transactionSyncQueued((tx) => {
        const row = tx.getSync<{ record_json: string }>(
          'SELECT record_json FROM closure_pi_workbench_checkpoints WHERE conversation_id=? AND request_id=?',
          original.conversationId,
          input.author.operation.originalRequestId,
        );
        if (!row) return false;
        const checkpoint: unknown = JSON.parse(row.record_json);
        if (
          !isPlainObject(checkpoint) ||
          checkpoint.version !== 1 ||
          typeof checkpoint.preOid !== 'string' ||
          !/^[a-f0-9]{40,64}$/.test(checkpoint.preOid)
        )
          return sessionRefusal('native-manual-chapter-pre-checkpoint-corrupt');
        return checkpoint.status === 'prepared';
      });
      // Reattach the durable native prepared version; begin() reads it without minting post-hoc checkpoints.
      if (retainedPre)
        await workbenchCheckpoints.begin(
          original.conversationId,
          input.author.operation.originalRequestId,
        );
      const resultMeta =
        isPlainObject(input.result) && isPlainObject(input.result.metadata)
          ? input.result.metadata
          : undefined;
      const cancelled = await host.runtime.adapter.transactionSyncQueued(
        (tx) =>
          tx.getSync<{ cancelled: number }>(
            "SELECT cancelled FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
            original.conversationId,
          )?.cancelled === 1,
      );
      try {
        await workbenchCheckpoints.finish(
          original.conversationId,
          input.author.operation.originalRequestId,
          cancelled
            ? 'aborted'
            : resultMeta?.type === 'workbench-chapter-landed'
              ? 'completed'
              : 'error',
        );
      } catch (error) {
        postFailure = error;
      }
      const data = nativeSourceJson({
        ...input,
        ...(postFailure
          ? {
              postCheckpointFailure:
                postFailure instanceof Error ? postFailure.message : String(postFailure),
            }
          : {}),
      });
      const submitted = await conversation.submit(
        {
          type: 'write',
          requestId: `manual-result:${input.author.operation.originalRequestId}`,
          entry: { kind: MANUAL_CHAPTER_RESULT_KIND, data },
        },
        host.context,
      );
      const status = await submitted.status(host.context);
      await host.runtime.adapter.transactionSyncQueued((tx) => {
        const entry = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id=?',
            Number(status.entry),
          )?.record ?? 'null',
        );
        if (
          entry?.kind !== MANUAL_CHAPTER_RESULT_KIND ||
          nativeSourceHash(entry.data) !== nativeSourceHash(data)
        )
          return sessionRefusal('native-manual-chapter-result-conflict');
      });
      const authority = await late.ports.readNativeWorkbench?.({
        projectPath,
        sessionId: input.author.operation.sessionId,
      });
      if (authority?.state === 'execution')
        await late.ports.revokeNativeWorkbenchExecution?.({
          projectPath,
          sessionId: input.author.operation.sessionId,
          expectedRevision: authority.revision,
        });
      if (postFailure) throw postFailure;
    },
  };
}
