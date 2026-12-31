import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  queryChildBindingsByParentSessionInTx,
  queryOccurrencesByProducerSessionInTx,
} from '@closure/pi-runtime-host/runtime/piDurable/hostSchemaIndexes';
import {
  withNativeReadonlyConnection,
  withNativeReadonlySnapshot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import { createNativeChapterCheckpointStore } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpoint';
import { openClosurePiStorage } from '@closure/pi-runtime-host/runtime/piDurable/storage';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { readWorkbenchCheckpointHistory } from '../../main/runtime/piDurable/workbenchHistory';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  addWatchedProjectDir,
  deleteSenderWatchedProjectRegistration,
  deleteWatchedProjectDir,
  registerWatchedProjectSender,
} from '@closure/shell-core/core/watchedProjectRegistry';
import { captureCurrentMainFrame } from '../../main/security/guardedIpc';
import { captureAuthorizedNativeProject } from '../../main/core/nativeProjectAuthority';
import { readDerivedAxisUsage } from '../../main/db/derivedAxisUsage';
import { resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import {
  workbenchSourceUpdateViewSchema,
  worldPatchAxisSchema,
  type PiNativeOperationRef,
  type WorkbenchSourceUpdateView,
} from '@closure/shared-contracts';

const tempDirs: string[] = [];
const allowedPaths: string[] = [];
const watchedDirs: string[] = [];
const registeredSenders: number[] = [];

afterEach(() => {
  for (const id of registeredSenders.splice(0)) deleteSenderWatchedProjectRegistration(id);
  for (const dir of watchedDirs.splice(0)) deleteWatchedProjectDir(dir);
  for (const p of allowedPaths.splice(0)) revokePath(p);
  closeDb();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('pi-durable secondary indexes and indexed source-update queries', () => {
  it('uses index lookups (zero SCAN closure_pi_bindings / closure_pi_occurrences) and tolerates corrupt JSON', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`
        CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, commit_seq INTEGER NOT NULL DEFAULT 0, record TEXT NOT NULL);
        CREATE TABLE submissions (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, request_id TEXT NOT NULL, record TEXT NOT NULL);
      `);
      const tx = {
        execSync: (sql: string) => db.exec(sql),
        runSync: (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args),
        getSync: <T extends object>(sql: string, ...args: unknown[]) =>
          db.prepare(sql).get(...args) as T | undefined,
        allSync: <T extends object>(sql: string, ...args: unknown[]) =>
          db.prepare(sql).all(...args) as T[],
      };
      applyClosurePiHostSchema(tx as never, 1000);

      // Corrupt JSON row must not break expression-index inserts
      db.prepare('INSERT INTO closure_pi_bindings VALUES (?,?,?,?,?)').run(
        '1',
        'req-broken',
        'h0',
        '{not-json',
        1000,
      );
      const opRef = {
        projectPath: '/proj',
        sessionId: 'source-update:target',
        originalRequestId: 'source-update:target:original',
      };
      db.prepare('INSERT INTO closure_pi_bindings VALUES (?,?,?,?,?)').run(
        '2',
        'req-child',
        'h1',
        JSON.stringify({
          authority: {
            revisions: {
              'closure.operation': JSON.stringify({
                parentOperation: { operation: opRef, role: 'source-update-world' },
              }),
            },
          },
        }),
        1001,
      );
      db.prepare('INSERT INTO closure_pi_bindings VALUES (?,?,?,?,?)').run(
        '3',
        'req-origin',
        'h2',
        JSON.stringify({
          authority: {
            revisions: {
              'closure.operation-origin': JSON.stringify({
                kind: 'operation',
                operation: opRef,
                role: 'source-update-world',
              }),
            },
          },
        }),
        1002,
      );
      db.prepare(
        'INSERT INTO closure_pi_occurrences(occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,prepared_at_ms,authority_json) VALUES (?,?,?,?,?,?,?,?,?)',
      ).run(
        'occ-1',
        'write_world_events',
        'native-operation-tool',
        'source-update:target',
        'ph',
        'rev1',
        'confirmed',
        1003,
        JSON.stringify({
          revisions: {
            'closure.native-tool-producer': JSON.stringify({ operation: opRef }),
          },
        }),
      );

      const childRows = queryChildBindingsByParentSessionInTx(tx, ['source-update:target'], {
        includeOriginMembers: true,
      });
      expect(childRows.map((r) => r.conversation_id).sort()).toEqual(['2', '3']);

      const occRows = queryOccurrencesByProducerSessionInTx<{ occurrence_key: string }>(
        tx,
        ['source-update:target'],
        { columns: 'occurrence_key', origin: 'native-operation-tool' },
      );
      expect(occRows.map((r) => r.occurrence_key)).toEqual(['occ-1']);

      // Verify EXPLAIN QUERY PLAN uses indexes (no SCAN closure_pi_bindings or SCAN entries)
      const parentPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT conversation_id, request_id, binding_json FROM closure_pi_bindings
           WHERE json_valid(binding_json)
             AND json_type(binding_json, '$.authority.revisions."closure.operation"') = 'text'
             AND json_valid(json_extract(binding_json, '$.authority.revisions."closure.operation"'))
             AND json_extract(json_extract(binding_json, '$.authority.revisions."closure.operation"'), '$.parentOperation.operation.sessionId') = ?`,
        )
        .all('source-update:target') as Array<{ detail: string }>;
      expect(parentPlan.some((p) => p.detail.includes('idx_pi_bindings_parent_op_session'))).toBe(
        true,
      );
      expect(parentPlan.some((p) => p.detail.includes('SCAN closure_pi_bindings'))).toBe(false);

      const findPlan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT e.id, m.business_id, s.request_id FROM entries e
           CROSS JOIN closure_pi_session_map m ON m.conversation_id = CAST(e.conversation_id AS TEXT)
           CROSS JOIN submissions s ON json_extract(s.record, '$.entry') = +e.id
           WHERE json_extract(e.record, '$.kind') = 'closure.source-update-action'
             AND e.id < ? AND m.project_path = ? AND m.map_kind = 'oneshot'
           ORDER BY e.id DESC LIMIT ?`,
        )
        .all(99999, '/proj', 21) as Array<{ detail: string }>;
      expect(findPlan.some((p) => p.detail.includes('idx_entries_source_update_action'))).toBe(
        true,
      );
      expect(findPlan.some((p) => p.detail.includes('idx_submissions_entry'))).toBe(true);
      expect(findPlan.some((p) => /\bSCAN\b/.test(p.detail))).toBe(false);
    } finally {
      db.close();
    }
  });

  it('installs idx_entries_source_update_action and idx_submissions_entry on fresh openClosurePiStorage first open', async () => {
    const dir = makeTempDir('fresh-pi-storage-');
    const dbPath = path.join(dir, 'pi-durable.sqlite');
    const handle = await openClosurePiStorage({
      dbPath,
      openMode: 'create',
      ownerId: 'test-fresh-owner',
    });
    try {
      const idxNames = handle.adapter
        .querySync<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_entries_source_update_action','idx_submissions_entry')",
        )
        .map((r) => r.name)
        .sort();
      expect(idxNames).toEqual(['idx_entries_source_update_action', 'idx_submissions_entry']);
    } finally {
      await handle.adapter.close();
    }
  });
});

