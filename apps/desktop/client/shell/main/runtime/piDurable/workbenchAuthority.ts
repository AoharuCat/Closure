import type {
  ReadContextSelection,
  WorkbenchAuthority,
  WorkbenchScope,
} from '@closure/shared-contracts';
import { workbenchScopeSchema } from '@closure/shared-contracts';
import type { ClosurePiAuthority } from './authority';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';

export const WORKBENCH_QUESTION_KIND = 'closure.workbench-execution-question';
export const WORKBENCH_ANSWER_KIND = 'closure.workbench-execution-answer';
/** 会话归属三元组（2026-10-22 read-context：additive export——in-tx 复读者单源复用，不镜像第二份）。 */
export interface OwnedContext {
  conversationId: string;
  workId: string;
  sessionId: string;
}
function entry(
  tx: BetterSqliteTransactionContext,
  owner: OwnedContext,
  id: string,
  kind: string,
  requestId: string,
): { data: Record<string, unknown> } {
  const row = tx.getSync<{ record: string }>(
    'SELECT record FROM entries WHERE conversation_id=? AND id=?',
    Number(owner.conversationId),
    Number(id),
  );
  const value = row ? JSON.parse(row.record) : undefined;
  if (
    !value ||
    value.kind !== kind ||
    value.conversationId !== Number(owner.conversationId) ||
    value.data?.workId !== owner.workId ||
    value.data?.sessionId !== owner.sessionId ||
    value.data?.requestId !== requestId
  ) {
    throw new Error('workbench-not-user-evidence');
  }
  return value;
}
export function recordWorkbenchQuestion(
  tx: BetterSqliteTransactionContext,
  authority: ClosurePiAuthority,
  owner: OwnedContext,
  input: {
    id: string;
    text: string;
    scope: WorkbenchScope;
    entryId: string;
    expectedRevision: number;
    readContextQuestion?: import('@closure/shared-contracts').NativeReadContextQuestion;
  },
): WorkbenchAuthority {
  const scope = workbenchScopeSchema.parse(input.scope);
  const evidence = entry(tx, owner, input.entryId, WORKBENCH_QUESTION_KIND, input.id);
  if (
    evidence.data.text !== input.text ||
    JSON.stringify(evidence.data.scope) !== JSON.stringify(scope)
  )
    throw new Error('workbench-question-evidence-mismatch');
  if (
    JSON.stringify(evidence.data.readContextQuestion) !== JSON.stringify(input.readContextQuestion)
  )
    throw new Error('workbench-question-read-context-mismatch');
  const current = authority.readWorkbenchInTx(tx, owner.conversationId);
  const next: WorkbenchAuthority = {
    version: 1,
    revision: input.expectedRevision + 1,
    workId: owner.workId,
    sessionId: owner.sessionId,
    state: 'discussion',
    ...(current?.grant ? { grant: { ...current.grant, revokedAtMs: Date.now() } } : {}),
    question: {
      id: input.id,
      entryId: input.entryId,
      text: input.text,
      proposedScope: scope,
      ...(input.readContextQuestion ? { readContextQuestion: input.readContextQuestion } : {}),
    },
  };
  authority.updateWorkbenchInTx(tx, owner.conversationId, input.expectedRevision, next);
  return next;
}
export function recordWorkbenchAnswer(
  tx: BetterSqliteTransactionContext,
  authority: ClosurePiAuthority,
  owner: OwnedContext,
  input: {
    id: string;
    questionId: string;
    text: string;
    allow: boolean;
    scope?: WorkbenchScope;
    readContext?: ReadContextSelection;
    entryId: string;
    expectedRevision: number;
  },
  now: number,
): WorkbenchAuthority {
  const current = authority.readWorkbenchInTx(tx, owner.conversationId);
  if (
    !current?.question ||
    current.question.id !== input.questionId ||
    current.revision !== input.expectedRevision
  )
    throw new Error('workbench-question-required');
  const evidence = entry(tx, owner, input.entryId, WORKBENCH_ANSWER_KIND, input.id);
  if (
    Number(input.entryId) <= Number(current.question.entryId) ||
    evidence.data.questionId !== current.question.id ||
    evidence.data.text !== input.text ||
    evidence.data.allow !== input.allow
  )
    throw new Error('workbench-not-user-evidence');
  const scope = input.allow ? workbenchScopeSchema.parse(input.scope) : undefined;
  if (JSON.stringify(evidence.data.scope) !== JSON.stringify(scope))
    throw new Error('workbench-answer-scope-mismatch');
  // read-context 选择与 scope 同纪律：answer 原生证据必须逐字携带同一结构化选择（伪造/重放失配即拒）。
  if (JSON.stringify(evidence.data.readContext) !== JSON.stringify(input.readContext ?? undefined))
    throw new Error('workbench-answer-read-context-mismatch');
  if (scope && scope.taskId !== current.question.proposedScope.taskId)
    throw new Error('workbench-answer-task-mismatch');
  const next: WorkbenchAuthority = {
    version: 1,
    revision: input.expectedRevision + 1,
    workId: owner.workId,
    sessionId: owner.sessionId,
    state: input.allow ? 'execution' : 'discussion',
    ...(scope
      ? {
          grant: {
            questionId: current.question.id,
            questionEntryId: current.question.entryId,
            answerEntryId: input.entryId,
            answerText: input.text,
            scope,
            grantedAtMs: now,
            ...(input.readContext ? { readContext: input.readContext } : {}),
          },
        }
      : {}),
  };
  authority.updateWorkbenchInTx(tx, owner.conversationId, input.expectedRevision, next);
  return next;
}
