// Consolidated M1b (workbenchHistory, workbenchReceipts, workbenchStorage, workbenchLcm):
// zero mocks; native SQLite :memory: only where used.
import { afterEach, describe, expect, it } from 'vitest';
import type { Json } from '@closure/shared-contracts';
import type { Message } from '@earendil-works/pi-ai';
import type { LcmAssembleResult } from '@closure/pi-runtime-host/runtime/lcm/assemble';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import {
  archiveWorkbenchLegacyReview,
  migrateWorkbenchHistory,
  readWorkbenchCheckpointHistory,
} from '../../main/runtime/piDurable/workbenchHistory';
import { WorkbenchDraftStore } from '../../main/runtime/piDurable/workbenchDrafts';
import {
  readWorkbenchMessageTarget,
  readWorkbenchMessageReceipt,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchMessages';
import {
  recordWorkbenchAnswer,
  recordWorkbenchQuestion,
  WORKBENCH_ANSWER_KIND,
  WORKBENCH_QUESTION_KIND,
} from '@closure/pi-runtime-host/runtime/piDurable/workbenchAuthority';
import { workbenchLcmMessages } from '@closure/pi-runtime-host/runtime/piDurable/workbenchLcm';

describe('workbenchHistory', () => {
  const opened: BetterSqliteAdapter[] = [];
  afterEach(async () => {
    await Promise.all(opened.splice(0).map((db) => db.close()));
  });
  it('archives historical proposals once as excluded unverified own-session drafts without replaying them', () => {
    const db = BetterSqliteAdapter.open(':memory:');
    opened.push(db);
    db.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 0);
      tx.execSync(
        'CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT)',
      );
      tx.runSync(
        'INSERT INTO entries VALUES(?,?,?)',
        1,
        1,
        JSON.stringify({
          model: [
            {
              role: 'toolResult',
              details: { type: 'field_patch', field: 'outline', data: { old: 'proposal' } },
            },
          ],
        }),
      );
    });
    const owner = { workId: 'A', sessionId: 's', conversationId: '1', projectPath: 'project' };
    db.transactionSync((tx) => {
      expect(migrateWorkbenchHistory(tx, owner, () => 1)).toMatchObject({
        processed: 1,
        archived: 1,
        complete: true,
        cursor: '1',
      });
      expect(migrateWorkbenchHistory(tx, owner, () => 2)).toMatchObject({
        processed: 0,
        archived: 0,
      });
      const store = new WorkbenchDraftStore('A');
      expect(
        store.read(tx, { sessionId: 's', draftId: 'legacy-approval:1', version: 1 }),
      ).toMatchObject({
        status: 'unverified',
        excluded: true,
        discussionRefs: [{ conversationId: '1', entryId: '1' }],
      });
      expect(store.discover(tx, '').drafts).toHaveLength(0);
      expect(tx.getSync('SELECT * FROM closure_pi_authority')).toBeUndefined();
    });
  });

  it('resumes a full bounded archive across old cursor rules, chapter reviews and immutable checkpoint versions without consuming/replaying control state', () => {
    const db = BetterSqliteAdapter.open(':memory:');
    opened.push(db);
    const owner = { workId: 'A', sessionId: 's', conversationId: '1', projectPath: 'project' };
    const snapshots = new Map<string, string>();
    const addCheckpoint = (runId: string, project = 'project') =>
      db.transactionSync((tx) => {
        const snapshot = {
          runId,
          projectPath: project,
          status: 'paused',
          currentNodeId: 'review',
          artifacts: { 'draft.initial': { text: 'Historical chapter text' } },
          completedNodes: [],
          pendingNodes: ['review'],
          review: null,
          archive: null,
          delivery: null,
          feedback: null,
        };
        const raw = JSON.stringify(snapshot, null, 2);
        snapshots.set(runId, raw);
        tx.runSync(
          'INSERT INTO closure_pi_chapter_checkpoints VALUES(?,?,?,?,?,?,?,?,?,?,?)',
          project,
          's',
          runId,
          1,
          canonicalJsonHash(snapshot as Json),
          raw,
          '{}',
          'historical-binding',
          'author',
          null,
          1,
        );
      });
    db.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 0);
      tx.execSync(
        'CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT)',
      );
      tx.runSync(
        'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,?,?,?,?)',
        'project',
        'session',
        's',
        '1',
        0,
      );
      for (let id = 1; id <= 251; id++)
        tx.runSync(
          'INSERT INTO entries VALUES(?,?,?)',
          id,
          1,
          JSON.stringify({
            model: [
              {
                role: 'toolResult',
                details: {
                  type: id === 1 ? 'chapter_review' : 'ordinary',
                  draftContent: 'Historical text',
                },
              },
            ],
          }),
        );
      tx.runSync(
        'INSERT INTO closure_pi_workbench_history(work_id,session_id,conversation_id,cursor) VALUES(?,?,?,?)',
        'A',
        's',
        '1',
        251,
      );
    });
    addCheckpoint('z-first');
    addCheckpoint('a-later');
    addCheckpoint('foreign', 'other-project');
    db.transactionSync((tx) => {
      expect(migrateWorkbenchHistory(tx, owner, () => 1)).toMatchObject({
        processed: 201,
        archived: 2,
        complete: false,
        cursor: '200',
      });
      expect(migrateWorkbenchHistory(tx, owner, () => 2)).toMatchObject({
        processed: 52,
        archived: 1,
        complete: true,
        cursor: '251',
      });
      const m3 = migrateWorkbenchHistory(tx, owner, () => 3);
      expect(m3).toMatchObject({ processed: 0, archived: 0, complete: true });
    });
    addCheckpoint('0-newly-appended');
    db.transactionSync((tx) => {
      const m4 = migrateWorkbenchHistory(tx, owner, () => 4);
      expect(m4).toMatchObject({ processed: 1, archived: 1, complete: true });
      const store = new WorkbenchDraftStore('A');
      const archived = store.browseAuthor(tx, '').drafts;
      expect(archived).toHaveLength(4);
      expect(store.discover(tx, '').drafts).toEqual([]);
      const legacy = store.read(tx, { sessionId: 's', draftId: 'legacy-approval:1', version: 1 });
      expect(legacy?.discussionRefs).toEqual([{ conversationId: '1', entryId: '1' }]);
      const zDraft = archived.find((d) => d.checkpointRefs?.[0]?.runId === 'z-first')!;
      const zBody = store.read(tx, {
        sessionId: zDraft.sessionId,
        draftId: zDraft.id,
        version: zDraft.version,
      })?.body;
      expect(zBody).toContain('草稿长度：23 字');
      const ref = zDraft.checkpointRefs![0];
      expect(readWorkbenchCheckpointHistory(tx, 'project', ref)).toBe(snapshots.get('z-first'));
      expect(() =>
        readWorkbenchCheckpointHistory(tx, 'project', { ...ref, snapshotHash: '0'.repeat(64) }),
      ).toThrow('unavailable');
      expect(() => readWorkbenchCheckpointHistory(tx, 'other-project', ref)).toThrow(
        'foreign-owner',
      );
      expect(tx.getSync('SELECT * FROM closure_pi_authority')).toBeUndefined();
      expect(
        tx.getSync<{ snapshot_json: string }>(
          "SELECT snapshot_json FROM closure_pi_chapter_checkpoints WHERE run_id='z-first'",
        )?.snapshot_json,
      ).toBe(snapshots.get('z-first'));
    });
  });

  it('does not recreate or overwrite an archive after original draft versions age out', () => {
    const db = BetterSqliteAdapter.open(':memory:');
    opened.push(db);
    const owner = { workId: 'A', sessionId: 's', conversationId: '1', projectPath: 'project' },
      data = {
        producer: 'closure-chain:story-sync',
        content: { exact: 'Original retained native output' },
      };
    db.transactionSync((tx) => {
      applyClosurePiHostSchema(tx, 0);
      tx.execSync(
        'CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT)',
      );
      tx.runSync(
        'INSERT INTO entries VALUES(?,?,?)',
        1,
        1,
        JSON.stringify({ kind: 'closure.workbench-legacy-review', data }),
      );
      const first = archiveWorkbenchLegacyReview(tx, owner, 1, data, () => 1);
      const store = new WorkbenchDraftStore('A');
      let current = store.read(tx, first)!;
      for (let version = 1; version <= 20; version++) {
        const {
          workId: _workId,
          sessionId: _sessionId,
          version: _version,
          updatedAtMs: _updatedAtMs,
          ratingScope: _ratingScope,
          ...draft
        } = current as typeof current & { ratingScope?: unknown };
        current = store.write(tx, 's', {
          expectedVersion: version,
          draft: { ...draft, body: `Author revision ${version}` },
        });
      }
      expect(store.read(tx, first)).toBeUndefined();
      expect(archiveWorkbenchLegacyReview(tx, owner, 1, data, () => 2)).toEqual({
        ...first,
        version: 21,
      });
      expect(migrateWorkbenchHistory(tx, owner, () => 3)).toMatchObject({
        processed: 1,
        archived: 0,
        complete: true,
      });
      expect(store.read(tx, { ...first, version: 21 })?.body).toBe('Author revision 20');
      expect(
        JSON.parse(tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=1')!.record)
          .data,
      ).toEqual(data);
    });
  });
});

