import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  enhancedGenerationConfigSchema,
  type ModelRef,
  type PiNativeTurnEvent,
} from '@closure/shared-contracts';

const mainRef = { keyId: 'goal-iso-main', modelId: 'main' };

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({
    keys: [
      {
        id: mainRef.keyId,
        name: 'Goal Iso Main',
        protocol: 'openai-compatible',
        baseUrl: 'https://goal-resolve-isolation.invalid/v1',
        apiKey: 'synthetic-only',
        models: [{ id: mainRef.modelId, alias: 'Main', capability: 'text', enabled: true }],
      },
    ],
    enhancedGeneration: enhancedGenerationConfigSchema.parse({
      manualEnabled: true,
      executionMode: 'tagged-direct',
      directModel: mainRef,
    }),
  }),
}));

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'https://goal-resolve-isolation.invalid',
      apiKey: 'synthetic-only',
    }),
    handleGenerateText: () => {
      throw new Error('unowned transport forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('unowned transport forbidden');
    },
  })),
);

import { createEmptyProjectDocument } from '../../main/sync';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  captureNativeOperation,
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  installNativeEnhancedGoalSchema,
  writeNativeEnhancedGoalState,
  type NativeEnhancedGoalState,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { rmBestEffort } from './piDurableFixture';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { setTaskSlotResolver } from '@closure/desktop-agent';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  _setModelConfigDirForTest(null);
  setTaskSlotResolver(undefined);
});

