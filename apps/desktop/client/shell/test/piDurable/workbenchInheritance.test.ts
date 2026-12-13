// Audited SQLite :memory: module-only authority fixture; no host/App/provider starts.
import { afterEach, expect, it } from 'vitest';
import { BetterSqliteAdapter } from '../../main/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '../../main/runtime/piDurable/hostSchema';
import { ClosurePiAuthority } from '../../main/runtime/piDurable/authority';
import {
  assertWorkbenchInheritedEffect,
  readWorkbenchInheritedState,
} from '../../main/runtime/piDurable/workbenchInheritance';
import type { WorkbenchAuthority } from '@closure/shared-contracts';
const opened: BetterSqliteAdapter[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((db) => db.close()));
});
function fixture(continuing = false) {
  const db = BetterSqliteAdapter.open(':memory:');
  opened.push(db);
  db.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
  const authority = new ClosurePiAuthority(db, {
    defaultActor: 'author',
    defaultProjectPath: 'project',
  });
  for (const [id, session, parent, origin] of [
    ['1', 'parent', null, 'task'],
    ['2', 'child', 'parent', 'child-task'],
  ] as const) {
    db.transactionSync((tx) =>
      tx.runSync(
        'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms,parent_business_id) VALUES(?,?,?,?,?,?)',
        'project',
        parent ? 'child' : 'session',
        session,
        id,
        0,
        parent,
      ),
    );
    authority.setAuthority({
      scope: 'conversation',
      scopeId: id,
      actor: 'author',
      projectPath: 'project',
      revisions: { 'closure.turn-controls': JSON.stringify({ originRequestId: origin }) },
    });
  }
  const state: WorkbenchAuthority = {
    version: 1,
    revision: 1,
    workId: 'A',
    sessionId: 'parent',
    state: 'execution',
    grant: {
      questionId: 'q',
      questionEntryId: '1',
      answerEntryId: '2',
      answerText: '只改第三章',
      grantedAtMs: 1,
      scope: {
        taskId: 'task',
        goal: '改第三章',
        targets: [{ domain: 'chapter', id: '3' }],
        toolIds: ['chapter_write'],
        termination: continuing
          ? { kind: 'continuing', condition: '作者说完成时停止' }
          : { kind: 'task', taskId: 'task' },
      },
    },
  };
  db.transactionSync((tx) => authority.updateWorkbenchInTx(tx, '1', 0, state));
  const input = {
    actor: 'author',
    projectPath: 'project',
    sessionId: 'child',
    conversationId: '2',
    workId: 'A',
    originalRequestId: 'child-task',
    effect: {
      taskId: 'child-task',
      toolId: 'chapter_write',
      targets: [{ domain: 'chapter' as const, id: '3' }],
    },
  };
  return {
    db,
    authority,
    state,
    input,
    assert: () => db.transactionSync((tx) => assertWorkbenchInheritedEffect(tx, authority, input)),
  };
}
it('inherits a precise native parent scope and sees parent revocation at the next effect', () => {
  const f = fixture();
  expect(f.assert).not.toThrow();
  f.db.transactionSync((tx) =>
    f.authority.updateWorkbenchInTx(tx, '1', 1, { ...f.state, revision: 2, state: 'discussion' }),
  );
  expect(f.assert).toThrow('workbench-discussion');
});
it('refuses cross-target writes, stale child operation and a private child discussion cap', () => {
  const f = fixture();
  f.input.effect.targets[0].id = '4';
  expect(f.assert).toThrow('scope-exceeded');
  f.input.effect.targets[0].id = '3';
  f.input.originalRequestId = 'older';
  expect(f.assert).toThrow('stale-operation');
  f.input.originalRequestId = 'child-task';
  f.db.transactionSync((tx) =>
    f.authority.updateWorkbenchInTx(tx, '2', 0, {
      version: 1,
      revision: 1,
      workId: 'A',
      sessionId: 'child',
      state: 'discussion',
    }),
  );
  expect(f.assert).toThrow('workbench-discussion');
});
it('continuing scope survives successor operations without expanding targets; task scope does not', () => {
  const a = fixture(true);
  a.authority.setAuthority({
    scope: 'conversation',
    scopeId: '1',
    actor: 'author',
    projectPath: 'project',
    revisions: { 'closure.turn-controls': JSON.stringify({ originRequestId: 'next' }) },
  });
  expect(a.assert).not.toThrow();
  const b = fixture();
  b.authority.setAuthority({
    scope: 'conversation',
    scopeId: '1',
    actor: 'author',
    projectPath: 'project',
    revisions: { 'closure.turn-controls': JSON.stringify({ originRequestId: 'next' }) },
  });
  expect(b.assert).toThrow('task-completed');
});

it('derives the child tool face from actual native ancestry, preserving private caps and parent revocation', () => {
  const f = fixture();
  const read = () =>
    f.db.transactionSync((tx) =>
      readWorkbenchInheritedState(tx, f.authority, {
        projectPath: 'project',
        sessionId: 'child',
        workId: 'A',
        actor: 'author',
      }),
    );
  expect(read()).toBe('execution');
  f.db.transactionSync((tx) =>
    f.authority.updateWorkbenchInTx(tx, '2', 0, {
      version: 1,
      revision: 1,
      workId: 'A',
      sessionId: 'child',
      state: 'discussion',
    }),
  );
  expect(read()).toBe('discussion');
  const g = fixture();
  g.db.transactionSync((tx) =>
    g.authority.updateWorkbenchInTx(tx, '1', 1, { ...g.state, revision: 2, state: 'discussion' }),
  );
  expect(
    g.db.transactionSync((tx) =>
      readWorkbenchInheritedState(tx, g.authority, {
        projectPath: 'project',
        sessionId: 'child',
        workId: 'A',
        actor: 'author',
      }),
    ),
  ).toBe('discussion');
});
