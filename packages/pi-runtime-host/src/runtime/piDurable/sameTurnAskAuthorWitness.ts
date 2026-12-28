import { isPlainObject } from './runBudget';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';

const SAME_TURN_ASK_AUTHOR_SCAN_LIMIT = 256;

const isPositiveSafeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export type PiDurableRecordReader = (
  tx: BetterSqliteTransactionContext,
  table: 'entries' | 'tasks',
  id: number,
) => unknown;

function isVerifiedAskAuthorToolResultInTx(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  parentEntryId: number,
  entry: Record<string, unknown>,
  readRecord: PiDurableRecordReader,
): boolean {
  const msg = Array.isArray(entry.model) && entry.model.length === 1 ? entry.model[0] : undefined;
  const answer =
    isPlainObject(msg) && isPlainObject(msg.details) ? msg.details.authorAnswer : undefined;
  if (
    entry.kind !== 'pi.tool-result' ||
    String(entry.conversationId) !== conversationId ||
    !isPositiveSafeInt(entry.id) ||
    !isPositiveSafeInt(entry.byTaskId) ||
    !isPlainObject(msg) ||
    msg.role !== 'toolResult' ||
    msg.toolName !== 'ask_author' ||
    msg.isError !== false ||
    typeof msg.toolCallId !== 'string' ||
    !msg.toolCallId ||
    !isPlainObject(answer)
  )
    return false;
  const hasAnswerText = typeof answer.text === 'string' && answer.text.trim().length > 0;
  const validAnswer =
    (answer.kind === 'candidate' &&
      typeof answer.index === 'number' &&
      Number.isSafeInteger(answer.index) &&
      answer.index >= 0 &&
      hasAnswerText) ||
    (answer.kind === 'write' && hasAnswerText);
  if (!validAnswer) return false;
  const toolTask = readRecord(tx, 'tasks', entry.byTaskId);
  if (
    !isPlainObject(toolTask) ||
    toolTask.id !== entry.byTaskId ||
    toolTask.kind !== 'pi.tool' ||
    String(toolTask.conversationId) !== conversationId ||
    toolTask.abortRequested !== false ||
    !isPositiveSafeInt(toolTask.owner) ||
    !isPlainObject(toolTask.input) ||
    toolTask.input.callId !== msg.toolCallId ||
    !isPositiveSafeInt(toolTask.input.assistant) ||
    toolTask.input.assistant <= parentEntryId ||
    toolTask.input.assistant >= entry.id ||
    !isPlainObject(toolTask.state) ||
    toolTask.state.status !== 'terminal' ||
    !isPlainObject(toolTask.state.outcome) ||
    toolTask.state.outcome.status !== 'completed' ||
    !isPlainObject(toolTask.state.outcome.result) ||
    toolTask.state.outcome.result.entryId !== entry.id
  )
    return false;
  const askAssistant = readRecord(tx, 'entries', toolTask.input.assistant);
  const askMsg =
    isPlainObject(askAssistant) &&
    Array.isArray(askAssistant.model) &&
    askAssistant.model.length === 1
      ? askAssistant.model[0]
      : undefined;
  const askCalls =
    isPlainObject(askMsg) && askMsg.role === 'assistant' && Array.isArray(askMsg.content)
      ? askMsg.content.filter(
          (p) =>
            isPlainObject(p) &&
            p.type === 'toolCall' &&
            p.name === 'ask_author' &&
            p.id === msg.toolCallId,
        )
      : [];
  const askGen = readRecord(tx, 'tasks', toolTask.owner);
  return (
    isPlainObject(askAssistant) &&
    askAssistant.id === toolTask.input.assistant &&
    askAssistant.kind === 'pi.assistant' &&
    String(askAssistant.conversationId) === conversationId &&
    askAssistant.byTaskId === toolTask.owner &&
    askCalls.length === 1 &&
    isPlainObject(askGen) &&
    askGen.id === toolTask.owner &&
    askGen.kind === 'pi.generation' &&
    String(askGen.conversationId) === conversationId &&
    askGen.abortRequested === false &&
    isPlainObject(askGen.state) &&
    askGen.state.status === 'terminal' &&
    isPlainObject(askGen.state.outcome) &&
    askGen.state.outcome.status === 'completed' &&
    isPlainObject(askGen.state.outcome.result) &&
    askGen.state.outcome.result.entryId === askAssistant.id
  );
}

