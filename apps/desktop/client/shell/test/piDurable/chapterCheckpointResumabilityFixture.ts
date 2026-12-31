import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PiNativeOperationRef } from '@closure/shared-contracts';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import type { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { createNativeChapterCheckpointStore } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpoint';
import { DEFAULT_NATIVE_DIALOGUE_ACTOR } from '@closure/pi-runtime-host/runtime/piDurable/nativeSessionPresentationWitness';
import { NATIVE_TOOL_PRODUCER_REVISION } from '@closure/pi-runtime-host/runtime/piDurable/nativeProducerConstants';

export function createChapterResumabilityTempProject(
  tempProjects: string[],
  prefix = 'chapter-resumability-',
): string {
  const raw = mkdtempSync(join(tmpdir(), prefix));
  const resolved = realpathSync.native(raw);
  tempProjects.push(resolved);
  allowPath(resolved);
  writeFileSync(
    join(resolved, 'project.yaml'),
    JSON.stringify({
      meta: { id: 'proj-resumability', theme: 'Cold chapter recovery' },
      episode_outlines: [{ id: 'ep1', index: 1, title: '第一章 破雾' }],
      novel: { chapters: [{ id: 'ch-001', sort_order: 0, title: '第一章 破雾' }] },
    }),
  );
  return resolved;
}

export function buildValidChapterSnapshot(
  projectPath: string,
  parentSessionId: string,
  operation: PiNativeOperationRef,
  overrides: Partial<Record<string, unknown>> = {},
) {
  return {
    runId: 'run-1',
    projectPath,
    status: 'paused',
    currentNodeId: 'draft-writer-agent',
    completedNodes: ['brief-compiler-node', 'brief-reviewer-agent'],
    pendingNodes: ['draft-writer-agent', 'reader-audit-agent'],
    artifacts: {
      native_chapter_operation: {
        source: 'chapter-chain',
        invocationKey: `chapter:${parentSessionId}`,
        attempt: 1,
        local: true,
        operation,
      },
      native_chain_execution: {
        version: 1,
        projectPath,
        parentSessionId,
        executionKey: `chapter:${parentSessionId}`,
        nodes: {
          'brief-compiler-node': { attempt: 1, completed: true },
          'brief-reviewer-agent': { attempt: 1, completed: true },
        },
        loops: {},
      },
      chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Keep momentum' } },
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    ...overrides,
  };
}

export function seedOrphanedConsumedOccurrenceScenario(
  adapter: BetterSqliteAdapter,
  projectPath: string,
) {
  adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 1000));
  const makeProducerAuthority = (operation: PiNativeOperationRef, toolId: string) =>
    JSON.stringify({
      projectPath,
      revisions: {
        [NATIVE_TOOL_PRODUCER_REVISION]: JSON.stringify({
          version: 1,
          operation,
          role: 'chain-mutation',
          conversationId: '1',
          requestId: operation.originalRequestId,
          invocationKey: `inv:${operation.sessionId}`,
          toolId,
          paramsHash: 'p-hash',
          manifestRevision: 'm-rev',
          lineage: [operation],
          params: { chapterId: 'ch-001' },
        }),
      },
    });
  const mkStore = () =>
    createNativeChapterCheckpointStore({
      projectPath,
      now: () => 5000,
      qualify: (_tx, _op, _cancelling, parentSessionId) => ({
        bindingHash: 'bind-orphan',
        actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
        invocationKey: `chapter:${parentSessionId}`,
        cancelled: false,
      }),
    });
  const opSafe: PiNativeOperationRef = {
    projectPath,
    sessionId: 'op-safe',
    originalRequestId: 'req-safe',
  };
  const opConfirmed: PiNativeOperationRef = {
    projectPath,
    sessionId: 'op-confirmed',
    originalRequestId: 'req-confirmed',
  };
  const opUnknown: PiNativeOperationRef = {
    projectPath,
    sessionId: 'op-unknown',
    originalRequestId: 'req-unknown',
  };
  const store1 = mkStore();
  const claims = adapter.transactionSync((tx) => {
    const refSafe = store1.persist(tx, {
      projectPath,
      parentSessionId: 'sess-safe',
      operation: opSafe,
      snapshot: buildValidChapterSnapshot(projectPath, 'sess-safe', opSafe, { runId: 'run-safe' }),
    });
    const refConfirmed = store1.persist(tx, {
      projectPath,
      parentSessionId: 'sess-confirmed',
      operation: opConfirmed,
      snapshot: buildValidChapterSnapshot(projectPath, 'sess-confirmed', opConfirmed, {
        runId: 'run-confirmed',
      }),
    });
    const refUnknown = store1.persist(tx, {
      projectPath,
      parentSessionId: 'sess-unknown',
      operation: opUnknown,
      snapshot: buildValidChapterSnapshot(projectPath, 'sess-unknown', opUnknown, {
        runId: 'run-unknown',
      }),
    });
    const claimSafe = store1.consume(tx, refSafe);
    const claimConfirmed = store1.consume(tx, refConfirmed);
    store1.consume(tx, refUnknown);
    const insertOcc = (
      key: string,
      op: PiNativeOperationRef,
      status: string,
      settledAt: number | null,
    ) =>
      tx.runSync(
        'INSERT INTO closure_pi_occurrences(occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,prepared_at_ms,settled_at_ms,authority_json) VALUES(?,?,?,?,?,?,?,?,?,?)',
        key,
        'accept_chapter_candidate',
        'native-operation-tool',
        `native-operation-tool:1:${op.originalRequestId}:chain-mutation:accept_chapter_candidate:inv:${op.sessionId}`,
        'p-hash',
        'm-rev',
        status,
        5100,
        settledAt,
        makeProducerAuthority(op, 'accept_chapter_candidate'),
      );
    insertOcc('occ-safe-failed', opSafe, 'failed-no-effect', 5105);
    insertOcc('occ-confirmed', opConfirmed, 'confirmed', 5110);
    insertOcc('occ-unknown', opUnknown, 'unknown', null);
    return { claimSafe, claimConfirmed };
  });
  return { store1, mkStore, ...claims };
}

