import { ALL_CORE_READONLY_TOOL_IDS, cliObservedBudgetSchema } from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import {
  externalTargetMatchesSelection,
  isRetiredExternalInvocation,
} from './externalInvocationFacts';
import { TOOL_ERROR_ROUNDS_WAIT_REASON } from './toolErrorRounds';
import { ATLAS_READ_TOOL_IDS } from '@closure/desktop-agent';
import { CHAIN_CONSULTATION_TOOL_IDS } from '@closure/desktop-agent';

export const WRITER_READONLY_FALLBACK_LOCATOR = 'native_writer_readonly_fallback';
export const WRITER_READONLY_FALLBACK_REVISION = 'closure.writer-readonly-fallback';
// This finite caller face is deliberately narrower than a generic "read" label.
export const WRITER_FALLBACK_READ_TOOLS = [
  'query_story',
  'query_relations',
  'chapter_read',
  'chapter_list',
  'query_chapter_summary',
  'query_arc_summary',
  'scene_graph_read',
  'outline_read',
  'query_promise',
  'query_cognition_graph',
  'catalog_entries',
  'get_entry',
  'query_mentions',
  'query_craft',
  'query_world_state',
  'query_world_slice',
  'find_world_refs',
  'build_world_snapshot',
  'query_cognition',
  'info_release_map_read',
  'query_arc',
  'feedback_ledger_read',
  'memory_query',
  'emotion_curve_read',
  'growth_curve_read',
  'pacing_curve_read',
  'craft_terms_read',
  'decon_canon_read',
  'diagnose_impacts',
  ...ATLAS_READ_TOOL_IDS,
  ...ALL_CORE_READONLY_TOOL_IDS,
  ...CHAIN_CONSULTATION_TOOL_IDS,
  'skill',
  'skill_resource_list',
  'skill_resource_read',
] as const;
const object = (value: unknown): value is Record<string, any> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = (value: unknown) => canonicalJsonHash(JSON.parse(JSON.stringify(value)));
const fail = (reason: string): never => {
  throw new Error(`native-writer-readonly-fallback-${reason}`);
};