/**
 * Verifies that a genuine persisted, completed, non-aborted `ask_author` tool receipt
 * exists strictly after the latest prior `write_chapter` call and before the incoming
 * same-turn `write_chapter` occurrence in the same conversation, and that no earlier
 * parallel `write_chapter` call exists in the same assistant message.
 */
export function hasVerifiedSameTurnAskAuthorAnswerInTx(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  parentEntryId: number,
  occurrenceEntryId: number,
  submissionEntryId: number,
  readRecord: PiDurableRecordReader,
  occurrenceCallIndex: number,
): boolean {
  if (
    !isPositiveSafeInt(parentEntryId) ||
    !isPositiveSafeInt(occurrenceEntryId) ||
    !isPositiveSafeInt(submissionEntryId) ||
    typeof occurrenceCallIndex !== 'number' ||
    !Number.isSafeInteger(occurrenceCallIndex) ||
    occurrenceCallIndex < 0 ||
    occurrenceEntryId <= parentEntryId ||
    parentEntryId <= submissionEntryId
  )
    return false;
  const occurrenceEntry = readRecord(tx, 'entries', occurrenceEntryId);
  const occurrenceMsg =
    isPlainObject(occurrenceEntry) &&
    Array.isArray(occurrenceEntry.model) &&
    occurrenceEntry.model.length === 1
      ? occurrenceEntry.model[0]
      : undefined;
  const occurrenceCalls =
    isPlainObject(occurrenceMsg) &&
    occurrenceMsg.role === 'assistant' &&
    Array.isArray(occurrenceMsg.content)
      ? occurrenceMsg.content.filter(
          (p): p is Record<string, unknown> => isPlainObject(p) && p.type === 'toolCall',
        )
      : undefined;
  if (
    !isPlainObject(occurrenceEntry) ||
    occurrenceEntry.id !== occurrenceEntryId ||
    occurrenceEntry.kind !== 'pi.assistant' ||
    String(occurrenceEntry.conversationId) !== conversationId ||
    !occurrenceCalls ||
    occurrenceCallIndex >= occurrenceCalls.length ||
    occurrenceCalls[occurrenceCallIndex]?.name !== 'write_chapter' ||
    occurrenceCalls.slice(0, occurrenceCallIndex).some((p) => p.name === 'write_chapter')
  )
    return false;
  const rows = tx.allSync<{ id: number; record: string }>(
    'SELECT id,record FROM entries WHERE conversation_id=? AND id>? AND id<? ORDER BY id ASC LIMIT ?',
    Number(conversationId),
    parentEntryId,
    occurrenceEntryId,
    SAME_TURN_ASK_AUTHOR_SCAN_LIMIT + 1,
  );
  if (rows.length === 0 || rows.length > SAME_TURN_ASK_AUTHOR_SCAN_LIMIT) return false;
  let latestWriteId = parentEntryId;
  let latestAskId = -1;
  for (const row of rows) {
    let entry: unknown;
    try {
      entry = JSON.parse(row.record);
    } catch {
      continue;
    }
    if (!isPlainObject(entry) || entry.id !== row.id) continue;
    const first = Array.isArray(entry.model) ? entry.model[0] : undefined;
    if (
      entry.kind === 'pi.assistant' &&
      String(entry.conversationId) === conversationId &&
      isPlainObject(first) &&
      Array.isArray(first.content) &&
      first.content.some(
        (p) => isPlainObject(p) && p.type === 'toolCall' && p.name === 'write_chapter',
      )
    ) {
      latestWriteId = row.id;
    } else if (
      isVerifiedAskAuthorToolResultInTx(tx, conversationId, parentEntryId, entry, readRecord)
    ) {
      latestAskId = row.id;
    }
  }
  return latestAskId > latestWriteId;
}
