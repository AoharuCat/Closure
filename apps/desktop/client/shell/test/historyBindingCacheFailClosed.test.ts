import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OPERATION_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { NATIVE_TOOL_PRODUCER_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeProducerConstants';
import {
  parseCachedOccurrenceProducer,
  readCachedHistoryOperationBinding,
  readSqliteMutationStamp,
} from '../main/runtime/piDurable/dialogueHost/readSelectors/historyBindingCache';
import type { ExactOperationBinding } from '../main/runtime/piDurable/dialogueHost/readSelectors/operationBindingSelectors';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

function createTempDb() {
  const dir = mkdtempSync(path.join(tmpdir(), 'history-binding-fail-closed-'));
  tempDirs.push(dir);
  const dbFile = path.join(dir, 'pi-durable.sqlite');
  const db = new Database(dbFile);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE closure_pi_session_map (project_path TEXT, map_kind TEXT, business_id TEXT, conversation_id TEXT);
    CREATE TABLE closure_pi_bindings (conversation_id TEXT, request_id TEXT, binding_json TEXT);
    CREATE TABLE closure_pi_authority (scope TEXT, scope_id TEXT, actor TEXT, project_path TEXT, revisions_json TEXT, permissions_json TEXT);
    CREATE TABLE submissions (conversation_id INTEGER, request_id TEXT, status TEXT, record TEXT);
    CREATE TABLE entries (id INTEGER PRIMARY KEY, record TEXT);
  `);
  return { dir, dbFile, db };
}

function makeTx(db: Database.Database) {
  return {
    db,
    getSync: <T = unknown>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    allSync: <T = unknown>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
  } as never;
}

function makeBindingJson(rootKind: string, extra?: Record<string, unknown>): string {
  return JSON.stringify({
    ...extra,
    authority: {
      revisions: {
        [OPERATION_REVISION]: JSON.stringify({ rootKind }),
      },
    },
  });
}

function seedNode(
  db: Database.Database,
  opts: {
    projectPath: string;
    mapKind: string;
    sessionId: string;
    conversationId: string;
    requestId: string;
    rootKind: string;
    permissionsJson?: string;
    submissionRecord?: string;
    entryId?: number;
    entryRecord?: string;
  },
) {
  db.prepare('INSERT INTO closure_pi_session_map VALUES (?, ?, ?, ?)').run(
    opts.projectPath,
    opts.mapKind,
    opts.sessionId,
    opts.conversationId,
  );
  db.prepare('INSERT INTO closure_pi_bindings VALUES (?, ?, ?)').run(
    opts.conversationId,
    opts.requestId,
    makeBindingJson(opts.rootKind),
  );
  db.prepare('INSERT INTO closure_pi_authority VALUES (?, ?, ?, ?, ?, ?)').run(
    'conversation',
    opts.conversationId,
    'desktop-main',
    opts.projectPath,
    '{"a":"1"}',
    opts.permissionsJson ?? '["readonly"]',
  );
  db.prepare('INSERT INTO submissions VALUES (?, ?, ?, ?)').run(
    Number(opts.conversationId),
    opts.requestId,
    'done',
    opts.submissionRecord ?? '{"type":"input"}',
  );
  if (opts.entryId !== undefined) {
    db.prepare('INSERT INTO entries (id, record) VALUES (?, ?)').run(
      opts.entryId,
      opts.entryRecord ?? '{"kind":"source-update"}',
    );
  }
}

function makeBindingResult(
  rootKind: string,
  conversationId: string,
  lineage: Array<{ projectPath: string; sessionId: string; originalRequestId: string }>,
): ExactOperationBinding {
  return {
    snapshot: { rootKind } as never,
    block: { maxTokens: 100 } as never,
    rawBlock: { maxTokens: 100 } as never,
    conversationId,
    revisions: { a: '1' },
    lineage,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmBestEffort(dir);
  }
});

describe('historyBindingCache fail-closed security invariants', () => {
  it('refuses cache lookup and store when ref.projectPath mismatches projectPath or ref is empty (P0-1)', () => {
    const { dir, db } = createTempDb();
    try {
      seedNode(db, {
        projectPath: dir,
        mapKind: 'session',
        sessionId: 's-forged',
        conversationId: '10',
        requestId: 'r-forged',
        rootKind: 'session',
      });
      const tx = makeTx(db);
      const validRef = { projectPath: dir, sessionId: 's-forged', originalRequestId: 'r-forged' };
      const forgedRef = {
        projectPath: path.join(dir, 'other-project'),
        sessionId: 's-forged',
        originalRequestId: 'r-forged',
      };
      const computeValid = vi.fn(() => makeBindingResult('session', '10', [validRef]));
      readCachedHistoryOperationBinding(tx, dir, 'desktop-main', validRef, computeValid);
      readCachedHistoryOperationBinding(tx, dir, 'desktop-main', validRef, computeValid);
      expect(computeValid).toHaveBeenCalledTimes(1);

      // Forged cross-project ref MUST bypass cache and execute compute every time.
      const computeForged = vi.fn(() => {
        throw new Error('forged-project-refused');
      });
      expect(() =>
        readCachedHistoryOperationBinding(tx, dir, 'desktop-main', forgedRef, computeForged),
      ).toThrow('forged-project-refused');
      expect(computeForged).toHaveBeenCalledTimes(1);
    } finally {
      db.close();
    }
  });

  it('never serves rolled-back state across BEGIN -> UPDATE -> read -> ROLLBACK -> read and invalidates on readonly cross-conn writes (P0-2)', () => {
    const { dir, dbFile, db } = createTempDb();
    try {
      seedNode(db, {
        projectPath: dir,
        mapKind: 'session',
        sessionId: 's-rb',
        conversationId: '20',
        requestId: 'r-rb',
        rootKind: 'session',
      });
      const tx = makeTx(db);
      const ref = { projectPath: dir, sessionId: 's-rb', originalRequestId: 'r-rb' };

      // Writable DB MUST return null mutation stamp so L2 witness always checks live SQLite rows.
      expect(readSqliteMutationStamp(tx)).toBeNull();
      // Missing tx.db MUST also fail closed to null.
      expect(
        readSqliteMutationStamp({
          getSync: () => ({ tc: 0, dv: 1, sv: 1, qo: 1 }),
          allSync: () => [],
        } as never),
      ).toBeNull();

      const compute = vi.fn(() => {
        const perm = db
          .prepare("SELECT permissions_json FROM closure_pi_authority WHERE scope_id = '20'")
          .get() as { permissions_json: string };
        return makeBindingResult('session', `20:${perm.permissions_json}`, [ref]);
      });

      const first = readCachedHistoryOperationBinding(
        tx,
        dir,
        'desktop-main',
        ref,
        compute,
        readSqliteMutationStamp(tx),
      );
      expect(first.binding.conversationId).toBe('20:["readonly"]');
      expect(compute).toHaveBeenCalledTimes(1);

      // BEGIN -> UPDATE (tc increments) -> read -> ROLLBACK (tc stays incremented!) -> read
      db.exec('BEGIN');
      try {
        db.prepare(
          "UPDATE closure_pi_authority SET permissions_json = '[\"dirty\"]' WHERE scope_id = '20'",
        ).run();
        const inTx = readCachedHistoryOperationBinding(
          tx,
          dir,
          'desktop-main',
          ref,
          compute,
          readSqliteMutationStamp(tx),
        );
        expect(inTx.binding.conversationId).toBe('20:["dirty"]');
        expect(compute).toHaveBeenCalledTimes(2);
      } finally {
        db.exec('ROLLBACK');
      }

      // After ROLLBACK, live SQLite row is back to ["readonly"]; cache MUST NOT return ["dirty"]!
      const afterRollback = readCachedHistoryOperationBinding(
        tx,
        dir,
        'desktop-main',
        ref,
        compute,
        readSqliteMutationStamp(tx),
      );
      expect(afterRollback.binding.conversationId).toBe('20:["readonly"]');
      expect(compute).toHaveBeenCalledTimes(3);

      // On a readonly snapshot connection (query_only=1), stamp fast-path IS enabled per DB handle
      // and immediately invalidates when another connection commits a write (pragma_data_version).
      let ro1StampText = '';
      const roDb1 = new Database(dbFile, { readonly: true });
      try {
        const roTx1 = makeTx(roDb1);
        const s1 = readSqliteMutationStamp(roTx1);
        expect(s1).not.toBeNull();
        ro1StampText = s1!.stamp;
        readCachedHistoryOperationBinding(roTx1, dir, 'desktop-main', ref, compute, s1);
        readCachedHistoryOperationBinding(roTx1, dir, 'desktop-main', ref, compute, s1);
        expect(compute).toHaveBeenCalledTimes(3); // L2/stamp cache hit on identical readonly row

        db.prepare(
          "UPDATE closure_pi_authority SET permissions_json = '[\"revoked\"]' WHERE scope_id = '20'",
        ).run();
        const s2 = readSqliteMutationStamp(roTx1);
        expect(s2?.stamp).not.toBe(s1?.stamp);
        const afterExternal = readCachedHistoryOperationBinding(
          roTx1,
          dir,
          'desktop-main',
          ref,
          compute,
          s2,
        );
        expect(afterExternal.binding.conversationId).toBe('20:["revoked"]');
        expect(compute).toHaveBeenCalledTimes(4);
      } finally {
        roDb1.close();
      }

      // Fresh readonly handle roDb2 after roDb1.close() + writer UPDATE starts at the exact same
      // per-connection stamp string (e.g. "0:2:1") — keying by rawDb MUST prevent false stamp hit!
      db.prepare(
        "UPDATE closure_pi_authority SET permissions_json = '[\"reopened-revoked\"]' WHERE scope_id = '20'",
      ).run();
      const roDb2 = new Database(dbFile, { readonly: true });
      try {
        const roTx2 = makeTx(roDb2);
        const sReopened = readSqliteMutationStamp(roTx2);
        expect(sReopened).not.toBeNull();
        expect(sReopened!.stamp).toBe(ro1StampText);
        const afterReopen = readCachedHistoryOperationBinding(
          roTx2,
          dir,
          'desktop-main',
          ref,
          compute,
          sReopened,
        );
        expect(afterReopen.binding.conversationId).toBe('20:["reopened-revoked"]');
        expect(compute).toHaveBeenCalledTimes(5);
      } finally {
        roDb2.close();
      }
    } finally {
      db.close();
    }
  });

  it('refuses caching when any ancestor is manual-chapter and verifies ancestor source-update entries row + deep-freezes (P0-3)', () => {
    const { dir, db } = createTempDb();
    try {
      // Case A: child (rootKind='child') with ancestor manual-chapter at i=1 MUST NOT be cached.
      seedNode(db, {
        projectPath: dir,
        mapKind: 'child',
        sessionId: 'child-of-manual',
        conversationId: '30',
        requestId: 'r-child',
        rootKind: 'child',
      });
      seedNode(db, {
        projectPath: dir,
        mapKind: 'session',
        sessionId: 'ancestor-manual',
        conversationId: '31',
        requestId: 'r-manual',
        rootKind: 'manual-chapter',
      });
      const tx = makeTx(db);
      const childRef = {
        projectPath: dir,
        sessionId: 'child-of-manual',
        originalRequestId: 'r-child',
      };
      const manualRef = {
        projectPath: dir,
        sessionId: 'ancestor-manual',
        originalRequestId: 'r-manual',
      };
      const computeManualDescendant = vi.fn(() =>
        makeBindingResult('child', '30', [childRef, manualRef]),
      );
      readCachedHistoryOperationBinding(tx, dir, 'desktop-main', childRef, computeManualDescendant);
      readCachedHistoryOperationBinding(tx, dir, 'desktop-main', childRef, computeManualDescendant);
      expect(computeManualDescendant).toHaveBeenCalledTimes(2);

      // Case B: child (rootKind='child') with ancestor source-update at i=1 MUST verify entries(sub.entry).
      seedNode(db, {
        projectPath: dir,
        mapKind: 'child',
        sessionId: 'child-of-su',
        conversationId: '40',
        requestId: 'r-child-su',
        rootKind: 'child',
      });
      seedNode(db, {
        projectPath: dir,
        mapKind: 'oneshot',
        sessionId: 'ancestor-su',
        conversationId: '41',
        requestId: 'r-su',
        rootKind: 'source-update',
        submissionRecord: JSON.stringify({ entry: 77 }),
        entryId: 77,
        entryRecord: '{"kind":"source-update","packet":"v1"}',
      });
      const suChildRef = {
        projectPath: dir,
        sessionId: 'child-of-su',
        originalRequestId: 'r-child-su',
      };
      const suAncestorRef = {
        projectPath: dir,
        sessionId: 'ancestor-su',
        originalRequestId: 'r-su',
      };
      const computeSuDescendant = vi.fn(() =>
        makeBindingResult('child', '40', [suChildRef, suAncestorRef]),
      );

      const cachedSu = readCachedHistoryOperationBinding(
        tx,
        dir,
        'desktop-main',
        suChildRef,
        computeSuDescendant,
      );
      readCachedHistoryOperationBinding(tx, dir, 'desktop-main', suChildRef, computeSuDescendant);
      expect(computeSuDescendant).toHaveBeenCalledTimes(1);
      // Verify deep-freeze on cached binding.
      expect(Object.isFrozen(cachedSu.binding)).toBe(true);
      expect(Object.isFrozen(cachedSu.binding.revisions)).toBe(true);
      expect(Object.isFrozen(cachedSu.binding.lineage)).toBe(true);
      expect(Object.isFrozen(cachedSu.binding.lineage[0])).toBe(true);

      // Mutate ONLY the ancestor source-update's `entries` row -> MUST invalidate immediately!
      db.prepare('UPDATE entries SET record = ? WHERE id = 77').run(
        '{"kind":"source-update","packet":"tampered"}',
      );
      readCachedHistoryOperationBinding(tx, dir, 'desktop-main', suChildRef, computeSuDescendant);
      expect(computeSuDescendant).toHaveBeenCalledTimes(2);

      // Verify parseCachedOccurrenceProducer deep-freezes authority & producer.
      const producerPayload = {
        version: 1,
        kind: 'native-operation-tool',
        operation: suChildRef,
        lineage: [suChildRef],
        conversationId: '40',
        requestId: 'r-child-su',
        role: 'writer',
        invocationKey: 'k1',
        toolId: 'read_chapters',
        paramsHash: 'a'.repeat(64),
        manifestRevision: 'b'.repeat(64),
      };
      const authorityJson = JSON.stringify({
        actor: 'desktop-main',
        projectPath: dir,
        revisions: {
          [NATIVE_TOOL_PRODUCER_REVISION]: JSON.stringify(producerPayload),
        },
      });
      const parsedProducer = parseCachedOccurrenceProducer(authorityJson);
      expect(Object.isFrozen(parsedProducer)).toBe(true);
      expect(Object.isFrozen(parsedProducer.authority)).toBe(true);
      expect(Object.isFrozen(parsedProducer.authority.revisions)).toBe(true);
      expect(Object.isFrozen(parsedProducer.producer)).toBe(true);
      expect(Object.isFrozen(parsedProducer.producer.lineage)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('isolates readonly stamp cache from uncommitted writable BEGIN IMMEDIATE -> ROLLBACK (P0-4)', () => {
    const { dir, dbFile, db } = createTempDb();
    const roDb1 = new Database(dbFile, { readonly: true });
    try {
      seedNode(db, {
        projectPath: dir,
        mapKind: 'session',
        sessionId: 's-rb-iso',
        conversationId: '50',
        requestId: 'r-rb-iso',
        rootKind: 'session',
        permissionsJson: '["committed"]',
      });
      const rwTx = makeTx(db);
      const roTx1 = makeTx(roDb1);
      const ref = { projectPath: dir, sessionId: 's-rb-iso', originalRequestId: 'r-rb-iso' };
      const computeFor = (conn: Database.Database) =>
        vi.fn(() => {
          const row = conn
            .prepare("SELECT permissions_json FROM closure_pi_authority WHERE scope_id = '50'")
            .get() as { permissions_json: string };
          return makeBindingResult('session', `50:${row.permissions_json}`, [ref]);
        });
      const computeRo1 = computeFor(roDb1);
      const computeRw = computeFor(db);

      const s1 = readSqliteMutationStamp(roTx1);
      expect(s1).not.toBeNull();
      const primed = readCachedHistoryOperationBinding(
        roTx1,
        dir,
        'desktop-main',
        ref,
        computeRo1,
        s1,
      );
      expect(primed.binding.conversationId).toBe('50:["committed"]');
      expect(computeRo1).toHaveBeenCalledTimes(1);

      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          "UPDATE closure_pi_authority SET permissions_json = '[\"uncommitted-dirty\"]' WHERE scope_id = '50'",
        ).run();
        const inTx = readCachedHistoryOperationBinding(
          rwTx,
          dir,
          'desktop-main',
          ref,
          computeRw,
          readSqliteMutationStamp(rwTx),
        );
        expect(inTx.binding.conversationId).toBe('50:["uncommitted-dirty"]');
      } finally {
        db.exec('ROLLBACK');
      }

      const sAfterRollback = readSqliteMutationStamp(roTx1);
      expect(sAfterRollback?.stamp).toBe(s1?.stamp);
      const afterRollback = readCachedHistoryOperationBinding(
        roTx1,
        dir,
        'desktop-main',
        ref,
        computeRo1,
        sAfterRollback,
      );
      expect(afterRollback.binding.conversationId).toBe('50:["committed"]');
      expect(computeRo1).toHaveBeenCalledTimes(2);
      const fastHit = readCachedHistoryOperationBinding(
        roTx1,
        dir,
        'desktop-main',
        ref,
        computeRo1,
        sAfterRollback,
      );
      expect(fastHit.binding.conversationId).toBe('50:["committed"]');
      expect(computeRo1).toHaveBeenCalledTimes(2);
    } finally {
      roDb1.close();
      db.close();
    }
  });

  it('prevents stale V1 regression across concurrent readonly snapshots T1 vs T2 at identical stamp (P0-5)', () => {
    const { dir, dbFile, db } = createTempDb();
    seedNode(db, {
      projectPath: dir,
      mapKind: 'session',
      sessionId: 's-snap-iso',
      conversationId: '60',
      requestId: 'r-snap-iso',
      rootKind: 'session',
      permissionsJson: '["v1"]',
    });
    const roDbOld = new Database(dbFile, { readonly: true });
    let roDbNew: Database.Database | undefined;
    try {
      // Acquire V1 WAL read snapshot on roDbOld before writer commits V2.
      roDbOld.exec('BEGIN');
      const lockedV1 = roDbOld
        .prepare("SELECT permissions_json FROM closure_pi_authority WHERE scope_id = '60'")
        .get() as { permissions_json: string };
      expect(lockedV1.permissions_json).toBe('["v1"]');

      db.prepare(
        "UPDATE closure_pi_authority SET permissions_json = '[\"v2\"]' WHERE scope_id = '60'",
      ).run();

      roDbNew = new Database(dbFile, { readonly: true });
      const roTxOld = makeTx(roDbOld);
      const roTxNew = makeTx(roDbNew);
      const ref = { projectPath: dir, sessionId: 's-snap-iso', originalRequestId: 'r-snap-iso' };
      const computeFor = (conn: Database.Database) =>
        vi.fn(() => {
          const row = conn
            .prepare("SELECT permissions_json FROM closure_pi_authority WHERE scope_id = '60'")
            .get() as { permissions_json: string };
          return makeBindingResult('session', `60:${row.permissions_json}`, [ref]);
        });
      const computeOld = computeFor(roDbOld);
      const computeNew = computeFor(roDbNew);

      // roDbNew reads V2 and primes its stamp -> entryV2 mapping.
      const sNew1 = readSqliteMutationStamp(roTxNew);
      expect(sNew1).not.toBeNull();
      const firstNew = readCachedHistoryOperationBinding(
        roTxNew,
        dir,
        'desktop-main',
        ref,
        computeNew,
        sNew1,
      );
      expect(firstNew.binding.conversationId).toBe('60:["v2"]');
      expect(computeNew).toHaveBeenCalledTimes(1);

      // roDbOld reads V1 and replaces the process-global cache entry with entryV1.
      const sOld = readSqliteMutationStamp(roTxOld);
      expect(sOld).not.toBeNull();
      const oldRead = readCachedHistoryOperationBinding(
        roTxOld,
        dir,
        'desktop-main',
        ref,
        computeOld,
        sOld,
      );
      expect(oldRead.binding.conversationId).toBe('60:["v1"]');
      expect(computeOld).toHaveBeenCalledTimes(1);

      // roDbNew reads again at identical stamp — MUST reject mismatched entryV1 and still observe V2!
      const sNew2 = readSqliteMutationStamp(roTxNew);
      expect(sNew2?.stamp).toBe(sNew1?.stamp);
      const secondNew = readCachedHistoryOperationBinding(
        roTxNew,
        dir,
        'desktop-main',
        ref,
        computeNew,
        sNew2,
      );
      expect(secondNew.binding.conversationId).toBe('60:["v2"]');
      expect(computeNew).toHaveBeenCalledTimes(2);
    } finally {
      if (roDbOld.inTransaction) roDbOld.exec('ROLLBACK');
      roDbOld.close();
      roDbNew?.close();
      db.close();
    }
  });
});