/** Reads committed facts only. The caller separately qualifies the original live parent. */
export function qualifyReadonlyWriterFailure(
  tx: BetterSqliteTransactionContext,
  input: {
    actor: string;
    conversationId: string;
    requestId: string;
    binding: Record<string, any>;
    budgetRef: string;
    ceilingTokens: number;
  },
) {
  const { conversationId, requestId, binding } = input;
  const row = tx.getSync<{ record: string }>(
    'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
    Number(conversationId),
    requestId,
  );
  const submission: unknown = JSON.parse(row?.record ?? 'null');
  if (
    !object(submission) ||
    submission.type !== 'input' ||
    submission.status !== 'unanswered' ||
    submission.reason !== 'domain-wait' ||
    submission.detail !== TOOL_ERROR_ROUNDS_WAIT_REASON ||
    submission.requestId !== requestId ||
    String(submission.conversationId) !== conversationId ||
    !Number.isSafeInteger(submission.entry) ||
    !Number.isSafeInteger(submission.id)
  )
    return fail('submission-unqualified');
  const rows = tx.allSync<{ record: string }>(
    'SELECT record FROM entries WHERE conversation_id=? AND id>=? ORDER BY id LIMIT 513',
    Number(conversationId),
    submission.entry,
  );
  if (!rows.length || rows.length > 512) return fail('history-window');
  const entries = rows.map((row) => JSON.parse(row.record) as unknown);
  if (!entries.every(object)) return fail('history-corrupt');
  const first = entries[0];
  if (
    first.id !== submission.entry ||
    first.kind !== 'pi.user' ||
    first.model?.length !== 1 ||
    first.model[0]?.role !== 'user' ||
    entries.some(
      (entry) =>
        String(entry.conversationId) !== conversationId ||
        (entry.kind === 'pi.user' && entry.id !== first.id),
    )
  )
    return fail('input-unqualified');
  const assistants = entries.filter((entry) => entry.kind === 'pi.assistant');
  if (assistants.length < 3) return fail('round-count-unqualified');
  if (
    entries.some(
      (entry) => !['pi.user', 'pi.system', 'pi.assistant', 'pi.tool-result'].includes(entry.kind),
    )
  )
    return fail(`history-kind:${[...new Set(entries.map((entry) => entry.kind))].join(',')}`);
  const tools = new Set<string>(WRITER_FALLBACK_READ_TOOLS);
  for (const entry of entries.filter((entry) => entry.kind === 'pi.system')) {
    if (
      !Array.isArray(entry.model) ||
      entry.model.length !== 1 ||
      entry.model[0]?.role !== 'system' ||
      entry.model[0].toolsAdded?.some((tool: { name?: string }) => !tools.has(tool.name ?? ''))
    )
      return fail('system-face-unqualified');
  }
  const resultEntryIds: number[] = [];
  const generationTaskIds: number[] = [];
  const expectedToolTasks = new Set<number>();
  const externalBatches = new Set<string>();
  const controls = JSON.parse(binding.authority.revisions['closure.turn-controls']);
  for (let index = 0; index < assistants.length; index++) {
    const entry = assistants[index];
    const message = entry.model?.length === 1 ? entry.model[0] : undefined;
    const generation: unknown = JSON.parse(
      tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', entry.byTaskId)
        ?.record ?? 'null',
    );
    if (
      !object(message) ||
      message.role !== 'assistant' ||
      ['error', 'aborted', 'deferred'].includes(message.stopReason) ||
      !Array.isArray(message.content) ||
      !object(generation) ||
      generation.kind !== 'pi.generation' ||
      generation.abortRequested ||
      String(generation.conversationId) !== conversationId ||
      generation.state?.status !== 'terminal' ||
      generation.state.outcome?.status !== 'completed' ||
      generation.state.outcome.result?.entryId !== entry.id
    )
      return fail('generation-unqualified');
    const calls = message.content.filter(
      (part: unknown) => object(part) && part.type === 'toolCall',
    );
    if (
      !calls.length ||
      new Set(calls.map((call: any) => call.id)).size !== calls.length ||
      calls.some((call: any) => !tools.has(call.name))
    )
      return fail('tool-face-unqualified');
    const results = entries.filter(
      (candidate) =>
        candidate.id > entry.id &&
        candidate.id < (assistants[index + 1]?.id ?? Infinity) &&
        candidate.kind === 'pi.tool-result',
    );
    if (results.length !== calls.length) return fail('result-pairing');
    for (const call of calls) {
      const matches = results.filter(
        (result) =>
          result.model?.length === 1 &&
          result.model[0]?.role === 'toolResult' &&
          result.model[0].toolCallId === call.id,
      );
      if (matches.length !== 1) return fail('result-pairing');
      const result = matches[0],
        message = result.model[0];
      const tool: unknown = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', result.byTaskId)
          ?.record ?? 'null',
      );
      if (
        !object(tool) ||
        tool.kind !== 'pi.tool' ||
        tool.abortRequested ||
        String(tool.conversationId) !== conversationId ||
        tool.owner !== generation.id ||
        tool.input?.assistant !== entry.id ||
        tool.input.callId !== call.id ||
        message.toolName !== call.name ||
        tool.state?.status !== 'terminal' ||
        tool.state.outcome?.status !== 'completed' ||
        tool.state.outcome.result?.entryId !== result.id ||
        expectedToolTasks.has(tool.id) ||
        (index >= assistants.length - 3 && message.isError !== true)
      )
        return fail('tool-result-unqualified');
      expectedToolTasks.add(tool.id);
      resultEntryIds.push(result.id);
    }
    generationTaskIds.push(generation.id);
    type Attempt = {
      attempt_id: string;
      task_id: string;
      actor: string;
      model_provider: string;
      model_id: string;
      status: string;
      settled_at_ms: number | null;
      outcome_json: string | null;
      carrier_attempt: number;
    };
    const columns =
      'attempt_id,task_id,actor,model_provider,model_id,status,settled_at_ms,outcome_json,carrier_attempt';
    const diagnostics = Array.isArray(message.diagnostics)
      ? message.diagnostics.filter(
          (item: { type?: string }) => item.type === 'closure.external-usage',
        )
      : [];
    if (diagnostics.length > 1) return fail('external-origin-ambiguous');
    const external = diagnostics[0]?.details;
    let owner = String(generation.id);
    if (external !== undefined) {
      if (
        !object(external) ||
        external.boundary !== 'assistant-round' ||
        typeof external.invocationAttemptId !== 'string' ||
        typeof external.assistantBatchId !== 'string' ||
        !external.assistantBatchId ||
        externalBatches.has(external.assistantBatchId)
      )
        return fail('external-origin-unqualified');
      externalBatches.add(external.assistantBatchId);
      owner = String(assistants[0].byTaskId);
    }
    const attempts = tx.allSync<Attempt>(
      `SELECT ${columns} FROM closure_pi_attempts WHERE conversation_id=? AND task_id=? AND status!=? ORDER BY carrier_attempt LIMIT 129`,
      conversationId,
      owner,
      'denied',
    );
    if (!attempts.length || attempts.length > 128) return fail('attempt-window');
    let selectedExternal = 0;
    for (let ordinal = 0; ordinal < attempts.length; ordinal++) {
      const attempt = attempts[ordinal];
      const facts: unknown = JSON.parse(attempt.outcome_json ?? 'null');
      if (
        attempt.carrier_attempt !== ordinal + 1 ||
        !['settled', 'unknown'].includes(attempt.status) ||
        attempt.settled_at_ms === null ||
        attempt.actor !== input.actor ||
        attempt.model_provider !== binding.authority.model.provider ||
        attempt.model_id !== binding.authority.model.modelId ||
        !object(facts) ||
        facts.runBudget?.budgetRef !== input.budgetRef ||
        facts.runBudget?.ceilingTokens !== input.ceilingTokens ||
        !object(facts.nativeInputOrigin) ||
        hash(facts.nativeInputOrigin) !==
          hash({
            version: 1,
            conversationId,
            taskId: owner,
            requestId,
            submissionId: submission.id,
            inputEntryId: first.id,
            bindingHash: hash(binding),
            inputEntryHash: hash(first),
          })
      )
        return fail('attempt-origin-unqualified');
      if (external !== undefined) {
        if (attempt.attempt_id !== external.invocationAttemptId) {
          if (!isRetiredExternalInvocation(facts, requestId, controls))
            return fail('external-attempt-unqualified');
          continue;
        }
        const invocation = facts.cliInvocation;
        if (
          !object(invocation) ||
          invocation.version !== 1 ||
          invocation.originalRequestId !== requestId ||
          invocation.taskId !== owner ||
          !externalTargetMatchesSelection(invocation.target, controls) ||
          facts.cliFallbackRetired !== undefined
        )
          return fail('external-attempt-unqualified');
        selectedExternal++;
      } else if (facts.cliInvocation !== undefined) return fail('external-origin-missing');
    }
    if (external !== undefined && selectedExternal !== 1)
      return fail('external-attempt-unqualified');
  }
  const taskRows = tx.allSync<{ record: string }>(
    "SELECT record FROM tasks WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.tool' LIMIT 513",
    Number(conversationId),
  );
  if (
    taskRows.length !== expectedToolTasks.size ||
    taskRows.some((row) => !expectedToolTasks.has(JSON.parse(row.record).id))
  )
    return fail('tool-task-set');
  const deadlineMs =
    controls.cliBudget === undefined
      ? undefined
      : cliObservedBudgetSchema.parse(controls.cliBudget).deadlineMs;
  return {
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
    version: 1 as const,
    conversationId,
    requestId,
    bindingHash: hash(binding),
    submissionId: submission.id as number,
    inputEntryId: first.id as number,
    generationTaskIds,
    resultEntryIds,
    historyHash: hash(entries),
  };
}
