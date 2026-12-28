import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PiNativeOperationRef } from '@closure/shared-contracts';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { registerNativeDialoguePorts } from '@closure/shell-core/core/nativeDialoguePorts';
import { PiAdmissionAuthorityError } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { createNativeChapterCheckpointStore } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpoint';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { createChapterCheckpointAndOpReadPorts } from '../../main/runtime/piDurable/dialogueHost/ports/chapterCheckpointAndOpReadPorts';
import { createEnhancedChapterPorts } from '../../main/runtime/piDurable/dialogueHost/ports/enhancedChapterPorts';
import { createOriginalProducerSelector } from '../../main/runtime/piDurable/dialogueHost/readSelectors/originalProducerSelector';
import { rmBestEffort } from './piDurableFixture';

const adapters: BetterSqliteAdapter[] = [];
const tempDirs: string[] = [];

function openMemDb(): BetterSqliteAdapter {
  const adapter = BetterSqliteAdapter.open(':memory:');
  adapters.push(adapter);
  adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 1000));
  return adapter;
}

function createTempProject(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'checkpoint-governance-')));
  tempDirs.push(dir);
  allowPath(dir);
  const doc = createEmptyProjectDocument('Checkpoint Governance');
  doc.novel = {
    chapters: [
      {
        id: 'ch1',
        title: '第一章',
        sort_order: 0,
        status: 'draft',
        sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/ch1.md' }],
      },
    ],
    story_decisions: [],
  };
  saveProject(dir, doc);
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(path.join(dir, 'chapters/ch1.md'), 'Chapter 1 content');
  ensureProject({ name: 'Checkpoint Governance', type: 'novel', localFingerprint: dir, path: dir });
  return dir;
}

const makeOp = (
  projectPath: string,
  sessionId: string,
  originalRequestId: string,
): PiNativeOperationRef => ({
  projectPath,
  sessionId,
  originalRequestId,
});

const makeStore = (projectPath: string) =>
  createNativeChapterCheckpointStore({
    projectPath,
    now: () => 2000,
    qualify: (_tx, _op, _c, sid) => ({
      bindingHash: 'bind-1',
      actor: 'author',
      invocationKey: `chapter:${sid}`,
      cancelled: false,
    }),
  });

function makeSnap(
  projectPath: string,
  parentSessionId: string,
  operation: PiNativeOperationRef,
  overrides: Record<string, unknown> = {},
) {
  const extra = (overrides.artifacts as Record<string, unknown> | undefined) ?? {};
  const invocationKey = `chapter:${parentSessionId}`;
  return {
    runId: 'run-gov-1',
    projectPath,
    status: 'error',
    resumable: true,
    currentNodeId: 'draft-writer-agent',
    completedNodes: ['brief-compiler-node'],
    pendingNodes: ['draft-writer-agent'],
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    ...overrides,
    artifacts: {
      native_chapter_operation: {
        source: 'chapter-chain',
        invocationKey,
        attempt: 1,
        local: true,
        operation,
      },
      native_chain_execution: {
        version: 1,
        projectPath,
        parentSessionId,
        executionKey: invocationKey,
        nodes: { 'brief-compiler-node': { attempt: 1, completed: true } },
        loops: {},
      },
      ...extra,
    },
  };
}

afterEach(async () => {
  while (adapters.length) await adapters.pop()!.close();
  closeDb();
  for (const dir of tempDirs.splice(0)) {
    revokePath(dir);
    rmBestEffort(dir);
  }
});

