import {
  qualifyNativeAcceptedToolProducer,
  qualifyNativeWorkbenchToolProducer,
  qualifyNativeLiveToolSnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
// Audited proof adapter: SQLite memory only; no App, provider, process or source access.
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('@closure/storage-engine/db', async (original) => {
  const actual = await original<typeof import('@closure/storage-engine/db')>();
  return {
    ...actual,
    closeDb: () => undefined,
    getDb: () => {
      throw new Error('unexpected machine DB use');
    },
  };
});
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  captureWorkbenchInputOrigin,
  readWorkbenchInputOrigin,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputOrigin';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { Json } from '@closure/shared-contracts';
import { readExternalNativeCompletion } from '@closure/pi-runtime-host/runtime/piDurable/nativeCompletionFacts';
const databases: BetterSqliteAdapter[] = [];
afterEach(async () => {
  for (const db of databases.splice(0)) await db.close();
});
function fixture() {
  const db = BetterSqliteAdapter.open(':memory:');
  databases.push(db);
  const target = {
    operation: { projectPath: 'project', sessionId: 's', originalRequestId: 'root' },
    conversationId: '1',
    taskId: '10',
    attemptId: 'first',
    inputRevision: 1,
  };
  const message = { id: 'one', target, text: 'Use the new ending.' };
  const binding = {
    conversationId: '1',
    requestId: 'root',
    authority: { projectPath: 'project', inputRevision: 1, model: { provider: 'p', modelId: 'm' } },
  };
  const memo = { version: 1, kind: 'generic', conversationId: 1, taskId: 11, inputs: [2] };
  const input = {
    conversationId: '1',
    taskId: '11',
    originalRequestId: 'root',
    projectPath: 'project',
    memo,
    cutoff: 3,
  };
  db.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 0);
    tx.execSync(
      'CREATE TABLE entries(id INTEGER,conversation_id INTEGER,record TEXT);CREATE TABLE submissions(id INTEGER,conversation_id INTEGER,request_id TEXT,status TEXT,record TEXT);CREATE TABLE tasks(id INTEGER,record TEXT)',
    );
    tx.runSync(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
      '1',
      'root',
      'hash',
      JSON.stringify(binding),
      0,
    );
    tx.runSync(
      'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,?,?,?,?)',
      'project',
      'session',
      's',
      '1',
      0,
    );
    tx.runSync(
      'INSERT INTO entries VALUES(?,?,?)',
      1,
      1,
      JSON.stringify({
        id: 1,
        conversationId: 1,
        kind: 'pi.user',
        model: [{ role: 'user', content: 'Original request.' }],
      }),
    );
    tx.runSync(
      'INSERT INTO entries VALUES(?,?,?)',
      2,
      1,
      JSON.stringify({
        id: 2,
        conversationId: 1,
        kind: 'closure.workbench-input-accepted',
        data: {
          id: 'one',
          inputHash: canonicalJsonHash(message as unknown as Json),
          input: message,
        },
      }),
    );
    tx.runSync(
      'INSERT INTO tasks VALUES(?,?)',
      10,
      JSON.stringify({
        id: 10,
        conversationId: 1,
        kind: 'pi.generation',
        abortRequested: false,
        state: { status: 'terminal' },
      }),
    );
    tx.runSync(
      'INSERT INTO entries VALUES(?,?,?)',
      3,
      1,
      JSON.stringify({
        id: 3,
        conversationId: 1,
        kind: 'closure.workbench-input',
        data: message,
        model: [{ role: 'user', content: message.text }],
      }),
    );
    tx.runSync(
      'INSERT INTO submissions VALUES(?,?,?,?,?)',
      1,
      1,
      'root',
      'done',
      JSON.stringify({
        id: 1,
        conversationId: 1,
        type: 'input',
        status: 'done',
        requestId: 'root',
        entry: 1,
        answer: 2,
      }),
    );
    tx.runSync(
      'INSERT INTO submissions VALUES(?,?,?,?,?)',
      2,
      1,
      'workbench-input:one',
      'placed',
      JSON.stringify({
        id: 2,
        conversationId: 1,
        type: 'input',
        status: 'placed',
        requestId: 'workbench-input:one',
        entry: 3,
      }),
    );
    tx.runSync(
      'INSERT INTO tasks VALUES(?,?)',
      11,
      JSON.stringify({
        id: 11,
        kind: 'pi.generation',
        conversationId: 1,
        abortRequested: false,
        memos: { 'closure.preparation-origin': memo },
        state: { status: 'running', checkpoint: { phase: 'request', attempt: 1, cutoff: 3 } },
      }),
    );
    tx.runSync(
      'INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,actor,model_provider,model_id,status,admitted_at_ms,outcome_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
      'first',
      '1',
      '10',
      'generation',
      'a',
      'p',
      'm',
      'unknown',
      0,
      JSON.stringify({ cliInvocation: { version: 1, originalRequestId: 'root', taskId: '10' } }),
    );
  });
  const origin = db.transactionSync((tx) => captureWorkbenchInputOrigin(tx, input));
  expect(origin).toBeDefined();
  return {
    db,
    input,
    origin: origin!,
    read: () =>
      db.transactionSync((tx) => readWorkbenchInputOrigin(tx, { ...input, candidate: origin })),
  };
}
it('captures only actual live supplemental input while retaining immutable root lineage', () => {
  const f = fixture();
  expect(f.read()).toMatchObject({
    kind: 'workbench-input',
    originalRequestId: 'root',
    inputs: [{ submissionId: 2, entryId: 3, supplement: true }],
  });
  expect(
    f.db.transactionSync((tx) =>
      captureWorkbenchInputOrigin(tx, { ...f.input, memo: { ...f.input.memo, inputs: [1] } }),
    ),
  ).toBeUndefined();
});
it.each([
  'submission-id',
  'entry-bytes',
  'frozen-binding',
  'foreign-attempt',
  'foreign-operation',
  'foreign-task',
] as const)('rejects %s substitution after capture', (kind) => {
  const f = fixture();
  f.db.transactionSync((tx) => {
    if (kind === 'submission-id')
      tx.runSync(
        'UPDATE submissions SET record=? WHERE id=2',
        JSON.stringify({
          id: 2,
          conversationId: 1,
          type: 'input',
          status: 'placed',
          requestId: 'workbench-input:one',
          entry: 1,
        }),
      );
    if (kind === 'entry-bytes')
      tx.runSync(
        "UPDATE entries SET record=json_set(record,'$.model[0].content','Other input') WHERE id=3",
      );
    if (kind === 'frozen-binding')
      tx.runSync(
        "UPDATE closure_pi_bindings SET binding_json=json_set(binding_json,'$.authority.projectPath','foreign')",
      );
    if (kind === 'foreign-attempt')
      tx.runSync("UPDATE closure_pi_attempts SET conversation_id='2' WHERE attempt_id='first'");
    if (kind === 'foreign-task')
      tx.runSync("UPDATE closure_pi_attempts SET task_id='99' WHERE attempt_id='first'");
    if (kind === 'foreign-operation')
      tx.runSync(
        "UPDATE closure_pi_attempts SET outcome_json=json_set(outcome_json,'$.cliInvocation.originalRequestId','foreign') WHERE attempt_id='first'",
      );
  });
  expect(f.read()).toBeUndefined();
});
it('requires the supplemental native answer from the exact new attempt, never the prior root answer', () => {
  const f = fixture();
  const outcome = {
    cliInvocation: { version: 1, taskId: '11', originalRequestId: 'root' },
    workbenchInputOrigin: f.origin,
  };
  const read = () =>
    f.db.transactionSync((tx) =>
      readExternalNativeCompletion(tx, {
        attemptId: 'second',
        conversationId: '1',
        originalRequestId: 'root',
        outcome,
      }),
    );
  expect(read()).toBeUndefined();
  f.db.transactionSync((tx) => {
    tx.runSync(
      'UPDATE submissions SET status=?,record=? WHERE id=2',
      'done',
      JSON.stringify({
        id: 2,
        conversationId: 1,
        type: 'input',
        status: 'done',
        requestId: 'workbench-input:one',
        entry: 3,
        answer: 4,
      }),
    );
    tx.runSync(
      'INSERT INTO entries VALUES(?,?,?)',
      4,
      1,
      JSON.stringify({
        id: 4,
        kind: 'pi.assistant',
        conversationId: 1,
        byTaskId: 11,
        model: [
          {
            role: 'assistant',
            stopReason: 'stop',
            diagnostics: [
              { type: 'closure.external-usage', details: { invocationAttemptId: 'second' } },
            ],
          },
        ],
      }),
    );
    tx.runSync(
      'UPDATE tasks SET record=? WHERE id=11',
      JSON.stringify({
        id: 11,
        kind: 'pi.generation',
        conversationId: 1,
        abortRequested: false,
        state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: 4 } } },
      }),
    );
  });
  expect(read()).toMatchObject({
    originalRequestId: 'root',
    submissionId: '2',
    answerEntryId: '4',
    producingTaskId: '11',
  });
  f.db.transactionSync((tx) =>
    tx.runSync(
      "UPDATE entries SET record=json_set(record,'$.model[0].diagnostics[0].details.invocationAttemptId','first') WHERE id=4",
    ),
  );
  expect(read()).toBeUndefined();
});

