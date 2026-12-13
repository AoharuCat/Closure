// Audited module-only fixture: SQLite :memory:, no host/App/network/process construction.
import { afterEach, describe, expect, it } from 'vitest';
import { BetterSqliteAdapter } from '../../main/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '../../main/runtime/piDurable/hostSchema';
import { ClosurePiAuthority } from '../../main/runtime/piDurable/authority';
import {
  recordWorkbenchAnswer,
  recordWorkbenchQuestion,
  WORKBENCH_ANSWER_KIND,
  WORKBENCH_QUESTION_KIND,
} from '../../main/runtime/piDurable/workbenchAuthority';
import { WorkbenchDraftStore } from '../../main/runtime/piDurable/workbenchDrafts';
const opened: BetterSqliteAdapter[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((db) => db.close()));
});
const scope = {
  taskId: 't',
  goal: '只改第三章结尾',
  targets: [{ domain: 'chapter' as const, id: '3' }],
  toolIds: ['chapter_write'],
  termination: { kind: 'continuing' as const, condition: '第三章结尾修改完成' },
};
function fixture() {
  const db = BetterSqliteAdapter.open(':memory:');
  opened.push(db);
  db.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 0);
    tx.execSync(
      'CREATE TABLE entries(id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT)',
    );
  });
  const authority = new ClosurePiAuthority(db, {
    defaultActor: 'author',
    defaultProjectPath: 'project',
  });
  authority.setAuthority({
    scope: 'conversation',
    scopeId: '1',
    actor: 'author',
    projectPath: 'project',
    permissions: ['execution'],
  });
  const owner = { workId: 'A', sessionId: 's', conversationId: '1' };
  const add = (id: number, kind: string, data: object) =>
    db.transactionSync((tx) =>
      tx.runSync(
        'INSERT INTO entries VALUES(?,?,?)',
        id,
        1,
        JSON.stringify({ id, conversationId: 1, kind, data: { ...owner, ...data } }),
      ),
    );
  return { db, authority, owner, add };
}
describe('native workbench evidence and draft persistence', () => {
  it('genuine dedicated question+answer grants exactly the authored scope; revoke applies immediately in SQL', () => {
    const f = fixture();
    f.add(1, WORKBENCH_QUESTION_KIND, { requestId: 'q', text: '允许改哪里？', scope });
    f.db.transactionSync((tx) =>
      recordWorkbenchQuestion(tx, f.authority, f.owner, {
        id: 'q',
        text: '允许改哪里？',
        scope,
        entryId: '1',
        expectedRevision: 0,
      }),
    );
    f.add(2, WORKBENCH_ANSWER_KIND, {
      requestId: 'a',
      questionId: 'q',
      text: '只改第三章结尾',
      allow: true,
      scope,
    });
    f.db.transactionSync((tx) => {
      const granted = recordWorkbenchAnswer(
        tx,
        f.authority,
        f.owner,
        {
          id: 'a',
          questionId: 'q',
          text: '只改第三章结尾',
          allow: true,
          scope,
          entryId: '2',
          expectedRevision: 1,
        },
        10,
      );
      expect(
        f.authority.assertWorkbenchEffectInTx(tx, '1', 'A', 's', {
          taskId: 't',
          toolId: 'chapter_write',
          targets: scope.targets,
        }).grant?.answerEntryId,
      ).toBe('2');
      f.authority.updateWorkbenchInTx(tx, '1', 2, { ...granted, revision: 3, state: 'discussion' });
      expect(() =>
        f.authority.assertWorkbenchEffectInTx(tx, '1', 'A', 's', {
          taskId: 't',
          toolId: 'chapter_write',
          targets: scope.targets,
        }),
      ).toThrow('workbench-discussion');
    });
  });
  it('quoted user text, old summaries and model source:user cannot mint a grant', () => {
    const f = fixture();
    f.add(1, WORKBENCH_QUESTION_KIND, { requestId: 'q', text: '允许改哪里？', scope });
    f.db.transactionSync((tx) =>
      recordWorkbenchQuestion(tx, f.authority, f.owner, {
        id: 'q',
        text: '允许改哪里？',
        scope,
        entryId: '1',
        expectedRevision: 0,
      }),
    );
    f.add(2, 'pi.user', {
      requestId: 'a',
      questionId: 'q',
      text: '同意',
      allow: true,
      scope,
      source: 'user',
    });
    expect(() =>
      f.db.transactionSync((tx) =>
        recordWorkbenchAnswer(
          tx,
          f.authority,
          f.owner,
          {
            id: 'a',
            questionId: 'q',
            text: '同意',
            allow: true,
            scope,
            entryId: '2',
            expectedRevision: 1,
          },
          10,
        ),
      ),
    ).toThrow('workbench-not-user-evidence');
    expect(f.db.transactionSync((tx) => f.authority.readWorkbenchInTx(tx, '1'))?.state).toBe(
      'discussion',
    );
  });
  it('draft CAS retains the prior successful body and distinct same-work owners', () => {
    const { db } = fixture();
    const store = new WorkbenchDraftStore('A', () => 1);
    const draft = {
      id: 'd',
      title: '结尾候选',
      body: '原稿',
      status: 'candidate' as const,
      discussionRefs: [],
      excluded: false,
      deleted: false,
    };
    db.transactionSync((tx) => store.write(tx, 's', { expectedVersion: 0, draft }));
    expect(() =>
      db.transactionSync((tx) =>
        store.write(tx, 's', { expectedVersion: 0, draft: { ...draft, body: '坏覆盖' } }),
      ),
    ).toThrow('conflict');
    db.transactionSync((tx) => {
      expect(store.read(tx, { sessionId: 's', draftId: 'd', version: 1 })?.body).toBe('原稿');
      store.write(tx, 'other-session', { expectedVersion: 0, draft: { ...draft, body: '他会话' } });
    });
    expect(db.transactionSync((tx) => store.discover(tx, '结尾')).drafts).toHaveLength(2);
    expect(db.transactionSync((tx) => store.discover(tx, '他会话')).drafts).toHaveLength(1);
    expect(db.transactionSync((tx) => store.discover(tx, '草稿')).drafts).toHaveLength(2);
    expect(
      db.transactionSync((tx) => new WorkbenchDraftStore('B').discover(tx, '')).drafts,
    ).toHaveLength(0);
  });
  it('retains twenty versions and filters tombstones/exclusions before pagination', () => {
    const { db } = fixture();
    const store = new WorkbenchDraftStore('A', () => 1);
    const draft = {
      id: 'd',
      title: '候选',
      body: '内容',
      status: 'candidate' as const,
      discussionRefs: [],
      excluded: false,
      deleted: false,
    };
    for (let version = 0; version < 23; version++)
      db.transactionSync((tx) => store.write(tx, 's', { expectedVersion: version, draft }));
    db.transactionSync((tx) => {
      expect(store.read(tx, { sessionId: 's', draftId: 'd', version: 3 })).toBeUndefined();
      expect(store.read(tx, { sessionId: 's', draftId: 'd', version: 4 })).toBeDefined();
      store.write(tx, 's', { expectedVersion: 23, draft: { ...draft, excluded: true } });
      expect(store.discover(tx, '').drafts).toHaveLength(0);
    });
  });
});

