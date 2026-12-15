// Audited module-only migration: SQLite memory, no effect handlers or runtime starts.
import { afterEach, expect, it } from 'vitest';
import { BetterSqliteAdapter } from '../../main/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '../../main/runtime/piDurable/hostSchema';
import {
  archiveWorkbenchLegacyReview,
  migrateWorkbenchHistory,
  readWorkbenchCheckpointHistory,
} from '../../main/runtime/piDurable/workbenchHistory';
import { canonicalJsonHash } from '../../main/runtime/storeRuntimeCore';
import type { Json } from '@closure/shared-contracts';
import { WorkbenchDraftStore } from '../../main/runtime/piDurable/workbenchDrafts';
const opened: BetterSqliteAdapter[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((db) => db.close()));
});
it('archives historical proposals once as excluded unverified own-session drafts without replaying them', () => {
  const db = BetterSqliteAdapter.open(':memory:');
  opened.push(db);
  db.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 0);
    tx.execSync('CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT)');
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
        artifacts: { draft: 'Historical chapter text' },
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
    tx.execSync('CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT)');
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
    expect(migrateWorkbenchHistory(tx, owner, () => 3)).toMatchObject({
      processed: 0,
      archived: 0,
      complete: true,
    });
  });
  addCheckpoint('0-newly-appended');
  db.transactionSync((tx) => {
    expect(migrateWorkbenchHistory(tx, owner, () => 4)).toMatchObject({
      processed: 1,
      archived: 1,
      complete: true,
    });
    const store = new WorkbenchDraftStore('A');
    const archived = store.browseAuthor(tx, '').drafts;
    expect(archived).toHaveLength(4);
    expect(store.discover(tx, '').drafts).toEqual([]);
    expect(
      store.read(tx, { sessionId: 's', draftId: 'legacy-approval:1', version: 1 })?.discussionRefs,
    ).toEqual([{ conversationId: '1', entryId: '1' }]);
    const ref = archived.find((draft) => draft.checkpointRefs?.[0]?.runId === 'z-first')!
      .checkpointRefs![0];
    expect(readWorkbenchCheckpointHistory(tx, 'project', ref)).toBe(snapshots.get('z-first'));
    expect(() =>
      readWorkbenchCheckpointHistory(tx, 'project', { ...ref, snapshotHash: '0'.repeat(64) }),
    ).toThrow('unavailable');
    expect(() => readWorkbenchCheckpointHistory(tx, 'other-project', ref)).toThrow('foreign-owner');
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
    tx.execSync('CREATE TABLE entries(id INTEGER PRIMARY KEY,conversation_id INTEGER,record TEXT)');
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