it.each([
  'valid',
  'foreign-assistant',
  'foreign-tool-owner',
  'foreign-intake-id',
  'wrong-call',
] as const)('qualifies only the exact continuing native tool witness: %s', (kind) => {
  const f = fixture();
  const occurrence = {
    kind: 'live-tool' as const,
    sourceMessageId: 'pi@4',
    callId: 'actual-call',
    callIndex: 0,
    toolName: 'read_note',
  };
  const assistant = {
    id: 4,
    kind: 'pi.assistant',
    conversationId: 1,
    byTaskId: 11,
    model: [
      {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'actual-call', name: 'read_note', arguments: {} }],
      },
    ],
  };
  const generation = {
    id: 11,
    kind: 'pi.generation',
    conversationId: 1,
    abortRequested: false,
    memos: { 'closure.preparation-origin': f.input.memo },
    state: {
      status: 'waiting',
      policy: 'allSettled',
      on: [12],
      checkpoint: { phase: 'tools', assistant: 4, tools: [12], pending: [] },
    },
  };
  const tool = {
    id: 12,
    kind: 'pi.tool',
    conversationId: 1,
    owner: 11,
    abortRequested: false,
    input: { assistant: 4, callId: 'actual-call' },
    state: { status: 'running', checkpoint: { phase: 'execute', replay: 'unsafe', arguments: {} } },
  };
  f.db.transactionSync((tx) => {
    tx.runSync('UPDATE tasks SET record=? WHERE id=11', JSON.stringify(generation));
    tx.runSync('INSERT INTO entries VALUES(?,?,?)', 4, 1, JSON.stringify(assistant));
    tx.runSync('INSERT INTO tasks VALUES(?,?)', 12, JSON.stringify(tool));
    tx.runSync(
      "INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,actor,model_provider,model_id,status,admitted_at_ms,outcome_json) VALUES('current','1','11','generation','a','p','m','settled',1,?)",
      JSON.stringify({
        workbenchInputOrigin:
          kind === 'foreign-intake-id'
            ? { ...f.origin, inputs: [{ ...f.origin.inputs[0], submissionId: 99 }] }
            : f.origin,
      }),
    );
  });
  const read = () =>
    f.db.transactionSync((tx) =>
      qualifyNativeWorkbenchToolProducer(
        tx,
        {
          conversationId: '1',
          originalRequestId: 'root',
          occurrence: kind === 'wrong-call' ? { ...occurrence, callId: 'foreign' } : occurrence,
          submission: JSON.parse(
            tx.getSync<{ record: string }>('SELECT record FROM submissions WHERE id=1')!.record,
          ),
          inputEntry: JSON.parse(
            tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=1')!.record,
          ),
          assistant: kind === 'foreign-assistant' ? { ...assistant, byTaskId: 10 } : assistant,
          generation,
          tools: [kind === 'foreign-tool-owner' ? { ...tool, owner: 10 } : tool],
        },
        'project',
      ),
    );
  if (kind !== 'valid') {
    expect(read).toThrow();
    return;
  }
  const producer = read();
  expect(producer).toMatchObject({
    taskId: 11,
    toolTaskId: 12,
    submissionId: 1,
    workbenchInputs: [{ submissionId: 2, entryId: 3 }],
  });
  const live = {
    run: { taskId: 11, inputs: [2] },
    tools: [{ taskId: 12, callId: 'actual-call', name: 'read_note', status: 'running' }],
  };
  expect(() => qualifyNativeLiveToolSnapshot(live, producer, occurrence)).not.toThrow();
  expect(() =>
    qualifyNativeLiveToolSnapshot(
      { ...live, run: { taskId: 11, inputs: [1] } },
      producer,
      occurrence,
    ),
  ).toThrow();
});

