import { OPERATION_REVISION, parseNativeOperationSnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { isPlainObject } from '@closure/pi-runtime-host/runtime/piDurable/runBudget';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import type { NativeOriginalOriginInput } from '../types/ownerGuards';
import { readCachedBindingJson } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/readSelectors/bindingJsonCache';

const UNANSWERED_CHAPTER_LOCAL_ROOT_ROLES = new Set([
  'director',
  'plan-review',
  'brief-reviewer-node',
  'brief-reviewer-agent',
]);
const UNANSWERED_CHAPTER_LOCAL_ROOT_TASK_SCAN_LIMIT = 256;

export function isUnansweredChapterLocalRoot(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  conversationId: string,
  input: NativeOriginalOriginInput,
  bindingJson: string | null | undefined,
): boolean {
  try {
    if (typeof bindingJson !== 'string') return false;
    const parsed = readCachedBindingJson(bindingJson).parsed as {
      authority?: { revisions?: Record<string, string> };
    } | null;
    const revisions = parsed?.authority?.revisions;
    const opText = revisions?.[OPERATION_REVISION];
    const execText = revisions?.['closure.chapter-execution'];
    if (typeof opText !== 'string' || typeof execText !== 'string') return false;
    const snapshot = parseNativeOperationSnapshot(opText);
    if (
      snapshot.projectPath !== projectPath ||
      snapshot.sessionId !== input.sessionId ||
      snapshot.originalRequestId !== input.originalRequestId ||
      snapshot.rootSource !== 'chapter-chain' ||
      (snapshot.rootKind !== 'child' && snapshot.rootKind !== undefined) ||
      !UNANSWERED_CHAPTER_LOCAL_ROOT_ROLES.has(snapshot.rootRole) ||
      !snapshot.parentOperation ||
      snapshot.parentOperation.role !== snapshot.rootRole ||
      snapshot.parentOperation.toolOccurrence?.toolName !== 'write_chapter'
    ) {
      return false;
    }
    const exec = JSON.parse(execText) as unknown;
    if (
      !isPlainObject(exec) ||
      exec.version !== 1 ||
      !isPlainObject(exec.parent) ||
      exec.parent.projectPath !== projectPath ||
      exec.parent.sessionId !== snapshot.parentOperation.operation.sessionId ||
      exec.parent.originalRequestId !== snapshot.parentOperation.operation.originalRequestId ||
      !isPlainObject(exec.occurrence) ||
      exec.occurrence.toolName !== 'write_chapter' ||
      exec.occurrence.callId !== snapshot.parentOperation.toolOccurrence.callId ||
      exec.occurrence.sourceMessageId !== snapshot.parentOperation.toolOccurrence.sourceMessageId ||
      exec.occurrence.callIndex !== snapshot.parentOperation.toolOccurrence.callIndex ||
      !isPlainObject(exec.child) ||
      exec.child.sessionId !== snapshot.sessionId ||
      exec.child.requestId !== snapshot.originalRequestId ||
      exec.child.role !== snapshot.rootRole ||
      exec.child.invocationKey !== snapshot.rootInvocationKey ||
      exec.child.attempt !== snapshot.rootAttempt
    ) {
      return false;
    }
    const taskRows = tx.allSync<{ record: string }>(
      `SELECT record FROM tasks WHERE conversation_id = ? LIMIT ${UNANSWERED_CHAPTER_LOCAL_ROOT_TASK_SCAN_LIMIT + 1}`,
      Number(conversationId),
    );
    if (taskRows.length > UNANSWERED_CHAPTER_LOCAL_ROOT_TASK_SCAN_LIMIT) return false;
    for (const taskRow of taskRows) {
      const task = JSON.parse(taskRow.record) as unknown;
      if (
        !isPlainObject(task) ||
        String(task.conversationId) !== conversationId ||
        task.abortRequested !== false ||
        !isPlainObject(task.state) ||
        task.state.status !== 'terminal'
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