describe('enhancedGoalResolvePorts dirty historical row isolation', () => {
  it('isolates compaction and unbindable child/goal/checkpoint rows without throwing operation-failed', async () => {
    const projectPath = mkdtempSync(join(tmpdir(), 'goal-resolve-iso-'));
    allowPath(projectPath);
    _setModelConfigDirForTest(join(projectPath, 'isolated-model-config'));
    writeFileSync(
      join(projectPath, 'project.yaml'),
      JSON.stringify(createEmptyProjectDocument('Goal Resolve Isolation')),
    );

    const gateway = createGatewayModels({
      gatewayDispatch: async () => ({
        model: mainRef.modelId,
        text: 'Active turn succeeded.',
        finishReason: 'stop',
        usage: { promptTokens: 4, completionTokens: 4, totalTokens: 8 },
      }),
    });
    gateway.setModelHardLimits(mainRef.keyId, mainRef.modelId, {
      version: 1,
      provenance: 'goal-iso-fixture',
      contextWindow: 65_536,
      maxOutputTokens: 2048,
    });

    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    });
    const dbRef: { current?: Database.Database } = {};
    cleanup.push(async () => {
      dbRef.current?.close();
      await host.close();
      revokePath(projectPath);
      closeDb(projectPath);
      rmBestEffort(projectPath);
    });

    setTaskSlotResolver(() => mainRef);
    const events: PiNativeTurnEvent[] = [];
    const operationCapture = captureNativeOperation(
      {
        projectPath,
        runPlan: { planId: 'plan-goal-iso' },
        roles: {
          'dialogue-root': { slot: 'configured-default', permissionMode: 'suggest', maxRounds: 2 },
        },
      },
      () => ({ ceilingTokens: 1_000_000 }),
    );
    const turn = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: 'active-session-1',
        requestId: 'req-active-1',
        modelRef: mainRef,
        operationCapture,
        userContent: 'hello',
        permissionMode: 'suggest',
        maxRounds: 2,
        abort: new AbortController().signal,
        onEvent: (event) => events.push(event),
        tools: [],
      },
      async () => ({ output: 'unused' }),
    );
    expect(turn.status).toBe('completed');

    const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'));
    dbRef.current = db;
    const activeMap = db
      .prepare(
        "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id='active-session-1'",
      )
      .get(projectPath) as { conversation_id: string };
    expect(activeMap?.conversation_id).toBeTruthy();

    // 1. Inject a compaction:* binding row on the active conversation (must be filtered by SQL).
    db.prepare(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
    ).run(
      activeMap.conversation_id,
      'compaction:historical-orphan',
      '0'.repeat(64),
      '{not-valid-json',
      Date.now(),
    );

    // 2. Inject an unbindable historical child session mapping + binding (must be caught & isolated).
    const orphanConvId = '999991';
    db.prepare(
      `INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,parent_business_id,created_at_ms)
       VALUES(?,?,?,?,?,?)`,
    ).run(
      projectPath,
      'child',
      'child:stale-run-999',
      orphanConvId,
      'active-session-1',
      Date.now(),
    );
    db.prepare(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
    ).run(
      orphanConvId,
      'child-req-stale',
      '1'.repeat(64),
      JSON.stringify({ broken: true }),
      Date.now(),
    );

    // 3. Inject a corrupt paused enhanced goal row (must be isolated without killing resolve-goals).
    db.prepare(
      `INSERT INTO closure_pi_enhanced_goals(goal_id,operation_json,goal_key,revision,state_json,updated_at_ms)
       VALUES(?,?,?,?,?,?)`,
    ).run(
      'goal-corrupt-1',
      '{corrupt-operation-json',
      'chapter:{"episodeId":"ep-stale"}',
      1,
      '{corrupt-state-json',
      Date.now(),
    );

    // 4. Inject a valid-JSON-but-unbindable paused enhanced goal row for the active session.
    db.prepare(
      `INSERT INTO closure_pi_enhanced_goals(goal_id,operation_json,goal_key,revision,state_json,updated_at_ms)
       VALUES(?,?,?,?,?,?)`,
    ).run(
      'goal-unbindable-1',
      JSON.stringify({
        projectPath,
        sessionId: 'active-session-1',
        originalRequestId: 'missing-req-999',
      }),
      'chapter:{"episodeId":"ep-orphan"}',
      1,
      JSON.stringify({ completed: false, stage: 'paused' }),
      Date.now(),
    );

    // 5. Inject a corrupt state_json row directly on the active armed operation
    //    (must be isolated in the final per-operation loop without crashing resolve-goals),
    //    plus a valid orphan in-flight row (reconciled even alongside malformed operation_json)
    //    and a valid legitimate paused goal (still returned cleanly).
    const activeOp = {
      projectPath,
      sessionId: 'active-session-1',
      originalRequestId: 'req-active-1',
    };
    db.prepare(
      `INSERT INTO closure_pi_enhanced_goals(goal_id,operation_json,goal_key,revision,state_json,updated_at_ms)
       VALUES(?,?,?,?,?,?)`,
    ).run(
      'goal-active-corrupt-state',
      JSON.stringify(activeOp),
      'chapter:{"episodeId":"ep-corrupt-state"}',
      1,
      '{corrupt-state-json-on-active-op',
      Date.now(),
    );
    const makeState = (
      goalKey: string,
      family: NativeEnhancedGoalState['family'],
      stage: NativeEnhancedGoalState['stage'],
      processingReason?: string,
    ): NativeEnhancedGoalState => ({
      ref: { operation: activeOp, goalKey },
      family,
      originalSha256: 'a'.repeat(64),
      completed: false,
      stage,
      ...(processingReason ? { processingReason } : {}),
      effective: true,
      rejectedHashes: [],
      classificationReferences: [],
      normalAttempts: 1,
      solverAttempts: 0,
      continueActionIds: [],
      publication: { status: 'pending' },
    });
    const fakeTx = {
      execSync: (sql: string) => db.exec(sql),
      runSync: (sql: string, ...params: unknown[]) => db!.prepare(sql).run(...params),
      getSync: <T>(sql: string, ...params: unknown[]) => db!.prepare(sql).get(...params) as T,
      allSync: <T>(sql: string, ...params: unknown[]) => db!.prepare(sql).all(...params) as T[],
    };
    installNativeEnhancedGoalSchema(fakeTx as never);
    writeNativeEnhancedGoalState(
      fakeTx as never,
      makeState('orphan:inflight', 'chat', 'normal'),
      0,
      Date.now(),
    );
    writeNativeEnhancedGoalState(
      fakeTx as never,
      makeState('chapter:ep-valid', 'write', 'resource-paused', 'no-progress'),
      0,
      Date.now(),
    );

    // 6. Inject a corrupt chapter_current pointer on the active session (must not fail resolve-goals).
    db.prepare(
      `INSERT INTO closure_pi_chapter_current(project_path,parent_session_id,run_id,revision,snapshot_hash,status,claim_id)
       VALUES(?,?,?,?,?,?,NULL)`,
    ).run(projectPath, 'active-session-1', 'run-corrupt-1', 1, '0'.repeat(64), 'paused');

    const resolved = await host.ports.resolveNativeEnhancedGoals!({
      projectPath,
      sessionId: 'active-session-1',
    });
    expect(resolved.status).toBe('available');
    if (resolved.status === 'available') {
      const keys = resolved.goals.map((g) => g.ref.goalKey);
      expect(keys).toContain('chapter:ep-valid');
      expect(keys).not.toContain('chapter:{"episodeId":"ep-corrupt-state"}');
      expect(keys).not.toContain('orphan:inflight');
    }
    // Confirm the valid orphan row was reconciled to archived cancelled despite the corrupt sibling row.
    const orphanRow = db
      .prepare('SELECT state_json FROM closure_pi_enhanced_goals WHERE goal_key=?')
      .get('orphan:inflight') as { state_json: string };
    expect(JSON.parse(orphanRow.state_json).stage).toBe('cancelled');
  });

  it('BUG-P1-31: listNativeEnhancedGoals returns empty list for running/delegated child operations without history binding while staying Fail-Closed on cross-project and corrupt bindings', async () => {
    const projectPath = mkdtempSync(join(tmpdir(), 'goal-list-31-'));
    allowPath(projectPath);
    _setModelConfigDirForTest(join(projectPath, 'isolated-model-config'));
    writeFileSync(
      join(projectPath, 'project.yaml'),
      JSON.stringify(createEmptyProjectDocument('Goal List Running Child')),
    );

    const gateway = createGatewayModels({
      gatewayDispatch: async () => ({
        model: mainRef.modelId,
        text: 'ok',
        finishReason: 'stop',
        usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
      }),
    });
    const host = await openClosureDialogueHost({
      projectPath,
      actor: 'author',
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    });
    const dbRef: { current?: Database.Database } = {};
    cleanup.push(async () => {
      dbRef.current?.close();
      await host.close();
      revokePath(projectPath);
      closeDb(projectPath);
      rmBestEffort(projectPath);
    });

    // 1. Brand-new running child session with no mapping yet -> empty list (no operation-failed).
    await expect(
      host.ports.listNativeEnhancedGoals!({
        operation: {
          projectPath,
          sessionId: 'child:running-unmapped',
          originalRequestId: 'req-running-unmapped',
        },
      }),
    ).resolves.toEqual([]);

    const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'));
    dbRef.current = db;
    const nowMs = Date.now();

    // 2. Delegated child operation carrying OPERATION_ORIGIN_REVISION (like runNativeChild / WorkbenchTaskDetails).
    db.prepare(
      `INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,parent_business_id,created_at_ms)
       VALUES(?,?,?,?,?,?)`,
    ).run(projectPath, 'child', 'child:delegated-live', '88001', 'parent-sess', nowMs);
    db.prepare(
      `INSERT INTO closure_pi_authority(scope,scope_id,actor,project_path,input_revision,cancel_generation,permissions_json,revisions_json,updated_at_ms)
       VALUES('conversation',?,?,?,1,0,?,?,?)`,
    ).run('88001', 'author', projectPath, JSON.stringify(['readonly']), JSON.stringify({}), nowMs);
    db.prepare(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
    ).run(
      '88001',
      'req-child-live',
      '2'.repeat(64),
      JSON.stringify({
        conversationId: '88001',
        requestId: 'req-child-live',
        authority: {
          actor: 'author',
          projectPath,
          revisions: {
            [OPERATION_ORIGIN_REVISION]: JSON.stringify({
              kind: 'operation',
              operation: { projectPath, sessionId: 'parent-sess', originalRequestId: 'req-parent' },
            }),
          },
        },
      }),
      nowMs,
    );
    await expect(
      host.ports.listNativeEnhancedGoals!({
        operation: {
          projectPath,
          sessionId: 'child:delegated-live',
          originalRequestId: 'req-child-live',
        },
      }),
    ).resolves.toEqual([]);

    // 3. Running operation with OPERATION_REVISION binding but no committed submissions row yet -> empty list.
    db.prepare(
      `INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,parent_business_id,created_at_ms)
       VALUES(?,?,?,?,?,?)`,
    ).run(projectPath, 'child', 'child:pending-submission', '88002', 'parent-sess', nowMs);
    db.prepare(
      `INSERT INTO closure_pi_authority(scope,scope_id,actor,project_path,input_revision,cancel_generation,permissions_json,revisions_json,updated_at_ms)
       VALUES('conversation',?,?,?,1,0,?,?,?)`,
    ).run('88002', 'author', projectPath, JSON.stringify(['readonly']), JSON.stringify({}), nowMs);
    db.prepare(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
    ).run(
      '88002',
      'req-pending-sub',
      '3'.repeat(64),
      JSON.stringify({
        conversationId: '88002',
        requestId: 'req-pending-sub',
        authority: {
          actor: 'author',
          projectPath,
          revisions: { [OPERATION_REVISION]: '{}' },
        },
      }),
      nowMs,
    );
    await expect(
      host.ports.listNativeEnhancedGoals!({
        operation: {
          projectPath,
          sessionId: 'child:pending-submission',
          originalRequestId: 'req-pending-sub',
        },
      }),
    ).resolves.toEqual([]);

    // 4. Cross-project operation remains strictly Fail-Closed.
    await expect(
      host.ports.listNativeEnhancedGoals!({
        operation: {
          projectPath: join(tmpdir(), 'foreign-project-31'),
          sessionId: 'child:delegated-live',
          originalRequestId: 'req-child-live',
        },
      }),
    ).rejects.toThrow();

    // 5. Corrupt binding_json in SQLite remains strictly Fail-Closed.
    db.prepare(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
    ).run('88001', 'req-corrupt-binding', '4'.repeat(64), '{corrupt-json', nowMs);
    await expect(
      host.ports.listNativeEnhancedGoals!({
        operation: {
          projectPath,
          sessionId: 'child:delegated-live',
          originalRequestId: 'req-corrupt-binding',
        },
      }),
    ).rejects.toThrow('native-operation-binding-corrupt');

    // 6. Foreign actor in authority remains strictly Fail-Closed.
    db.prepare(
      `INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,parent_business_id,created_at_ms)
       VALUES(?,?,?,?,?,?)`,
    ).run(projectPath, 'child', 'child:foreign-actor', '88003', 'parent-sess', nowMs);
    db.prepare(
      `INSERT INTO closure_pi_authority(scope,scope_id,actor,project_path,input_revision,cancel_generation,permissions_json,revisions_json,updated_at_ms)
       VALUES('conversation',?,?,?,1,0,?,?,?)`,
    ).run(
      '88003',
      'other-actor',
      projectPath,
      JSON.stringify(['readonly']),
      JSON.stringify({}),
      nowMs,
    );
    await expect(
      host.ports.listNativeEnhancedGoals!({
        operation: {
          projectPath,
          sessionId: 'child:foreign-actor',
          originalRequestId: 'req-any',
        },
      }),
    ).rejects.toThrow('native-operation-cancel-authority-unsupported');

    // 7. Malformed binding object (missing conversationId/requestId/authority) -> fail-closed.
    db.prepare(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
    ).run('88001', 'req-broken-binding', '5'.repeat(64), JSON.stringify({ broken: true }), nowMs);
    await expect(
      host.ports.listNativeEnhancedGoals!({
        operation: {
          projectPath,
          sessionId: 'child:delegated-live',
          originalRequestId: 'req-broken-binding',
        },
      }),
    ).rejects.toThrow('native-operation-binding-unsupported');

    // 8. Missing closure_pi_authority row (with or without a binding row) -> fail-closed.
    db.prepare(
      `INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,parent_business_id,created_at_ms)
       VALUES(?,?,?,?,?,?)`,
    ).run(projectPath, 'child', 'child:missing-authority', '88004', 'parent-sess', nowMs);
    db.prepare(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
    ).run(
      '88004',
      'req-no-auth',
      '6'.repeat(64),
      JSON.stringify({
        conversationId: '88004',
        requestId: 'req-no-auth',
        authority: {
          actor: 'author',
          projectPath,
          revisions: { [OPERATION_ORIGIN_REVISION]: '{}' },
        },
      }),
      nowMs,
    );
    await expect(
      host.ports.listNativeEnhancedGoals!({
        operation: {
          projectPath,
          sessionId: 'child:missing-authority',
          originalRequestId: 'req-no-auth',
        },
      }),
    ).rejects.toThrow('native-operation-cancel-authority-unsupported');
    await expect(
      host.ports.listNativeEnhancedGoals!({
        operation: {
          projectPath,
          sessionId: 'child:missing-authority',
          originalRequestId: 'req-no-binding-either',
        },
      }),
    ).rejects.toThrow('native-operation-cancel-authority-unsupported');

    // 9. Empty revisions: {} (neither OPERATION_REVISION nor OPERATION_ORIGIN_REVISION) -> fail-closed.
    db.prepare(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
    ).run(
      '88001',
      'req-empty-revisions',
      '7'.repeat(64),
      JSON.stringify({
        conversationId: '88001',
        requestId: 'req-empty-revisions',
        authority: { actor: 'author', projectPath, revisions: {} },
      }),
      nowMs,
    );
    await expect(
      host.ports.listNativeEnhancedGoals!({
        operation: {
          projectPath,
          sessionId: 'child:delegated-live',
          originalRequestId: 'req-empty-revisions',
        },
      }),
    ).rejects.toThrow('native-operation-binding-unsupported');
  });
});