it.each([
  'valid',
  'attempt-mismatch',
  'non-terminal',
  'aborted-outcome',
  'entry-mismatch',
  'foreign-assistant',
] as const)(
  'P0-1B terminal inherited external-carrier generation proof in qualifyNativeAcceptedToolProducer: %s',
  (kind) => {
    const f = fixture();
    const occurrence = {
      kind: 'live-tool' as const,
      sourceMessageId: 'pi@4',
      callId: 'ask-call',
      callIndex: 0,
      toolName: 'ask_author',
    };
    const callArgsHash = canonicalJsonHash({} as Json);
    const preparedOrigin = {
      version: 1,
      kind: 'generic',
      conversationId: 1,
      taskId: 15,
      inputs: [2],
    };
    const assistant = {
      id: 4,
      kind: 'pi.assistant',
      conversationId: 1,
      byTaskId: kind === 'foreign-assistant' ? 11 : 15,
      model: [
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'ask-call', name: 'ask_author', arguments: {} }],
          diagnostics: [
            {
              type: 'closure.external-usage',
              details: {
                invocationAttemptId: kind === 'attempt-mismatch' ? 'wrong-attempt' : 'ext-attempt',
              },
            },
          ],
        },
      ],
    };
    // External ACP/CLI carrier: attempt row is keyed to earlier task_id='11', while this
    // tool-boundary generation is task 15 and pi-durable stripped memos on terminal transition.
    const generation = {
      id: 15,
      kind: 'pi.generation',
      conversationId: 1,
      abortRequested: false,
      state:
        kind === 'non-terminal'
          ? {
              status: 'waiting',
              policy: 'allSettled',
              on: [16],
              checkpoint: { phase: 'tools', assistant: 4, tools: [16], pending: [] },
            }
          : {
              status: 'terminal',
              outcome:
                kind === 'aborted-outcome'
                  ? { status: 'aborted' }
                  : {
                      status: 'completed',
                      result: { entryId: kind === 'entry-mismatch' ? 99 : 4 },
                    },
            },
    };
    const tool = {
      id: 16,
      kind: 'pi.tool',
      conversationId: 1,
      owner: 15,
      abortRequested: false,
      input: { assistant: 4, callId: 'ask-call' },
      state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: 5 } } },
    };
    const result = {
      id: 5,
      kind: 'pi.tool-result',
      conversationId: 1,
      byTaskId: 16,
      model: [
        { role: 'toolResult', toolCallId: 'ask-call', toolName: 'ask_author', isError: false },
      ],
    };
    f.db.transactionSync((tx) => {
      tx.runSync('INSERT INTO tasks VALUES(?,?)', 15, JSON.stringify(generation));
      tx.runSync('INSERT INTO entries VALUES(?,?,?)', 4, 1, JSON.stringify(assistant));
      tx.runSync('INSERT INTO tasks VALUES(?,?)', 16, JSON.stringify(tool));
      tx.runSync('INSERT INTO entries VALUES(?,?,?)', 5, 1, JSON.stringify(result));
      tx.runSync(
        "INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,actor,model_provider,model_id,status,admitted_at_ms,outcome_json) VALUES('ext-attempt','1','11','generation','a','p','m','settled',1,?)",
        JSON.stringify({ workbenchInputOrigin: f.origin }),
      );
    });
    const run = () =>
      f.db.transactionSync((tx) =>
        qualifyNativeAcceptedToolProducer(
          {
            conversationId: '1',
            originalRequestId: 'root',
            occurrence,
            submissionId: 1,
            inputEntryId: 1,
            taskId: 15,
            toolTaskId: 16,
            paramsHash: callArgsHash,
            callArgumentsHash: callArgsHash,
            preparedOrigin,
            submission: JSON.parse(
              tx.getSync<{ record: string }>('SELECT record FROM submissions WHERE id=1')!.record,
            ),
            inputEntry: JSON.parse(
              tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=1')!.record,
            ),
            assistant,
            generation,
            tool,
            result,
          },
          { tx, projectPath: 'project' },
        ),
      );
    if (kind !== 'valid') {
      expect(run).toThrow();
      return;
    }
    expect(run()).toMatchObject({
      taskId: 15,
      toolTaskId: 16,
      submissionId: 1,
      workbenchInputs: [{ submissionId: 2, entryId: 3 }],
    });
  },
);