export function seedWorkbenchReopenGuardScenario(
  adapter: BetterSqliteAdapter,
  projectPath: string,
) {
  adapter.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 1000);
    tx.runSync(
      "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,'session','sess-guard','10',1000)",
      projectPath,
    );
    tx.runSync(
      "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,'child','op-guard','11',1000)",
      projectPath,
    );
    tx.runSync(
      "INSERT INTO closure_pi_authority(scope,scope_id,actor,project_path,permissions_json,revisions_json,input_revision,cancelled,cancel_generation,basis_epoch,updated_at_ms) VALUES('conversation','10',?,?,'[]','{}',1,0,0,1,1000)",
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
      projectPath,
    );
    tx.runSync(
      "INSERT INTO closure_pi_authority(scope,scope_id,actor,project_path,permissions_json,revisions_json,input_revision,cancelled,cancel_generation,basis_epoch,updated_at_ms) VALUES('conversation','11',?,?,'[]','{}',1,0,0,1,1000)",
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
      projectPath,
    );
    const parentOp: PiNativeOperationRef = {
      projectPath,
      sessionId: 'sess-guard',
      originalRequestId: 'leader-req-guard',
    };
    const childOp: PiNativeOperationRef = {
      projectPath,
      sessionId: 'op-guard',
      originalRequestId: 'child-req-guard',
    };
    const opSnapshot = {
      version: 1,
      projectPath,
      sessionId: 'op-guard',
      originalRequestId: 'child-req-guard',
      planId: 'guard-plan',
      ceilingTokens: 100_000,
      rootRole: 'director',
      rootCallKey: 'chapter-chain:1',
      rootSource: 'chapter-chain',
      rootInvocationKey: 'chapter:sess-guard',
      rootAttempt: 1,
      rootKind: 'session',
      roles: {},
      parentOperation: {
        operation: parentOp,
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: 'pi@2',
          callId: 'call-1',
          callIndex: 0,
          toolName: 'write_chapter',
        },
      },
    };
    tx.runSync(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,1000)',
      '11',
      'child-req-guard',
      'h-bind',
      JSON.stringify({
        conversationId: '11',
        requestId: 'child-req-guard',
        authority: {
          actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
          projectPath,
          revisions: { 'closure.operation': JSON.stringify(opSnapshot) },
        },
      }),
    );
    tx.runSync(
      'INSERT INTO closure_pi_chapter_checkpoints(project_path,parent_session_id,run_id,revision,snapshot_hash,snapshot_json,operation_json,binding_hash,actor,deadline_ms,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,1000)',
      projectPath,
      'sess-guard',
      'run-guard',
      1,
      'snap-hash-guard',
      '{}',
      JSON.stringify(childOp),
      'bind-hash-guard',
      DEFAULT_NATIVE_DIALOGUE_ACTOR,
      null,
    );
    tx.runSync(
      "INSERT INTO closure_pi_chapter_current(project_path,parent_session_id,run_id,revision,snapshot_hash,status,claim_id) VALUES(?,?,?,?,?,'consumed','claim-live-1')",
      projectPath,
      'sess-guard',
      'run-guard',
      1,
      'snap-hash-guard',
    );
  });
}

export function seedResumableTerminalReviewScenario(
  adapter: BetterSqliteAdapter,
  projectPath: string,
) {
  adapter.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 1000);
    tx.runSync(
      "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,'session','sess-res-err','1',1000)",
      projectPath,
    );
    tx.runSync(
      "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,'session','sess-res-abort','2',1000)",
      projectPath,
    );
    tx.runSync(
      "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,'session','sess-corrupt','3',1000)",
      projectPath,
    );
  });
  const operation: PiNativeOperationRef = {
    projectPath,
    sessionId: 'op-review-guard',
    originalRequestId: 'req-review-guard',
  };
  const store = createNativeChapterCheckpointStore({
    projectPath,
    now: () => 4000,
    qualify: (_tx, _op, _cancelling, parentSessionId) => ({
      bindingHash: 'bind-review-guard',
      actor: DEFAULT_NATIVE_DIALOGUE_ACTOR,
      invocationKey: `chapter:${parentSessionId}`,
      cancelled: false,
    }),
  });
  adapter.transactionSync((tx) => {
    store.persist(tx, {
      projectPath,
      parentSessionId: 'sess-res-err',
      operation,
      snapshot: buildValidChapterSnapshot(projectPath, 'sess-res-err', operation, {
        runId: 'run-res-err',
        status: 'error',
        resumable: true,
      }),
    });
    store.persist(tx, {
      projectPath,
      parentSessionId: 'sess-res-abort',
      operation,
      snapshot: buildValidChapterSnapshot(projectPath, 'sess-res-abort', operation, {
        runId: 'run-res-abort',
        status: 'aborted',
        resumable: true,
      }),
    });
    store.persist(tx, {
      projectPath,
      parentSessionId: 'sess-corrupt',
      operation,
      snapshot: buildValidChapterSnapshot(projectPath, 'sess-corrupt', operation, {
        runId: 'run-corrupt',
        status: 'error',
        resumable: false,
      }),
    });
    tx.runSync(
      "UPDATE closure_pi_chapter_current SET status='paused' WHERE project_path=? AND parent_session_id='sess-corrupt'",
      projectPath,
    );
  });
}
