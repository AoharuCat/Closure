import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import type { PiNativeOperationRef } from '@closure/shared-contracts';
import { createNativeChapterCheckpointStore } from '../../main/runtime/piDurable/nativeChapterCheckpoint';
import type { BetterSqliteTransactionContext } from '../../main/runtime/piDurable/sqliteAdapter';

function makeTx(raw: Database.Database): BetterSqliteTransactionContext {
  return {
    execSync: (sql) => raw.exec(sql),
    runSync: (sql, ...params) => raw.prepare(sql).run(...params),
    getSync: <T extends object>(sql: string, ...params: unknown[]) =>
      raw.prepare(sql).get(...params) as T | undefined,
    allSync: <T extends object>(sql: string, ...params: unknown[]) =>
      raw.prepare(sql).all(...params) as T[],
    exec: async (sql) => {
      raw.exec(sql);
    },
    run: async (sql, ...params) => {
      raw.prepare(sql).run(...params);
    },
    runCounted: async (sql, ...params) => raw.prepare(sql).run(...params).changes,
    get: async <T extends object>(sql: string, ...params: unknown[]) =>
      raw.prepare(sql).get(...params) as T | undefined,
    all: async <T extends object>(sql: string, ...params: unknown[]) =>
      raw.prepare(sql).all(...params) as T[],
  };
}

function setupStore() {
  const raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE closure_pi_chapter_checkpoints (
      project_path TEXT NOT NULL,
      parent_session_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      snapshot_hash TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      operation_json TEXT NOT NULL,
      binding_hash TEXT NOT NULL,
      actor TEXT NOT NULL,
      deadline_ms INTEGER,
      created_at_ms INTEGER NOT NULL,
      PRIMARY KEY (project_path, parent_session_id, run_id, revision)
    );
    CREATE TABLE closure_pi_chapter_current (
      project_path TEXT NOT NULL,
      parent_session_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      snapshot_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      claim_id TEXT,
      PRIMARY KEY (project_path, parent_session_id)
    );
  `);
  const tx = makeTx(raw);
  const projectPath = 'C:/workspace/closure/synthetic-project';
  const parentSessionId = 'sess-parent-1';
  const operation: PiNativeOperationRef = {
    projectPath,
    sessionId: parentSessionId,
    originalRequestId: 'req-1',
  };
  const store = createNativeChapterCheckpointStore({
    projectPath,
    now: () => 1700000000000,
    qualify: (_tx, _op, _cancelling, parent) => ({
      bindingHash: 'bind-1',
      actor: 'user',
      invocationKey: `chapter:${parent}`,
      cancelled: false,
    }),
  });
  return { raw, tx, projectPath, parentSessionId, operation, store };
}

function makeSnapshot(
  projectPath: string,
  parentSessionId: string,
  operation: PiNativeOperationRef,
  overrides: Record<string, unknown> = {},
) {
  return {
    runId: 'run-1',
    projectPath,
    status: 'running',
    currentNodeId: 'draft-writer-agent',
    completedNodes: ['brief-compiler-node', 'brief-reviewer-node', 'revision-optimizer-node'],
    pendingNodes: ['draft-writer-agent'],
    completedNodeCount: 3,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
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
        nodes: {
          'brief-compiler-node': { attempt: 1, completed: true },
          'brief-reviewer-node': { attempt: 1, completed: true },
          'revision-optimizer-node': { attempt: 1, completed: true },
          'draft-writer-agent': { attempt: 1, completed: false },
        },
        loops: {},
      },
    },
    ...overrides,
  };
}

describe('nativeChapterCheckpoint resumable error closeout', () => {
  it('allows same-run resumable error closeout after step-persist without throwing active-run-conflict', () => {
    const { raw, tx, projectPath, parentSessionId, operation, store } = setupStore();
    try {
      const runningRef = store.persist(tx, {
        projectPath,
        parentSessionId,
        operation,
        snapshot: makeSnapshot(projectPath, parentSessionId, operation, {
          status: 'running',
          currentNodeId: 'draft-writer-agent',
        }),
      });
      const stepErrorRef = store.persist(tx, {
        projectPath,
        parentSessionId,
        operation,
        previous: runningRef,
        snapshot: makeSnapshot(projectPath, parentSessionId, operation, {
          status: 'error',
          resumable: true,
          failedNodeId: 'draft-writer-agent',
          currentNodeId: 'draft-writer-agent',
        }),
      });
      const finalErrorRef = store.persist(tx, {
        projectPath,
        parentSessionId,
        operation,
        previous: stepErrorRef,
        snapshot: makeSnapshot(projectPath, parentSessionId, operation, {
          status: 'error',
          resumable: true,
          failedNodeId: 'draft-writer-agent',
          currentNodeId: null,
        }),
      });
      expect(finalErrorRef.revision).toBe(3);
      const recovered = store.read(tx, { projectPath, parentSessionId });
      const recoveredSnap = recovered?.snapshot as Record<string, unknown> | undefined;
      expect(recoveredSnap?.status).toBe('error');
      expect(recoveredSnap?.resumable).toBe(true);
      expect(recoveredSnap?.failedNodeId).toBe('draft-writer-agent');
    } finally {
      raw.close();
    }
  });

  it('still refuses active-run-conflict when overwriting a genuine human-paused checkpoint without consumption', () => {
    const { raw, tx, projectPath, parentSessionId, operation, store } = setupStore();
    try {
      const pausedRef = store.persist(tx, {
        projectPath,
        parentSessionId,
        operation,
        snapshot: makeSnapshot(projectPath, parentSessionId, operation, {
          status: 'paused',
          currentNodeId: 'brief-compiler-node',
        }),
      });
      expect(() =>
        store.persist(tx, {
          projectPath,
          parentSessionId,
          operation,
          previous: pausedRef,
          snapshot: makeSnapshot(projectPath, parentSessionId, operation, {
            status: 'error',
            resumable: true,
            failedNodeId: 'draft-writer-agent',
            currentNodeId: null,
          }),
        }),
      ).toThrow('native-chapter-checkpoint-active-run-conflict');
    } finally {
      raw.close();
    }
  });
});
