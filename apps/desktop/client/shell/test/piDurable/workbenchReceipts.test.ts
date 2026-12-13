// Pure projection of native-shaped rows in SQLite memory; no host or external carrier.
import { afterEach, expect, it } from 'vitest';
import { BetterSqliteAdapter } from '../../main/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '../../main/runtime/piDurable/hostSchema';
import { canonicalJsonHash } from '../../main/runtime/storeRuntimeCore';
import type { Json } from '@closure/shared-contracts';
import { ClosurePiAuthority } from '../../main/runtime/piDurable/authority';
import {
  readWorkbenchMessageTarget,
  readWorkbenchMessageReceipt,
} from '../../main/runtime/piDurable/workbenchMessages';
const opened: BetterSqliteAdapter[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((db) => db.close()));
});
function fixture() {
  const db = BetterSqliteAdapter.open(':memory:');
  opened.push(db);
  db.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 0);
    tx.execSync(
      'CREATE TABLE submissions(id INTEGER,conversation_id INTEGER,request_id TEXT,record TEXT); CREATE TABLE entries(id INTEGER,conversation_id INTEGER,record TEXT); CREATE TABLE tasks(id INTEGER,conversation_id INTEGER,record TEXT)',
    );
  });
  const input = {
    id: 'i',
    text: '追加条件',
    target: {
      operation: { projectPath: 'project', sessionId: 's', originalRequestId: 'origin' },
      conversationId: '1',
      taskId: '10',
      attemptId: 'old',
      inputRevision: 1,
    },
  };
  db.transactionSync((tx) =>
    tx.runSync(
      'INSERT INTO entries VALUES(?,?,?)',
      99,
      1,
      JSON.stringify({
        kind: 'closure.workbench-input-accepted',
        data: { id: input.id, inputHash: canonicalJsonHash(input as unknown as Json), input },
      }),
    ),
  );
  return {
    db,
    input,
    set: (record: object) =>
      db.transactionSync((tx) => {
        tx.runSync('DELETE FROM submissions');
        tx.runSync(
          'INSERT INTO submissions VALUES(?,?,?,?)',
          1,
          1,
          'workbench-input:i',
          JSON.stringify(record),
        );
      }),
    read: () => db.transactionSync((tx) => readWorkbenchMessageReceipt(tx, input)),
  };
}
it('distinguishes queue admission response and recovery from actual native placement facts', () => {
  const f = fixture();
  f.set({ type: 'input', status: 'queued' });
  expect(f.read().state).toBe('queued');
  f.set({ type: 'input', status: 'unanswered', reason: 'aborted' });
  expect(f.read()).toMatchObject({ state: 'recovery', reason: 'aborted' });
  f.db.transactionSync((tx) => {
    tx.runSync(
      'INSERT INTO entries VALUES(?,?,?)',
      2,
      1,
      JSON.stringify({ kind: 'closure.workbench-input', data: f.input }),
    );
  });
  f.set({ type: 'input', status: 'placed', entry: 2 });
  expect(f.read().state).toBe('queued');
  f.db.transactionSync((tx) => {
    tx.runSync(
      `INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,carrier_attempt,cutoff,actor,model_provider,model_id,status,admitted_at_ms,outcome_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      'new',
      '1',
      '11',
      'generation',
      0,
      '2',
      'author',
      'p',
      'm',
      'dispatching',
      1,
      '{}',
    );
    tx.runSync(
      'INSERT INTO entries VALUES(?,?,?)',
      3,
      1,
      JSON.stringify({ kind: 'closure.workbench-admission', data: { taskId: 11, entries: [2] } }),
    );
  });
  expect(f.read()).toMatchObject({ state: 'admitted', entryId: '2', admittedTaskId: '11' });
  f.db.transactionSync((tx) =>
    tx.runSync(
      'INSERT INTO entries VALUES(?,?,?)',
      4,
      1,
      JSON.stringify({
        kind: 'pi.assistant',
        byTaskId: 11,
        model: [
          { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '已响应' }] },
        ],
      }),
    ),
  );
  f.db.transactionSync((tx) =>
    tx.runSync(
      'INSERT INTO tasks VALUES(?,?,?)',
      11,
      1,
      JSON.stringify({
        kind: 'pi.generation',
        state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: 4 } } },
      }),
    ),
  );
  f.set({ type: 'input', status: 'done', entry: 2, answer: 4 });
  expect(f.read()).toMatchObject({ state: 'responded', answerEntryId: '4' });
  f.db.transactionSync((tx) =>
    tx.runSync(
      "UPDATE entries SET record=json_set(record,'$.model[0].stopReason','error') WHERE id=4",
    ),
  );
  expect(f.read()).toMatchObject({ state: 'recovery', reason: 'answer-evidence-missing' });
});
it('never trusts an input ID with different exact text or target evidence', () => {
  const f = fixture();
  f.db.transactionSync((tx) =>
    tx.runSync(
      'INSERT INTO entries VALUES(?,?,?)',
      2,
      1,
      JSON.stringify({ kind: 'closure.workbench-input', data: { ...f.input, text: '另一内容' } }),
    ),
  );
  f.set({ type: 'input', status: 'done', entry: 2, answer: 4 });
  expect(f.read).toThrow('payload-conflict');
});

it('projects the exact live native target and refuses stale task or wrong project association', () => {
  const f = fixture();
  const authority = new ClosurePiAuthority(f.db, {
    defaultActor: 'author',
    defaultProjectPath: 'project',
  });
  authority.setAuthority({
    scope: 'conversation',
    scopeId: '1',
    actor: 'author',
    projectPath: 'project',
    revisions: { 'closure.turn-controls': JSON.stringify({ originRequestId: 'origin' }) },
  });
  f.db.transactionSync((tx) => {
    tx.execSync('CREATE TABLE conversations(id INTEGER,record TEXT)');
    tx.runSync(
      'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms,parent_business_id) VALUES(?,?,?,?,?,?)',
      'project',
      'child',
      's',
      '1',
      0,
      'parent',
    );
    tx.runSync('INSERT INTO conversations VALUES(?,?)', 1, JSON.stringify({ run: { taskId: 10 } }));
    tx.runSync(
      'INSERT INTO tasks VALUES(?,?,?)',
      10,
      1,
      JSON.stringify({ conversationId: 1, state: { status: 'running' } }),
    );
    tx.runSync(
      `INSERT INTO closure_pi_attempts(attempt_id,conversation_id,task_id,phase,carrier_attempt,cutoff,actor,model_provider,model_id,status,admitted_at_ms,outcome_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      'actual',
      '1',
      '10',
      'generation',
      0,
      '2',
      'author',
      'p',
      'm',
      'dispatching',
      1,
      '{}',
    );
    expect(readWorkbenchMessageTarget(tx, authority, 'author', 'project', 's', '10')).toMatchObject(
      {
        operation: { sessionId: 's', originalRequestId: 'origin' },
        parentSessionId: 'parent',
        conversationId: '1',
        taskId: '10',
        attemptId: 'actual',
        inputRevision: 1,
      },
    );
    expect(readWorkbenchMessageTarget(tx, authority, 'author', 'other', 's', '10')).toBeUndefined();
    tx.runSync(
      'UPDATE tasks SET record=?',
      JSON.stringify({
        conversationId: 1,
        state: { status: 'terminal', outcome: { status: 'completed' } },
      }),
    );
    expect(
      readWorkbenchMessageTarget(tx, authority, 'author', 'project', 's', '10'),
    ).toBeUndefined();
  });
});

it('retains exact identity through queued and unanswered recovery without approving conflicting retries', () => {
  const f = fixture();
  f.set({ type: 'input', status: 'unanswered', reason: 'source-drift' });
  expect(f.read()).toMatchObject({ state: 'recovery', reason: 'source-drift' });
  expect(() =>
    f.db.transactionSync((tx) =>
      readWorkbenchMessageReceipt(tx, { ...f.input, text: 'Different input' }),
    ),
  ).toThrow('payload-conflict');
  f.set({ type: 'input', status: 'queued' });
  expect(() =>
    f.db.transactionSync((tx) =>
      readWorkbenchMessageReceipt(tx, { ...f.input, target: { ...f.input.target, taskId: '99' } }),
    ),
  ).toThrow('payload-conflict');
});
