import { declarationsEqual, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import type { PiNativeToolSpec } from '@closure/shared-contracts';
import type { Message } from '@earendil-works/pi-ai';
import type { PiInvocationCarrier } from '@closure/shared-contracts';
import { workbenchMessageInputSchema } from '@closure/shared-contracts';
import type { NativeSupplementBoundary } from '../cliBridge/nativeExternalTurn';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { Json } from '@closure/shared-contracts';
import { isPlainObject } from './runBudget';
interface NativeRecord {
  id?: number;
  kind?: string;
  type?: string;
  status?: string;
  conversationId?: number;
  abortRequested?: boolean;
  owner?: number;
  entry?: number;
  byTaskId?: number;
  data?: unknown;
  model?: Message[];
  run?: { taskId: number; inputs: number[] };
  input?: { callId?: string; assistant?: number };
  state?: {
    status: string;
    checkpoint?: { phase: string; attempt: number; cutoff: number };
    outcome?: { status: string; result?: { entryId?: number } };
  };
}
/** Existing workbench window includes native metadata, tool results and placed inputs. */
export function readWorkbenchExternalSuccessorWindow(
  tx: BetterSqliteTransactionContext,
  conversationId: string,
  assistantId: number,
  cutoff: number,
): { id: number; record: string }[] {
  const rows = tx.allSync<{ id: number; record: string }>(
    'SELECT id,record FROM entries WHERE conversation_id=? AND id>? AND id<=? ORDER BY id LIMIT 257',
    Number(conversationId),
    assistantId,
    cutoff,
  );
  if (rows.length > 256) throw new Error('workbench-external-successor-bounded-window');
  return rows;
}
/** Process-owned boundary receipt + exact native rows, before any successor provider release. */
export function assertWorkbenchExternalSuccessor(
  tx: BetterSqliteTransactionContext,
  input: {
    expectedTools?: readonly PiNativeToolSpec[];
    boundary: NativeSupplementBoundary;
    carrier: PiInvocationCarrier;
    messages: readonly Message[];
    live: { taskId: number; inputs: readonly number[] } | undefined;
    projectPath: string;
    originalRequestId: string;
  },
): void {
  const fail = (reason: string): never => {
    throw new Error(`workbench-external-successor-${reason}`);
  };
  const same = (a: unknown, b: unknown) =>
    canonicalJsonHash(a as Json) === canonicalJsonHash(b as Json);
  const parse = (row: { record: string } | undefined): NativeRecord | undefined =>
    row ? JSON.parse(row.record) : undefined;
  const { boundary, carrier } = input;
  const previous = boundary.carrier;
  if (
    carrier.phase !== 'generation' ||
    previous.phase !== 'generation' ||
    carrier.task === previous.task ||
    carrier.conversationId !== previous.conversationId ||
    !same(carrier.model, previous.model)
  )
    fail('identity');
  const old = parse(tx.getSync('SELECT record FROM tasks WHERE id=?', Number(previous.task)));
  const next = parse(tx.getSync('SELECT record FROM tasks WHERE id=?', Number(carrier.task)));
  if (
    old?.kind !== 'pi.generation' ||
    old.state?.status !== 'terminal' ||
    old.state.outcome?.status !== 'completed' ||
    next?.kind !== 'pi.generation' ||
    String(next.conversationId) !== carrier.conversationId ||
    next.abortRequested !== false ||
    next.state?.status !== 'running' ||
    next.state.checkpoint?.phase !== 'request' ||
    next.state.checkpoint.attempt !== carrier.attempt ||
    next.state.checkpoint.cutoff !== Number(carrier.cutoff)
  )
    fail('tasks');
  const assistantId = Number(old!.state!.outcome!.result?.entryId);
  const assistant = parse(
    tx.getSync(
      'SELECT record FROM entries WHERE id=? AND conversation_id=?',
      assistantId,
      Number(carrier.conversationId),
    ),
  );
  if (
    assistant?.kind !== 'pi.assistant' ||
    String(assistant.byTaskId) !== previous.task ||
    assistant.model?.length !== 1 ||
    !same(assistant.model[0], boundary.assistant)
  )
    fail('assistant');
  const original = tx.getSync<{ conversation_id: string; task_id: string; outcome_json: string }>(
    'SELECT conversation_id,task_id,outcome_json FROM closure_pi_attempts WHERE attempt_id=?',
    boundary.attemptId,
  );
  const raw: unknown = original ? JSON.parse(original.outcome_json) : undefined;
  const fact =
    isPlainObject(raw) && isPlainObject(raw.cliInvocation) ? raw.cliInvocation : undefined;
  if (
    original?.conversation_id !== carrier.conversationId ||
    original.task_id !== boundary.originalCarrier.task ||
    fact?.originalRequestId !== input.originalRequestId ||
    !same(fact?.target, boundary.target)
  )
    fail('original-attempt');
  const live = input.live;
  if (String(live?.taskId) !== carrier.task || !Array.isArray(live?.inputs)) fail('live-inputs');
  const rows = readWorkbenchExternalSuccessorWindow(
    tx,
    carrier.conversationId,
    assistantId,
    Number(carrier.cutoff),
  );
  assertNativeToolLoadoutDelta({ ...input, rows });
  let last = input.messages.length - 1;
  while (last >= 0 && input.messages[last].role !== 'assistant') last--;
  const calls = boundary.assistant.content.filter((part) => part.type === 'toolCall');
  const results = new Set<string>();
  let supplements = 0;
  for (const row of rows) {
    const entry = JSON.parse(row.record) as NativeRecord;
    const models = Array.isArray(entry.model) ? entry.model : [];
    if (entry.kind === 'closure.workbench-input') {
      const supplement = workbenchMessageInputSchema.parse(entry.data);
      if (
        supplement.target.operation.projectPath !== input.projectPath ||
        supplement.target.operation.originalRequestId !== input.originalRequestId ||
        supplement.target.conversationId !== carrier.conversationId ||
        supplement.target.attemptId !== boundary.attemptId ||
        supplement.target.taskId !== previous.task ||
        models.length !== 1 ||
        models[0].role !== 'user' ||
        models[0].content !== supplement.text
      )
        fail('input-owner');
      const submission = tx.getSync<{ id: number; record: string }>(
        'SELECT id,record FROM submissions WHERE conversation_id=? AND request_id=?',
        Number(carrier.conversationId),
        `workbench-input:${supplement.id}`,
      );
      const placed = parse(submission);
      if (
        !submission ||
        placed?.status !== 'placed' ||
        placed.type !== 'input' ||
        placed.entry !== row.id ||
        !live!.inputs.includes(submission.id)
      )
        fail('input-placement');
      if (!input.messages.some((message) => same(message, models[0]))) fail('input-not-prepared');
      supplements++;
    } else if (entry.kind === 'pi.system') {
      continue;
    } else if (models.length) {
      if (models.length !== 1 || models[0].role !== 'toolResult') fail('unexpected-entry');
      const result = models[0] as Extract<Message, { role: 'toolResult' }>;
      const call =
        calls.find((call) => call.id === result.toolCallId && call.name === result.toolName) ??
        fail('tool-pairing');
      if (results.has(call.id)) fail('tool-pairing');
      const task = parse(tx.getSync('SELECT record FROM tasks WHERE id=?', Number(entry.byTaskId)));
      if (
        task?.kind !== 'pi.tool' ||
        task.id !== entry.byTaskId ||
        task.abortRequested !== false ||
        String(task.conversationId) !== carrier.conversationId ||
        String(entry.conversationId) !== carrier.conversationId ||
        typeof result.isError !== 'boolean' ||
        (task.state?.outcome?.status === 'failed' && result.isError !== true) ||
        String(task.owner) !== previous.task ||
        task.input?.callId !== call.id ||
        task.input?.assistant !== assistantId ||
        task.state?.outcome?.result?.entryId !== row.id ||
        entry.kind !== 'pi.tool-result' ||
        task.state?.status !== 'terminal' ||
        !['completed', 'failed'].includes(task.state.outcome?.status ?? '') ||
        !input.messages.some((message) => same(message, result))
      )
        fail('tool-result');
      results.add(call.id);
    }
  }
  if (!supplements || results.size !== calls.length) fail('batch-incomplete');
  const suffix = [
    boundary.assistant,
    ...rows.flatMap((row) => (JSON.parse(row.record) as NativeRecord).model ?? []),
  ];
  if (last < 0 || !same(input.messages.slice(last), suffix)) fail('input-order');
}

/** Same native prepare proof for supplements and ordinary author-answer successors. */
export function assertNativeToolLoadoutDelta(input: {
  rows: readonly { record: string }[];
  carrier: Pick<PiInvocationCarrier, 'conversationId' | 'task'>;
  messages: readonly Message[];
  expectedTools?: readonly PiNativeToolSpec[];
}): void {
  const fail = (reason: string): never => {
    throw new Error(`workbench-external-successor-${reason}`);
  };
  const { carrier } = input;
  let last = input.messages.length - 1;
  while (last >= 0 && input.messages[last].role !== 'assistant') last--;
  const priorTools = getCurrentTools(input.messages.slice(0, last + 1));
  const tools = new Map(priorTools.map((tool) => [tool.name, tool]));
  const expectedTools = input.expectedTools?.map((spec) => ({
    name: spec.id,
    description: spec.description,
    parameters: spec.parametersJson as ReturnType<typeof getCurrentTools>[number]['parameters'],
  }));
  for (const row of input.rows) {
    const entry = JSON.parse(row.record) as NativeRecord;
    const models = Array.isArray(entry.model) ? entry.model : [];
    if (entry.kind !== 'pi.system') continue;
    // Only this current native prepare task may emit a tool-loadout delta. The
    // caller supplies the host selection already checked by beforeRequest.
    if (
      !expectedTools ||
      String(entry.byTaskId) !== carrier.task ||
      String(entry.conversationId) !== carrier.conversationId ||
      models.length !== 1 ||
      models[0].role !== 'system'
    )
      fail('tool-system-owner');
    const message = models[0] as Extract<Message, { role: 'system' }>;
    if (
      message.content !== '' ||
      Object.keys(message).some(
        (key) => !['role', 'content', 'toolsAdded', 'toolsRemoved', 'timestamp'].includes(key),
      )
    )
      fail('tool-system-shape');
    const added = message.toolsAdded ?? [],
      removed = message.toolsRemoved ?? [];
    if (
      !Array.isArray(added) ||
      !Array.isArray(removed) ||
      (!added.length && !removed.length) ||
      new Set(added.map((tool) => tool.name)).size !== added.length ||
      new Set(removed.map((tool) => tool.name)).size !== removed.length
    )
      fail('tool-system-shape');
    // Native prepare may replace the whole ordered loadout, removing and
    // re-adding unchanged names. Every replacement must still equal the host
    // selection; an omitted replacement or an unproved declaration is refused.
    for (const tool of removed) {
      if (
        Object.keys(tool).length !== 1 ||
        !tools.has(tool.name) ||
        (expectedTools!.some((expected) => expected.name === tool.name) &&
          !added.some((replacement) => replacement.name === tool.name))
      )
        fail('tool-removal');
      tools.delete(tool.name);
    }
    for (const tool of added) {
      const expected = expectedTools!.find((expected) => expected.name === tool.name);
      if (!expected || tools.has(tool.name) || !declarationsEqual(tool, expected))
        fail('tool-addition');
      tools.set(tool.name, tool);
    }
  }
  if (expectedTools) {
    const actual = getCurrentTools(input.messages);
    const replayed = [...tools.values()];
    const expectedNames = new Set(expectedTools.map((tool) => tool.name));
    if (
      actual.length !== replayed.length ||
      actual.some((tool, index) => !declarationsEqual(tool, replayed[index])) ||
      expectedNames.size !== expectedTools.length ||
      tools.size !== expectedTools.length ||
      expectedTools.some(
        (tool) => !tools.has(tool.name) || !declarationsEqual(tools.get(tool.name)!, tool),
      )
    )
      fail('tool-loadout');
  }
}