describe('nativeReadonlySnapshot rollback error preservation', () => {
  it('preserves the original primary SQLITE_NOMEM error when ROLLBACK also throws', () => {
    const root = makeTempDir('readonly-rollback-');
    mkdirSync(path.join(root, '.closure', 'runtime'), { recursive: true });
    allowPath(root);
    allowedPaths.push(root);
    const dbFile = path.join(root, '.closure', 'runtime', 'pi-durable.sqlite');
    const initDb = new Database(dbFile);
    initDb.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    initDb.close();

    const primaryError = Object.assign(new Error('out of memory'), { code: 'SQLITE_NOMEM' });
    const rollbackError = new Error('rollback io error');
    let caught: unknown;
    try {
      withNativeReadonlyConnection(root, () => {
        withNativeReadonlySnapshot(root, (tx) => {
          const internalDb = (tx as unknown as { db: Database.Database }).db;
          const origExec = internalDb.exec.bind(internalDb);
          internalDb.exec = ((sql: string) => {
            if (sql === 'ROLLBACK') throw rollbackError;
            return origExec(sql);
          }) as typeof internalDb.exec;
          throw primaryError;
        });
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(primaryError);
    expect((caught as { code?: string }).code).toBe('SQLITE_NOMEM');
    expect((caught as { rollbackError?: unknown }).rollbackError).toBe(rollbackError);
  });
});

describe('closure_pi_chapter_checkpoints terminal retention pruning', () => {
  function makeSnapshot(
    projectPath: string,
    parentSessionId: string,
    operation: PiNativeOperationRef,
    runId: string,
    status: string,
    revisionCount: number,
    extraArtifacts?: Record<string, unknown>,
  ) {
    return {
      runId,
      projectPath,
      status,
      currentNodeId: null,
      completedNodes: [],
      pendingNodes: [],
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      revisionCount,
      artifacts: {
        native_chapter_operation: {
          source: 'chapter-chain',
          attempt: 1,
          local: true,
          operation,
          invocationKey: `chapter:${parentSessionId}`,
        },
        native_chain_execution: {
          version: 1,
          projectPath,
          parentSessionId,
          executionKey: `chapter:${parentSessionId}`,
          nodes: {},
          loops: {},
          revisionCount,
        },
        ...extraArtifacts,
      },
    };
  }

  it('prunes redundant intermediate running rows while preserving compile_report, paused/archived draft refs, pre-extraction/accept, and abort predecessors', () => {
    const adapter = BetterSqliteAdapter.open(':memory:');
    try {
      adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 1000));
      const projectPath = '/proj-prune';
      const store = createNativeChapterCheckpointStore({
        projectPath,
        now: () => 2000,
        qualify: (_tx, op, cancelling, parentSessionId) => ({
          bindingHash: `bind:${op.originalRequestId}`,
          actor: 'author-1',
          invocationKey: `chapter:${parentSessionId}`,
          cancelled: cancelling,
        }),
      });

      const op1: PiNativeOperationRef = {
        projectPath,
        sessionId: 'sess-1',
        originalRequestId: 'req-1',
      };
      adapter.transactionSync((tx) => {
        tx.runSync(
          "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,'session',?,'10',1000)",
          projectPath,
          'parent-1',
        );
        const r1 = store.persist(tx, {
          projectPath,
          parentSessionId: 'parent-1',
          operation: op1,
          snapshot: makeSnapshot(projectPath, 'parent-1', op1, 'run-1', 'running', 0),
        });
        const r2 = store.persist(tx, {
          projectPath,
          parentSessionId: 'parent-1',
          operation: op1,
          previous: r1,
          snapshot: makeSnapshot(projectPath, 'parent-1', op1, 'run-1', 'running', 0, {
            compile_report: { summary: 'preserved' },
          }),
        });
        const r3 = store.persist(tx, {
          projectPath,
          parentSessionId: 'parent-1',
          operation: op1,
          previous: r2,
          snapshot: makeSnapshot(projectPath, 'parent-1', op1, 'run-1', 'paused', 1),
        });
        tx.runSync(
          'INSERT INTO closure_pi_workbench_drafts(work_id,session_id,draft_id,version,record_json) VALUES(?,?,?,?,?)',
          'work-1',
          'parent-1',
          'legacy-checkpoint:1',
          1,
          JSON.stringify({ draft: { checkpointRefs: [r3] } }),
        );
        const claim = store.consume(tx, r3);
        const r4 = store.persist(tx, {
          projectPath,
          parentSessionId: 'parent-1',
          operation: op1,
          claim,
          snapshot: makeSnapshot(projectPath, 'parent-1', op1, 'run-1', 'running', 1, {
            chapter_accept: { applied: true },
            native_manual_pre_extraction_landing: { result: { applied: true } },
          }),
        });
        const r5 = store.persist(tx, {
          projectPath,
          parentSessionId: 'parent-1',
          operation: op1,
          previous: r4,
          snapshot: makeSnapshot(projectPath, 'parent-1', op1, 'run-1', 'running', 2),
        });
        store.persist(tx, {
          projectPath,
          parentSessionId: 'parent-1',
          operation: op1,
          previous: r5,
          snapshot: makeSnapshot(projectPath, 'parent-1', op1, 'run-1', 'completed', 2),
        });
        const remaining = tx.allSync<{ revision: number }>(
          'SELECT revision FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? ORDER BY revision',
          projectPath,
          'parent-1',
          'run-1',
        );
        // Revisions 1 & 5 (redundant plain running) pruned; 2 (compile_report), 3 (paused + draft ref), 4 (accept + pre-extract), 6 (terminal) preserved.
        expect(remaining.map((r) => r.revision)).toEqual([2, 3, 4, 6]);
        expect(() => readWorkbenchCheckpointHistory(tx, projectPath, r3)).not.toThrow();
      });

      const op2: PiNativeOperationRef = {
        projectPath,
        sessionId: 'sess-2',
        originalRequestId: 'req-2',
      };
      adapter.transactionSync((tx) => {
        const a1 = store.persist(tx, {
          projectPath,
          parentSessionId: 'parent-2',
          operation: op2,
          snapshot: makeSnapshot(projectPath, 'parent-2', op2, 'run-2', 'running', 0),
        });
        const a2 = store.persist(tx, {
          projectPath,
          parentSessionId: 'parent-2',
          operation: op2,
          previous: a1,
          snapshot: makeSnapshot(projectPath, 'parent-2', op2, 'run-2', 'running', 1),
        });
        store.persist(tx, {
          projectPath,
          parentSessionId: 'parent-2',
          operation: op2,
          previous: a2,
          snapshot: makeSnapshot(projectPath, 'parent-2', op2, 'run-2', 'aborted', 1),
        });
        const remaining = tx.allSync<{ revision: number }>(
          'SELECT revision FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? ORDER BY revision',
          projectPath,
          'parent-2',
          'run-2',
        );
        expect(remaining.map((r) => r.revision)).toEqual([2, 3]);
      });
    } finally {
      void adapter.close();
    }
  });
});

describe('derivedAxisUsage expectedNativeView reuse & post-await drift detection (4x -> 2x)', () => {
  it('skips initial read when expectedNativeView is supplied and detects concurrent head mutation in the single post-await bookend read', async () => {
    const root = makeTempDir('axis-reuse-');
    allowPath(root);
    allowedPaths.push(root);
    const doc = createEmptyProjectDocument('Reuse Test');
    saveProject(root, doc);
    const proj = ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });
    const workIdentity = resolveProjectWorkIdentity(root);
    expect(workIdentity.ok).toBe(true);
    if (!workIdentity.ok) return;
    const hash = 'a'.repeat(64);
    const op: PiNativeOperationRef = {
      projectPath: root,
      sessionId: 'source-update:reuse',
      originalRequestId: 'source-update:reuse:original',
    };
    const expectedView: WorkbenchSourceUpdateView = {
      operation: op,
      conversationId: '1',
      submissionId: '1',
      inputEntryId: '1',
      packetHash: hash,
      state: 'completed',
      facts: [],
      packet: {
        version: 1,
        purpose: 'source-update',
        actionId: 'reuse-act',
        projectPath: root,
        work: workIdentity.identity,
        selections: [
          {
            chapterId: 'ch-1',
            episodeId: 'ep-1',
            episodeIndex: 0,
            rawChapterSha256: hash,
            draftSha256: hash,
            sourceRefs: [
              {
                work: workIdentity.identity,
                domain: 'chapter-file',
                sourceId: 'ch-1',
                clock: 'chapter-file-sha',
                revision: hash,
              },
            ],
          },
        ],
        stages: ['world'],
        steps: worldPatchAxisSchema.options.map((axis) => ({
          id: `step-${axis}`,
          chapterId: 'ch-1',
          episodeId: 'ep-1',
          stage: 'world' as const,
          axis,
          role: 'source-update-world',
          invocationKey: `source-update:reuse:${axis}`,
          attempt: 1 as const,
          systemSha256: hash,
          inputSha256: hash,
        })),
        models: [
          {
            role: 'source-update-world',
            modelRef: { keyId: 'k1', modelId: 'm1' },
            fallbacks: [],
            selectionSha256: hash,
          },
        ],
        budget: { planId: 'reuse-plan', ceilingTokens: 10000 },
        recipe: { id: 'world-extractor-v1', parser: 'axis-extraction-v1', sha256: hash },
        sourceBasisSha256: hash,
        capturedAtMs: 1,
        unavailableStages: [],
      },
    };
    workbenchSourceUpdateViewSchema.parse(expectedView);
    const unchangedSpy = vi.fn(async () => expectedView);
    await readDerivedAxisUsage(
      {
        projectId: proj.projectId,
        operation: op,
        chapterId: 'ch-1',
        expectedNativeView: expectedView,
      },
      { readNativeSourceUpdate: unchangedSpy },
    );
    expect(unchangedSpy).toHaveBeenCalledTimes(1);

    const cancelledSpy = vi.fn(async () => ({ ...expectedView, state: 'stopped' as const }));
    await expect(
      readDerivedAxisUsage(
        {
          projectId: proj.projectId,
          operation: op,
          chapterId: 'ch-1',
          expectedNativeView: expectedView,
        },
        { readNativeSourceUpdate: cancelledSpy },
      ),
    ).rejects.toThrow('axis-usage-native-head-mismatch');
    expect(cancelledSpy).toHaveBeenCalledTimes(1);
  });
});