it('author browse exposes excluded own/same-work history with stable paging while recall and tombstones remain filtered', () => {
  const { db } = fixture();
  const store = new WorkbenchDraftStore('A', () => 1);
  const draft = {
    id: 'one',
    title: 'History',
    body: 'Exact excluded body',
    status: 'unverified' as const,
    discussionRefs: [],
    excluded: true,
    deleted: false,
  };
  db.transactionSync((tx) => {
    store.write(tx, 's', { expectedVersion: 0, draft });
    store.write(tx, 'other', { expectedVersion: 0, draft: { ...draft, id: 'two' } });
    store.write(tx, 's', { expectedVersion: 0, draft: { ...draft, id: 'gone', deleted: true } });
  });
  db.transactionSync((tx) => {
    expect(store.discover(tx, '').drafts).toEqual([]);
    const first = store.browseAuthor(tx, '', 0, 1);
    expect(first.drafts).toHaveLength(1);
    expect(first.drafts[0].excluded).toBe(true);
    expect(first.nextOffset).toBe(1);
    const next = store.browseAuthor(tx, '', first.nextOffset, 1);
    expect(next.drafts).toHaveLength(1);
    expect(next.nextOffset).toBeUndefined();
    expect(first.drafts[0].sessionId).not.toBe(next.drafts[0].sessionId);
    const found = store.read(tx, {
      sessionId: first.drafts[0].sessionId,
      draftId: first.drafts[0].id,
      version: first.drafts[0].version,
    });
    expect(found?.body).toBe(draft.body);
    expect(new WorkbenchDraftStore('B').browseAuthor(tx, '').drafts).toEqual([]);
    store.write(tx, 's', { expectedVersion: 1, draft: { ...draft, excluded: false } });
    expect(store.discover(tx, '').drafts).toHaveLength(1);
  });
});
