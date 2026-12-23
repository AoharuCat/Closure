import type { ToolCall } from '@earendil-works/pi-ai';
import { normalizeWorkbenchScopeForRequest } from '@closure/desktop-agent';
import {
  nativeReadContextQuestionSchema,
  workbenchAuthoritySchema,
  workbenchRequestSchemas,
} from '@closure/shared-contracts';
import type { Json, WorkbenchAuthority } from '@closure/shared-contracts';
import { canonicalJsonHash } from '../storeRuntimeCore';
import { isPlainObject } from './runBudget';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { WORKBENCH_ANSWER_KIND, WORKBENCH_QUESTION_KIND } from './workbenchAuthority';
import type { WorkbenchInputOrigin } from './workbenchInputOrigin';

/** Author writes are native evidence, not model messages or supplementary input.
 * Accept only a committed question/answer pair from this exact tool batch. The
 * caller separately proves the tool tasks/results and the current prepare,
 * including any same-transaction captured native supplement input origin. */
export function assertWorkbenchExecutionSuccessor(
  tx: Pick<BetterSqliteTransactionContext, 'getSync' | 'allSync'>,
  input: {
    rows: readonly { id: number; record: string }[];
    calls: readonly ToolCall[];
    conversationId: string;
    originalRequestId: string;
    projectPath: string;
    authority: WorkbenchAuthority | undefined;
    supplement?: {
      origin: WorkbenchInputOrigin;
      taskId: string;
      afterEntryId: number;
      cutoff: number;
    };
  },
): void {
  const fail = (reason: string): never => {
    throw new Error(`native-http-successor-execution-${reason}`);
  };
  const same = (a: unknown, b: unknown) =>
    canonicalJsonHash(a as Json) === canonicalJsonHash(b as Json);
  const entries = input.rows.map((row) => ({
    id: row.id,
    entry: JSON.parse(row.record) as Record<string, unknown>,
  }));
  const metadata = entries.filter(
    ({ entry }) => entry.kind !== 'pi.tool-result' && entry.kind !== 'pi.system',
  );
  const supplement = input.supplement;
  if (
    supplement &&
    (supplement.origin.conversationId !== input.conversationId ||
      supplement.origin.taskId !== supplement.taskId ||
      supplement.origin.originalRequestId !== input.originalRequestId)
  )
    return fail('intake-origin');
  const intakes = new Map(
    supplement?.origin.inputs
      .filter(
        (item) =>
          item.supplement &&
          item.acceptanceEntryId !== undefined &&
          item.acceptanceEntryId > supplement.afterEntryId &&
          item.acceptanceEntryId <= supplement.cutoff,
      )
      .map((item) => [item.acceptanceEntryId!, item.acceptanceEntryHash]) ?? [],
  );
  const authority = input.authority;
  const WORKBENCH_MODE_SWITCH_KIND = 'closure.workbench-mode-switch';
  const mappings = metadata.some(
    ({ entry }) =>
      entry.kind === WORKBENCH_QUESTION_KIND ||
      entry.kind === WORKBENCH_ANSWER_KIND ||
      entry.kind === WORKBENCH_MODE_SWITCH_KIND,
  )
    ? tx.allSync<{ business_id: string }>(
        "SELECT business_id FROM closure_pi_session_map WHERE project_path=? AND conversation_id=? AND map_kind IN ('session','child')",
        input.projectPath,
        input.conversationId,
      )
    : [];
  const questions = new Map<
    string,
    { id: number; call: ToolCall; data: Record<string, unknown> }
  >();
  const pendingAnswers: Array<{
    id: number;
    data: Record<string, unknown>;
    question: { id: number; call: ToolCall; data: Record<string, unknown> };
    request: ReturnType<
      ReturnType<typeof workbenchRequestSchemas.requestExecution.omit>['parse']
    > & { expectedRevision: number; readContextChoice?: unknown };
    answer: ReturnType<typeof workbenchRequestSchemas.answerExecution.parse>;
    result: { id: number; entry: Record<string, unknown> };
  }> = [];
  const modeSwitches: Array<{ id: number; switchId: string; scope: Record<string, unknown> }> = [];
  const answered = new Set<string>();
  for (const { id, entry } of metadata) {
    if (
      entry.id !== id ||
      entry.conversationId !== Number(input.conversationId) ||
      Object.keys(entry).some((key) => !['id', 'conversationId', 'kind', 'data'].includes(key)) ||
      !isPlainObject(entry.data)
    )
      return fail('metadata-shape');
    const data = entry.data;
    if (entry.kind === 'closure.workbench-input-accepted') {
      // captureWorkbenchInputOrigin already binds this exact entry/hash to its
      // placed input, native submission, target attempt and original operation.
      // Consume only receipts belonging to this window; duplicates and omissions
      // must not disappear when the caller projects out the proven user input.
      if (
        !intakes.has(id) ||
        Object.keys(data).some((key) => !['id', 'inputHash', 'input'].includes(key)) ||
        canonicalJsonHash(entry as Json) !== intakes.get(id)
      )
        return fail('intake-proof');
      intakes.delete(id);
      continue;
    }
    const kind =
      entry.kind === WORKBENCH_QUESTION_KIND
        ? 'question'
        : entry.kind === WORKBENCH_ANSWER_KIND
          ? 'answer'
          : entry.kind === WORKBENCH_MODE_SWITCH_KIND
            ? 'mode'
            : undefined;
    if (!kind) return fail('metadata-kind');
    if (
      !authority ||
      mappings.length !== 1 ||
      authority.sessionId !== mappings[0].business_id ||
      data.workId !== authority.workId ||
      data.sessionId !== authority.sessionId ||
      typeof (kind === 'mode' ? data.switchId : data.requestId) !== 'string'
    )
      return fail('owner');
    const evidenceId = kind === 'mode' ? (data.switchId as string) : (data.requestId as string);
    const submissionRow = tx.getSync<{ record: string }>(
      'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
      Number(input.conversationId),
      `workbench-${kind}:${evidenceId}`,
    );
    const submission = submissionRow ? JSON.parse(submissionRow.record) : undefined;
    if (
      !submission ||
      submission.type !== 'write' ||
      submission.status !== 'done' ||
      submission.entry !== id ||
      submission.conversationId !== Number(input.conversationId) ||
      submission.requestId !== `workbench-${kind}:${evidenceId}`
    )
      return fail('submission');
    if (kind === 'mode') {
      if (
        Object.keys(data).some(
          (key) => !['workId', 'sessionId', 'switchId', 'state', 'scope'].includes(key),
        ) ||
        data.state !== 'execution' ||
        !isPlainObject(data.scope) ||
        data.scope.taskId !== 'session-manual' ||
        !isPlainObject(data.scope.termination) ||
        data.scope.termination.kind !== 'manual' ||
        !same(data.scope.toolIds, ['*']) ||
        !same(data.scope.targets, [{ domain: 'file', id: '*' }]) ||
        modeSwitches.some((sw) => sw.switchId === evidenceId)
      )
        return fail('metadata-kind');
      modeSwitches.push({ id, switchId: evidenceId, scope: data.scope });
      continue;
    }
    if (kind === 'question') {
      if (
        questions.has(data.requestId as string) ||
        Object.keys(data).some(
          (key) =>
            !['workId', 'sessionId', 'requestId', 'text', 'scope', 'readContextQuestion'].includes(
              key,
            ),
        )
      )
        return fail('question');
      const matches = input.calls.filter(
        (call) =>
          call.name === 'workbench_request_execution' && call.arguments.id === data.requestId,
      );
      if (matches.length !== 1) return fail('question-call');
      const call = matches[0];
      const request = workbenchRequestSchemas.requestExecution
        .omit({ projectPath: true, sessionId: true })
        .parse(call.arguments);
      const normalizedScope = normalizeWorkbenchScopeForRequest(request.scope);
      const scope = {
        ...normalizedScope,
        taskId: input.originalRequestId,
        termination:
          normalizedScope.termination.kind === 'task'
            ? { kind: 'task', taskId: input.originalRequestId }
            : normalizedScope.termination,
      };
      if (data.text !== request.text || !same(data.scope, scope)) return fail('question-call');
      if (request.readContextChoice) {
        const context = nativeReadContextQuestionSchema.parse(data.readContextQuestion);
        if (
          context.ref.projectPath !== input.projectPath ||
          context.ref.sessionId !== authority.sessionId ||
          context.ref.conversationId !== input.conversationId ||
          context.ref.questionId !== `workbench-execution:${request.id}` ||
          !same(context.choices, [request.readContextChoice])
        )
          return fail('read-context');
      } else if (data.readContextQuestion !== undefined) return fail('read-context');
      questions.set(data.requestId as string, { id, call, data });
    } else {
      const question =
        typeof data.questionId === 'string' ? questions.get(data.questionId) : undefined;
      if (
        !question ||
        answered.has(data.questionId as string) ||
        Object.keys(data).some(
          (key) =>
            ![
              'workId',
              'sessionId',
              'requestId',
              'questionId',
              'text',
              'allow',
              'scope',
              'readContext',
            ].includes(key),
        )
      )
        return fail('answer');
      const request = workbenchRequestSchemas.requestExecution
        .omit({ projectPath: true, sessionId: true })
        .parse(question.call.arguments);
      const answer = workbenchRequestSchemas.answerExecution.parse({
        projectPath: input.projectPath,
        sessionId: authority.sessionId,
        id: data.requestId,
        questionId: data.questionId,
        text: data.text,
        allow: data.allow,
        scope: data.scope,
        readContext: data.readContext,
        expectedRevision: request.expectedRevision + 1,
      });
      if (
        data.text !== answer.text ||
        !same(data.scope ?? null, answer.scope ?? null) ||
        !same(data.readContext ?? null, answer.readContext ?? null) ||
        id <= question.id ||
        (answer.allow && answer.scope?.taskId !== input.originalRequestId) ||
        (!answer.allow && answer.scope !== undefined) ||
        (answer.readContext !== undefined &&
          (!request.readContextChoice ||
            !same(answer.readContext, request.readContextChoice.selection)))
      )
        return fail('answer');
      const results = entries.filter(
        ({ entry: result }) =>
          result.kind === 'pi.tool-result' &&
          Array.isArray(result.model) &&
          result.model.length === 1 &&
          result.model[0].toolCallId === question.call.id,
      );
      const result = results[0];
      const models = result?.entry.model as
        | Array<{ content: Array<{ type: string; text: string }>; isError: boolean }>
        | undefined;
      if (
        results.length !== 1 ||
        result.id <= id ||
        models?.[0].isError !== false ||
        models[0].content.length !== 1 ||
        models[0].content[0].type !== 'text'
      )
        return fail('answer-result');
      pendingAnswers.push({ id, data, question, request, answer, result });
      answered.add(data.questionId as string);
    }
  }
  const consumedModeSwitches = new Set<string>();
  for (const item of pendingAnswers) {
    const models = item.result.entry.model as Array<{
      content: Array<{ type: string; text: string }>;
      isError: boolean;
    }>;
    const returned = workbenchAuthoritySchema.parse(JSON.parse(models[0].content[0].text));
    const followingSwitches = modeSwitches.filter(
      (sw) => sw.id > item.id && sw.id < item.result.id,
    );
    if (followingSwitches.length > 1) return fail('grant');
    const escalated = followingSwitches[0];
    if (escalated) {
      if (!item.answer.allow) return fail('grant');
      if (
        !same(returned, authority) ||
        returned.revision !== item.request.expectedRevision + 3 ||
        returned.question !== undefined ||
        returned.state !== 'execution'
      )
        return fail('authority');
      const grant = returned.grant;
      if (
        !grant ||
        grant.questionId !== `manual-mode:${escalated.switchId}` ||
        grant.questionEntryId !== String(escalated.id) ||
        grant.answerEntryId !== String(escalated.id) ||
        grant.revokedAtMs !== undefined ||
        !same(grant.scope, escalated.scope)
      )
        return fail('grant');
      consumedModeSwitches.add(escalated.switchId);
      continue;
    }
    if (
      !same(returned, authority) ||
      returned.revision !== item.request.expectedRevision + 2 ||
      returned.question !== undefined ||
      returned.state !== (item.answer.allow ? 'execution' : 'discussion')
    )
      return fail('authority');
    if (item.answer.allow) {
      const grant = returned.grant;
      if (
        !grant ||
        grant.questionId !== item.data.questionId ||
        grant.questionEntryId !== String(item.question.id) ||
        grant.answerEntryId !== String(item.id) ||
        grant.answerText !== item.answer.text ||
        grant.revokedAtMs !== undefined ||
        !same(grant.scope, item.answer.scope) ||
        !same(grant.readContext ?? null, item.answer.readContext ?? null)
      )
        return fail('grant');
    } else if (returned.grant !== undefined) return fail('grant');
  }
  if (modeSwitches.some((sw) => !consumedModeSwitches.has(sw.switchId)))
    return fail('metadata-kind');
  if (intakes.size) return fail('intake-incomplete');
  if (
    questions.size !== answered.size ||
    input.calls.some(
      (call) =>
        call.name === 'workbench_request_execution' &&
        entries.some(
          ({ entry }) =>
            Array.isArray(entry.model) &&
            entry.model.length === 1 &&
            entry.model[0].toolCallId === call.id &&
            entry.model[0].isError === false,
        ) &&
        !answered.has(String(call.arguments.id)),
    )
  )
    return fail('unanswered');
}