describe('Chapter checkpoint terminal error migration, director ownership & producer selector', () => {
  it('transitions closure_pi_chapter_current from paused to terminal on terminal error while preserving human-paused active-run-conflict', async () => {
    const projectPath = createTempProject();
    const adapter = openMemDb();
    const store = makeStore(projectPath);
    const parentSid = 'parent-leader-1';
    const directorOp = makeOp(projectPath, 'director-child-1', 'child:director-child-1');
    const readStatus = (sid: string) =>
      adapter.transactionSync((tx) =>
        tx.getSync<{ status: string }>(
          'SELECT status FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
          projectPath,
          sid,
        ),
      )?.status;
    const ports = createChapterCheckpointAndOpReadPorts({
      kernel: {
        assertProject: () => undefined,
        ensureHost: async () => ({ runtime: { adapter } }),
        projectPath,
      },
      enhanced: {
        chapterAuthorActive: new Map(),
        chapterAuthorBinding: () => ({ conversationId: '999', revisions: {} }),
        chapterCancellationCaptures: new Map(),
        chapterCancellationWrites: new Map(),
        chapterCheckpoints: store,
        chapterOperationKey: (op: PiNativeOperationRef) =>
          `${op.sessionId}:${op.originalRequestId}`,
        chapterRecord: () => undefined,
      },
    } as never);

    const persist = (parentSessionId: string, snapshot: unknown, previous?: never) =>
      ports.persistNativeChapterCheckpoint!({
        projectPath,
        parentSessionId,
        operation: directorOp,
        snapshot,
        ...(previous ? { previous } : {}),
      });
    const transientRef = await persist(
      parentSid,
      makeSnap(projectPath, parentSid, directorOp, { errors: ['timeout'] }),
    );
    expect(readStatus(parentSid)).toBe('paused');
    await persist(
      parentSid,
      makeSnap(projectPath, parentSid, directorOp, {
        errors: ['native-enhanced-chapter-original-mismatch'],
      }),
      transientRef as never,
    );
    expect(readStatus(parentSid)).toBe('terminal');

    const humanSid = 'parent-human-pause';
    const pausedRef = await persist(
      humanSid,
      makeSnap(projectPath, humanSid, directorOp, { runId: 'run-human-1', status: 'paused' }),
    );
    await expect(
      persist(
        humanSid,
        makeSnap(projectPath, humanSid, directorOp, {
          runId: 'run-human-1',
          status: 'error',
          resumable: false,
        }),
        pausedRef as never,
      ),
    ).rejects.toThrow('active-run-conflict');
  });

  it('admits parent leader operation for bound director localRoot checkpoint and rejects foreign callers', async () => {
    const projectPath = createTempProject();
    const adapter = openMemDb();
    const store = makeStore(projectPath);
    const parentSid = 'parent-leader-dbcd';
    const parentOp = makeOp(projectPath, parentSid, 'req-p1');
    const directorOp = makeOp(projectPath, 'director-8d98', 'child:director-8d98');
    const foreignOp = makeOp(projectPath, 'foreign-1', 'req-f1');
    adapter.transactionSync((tx) =>
      store.persist(tx, {
        projectPath,
        parentSessionId: parentSid,
        operation: directorOp,
        snapshot: makeSnap(projectPath, parentSid, directorOp, {
          runId: 'run-dir-1',
          status: 'running',
          artifacts: { native_enhanced_chapter_target: { chapterId: 'ch1' } },
        }),
      }),
    );
    const block = {
      projectPath,
      actor: 'author',
      budgetId: 'b1',
      runBudgetVersion: 1,
      policyCeiling: 'allow',
    };
    const mkBinding = (
      rootSource: string,
      parentOperation?: { operation: PiNativeOperationRef },
    ) => ({
      block,
      revisions: {},
      snapshot: {
        rootSource,
        enhancedGeneration: { config: {} },
        ...(parentOperation ? { parentOperation } : {}),
      },
    });
    const bindings: Record<string, unknown> = {
      [parentOp.sessionId]: mkBinding('ordinary'),
      [directorOp.sessionId]: mkBinding('chapter-chain', { operation: parentOp }),
      [foreignOp.sessionId]: mkBinding('ordinary'),
    };
    registerNativeDialoguePorts({
      readNativeChapterCheckpoint: async (q) =>
        adapter.transactionSync((tx) => store.read(tx, q as Parameters<typeof store.read>[1])),
      readNativeOperationSourceRevisions: async () => ({
        native_chapter_source_basis:
          '{"priorChapters":[{"chapterId":"ch1","relativePath":"chapters/ch1.md"}],"world":{"state":"absent"}}',
      }),
    });
    const enhanced = createEnhancedChapterPorts({
      kernel: {
        actor: 'author',
        assertProject: () => undefined,
        ensureHost: async () => ({ runtime: { adapter } }),
        exactOperationBindingInTx: (_h: unknown, _tx: unknown, op: PiNativeOperationRef) =>
          bindings[op.sessionId],
        projectPath,
      },
      enhanced: { chapterCheckpoints: store },
    } as never);
    const goalKey = `chapter:${JSON.stringify({ sessionId: parentSid, runId: 'run-dir-1' })}`;
    const prepare = (operation: PiNativeOperationRef, chapterId: string) =>
      enhanced.prepareNativeEnhancedChapter!({
        operation,
        goalKey,
        family: 'write',
        chapterId,
        runId: 'run-dir-1',
      });
    expect((await prepare(parentOp, 'ch1'))?.ref.operation).toEqual(directorOp);
    await expect(prepare(foreignOp, 'ch1')).rejects.toThrow(
      'native-enhanced-chapter-original-mismatch',
    );
    await expect(prepare(parentOp, 'ch2')).rejects.toThrow(
      'native-enhanced-chapter-original-mismatch',
    );
  });

  it('admits settled placed write_chapter parent and preserves PiAdmissionAuthorityError without corrupt masking', () => {
    const projectPath = '/test/producer-selector';
    const adapter = openMemDb();
    const genRec = (state: Record<string, unknown>) =>
      JSON.stringify({
        id: 4,
        kind: 'pi.generation',
        conversationId: 10,
        abortRequested: false,
        state,
      });
    adapter.transactionSync((tx) => {
      for (const sql of [
        'CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT)',
        'CREATE TABLE submissions (id INTEGER PRIMARY KEY, conversation_id INTEGER, request_id TEXT, status TEXT, record TEXT)',
        'CREATE TABLE tasks (id INTEGER PRIMARY KEY, record TEXT)',
      ])
        tx.runSync(sql);
      tx.runSync(
        "INSERT INTO closure_pi_session_map (project_path,business_id,map_kind,conversation_id,created_at_ms) VALUES (?,'leader-1','session','10',1000)",
        projectPath,
      );
      tx.runSync(
        "INSERT INTO submissions VALUES (1,10,'req-1','placed',?)",
        '{"id":1,"type":"input","conversationId":10,"requestId":"req-1","entry":2}',
      );
      tx.runSync(
        'INSERT INTO entries VALUES (2,10,?)',
        '{"id":2,"kind":"pi.user","conversationId":10}',
      );
      tx.runSync(
        'INSERT INTO entries VALUES (3,10,?)',
        '{"id":3,"kind":"pi.assistant","byTaskId":4,"conversationId":10,"model":[{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"write_chapter","arguments":{"episodeId":"ep-4"}}]}]}',
      );
      tx.runSync(
        'INSERT INTO tasks VALUES (4,?)',
        genRec({ status: 'terminal', outcome: { status: 'completed', result: { entryId: 3 } } }),
      );
    });
    const select = createOriginalProducerSelector(projectPath, 'author');
    const hostStub = {
      authority: { adjudicateInTx: () => ({ ok: true, binding: {} }) },
      summaryContinuation: () => false,
      hasExternal: () => false,
    } as never;
    const base = {
      sessionId: 'leader-1',
      originalRequestId: 'req-1',
      modelRef: { keyId: 'k1', modelId: 'm1' },
      configuredRoleWitness: true as const,
      toolOccurrence: {
        kind: 'live-tool' as const,
        sourceMessageId: 'id:3',
        callId: 'c1',
        callIndex: 0,
        toolName: 'write_chapter',
      },
    };
    const runSelect = () => adapter.transactionSync((tx) => select(hostStub, tx, base, new Set()));
    const admitted = runSelect();
    expect([admitted.costTaskId, admitted.crashedWriteChapterParent]).toEqual([4, undefined]);
    adapter.transactionSync((tx) =>
      tx.runSync('UPDATE tasks SET record=? WHERE id=4', genRec({ status: 'running' })),
    );
    expect(runSelect).toThrow(PiAdmissionAuthorityError);
    expect(runSelect).toThrow('native-one-shot-original-live-task-window-unsupported');
    adapter.transactionSync((tx) => tx.runSync("UPDATE entries SET record='{corrupt' WHERE id=3"));
    expect(runSelect).toThrow('native-one-shot-original-live-record-corrupt');
  });
});