describe('captureCurrentMainFrame & captureAuthorizedNativeProject async-safe senderFrame capture', () => {
  it('reads event.senderFrame getter exactly once across await + assertCurrent and fails closed on destroyed/replaced frame', async () => {
    const projectDir = makeTempDir('frame-guard-');
    allowPath(projectDir);
    allowedPaths.push(projectDir);

    let senderFrameGetterCalls = 0;
    let frameDestroyed = false;
    const frameA = { isDestroyed: () => frameDestroyed };
    const frameB = { isDestroyed: () => false };
    let currentMainFrame = frameA;
    let senderDestroyed = false;
    const sender = {
      id: 94123,
      once: vi.fn(),
      isDestroyed: () => senderDestroyed,
      get mainFrame() {
        return currentMainFrame;
      },
    };
    addWatchedProjectDir(projectDir);
    watchedDirs.push(projectDir);
    registerWatchedProjectSender(sender, sender.id, projectDir);
    registeredSenders.push(sender.id);

    const event = {
      sender,
      get senderFrame() {
        senderFrameGetterCalls += 1;
        return frameA;
      },
    } as unknown as IpcMainInvokeEvent;

    const captured = captureCurrentMainFrame(event);
    expect(senderFrameGetterCalls).toBe(1);
    await Promise.resolve();
    captured.assertCurrent();
    captured.assertCurrent();
    expect(senderFrameGetterCalls).toBe(1);

    const auth = captureAuthorizedNativeProject(event, projectDir, captured);
    expect(senderFrameGetterCalls).toBe(1);
    await Promise.resolve();
    auth.assertCurrent();
    expect(senderFrameGetterCalls).toBe(1);

    // Frame destroyed after await -> must fail closed without re-reading event.senderFrame
    frameDestroyed = true;
    expect(() => captured.assertCurrent()).toThrow('native IPC: untrusted-frame');
    expect(() => auth.assertCurrent()).toThrow('native IPC: untrusted-frame');
    expect(senderFrameGetterCalls).toBe(1);

    // Frame restored but replaced by main-frame navigation -> must fail closed
    frameDestroyed = false;
    currentMainFrame = frameB;
    expect(() => captured.assertCurrent()).toThrow('native IPC: untrusted-frame');
    expect(() => auth.assertCurrent()).toThrow('native IPC: untrusted-frame');
    expect(senderFrameGetterCalls).toBe(1);

    // Sender destroyed -> must fail closed
    currentMainFrame = frameA;
    senderDestroyed = true;
    expect(() => captured.assertCurrent()).toThrow('native IPC: untrusted-frame');
    expect(senderFrameGetterCalls).toBe(1);
  });
});
