// Pure module + native SQLite memory; no App/provider/process/auth execution.
import { afterEach, expect, it } from 'vitest';
import type { Json, WorkbenchScope, WorkbenchTarget } from '@closure/shared-contracts';
import { BetterSqliteAdapter } from '../../main/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '../../main/runtime/piDurable/hostSchema';
import { PiGatewayServices } from '../../main/runtime/piDurable/gatewayServices';
import { ClosurePiAuthority } from '../../main/runtime/piDurable/authority';
import { assertWorkbenchInheritedEffect } from '../../main/runtime/piDurable/workbenchInheritance';
import {
  recordWorkbenchAnswer,
  recordWorkbenchQuestion,
  WORKBENCH_ANSWER_KIND,
  WORKBENCH_QUESTION_KIND,
} from '../../main/runtime/piDurable/workbenchAuthority';
import { deriveCheckpointPolicy } from '@closure/desktop-agent';
const opened: BetterSqliteAdapter[] = [];
afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
});
const toolId = 'codemode.local.write',
  target: WorkbenchTarget = { domain: 'chapter', id: 'A' };
function fixture(targets: WorkbenchTarget[] = [target]) {
  const db = BetterSqliteAdapter.open(':memory:');
  opened.push(db);
  db.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 0);
    tx.execSync('CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT)');
    tx.runSync(
      "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES('project','session','author-session','1',0)",
    );
  });
  let guardCalls = 0;
  const authority = new ClosurePiAuthority(db, {
    defaultActor: 'author',
    defaultProjectPath: 'project',
  });
  const services = new PiGatewayServices(db, {
    authority,
    actor: 'author',
    projectPath: 'project',
    workbenchLeafGuard: (tx, input, actualTargets) => {
      guardCalls++;
      assertWorkbenchInheritedEffect(tx, services.authority, {
        projectPath: 'project',
        workId: 'work',
        sessionId: 'author-session',
        conversationId: input.sessionId,
        actor: 'author',
        originalRequestId: 'task',
        effect: { taskId: 'task', toolId: input.toolId, targets: actualTargets },
      });
    },
  });
  for (const scope of ['session', 'conversation'] as const)
    services.authority.setAuthority({
      scope,
      scopeId: '1',
      actor: 'author',
      projectPath: 'project',
      permissions: [`tool:${toolId}`],
      revisions: { 'closure.turn-controls': JSON.stringify({ originRequestId: 'task' }) },
    });
  services.authority.registerToolManifest({ toolId, revision: 'v1', requiresConfirmation: false });
  const owner = { conversationId: '1', sessionId: 'author-session', workId: 'work' };
  const scope: WorkbenchScope = {
    taskId: 'task',
    goal: 'Only the exact chapter target.',
    targets,
    toolIds: [toolId],
    termination: { kind: 'task', taskId: 'task' },
  };
  db.transactionSync((tx) => {
    const add = (id: number, kind: string, data: object) =>
      tx.runSync(
        'INSERT INTO entries VALUES(?,?,?)',
        id,
        1,
        JSON.stringify({ id, conversationId: 1, kind, data: { ...owner, ...data } }),
      );
    add(1, WORKBENCH_QUESTION_KIND, { requestId: 'q', text: 'May I write?', scope });
    recordWorkbenchQuestion(tx, services.authority, owner, {
      id: 'q',
      text: 'May I write?',
      scope,
      entryId: '1',
      expectedRevision: 0,
    });
    add(2, WORKBENCH_ANSWER_KIND, {
      requestId: 'a',
      questionId: 'q',
      text: 'Only this chapter.',
      allow: true,
      scope,
    });
    recordWorkbenchAnswer(
      tx,
      services.authority,
      owner,
      {
        id: 'a',
        questionId: 'q',
        text: 'Only this chapter.',
        allow: true,
        scope,
        entryId: '2',
        expectedRevision: 1,
      },
      1,
    );
  });
  const input = {
    occurrenceKey: 'exact-leaf',
    toolId,
    origin: 'shell.codemode',
    sessionId: '1',
    params: { chapter: 'A' } as Json,
    manifestRevision: 'v1',
  };
  return { db, services, input, owner, guardCalls: () => guardCalls };
}
it('checks the trusted exact mapper before native intent and again before dispatch', () => {
  const f = fixture();
  f.services.registerWorkbenchLeaf({ toolId, revision: 'v1', targets: () => [target] });
  expect(f.services.beginLeafOccurrence(f.input)).toEqual({ status: 'started' });
  f.services.markLeafDispatching(f.input);
  expect(f.guardCalls()).toBe(2);
  expect(
    f.db.transactionSync((tx) => tx.getSync('SELECT status FROM closure_pi_occurrences')),
  ).toEqual({ status: 'dispatching' });
});
it('refuses an out-of-scope mapped target with no native intent and a durable boundary hold', () => {
  const f = fixture();
  f.services.registerWorkbenchLeaf({
    toolId,
    revision: 'v1',
    targets: () => [{ domain: 'chapter', id: 'B' }],
  });
  expect(() => f.services.beginLeafOccurrence(f.input)).toThrow('scope-exceeded');
  expect(
    f.db.transactionSync((tx) => tx.getSync('SELECT * FROM closure_pi_occurrences')),
  ).toBeUndefined();
  expect(
    f.db.transactionSync((tx) => tx.getSync('SELECT action FROM closure_pi_boundary')),
  ).toEqual({ action: 'hold' });
});
it('fails a declared writer closed when its trusted mapper is absent', () => {
  const f = fixture();
  f.services.registerWorkbenchLeaf({ toolId, revision: 'v1' });
  expect(() => f.services.beginLeafOccurrence(f.input)).toThrow('local-writer-unqualified');
  expect(f.guardCalls()).toBe(0);
});
it('rechecks revocation between intent and dispatch', () => {
  const f = fixture();
  f.services.registerWorkbenchLeaf({ toolId, revision: 'v1', targets: () => [target] });
  f.services.beginLeafOccurrence(f.input);
  f.db.transactionSync((tx) => {
    const old = f.services.authority.readWorkbenchInTx(tx, '1')!;
    f.services.authority.updateWorkbenchInTx(tx, '1', old.revision, {
      ...old,
      revision: old.revision + 1,
      state: 'discussion',
      grant: { ...old.grant!, revokedAtMs: 2 },
    });
  });
  expect(() => f.services.markLeafDispatching(f.input)).toThrow('discussion');
  expect(
    f.db.transactionSync((tx) => tx.getSync('SELECT status FROM closure_pi_occurrences')),
  ).toEqual({ status: 'prepared' });
});
it('rejects mapper drift even when both targets belong to the author scope', () => {
  const f = fixture([target, { domain: 'chapter', id: 'B' }]);
  let chosen = 'A';
  f.services.registerWorkbenchLeaf({
    toolId,
    revision: 'v1',
    targets: () => [{ domain: 'chapter', id: chosen }],
  });
  f.services.beginLeafOccurrence(f.input);
  chosen = 'B';
  expect(() => f.services.markLeafDispatching(f.input)).toThrow('mapping-changed');
  expect(() => f.services.beginLeafOccurrence(f.input)).toThrow('mapping-changed');
});
it('does not promote unclassified remote reads into local writer permission', () => {
  const f = fixture();
  expect(f.services.beginLeafOccurrence(f.input)).toEqual({ status: 'started' });
  f.services.markLeafDispatching(f.input);
  expect(f.guardCalls()).toBe(0);
});
it('genuine execution uses the existing continuous chapter route; historical labels never recover auto trust', () => {
  expect(deriveCheckpointPolicy('execution')).toEqual({
    pauseStages: [],
    escalateMode: 'ask',
    continueLocalRevisions: true,
  });
  for (const mode of ['discussion', 'auto', 'suggest', 'readonly'] as const)
    expect(deriveCheckpointPolicy(mode)).toEqual({ pauseStages: [], escalateMode: 'ask' });
});

it('does not let a declared writer borrow a grant for another tool', () => {
  const f = fixture();
  const other = 'codemode.local.other';
  f.services.authority.setAuthority({
    scope: 'session',
    scopeId: '1',
    actor: 'author',
    projectPath: 'project',
    permissions: [`tool:${other}`],
  });
  f.services.authority.registerToolManifest({
    toolId: other,
    revision: 'v1',
    requiresConfirmation: false,
  });
  f.services.registerWorkbenchLeaf({ toolId: other, revision: 'v1', targets: () => [target] });
  expect(() => f.services.beginLeafOccurrence({ ...f.input, toolId: other })).toThrow(
    'scope-exceeded',
  );
  expect(
    f.db.transactionSync((tx) => tx.getSync('SELECT * FROM closure_pi_occurrences')),
  ).toBeUndefined();
});
