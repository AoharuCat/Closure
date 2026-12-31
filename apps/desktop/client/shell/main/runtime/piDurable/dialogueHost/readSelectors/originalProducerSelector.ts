import { PiAdmissionAuthorityError } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import {
  OPERATION_REVISION,
  parseNativeOperationSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  LIVE_TOOL_ORIGIN_SCAN_LIMIT,
  type NativeLiveToolProducer,
  qualifyNativeAcceptedToolProducer,
  qualifyNativeAuthorToolProducer,
  qualifyNativeConfiguredRoleToolProducer,
  qualifyNativeLiveToolProducer,
  qualifyNativeOriginalAnswer,
  qualifyNativeWorkbenchToolProducer,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  nativeId,
  type NativeOriginalOriginInput,
  type NativeOwnerReadContext,
  sessionRefusal,
} from '../types/ownerGuards';
import { readCachedBindingJson } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/readSelectors/bindingJsonCache';
import { isUnansweredChapterLocalRoot } from './unansweredChapterLocalRoot';

export function createOriginalProducerSelector(projectPath: string, actor: string) {
  return function readOriginalProducerInTx(
    host: NativeOwnerReadContext,
    tx: BetterSqliteTransactionContext,
    input: NativeOriginalOriginInput,
    visited: Set<string>,
  ) {
    const key = input.sessionId + '\0' + input.originalRequestId;
    if (visited.has(key) || visited.size >= 64)
      return sessionRefusal('native-one-shot-original-nested-chain-unsupported');
    visited.add(key);
    const mappings = tx.allSync<{
      conversation_id: string;
      parent_business_id: string | null;
      map_kind: string;
    }>(
      `SELECT conversation_id, parent_business_id, map_kind FROM closure_pi_session_map
       WHERE project_path = ? AND business_id = ? AND map_kind IN ('session', 'child', 'oneshot', 'card')`,
      projectPath,
      input.sessionId,
    );
    if (mappings.length !== 1)
      return sessionRefusal(
        mappings.length
          ? 'native-one-shot-original-map-ambiguous'
          : 'native-one-shot-original-map-unavailable',
      );
    const mapping = mappings[0];
    const conversationId = mapping.conversation_id;
    nativeId(conversationId);
    if (
      input.expectedConversationId !== undefined &&
      conversationId !== input.expectedConversationId
    )
      return sessionRefusal('native-one-shot-original-map-mismatch');
    const submissionRow = tx.getSync<{ record: string; status: string }>(
      'SELECT record, status FROM submissions WHERE conversation_id = ? AND request_id = ?',
      Number(conversationId),
      input.originalRequestId,
    );
    const binding = tx.getSync<{ binding_json: string | null }>(
      'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id = ? AND request_id = ?',
      conversationId,
      input.originalRequestId,
    );
    const allowEnhancedUnansweredRoot =
      input.acceptedToolSource === undefined &&
      input.toolOccurrence === undefined &&
      submissionRow?.status === 'unanswered' &&
      (() => {
        try {
          const parsed = (
            typeof binding?.binding_json === 'string'
              ? readCachedBindingJson(binding.binding_json).parsed
              : null
          ) as { authority?: { revisions?: Record<string, string> } } | null;
          const op = parsed?.authority?.revisions?.[OPERATION_REVISION];
          return (
            typeof op === 'string' && Boolean(parseNativeOperationSnapshot(op).enhancedGeneration)
          );
        } catch {
          return false;
        }
      })();
    const allowUnansweredChapterLocalRoot =
      input.acceptedToolSource === undefined &&
      input.toolOccurrence === undefined &&
      input.configuredRoleWitness === true &&
      input.nativeAuthorParamsHash === undefined &&
      submissionRow?.status === 'unanswered' &&
      isUnansweredChapterLocalRoot(tx, projectPath, conversationId, input, binding?.binding_json);
    const allowCrashedWriteChapterParent =
      input.toolOccurrence?.toolName === 'write_chapter' &&
      input.configuredRoleWitness === true &&
      input.nativeAuthorParamsHash === undefined;
    const summaryContinuation = host.summaryContinuation(tx, input);
    const allowCrashedConfiguredParent = allowCrashedWriteChapterParent || summaryContinuation;
    if (
      input.acceptedToolSource !== undefined
        ? !submissionRow || !['placed', 'done'].includes(submissionRow.status)
        : input.toolOccurrence === undefined
          ? submissionRow?.status !== 'done' &&
            !allowEnhancedUnansweredRoot &&
            !allowUnansweredChapterLocalRoot
          : !submissionRow ||
            !(
              allowCrashedConfiguredParent ? ['placed', 'done', 'unanswered'] : ['placed', 'done']
            ).includes(submissionRow.status)
    )
      return sessionRefusal('native-one-shot-original-submission-unavailable');
    if (!submissionRow) return sessionRefusal('native-one-shot-original-submission-unavailable');
    let producer: { taskId: number };
    let liveProducer: NativeLiveToolProducer | undefined;
    if (input.acceptedToolSource !== undefined) {
      const source = input.acceptedToolSource;
      const read = (table: 'entries' | 'tasks', id: number) =>
        JSON.parse(
          tx.getSync<{ record: string }>(`SELECT record FROM ${table} WHERE id = ?`, id)?.record ??
            '',
        );
      const submission = JSON.parse(submissionRow.record);
      const tool = read('tasks', source.toolTaskId);
      if (
        isPlainObject(tool) &&
        isPlainObject(tool.state) &&
        (tool.state.status !== 'terminal' ||
          !isPlainObject(tool.state.outcome) ||
          tool.state.outcome.status !== 'completed')
      )
        return sessionRefusal('native-author-publication-uncommitted');
      const resultId = tool?.state?.outcome?.result?.entryId;
      if (!Number.isSafeInteger(resultId) || resultId < 1)
        return sessionRefusal('native-author-publication-result-missing');
      const result = read('entries', resultId);
      const message = result?.model?.[0];
      if (
        isPlainObject(message) &&
        (message.isError !== false ||
          !isPlainObject(message.details) ||
          !isPlainObject(message.details.authorProposal))
      )
        return sessionRefusal('native-author-publication-uncommitted');
      liveProducer = qualifyNativeAcceptedToolProducer(
        {
          ...source,
          ...input,
          occurrence: source.occurrence,
          conversationId,
          submission,
          inputEntry: read('entries', source.inputEntryId),
          assistant: read('entries', Number(source.occurrence.sourceMessageId.slice(3))),
          generation: read('tasks', source.taskId),
          tool,
          result,
        },
        { tx, projectPath },
      );
      producer = liveProducer;
    } else if (input.toolOccurrence !== undefined) {
      try {
        const submission = JSON.parse(submissionRow.record);
        const inputEntry = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id = ?',
            submission?.entry,
          )?.record ?? '',
        );
        const assistant = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM entries WHERE id = ?',
            Number(input.toolOccurrence.sourceMessageId.slice(3)),
          )?.record ?? '',
        );
        const generation = JSON.parse(
          tx.getSync<{ record: string }>(
            'SELECT record FROM tasks WHERE id = ?',
            assistant?.byTaskId,
          )?.record ?? '',
        );
        const allowSettledPlacedWriteChapterParent =
          submissionRow.status === 'placed' &&
          allowCrashedWriteChapterParent &&
          isPlainObject(generation) &&
          isPlainObject(generation.state) &&
          generation.state.status === 'terminal';
        if (
          (submissionRow.status === 'unanswered' && allowCrashedConfiguredParent) ||
          allowSettledPlacedWriteChapterParent
        ) {
          const entryId = Number(input.toolOccurrence.sourceMessageId.slice(3));
          const calls =
            isPlainObject(assistant) &&
            assistant.id === entryId &&
            assistant.kind === 'pi.assistant' &&
            String(assistant.conversationId) === conversationId &&
            Array.isArray(assistant.model) &&
            isPlainObject(assistant.model[0]) &&
            Array.isArray(assistant.model[0].content)
              ? assistant.model[0].content.filter(
                  (part: unknown) => isPlainObject(part) && part.type === 'toolCall',
                )
              : [];
          const call = calls[input.toolOccurrence.callIndex];
          if (
            !isPlainObject(submission) ||
            submission.type !== 'input' ||
            String(submission.conversationId) === '' ||
            String(submission.conversationId) !== conversationId ||
            submission.requestId !== input.originalRequestId ||
            !isPlainObject(inputEntry) ||
            inputEntry.kind !== 'pi.user' ||
            inputEntry.id !== submission.entry ||
            !isPlainObject(call) ||
            call.id !== input.toolOccurrence.callId ||
            call.name !== input.toolOccurrence.toolName ||
            !isPlainObject(call.arguments) ||
            !isPlainObject(generation) ||
            generation.id !== assistant?.byTaskId ||
            generation.kind !== 'pi.generation' ||
            String(generation.conversationId) !== conversationId ||
            generation.abortRequested !== false ||
            !isPlainObject(generation.state) ||
            generation.state.status !== 'terminal'
          ) {
            return sessionRefusal('native-one-shot-original-live-generation-unavailable');
          }
          producer = { taskId: Number(generation.id) };
        } else {
          const ids: unknown = generation?.state?.checkpoint?.tools;
          if (
            !Array.isArray(ids) ||
            ids.length > LIVE_TOOL_ORIGIN_SCAN_LIMIT ||
            !ids.every((id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0)
          )
            return sessionRefusal('native-one-shot-original-live-task-window-unsupported');
          const tools = ids.map((id) =>
            JSON.parse(
              tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id = ?', id)?.record ??
                '',
            ),
          );
          const facts = {
            ...input,
            conversationId,
            occurrence: input.toolOccurrence,
            submission,
            inputEntry,
            assistant,
            generation,
            tools,
          };
          liveProducer =
            generation?.memos?.[PREPARATION_ORIGIN_MEMO]?.kind === 'generic'
              ? qualifyNativeWorkbenchToolProducer(
                  tx,
                  facts,
                  projectPath,
                  input.nativeAuthorParamsHash,
                )
              : input.nativeAuthorParamsHash === undefined
                ? (input.configuredRoleWitness === true || host.hasExternal(conversationId)
                    ? qualifyNativeConfiguredRoleToolProducer
                    : qualifyNativeLiveToolProducer)(facts)
                : qualifyNativeAuthorToolProducer({
                    ...facts,
                    acceptedParamsHash: input.nativeAuthorParamsHash,
                  });
          producer = liveProducer;
        }
      } catch (error) {
        if (error instanceof PiAdmissionAuthorityError) throw error;
        if (error instanceof Error && error.message.startsWith('native-one-shot-original-'))
          throw error;
        return sessionRefusal('native-one-shot-original-live-record-corrupt');
      }
    } else if (allowEnhancedUnansweredRoot || allowUnansweredChapterLocalRoot) {
      let submission: Record<string, unknown> | null = null;
      let inputEntry: Record<string, unknown> | null = null;
      try {
        submission = JSON.parse(submissionRow.record) as Record<string, unknown>;
        inputEntry =
          typeof submission?.entry === 'number'
            ? (JSON.parse(
                tx.getSync<{ record: string }>(
                  'SELECT record FROM entries WHERE id = ?',
                  submission.entry,
                )?.record ?? 'null',
              ) as Record<string, unknown>)
            : null;
      } catch {
        return sessionRefusal('native-one-shot-original-producer-corrupt');
      }
      if (
        !isPlainObject(submission) ||
        submission.type !== 'input' ||
        String(submission.conversationId) !== conversationId ||
        submission.requestId !== input.originalRequestId ||
        !isPlainObject(inputEntry) ||
        inputEntry.kind !== 'pi.user' ||
        inputEntry.id !== submission.entry ||
        String(inputEntry.conversationId) !== conversationId
      ) {
        return sessionRefusal('native-one-shot-original-answer-unavailable');
      }
      producer = { taskId: 0 };
    } else {
      let submission: { answer?: unknown };
      let answer: { byTaskId?: unknown };
      let task: unknown;
      try {
        submission = JSON.parse(submissionRow.record);
        if (
          typeof submission?.answer !== 'number' ||
          !Number.isSafeInteger(submission.answer) ||
          submission.answer < 1
        )
          return sessionRefusal('native-one-shot-original-answer-unavailable');
        const answerRow = tx.getSync<{ record: string }>(
          'SELECT record FROM entries WHERE id = ?',
          submission.answer,
        );
        answer = JSON.parse(answerRow?.record ?? '');
        if (
          typeof answer?.byTaskId !== 'number' ||
          !Number.isSafeInteger(answer.byTaskId) ||
          answer.byTaskId < 1
        )
          return sessionRefusal('native-one-shot-original-producer-unavailable');
        const taskRow = tx.getSync<{ record: string }>(
          'SELECT record FROM tasks WHERE id = ?',
          answer.byTaskId,
        );
        task = JSON.parse(taskRow?.record ?? '');
      } catch {
        return sessionRefusal('native-one-shot-original-producer-corrupt');
      }
      producer = qualifyNativeOriginalAnswer({
        conversationId,
        originalRequestId: input.originalRequestId,
        submission,
        answer,
        task,
      });
    }
    const current = host.authority.adjudicateInTx(tx, 'conversation', conversationId, {
      actor,
      expectedProjectPath: projectPath,
    });
    if (!current.ok) return sessionRefusal(`native-one-shot-original-${current.code}`);
    let costTaskId = producer.taskId;
    const producingTask =
      producer.taskId === 0
        ? undefined
        : JSON.parse(
            tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id = ?', producer.taskId)
              ?.record ?? '',
          );
    const producerEntryId = input.toolOccurrence
      ? Number(input.toolOccurrence.sourceMessageId.slice(3))
      : producingTask?.state?.outcome?.result?.entryId;
    const producerEntry =
      producerEntryId === undefined
        ? undefined
        : JSON.parse(
            tx.getSync<{ record: string }>(
              'SELECT record FROM entries WHERE id = ?',
              producerEntryId,
            )?.record ?? '',
          );
    const invocationDiagnostics = producerEntry?.model?.[0]?.diagnostics?.filter(
      (diagnostic: { type?: string }) => diagnostic.type === 'closure.external-usage',
    );
    if (invocationDiagnostics?.length) {
      if (invocationDiagnostics.length !== 1 || producerEntry.byTaskId !== producer.taskId)
        return sessionRefusal('cli-native-original-alias-invalid');
      const attemptId = invocationDiagnostics[0].details?.invocationAttemptId;
      const attempt =
        typeof attemptId === 'string'
          ? tx.getSync<{ task_id: string; conversation_id: string; outcome_json: string }>(
              'SELECT task_id, conversation_id, outcome_json FROM closure_pi_attempts WHERE attempt_id = ?',
              attemptId,
            )
          : undefined;
      const invocation = attempt && JSON.parse(attempt.outcome_json).cliInvocation;
      if (
        !attempt ||
        attempt.conversation_id !== conversationId ||
        !/^[1-9][0-9]*$/.test(attempt.task_id) ||
        invocation?.version !== 1 ||
        invocation.originalRequestId !== input.originalRequestId ||
        invocation.taskId !== attempt.task_id
      ) {
        return sessionRefusal('cli-native-original-alias-unavailable');
      }
      costTaskId = Number(attempt.task_id);
    }
    return {
      mapping,
      conversationId,
      liveProducer,
      binding,
      current,
      costTaskId,
      invocationDiagnostics,
      ...(allowEnhancedUnansweredRoot ? { enhancedPreflight: true as const } : {}),
      ...(allowUnansweredChapterLocalRoot ? { unansweredChapterLocalRoot: true as const } : {}),
      ...(submissionRow.status === 'unanswered' && allowCrashedWriteChapterParent
        ? { crashedWriteChapterParent: true as const }
        : {}),
    };
  };
}
