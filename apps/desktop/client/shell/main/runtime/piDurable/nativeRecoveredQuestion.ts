import {
  recoveredAuthorQuestionRequestId,
  type PiNativeRecoveredAuthorQuestion,
} from '@closure/shared-contracts';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { isPlainObject } from './runBudget';
import { readRecoveredReadContext } from './readContextQuestions';
import { readQualifiedReadContextFacts as readReadContextProjectFacts } from './readQualifiedReadContextFacts';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';

export const RECOVERED_QUESTION_REVISION = 'closure.recovered-author-question';
const refuse = (reason: string): never => {
  throw new Error(`native-author-question-recovery-${reason}`);
};
/** Reads immutable native source data. It never resumes or grants the old tool. */
export function readRecoveredAuthorQuestion(
  tx: BetterSqliteTransactionContext,
  input: {
    projectPath: string;
    sessionId: string;
    conversationId: string;
    requestId: string;
    reference: PiNativeRecoveredAuthorQuestion;
    expectedRevision?: string;
  },
) {
  const requestId = recoveredAuthorQuestionRequestId(input.reference);
  if (requestId !== input.requestId) return refuse('request-id-mismatch');
  const maps = tx.allSync<{ conversation_id: string }>(
    "SELECT conversation_id FROM closure_pi_session_map WHERE project_path = ? AND business_id = ? AND map_kind IN ('session', 'child')",
    input.projectPath,
    input.sessionId,
  );
  if (maps.length !== 1 || maps[0].conversation_id !== input.conversationId)
    return refuse('session-mismatch');
  const read = (table: 'entries' | 'tasks', id: string): unknown => {
    const row = tx.getSync<{ record: string }>(
      `SELECT record FROM ${table} WHERE id = ?`,
      Number(id),
    );
    try {
      return row ? JSON.parse(row.record) : undefined;
    } catch {
      return refuse('source-corrupt');
    }
  };
  const reference = input.reference;
  const assistant = read('entries', reference.sourceAssistantEntryId);
  const tool = read('tasks', reference.originalToolTaskId);
  const result = read('entries', reference.resultEntryId);
  if (
    !isPlainObject(assistant) ||
    assistant.kind !== 'pi.assistant' ||
    String(assistant.conversationId) !== input.conversationId ||
    !Number.isSafeInteger(assistant.byTaskId) ||
    !Array.isArray(assistant.model) ||
    assistant.model.length !== 1 ||
    !isPlainObject(assistant.model[0]) ||
    assistant.model[0].role !== 'assistant' ||
    !Array.isArray(assistant.model[0].content)
  )
    return refuse('assistant-unavailable');
  const calls = assistant.model[0].content.filter(
    (value: unknown) =>
      isPlainObject(value) && value.type === 'toolCall' && value.id === reference.toolCallId,
  );
  const call = calls[0];
  if (
    calls.length !== 1 ||
    !isPlainObject(call) ||
    call.name !== 'ask_author' ||
    !isPlainObject(call.arguments)
  )
    return refuse('question-unavailable');
  if (call.arguments.readContextChoices !== undefined && !reference.readContext)
    return refuse('read-context-choice-required');
  const readContext = readRecoveredReadContext(tx, input);
  if (readContext) {
    const facts = readReadContextProjectFacts(input.projectPath);
    if (!facts || nativeSourceHash(facts) !== readContext.factsHash)
      return refuse('read-context-source-drift');
    const nativeQuestion = read('entries', reference.readContext!.question.entryId);
    if (
      !isPlainObject(nativeQuestion) ||
      !isPlainObject(nativeQuestion.data) ||
      nativeSourceHash(nativeQuestion.data.params) !== nativeSourceHash(call.arguments)
    )
      return refuse('read-context-params-mismatch');
  }
  const generation = read('tasks', String(assistant.byTaskId));
  if (
    !isPlainObject(generation) ||
    generation.kind !== 'pi.generation' ||
    String(generation.conversationId) !== input.conversationId ||
    !isPlainObject(generation.state) ||
    generation.state.status !== 'terminal' ||
    !isPlainObject(generation.state.outcome) ||
    generation.state.outcome.status !== 'completed' ||
    !isPlainObject(generation.state.outcome.result) ||
    generation.state.outcome.result.entryId !== Number(reference.sourceAssistantEntryId)
  )
    return refuse('generation-unavailable');
  if (
    !isPlainObject(tool) ||
    tool.kind !== 'pi.tool' ||
    String(tool.conversationId) !== input.conversationId ||
    tool.owner !== assistant.byTaskId ||
    tool.abortRequested !== false ||
    !isPlainObject(tool.input) ||
    tool.input.assistant !== Number(reference.sourceAssistantEntryId) ||
    tool.input.callId !== reference.toolCallId ||
    !isPlainObject(tool.state) ||
    tool.state.status !== 'terminal' ||
    !isPlainObject(tool.state.outcome) ||
    tool.state.outcome.status !== 'failed' ||
    !isPlainObject(tool.state.outcome.result) ||
    tool.state.outcome.result.entryId !== Number(reference.resultEntryId)
  )
    return refuse('tool-not-interrupted');
  const error = tool.state.outcome.error;
  const message =
    typeof error === 'string'
      ? error
      : isPlainObject(error) && typeof error.message === 'string'
        ? error.message
        : '';
  if (!message.includes('Tool ask_author was interrupted and may have partially run'))
    return refuse('tool-not-interrupted');
  if (
    !isPlainObject(result) ||
    result.kind !== 'pi.tool-result' ||
    result.byTaskId !== Number(reference.originalToolTaskId) ||
    String(result.conversationId) !== input.conversationId ||
    !Array.isArray(result.model) ||
    result.model.length !== 1 ||
    !isPlainObject(result.model[0]) ||
    result.model[0].role !== 'toolResult' ||
    result.model[0].toolName !== 'ask_author' ||
    result.model[0].toolCallId !== reference.toolCallId ||
    result.model[0].isError !== true ||
    (isPlainObject(result.model[0].details) &&
      Object.hasOwn(result.model[0].details, 'authorAnswer'))
  )
    return refuse('answer-already-committed-or-unavailable');
  const own = tx.getSync<{ entry: number }>(
    "SELECT json_extract(record, '$.entry') AS entry FROM submissions WHERE conversation_id = ? AND request_id = ?",
    Number(input.conversationId),
    requestId,
  );
  const newer = tx.getSync<{ id: number }>(
    "SELECT id FROM entries WHERE conversation_id = ? AND id > ? AND json_extract(record, '$.kind') = 'pi.user' AND id != ? LIMIT 1",
    Number(input.conversationId),
    Number(reference.sourceAssistantEntryId),
    own?.entry ?? -1,
  );
  if (newer) return refuse('stale-newer-author-input');
  const revision = canonicalJsonHash({
    reference,
    question: call.arguments,
    result: { id: result.id, byTaskId: result.byTaskId, isError: true },
  } as never);
  if (input.expectedRevision !== undefined && input.expectedRevision !== revision)
    return refuse('source-drift');
  // This is a new human decision. Old model deadlines and reservations are never revived.
  return { requestId, revision, readContext };
}
