import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import type { Json } from '@closure/shared-contracts';

vi.mock('@closure/desktop-agent', async (original) => ({
  ...(await original<typeof import('@closure/desktop-agent')>()),
  CHAPTER_CHECKPOINT_STAGES: {
    'brief-review-checkpoint': 'brief',
    'draft-review-checkpoint': 'draft',
    'revision-guard-checkpoint': 'revision-guard',
    'final-review-checkpoint': 'final',
  },
  summarizeRunSnapshot: (snapshot: { artifacts: Record<string, unknown> }) => ({
    briefContent: snapshot.artifacts.chapter_brief,
  }),
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { readCurrentChapterReview } from '@closure/pi-runtime-host/runtime/piDurable/currentChapterReview';
import {
  OPERATION_CALL_KEY_REVISION,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import { rmBestEffort } from './piDurableFixture';

describe('readCurrentChapterReview live in-flight parent lineage (#S5-10)', () => {
  let root: string;
  let dbPath: string;
  let baseline: Buffer;

  beforeAll(() => {
    const rawRoot = mkdtempSync(join(tmpdir(), 'chapter-review-inflight-'));
    root = realpathSync.native(rawRoot);
    allowPath(root);
    mkdirSync(join(root, '.closure', 'runtime'), { recursive: true });
    writeFileSync(
      join(root, 'project.yaml'),
      JSON.stringify({
        episode_outlines: [{ id: 'ep1', index: 0 }],
        novel: { chapters: [{ id: 'ch-01', sort_order: 0 }] },
      }),
    );
    dbPath = join(root, '.closure', 'runtime', 'pi-durable.sqlite');
    const db = new Database(dbPath);
    try {
      db.exec(`
        CREATE TABLE closure_pi_session_map (
          project_path TEXT NOT NULL,
          map_kind TEXT NOT NULL,
          business_id TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          parent_business_id TEXT
        );
        CREATE TABLE closure_pi_authority (
          scope TEXT NOT NULL,
          scope_id TEXT NOT NULL,
          actor TEXT NOT NULL,
          project_path TEXT NOT NULL,
          cancelled INTEGER NOT NULL,
          cancel_generation INTEGER NOT NULL,
          permissions_json TEXT NOT NULL
        );
        CREATE TABLE closure_pi_bindings (
          conversation_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          binding_json TEXT NOT NULL
        );
        CREATE TABLE submissions (
          id INTEGER PRIMARY KEY,
          conversation_id INTEGER NOT NULL,
          request_id TEXT NOT NULL,
          record TEXT NOT NULL
        );
        CREATE TABLE entries (
          id INTEGER PRIMARY KEY,
          conversation_id INTEGER NOT NULL,
          record TEXT NOT NULL
        );
        CREATE TABLE tasks (
          id INTEGER PRIMARY KEY,
          conversation_id INTEGER NOT NULL,
          record TEXT NOT NULL
        );
        CREATE TABLE closure_pi_chapter_current (
          project_path TEXT NOT NULL,
          parent_session_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          snapshot_hash TEXT NOT NULL,
          status TEXT NOT NULL,
          claim_id TEXT
        );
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
          created_at_ms INTEGER NOT NULL
        );
      `);

      db.prepare(
        'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,parent_business_id) VALUES (?,?,?,?,?)',
      ).run(root, 'session', 'sess-parent', '1', null);
      db.prepare(
        'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,parent_business_id) VALUES (?,?,?,?,?)',
      ).run(root, 'child', 'sess-child', '2', 'sess-parent');

      db.prepare(
        'INSERT INTO closure_pi_authority(scope,scope_id,actor,project_path,cancelled,cancel_generation,permissions_json) VALUES (?,?,?,?,?,?,?)',
      ).run('conversation', '1', DEFAULT_NATIVE_DIALOGUE_ACTOR, root, 0, 0, '["execution"]');
      db.prepare(
        'INSERT INTO closure_pi_authority(scope,scope_id,actor,project_path,cancelled,cancel_generation,permissions_json) VALUES (?,?,?,?,?,?,?)',
      ).run('conversation', '2', DEFAULT_NATIVE_DIALOGUE_ACTOR, root, 0, 0, '["execution"]');

      const parentOpSnapshot = {
        version: 1,
        projectPath: root,
        planId: 'plan-1',
        ceilingTokens: 100_000,
        roles: {},
        authorPermissionMode: 'execution',
        sessionId: 'sess-parent',
        originalRequestId: 'req-parent',
        rootRole: 'author',
        rootCallKey: 'call-parent#1',
        rootSource: 'author',
        rootInvocationKey: 'call-parent',
        rootAttempt: 1,
        rootKind: 'session',
      };
      const parentBinding = {
        conversationId: '1',
        requestId: 'req-parent',
        authority: {
          actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
          projectPath: root,
          cancelGeneration: 0,
          permissions: ['execution'],
          revisions: {
            [OPERATION_REVISION]: JSON.stringify(parentOpSnapshot),
          },
        },
      };
      const parentBindingHash = canonicalJsonHash(parentBinding as unknown as Json);

      const occurrence = {
        kind: 'live-tool' as const,
        sourceMessageId: 'pi@2',
        callId: 'call-write-1',
        callIndex: 0,
        toolName: 'write_chapter',
      };
      const executionKey = 'chapter:sess-parent:leaf:pi@2:0:call-write-1';
      const callArgs = { episodeId: 'ep1' };
      const callArgsHash = canonicalJsonHash(callArgs as unknown as Json);
      const preparedOrigin = {
        version: 1,
        conversationId: 1,
        submissionId: 1,
        requestId: 'req-parent',
        inputEntryId: 1,
        taskId: 1,
      };
      const parentRef = {
        projectPath: root,
        sessionId: 'sess-parent',
        originalRequestId: 'req-parent',
      };
      const parentOperation = {
        operation: parentRef,
        role: 'director',
        toolOccurrence: occurrence,
      };
      const proof = {
        version: 1,
        executionKey,
        parent: parentRef,
        parentBindingHash,
        conversationId: '1',
        occurrence,
        submissionId: 1,
        inputEntryId: 1,
        taskId: 1,
        toolTaskId: 2,
        paramsHash: callArgsHash,
        callArgumentsHash: callArgsHash,
        preparedOrigin,
        child: {
          sessionId: 'sess-child',
          requestId: 'req-child',
          invocationKey: executionKey,
          role: 'director',
          attempt: 1,
        },
      };
      const childRole = {
        modelRef: { keyId: 'k1', modelId: 'm1' },
        thinkingLevel: 'off',
        fallbacks: [],
        generation: {},
      };
      const childOpSnapshot = {
        version: 1,
        projectPath: root,
        planId: 'plan-1',
        ceilingTokens: 100_000,
        roles: { director: childRole },
        authorPermissionMode: 'execution',
        sessionId: 'sess-child',
        originalRequestId: 'req-child',
        rootRole: 'director',
        rootCallKey: `${executionKey}#1`,
        rootSource: 'chapter-chain',
        rootInvocationKey: executionKey,
        rootAttempt: 1,
        rootKind: 'child',
        parentOperation,
        parentLineage: [parentRef],
      };
      const childRef = {
        projectPath: root,
        sessionId: 'sess-child',
        originalRequestId: 'req-child',
      };
      const childBinding = {
        conversationId: '2',
        requestId: 'req-child',
        authority: {
          actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
          projectPath: root,
          cancelGeneration: 0,
          permissions: ['execution'],
          revisions: {
            [OPERATION_REVISION]: JSON.stringify(childOpSnapshot),
            [OPERATION_ORIGIN_REVISION]: JSON.stringify({ kind: 'operation', ...parentOperation }),
            [OPERATION_CALL_KEY_REVISION]: executionKey,
            'origin-parent-conversation': '1',
            'origin-original-binding-hash': parentBindingHash,
            'closure.chapter-execution': JSON.stringify(proof),
          },
        },
      };
      const childBindingHash = canonicalJsonHash(childBinding as unknown as Json);

      db.prepare(
        'INSERT INTO closure_pi_bindings(conversation_id,request_id,binding_json) VALUES (?,?,?)',
      ).run('1', 'req-parent', JSON.stringify(parentBinding));
      db.prepare(
        'INSERT INTO closure_pi_bindings(conversation_id,request_id,binding_json) VALUES (?,?,?)',
      ).run('2', 'req-child', JSON.stringify(childBinding));

      // Parent conversation entries, tasks, submission (completed baseline)
      db.prepare('INSERT INTO entries(id,conversation_id,record) VALUES (?,?,?)').run(
        1,
        1,
        JSON.stringify({
          id: 1,
          conversationId: 1,
          kind: 'pi.user',
          model: [{ role: 'user', content: 'write ch1' }],
        }),
      );
      db.prepare('INSERT INTO entries(id,conversation_id,record) VALUES (?,?,?)').run(
        2,
        1,
        JSON.stringify({
          id: 2,
          conversationId: 1,
          kind: 'pi.assistant',
          byTaskId: 1,
          model: [
            {
              role: 'assistant',
              content: [
                {
                  type: 'toolCall',
                  id: 'call-write-1',
                  name: 'write_chapter',
                  arguments: callArgs,
                },
              ],
            },
          ],
        }),
      );
      db.prepare('INSERT INTO entries(id,conversation_id,record) VALUES (?,?,?)').run(
        3,
        1,
        JSON.stringify({
          id: 3,
          conversationId: 1,
          kind: 'pi.tool-result',
          byTaskId: 2,
          model: [
            {
              role: 'toolResult',
              toolCallId: 'call-write-1',
              toolName: 'write_chapter',
              isError: false,
              content: 'paused',
            },
          ],
        }),
      );
      db.prepare('INSERT INTO entries(id,conversation_id,record) VALUES (?,?,?)').run(
        4,
        1,
        JSON.stringify({
          id: 4,
          conversationId: 1,
          kind: 'pi.assistant',
          byTaskId: 3,
          model: [{ role: 'assistant', content: [{ type: 'text', text: 'Paused at brief.' }] }],
        }),
      );

      db.prepare('INSERT INTO tasks(id,conversation_id,record) VALUES (?,?,?)').run(
        1,
        1,
        JSON.stringify({
          id: 1,
          conversationId: 1,
          kind: 'pi.generation',
          abortRequested: false,
          state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: 2 } } },
        }),
      );
      db.prepare('INSERT INTO tasks(id,conversation_id,record) VALUES (?,?,?)').run(
        2,
        1,
        JSON.stringify({
          id: 2,
          conversationId: 1,
          kind: 'pi.tool',
          owner: 1,
          abortRequested: false,
          input: { assistant: 2, callId: 'call-write-1' },
          state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: 3 } } },
        }),
      );
      db.prepare('INSERT INTO tasks(id,conversation_id,record) VALUES (?,?,?)').run(
        3,
        1,
        JSON.stringify({
          id: 3,
          conversationId: 1,
          kind: 'pi.generation',
          abortRequested: false,
          state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: 4 } } },
        }),
      );
      db.prepare(
        'INSERT INTO submissions(id,conversation_id,request_id,record) VALUES (?,?,?,?)',
      ).run(
        1,
        1,
        'req-parent',
        JSON.stringify({
          id: 1,
          conversationId: 1,
          type: 'input',
          status: 'done',
          requestId: 'req-parent',
          entry: 1,
          answer: 4,
        }),
      );

      // Child conversation entries, tasks, submission
      db.prepare('INSERT INTO entries(id,conversation_id,record) VALUES (?,?,?)').run(
        10,
        2,
        JSON.stringify({
          id: 10,
          conversationId: 2,
          kind: 'pi.user',
          model: [{ role: 'user', content: 'child' }],
        }),
      );
      db.prepare('INSERT INTO entries(id,conversation_id,record) VALUES (?,?,?)').run(
        11,
        2,
        JSON.stringify({
          id: 11,
          conversationId: 2,
          kind: 'pi.assistant',
          byTaskId: 10,
          model: [{ role: 'assistant', content: 'ok' }],
        }),
      );
      db.prepare('INSERT INTO tasks(id,conversation_id,record) VALUES (?,?,?)').run(
        10,
        2,
        JSON.stringify({
          id: 10,
          conversationId: 2,
          kind: 'pi.generation',
          abortRequested: false,
          state: { status: 'terminal', outcome: { status: 'completed', result: { entryId: 11 } } },
        }),
      );
      db.prepare(
        'INSERT INTO submissions(id,conversation_id,request_id,record) VALUES (?,?,?,?)',
      ).run(
        10,
        2,
        'req-child',
        JSON.stringify({
          id: 10,
          conversationId: 2,
          type: 'input',
          status: 'done',
          requestId: 'req-child',
          entry: 10,
          answer: 11,
        }),
      );

      // Chapter checkpoint & current pointer
      const snapshot = {
        runId: 'run-1',
        projectPath: root,
        status: 'paused',
        currentNodeId: 'brief-review-checkpoint',
        completedNodes: ['brief-compiler-node'],
        pendingNodes: ['draft-writer-agent'],
        artifacts: {
          native_chapter_operation: {
            source: 'chapter-chain',
            attempt: 1,
            local: true,
            operation: childRef,
            invocationKey: executionKey,
          },
          native_chain_execution: {
            version: 1,
            projectPath: root,
            parentSessionId: 'sess-parent',
            executionKey,
          },
          chapter_brief_input: { episodeId: 'ep1' },
          chapter_brief: { goal: 'Write opening chapter' },
        },
        review: null,
        archive: null,
        delivery: null,
        feedback: null,
      };
      const snapshotJson = JSON.stringify(snapshot);
      const snapshotHash = canonicalJsonHash(snapshot as unknown as Json);

      db.prepare(
        'INSERT INTO closure_pi_chapter_current(project_path,parent_session_id,run_id,revision,snapshot_hash,status,claim_id) VALUES (?,?,?,?,?,?,?)',
      ).run(root, 'sess-parent', 'run-1', 1, snapshotHash, 'paused', null);
      db.prepare(
        'INSERT INTO closure_pi_chapter_checkpoints(project_path,parent_session_id,run_id,revision,snapshot_hash,snapshot_json,operation_json,binding_hash,actor,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?)',
      ).run(
        root,
        'sess-parent',
        'run-1',
        1,
        snapshotHash,
        snapshotJson,
        JSON.stringify(childRef),
        childBindingHash,
        DEFAULT_NATIVE_DIALOGUE_ACTOR,
        100,
      );
    } finally {
      db.close();
    }
    baseline = readFileSync(dbPath);
  });

  beforeEach(() => {
    writeFileSync(dbPath, baseline);
  });

  afterAll(() => {
    revokePath(root);
    rmBestEffort(root);
  });

  it('restores the paused chapter review when parent write_chapter turn has settled', () => {
    const res = readCurrentChapterReview({ projectPath: root, sessionId: 'sess-parent' });
    expect(res.unavailable).toBeNull();
    expect(res.review).toMatchObject({
      runId: 'run-1',
      chapterId: 'ch-01',
      summary: { pausedStage: 'brief' },
    });
  });

  it('returns clean absence (no false unavailable banner) in Window 1 while write_chapter tool is running and parent submission has no answer yet', () => {
    const db = new Database(dbPath);
    try {
      db.prepare('UPDATE tasks SET record=? WHERE id=1').run(
        JSON.stringify({
          id: 1,
          conversationId: 1,
          kind: 'pi.generation',
          abortRequested: false,
          state: { status: 'waiting' },
        }),
      );
      db.prepare('UPDATE tasks SET record=? WHERE id=2').run(
        JSON.stringify({
          id: 2,
          conversationId: 1,
          kind: 'pi.tool',
          owner: 1,
          abortRequested: false,
          input: { assistant: 2, callId: 'call-write-1' },
          state: { status: 'running' },
        }),
      );
      db.prepare('DELETE FROM tasks WHERE id=3').run();
      db.prepare('UPDATE submissions SET record=? WHERE id=1').run(
        JSON.stringify({
          id: 1,
          conversationId: 1,
          type: 'input',
          status: 'placed',
          requestId: 'req-parent',
          entry: 1,
        }),
      );
    } finally {
      db.close();
    }
    expect(readCurrentChapterReview({ projectPath: root, sessionId: 'sess-parent' })).toEqual({
      review: null,
      unavailable: null,
    });
  });

  it('returns clean absence (no false unavailable banner) in Window 2 while write_chapter settled and round-2 generation is streaming', () => {
    const db = new Database(dbPath);
    try {
      db.prepare('UPDATE tasks SET record=? WHERE id=3').run(
        JSON.stringify({
          id: 3,
          conversationId: 1,
          kind: 'pi.generation',
          abortRequested: false,
          state: { status: 'running' },
        }),
      );
      db.prepare('UPDATE submissions SET record=? WHERE id=1').run(
        JSON.stringify({
          id: 1,
          conversationId: 1,
          type: 'input',
          status: 'placed',
          requestId: 'req-parent',
          entry: 1,
        }),
      );
    } finally {
      db.close();
    }
    expect(readCurrentChapterReview({ projectPath: root, sessionId: 'sess-parent' })).toEqual({
      review: null,
      unavailable: null,
    });
  });

  it('still fails closed with unavailable when parent turn was aborted or cancelled', () => {
    const db = new Database(dbPath);
    try {
      db.prepare('UPDATE tasks SET record=? WHERE id=3').run(
        JSON.stringify({
          id: 3,
          conversationId: 1,
          kind: 'pi.generation',
          abortRequested: true,
          state: { status: 'terminal', outcome: { status: 'aborted' } },
        }),
      );
      db.prepare('UPDATE submissions SET record=? WHERE id=1').run(
        JSON.stringify({
          id: 1,
          conversationId: 1,
          type: 'input',
          status: 'placed',
          requestId: 'req-parent',
          entry: 1,
        }),
      );
    } finally {
      db.close();
    }
    expect(readCurrentChapterReview({ projectPath: root, sessionId: 'sess-parent' })).toEqual({
      review: null,
      unavailable: {
        projectPath: root,
        sessionId: 'sess-parent',
        runId: 'run-1',
        unavailableReason: 'checkpoint-unavailable',
        at: 100,
      },
    });
  });
});