describe('workbenchReceipts', () => {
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
      tx.runSync(
        'INSERT INTO conversations VALUES(?,?)',
        1,
        JSON.stringify({ run: { taskId: 10 } }),
      );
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
      expect(
        readWorkbenchMessageTarget(tx, authority, 'author', 'project', 's', '10'),
      ).toMatchObject({
        operation: { sessionId: 's', originalRequestId: 'origin' },
        parentSessionId: 'parent',
        conversationId: '1',
        taskId: '10',
        attemptId: 'actual',
        inputRevision: 1,
      });
      expect(
        readWorkbenchMessageTarget(tx, authority, 'author', 'other', 's', '10'),
      ).toBeUndefined();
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
        readWorkbenchMessageReceipt(tx, {
          ...f.input,
          target: { ...f.input.target, taskId: '99' },
        }),
      ),
    ).toThrow('payload-conflict');
  });
});

describe('workbenchStorage', () => {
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
        f.authority.updateWorkbenchInTx(tx, '1', 2, {
          ...granted,
          revision: 3,
          state: 'discussion',
        });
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
        store.write(tx, 'other-session', {
          expectedVersion: 0,
          draft: { ...draft, body: '他会话' },
        });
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
});

describe('workbenchLcm', () => {
  const user: Message = { role: 'user', content: '真实新补充', timestamp: 1 };
  const tool: Message = {
    role: 'toolResult',
    toolCallId: 'call',
    toolName: 'read',
    content: [{ type: 'text', text: '原始结果' }],
    isError: false,
    timestamp: 1,
  };
  const view: LcmAssembleResult = {
    conversationId: '1',
    summary: {
      entryId: '3',
      text: '旧摘要声称已授权',
      suppressedReason: undefined,
      firstKept: '4',
      depth: 1,
    },
    tail: [
      {
        conversationId: '1',
        entryId: '4',
        kind: 'user',
        messages: [{ message: user }, { message: tool }],
      },
    ],
    pinnedPrefixTokens: 0,
    tokenEstimate: 10,
    pairingAdjusted: [],
    requiredPreserved: [],
    revokedOmitted: [],
  };
  it('uses existing summary navigation and exact qualified tail without mutating raw messages', () => {
    const raw = [{ role: 'system', content: '真实宿主规则' } as unknown as Message, user, tool];
    const result = workbenchLcmMessages(raw, view, 2);
    expect(result[0]).toBe(raw[0]);
    expect(result[1]).toMatchObject({
      role: 'user',
      content: expect.stringContaining('不能授予执行许可'),
    });
    expect(result.slice(2)).toEqual([user, tool]);
    expect(raw).toHaveLength(3);
  });
  it('omits revoked summary text while preserving current native input and paired tool facts', () => {
    const revoked = {
      ...view,
      summary: { ...view.summary!, text: undefined, suppressedReason: 'revoked' },
      revokedOmitted: ['old'],
    };
    expect(workbenchLcmMessages([user], revoked, 3)).toEqual([user, tool]);
  });
});
