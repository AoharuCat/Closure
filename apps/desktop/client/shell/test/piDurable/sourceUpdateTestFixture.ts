import { createHash } from 'node:crypto';
import {
  DEFAULT_ENHANCED_GENERATION_CONFIG,
  worldPatchAxisSchema,
} from '@closure/shared-contracts';
import { nativeSourceHash, nativeSourceJson } from '@closure/shell-core/core/storeRuntimeCore';
import type { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  OPERATION_ORIGIN_REVISION,
  OPERATION_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { nativeEnhancedGoalId } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  SOURCE_UPDATE_ACTION_KIND,
  SOURCE_UPDATE_REVISION,
  type NativeSourceUpdateArtifact,
} from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateKinds';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';

export const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

export function initPiDurableTestTables(adapter: BetterSqliteAdapter): void {
  adapter.transactionSync((tx) => {
    tx.runSync(
      'CREATE TABLE IF NOT EXISTS submissions (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, request_id TEXT NOT NULL, record TEXT NOT NULL)',
    );
    tx.runSync(
      'CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL)',
    );
    tx.runSync(
      'CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL)',
    );
    applyClosurePiHostSchema(tx, 0);
  });
}

export function makeRoleControls(
  projectDir: string,
  roleSelection: Record<string, unknown>,
  originRequestId?: string,
  budgetRef?: string,
) {
  return {
    version: 1,
    projectPath: projectDir,
    modelRef: roleSelection.modelRef,
    generation: roleSelection.generation,
    fallbacks: roleSelection.fallbacks,
    thinkingLevel: roleSelection.thinkingLevel,
    permissionMode: roleSelection.permissionMode,
    toolManifest: [],
    ...(originRequestId ? { originRequestId } : {}),
    ...(budgetRef ? { budgetRef } : {}),
  };
}

export function insertOneshotMember(
  adapter: BetterSqliteAdapter,
  projectDir: string,
  opts: {
    convId: string;
    sessionId: string;
    requestId: string;
    revisions: Record<string, string>;
    runBudget: Record<string, unknown>;
  },
) {
  adapter.transactionSync((tx) => {
    tx.runSync(
      'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,parent_business_id,created_at_ms) VALUES(?,?,?,?,?,?)',
      projectDir,
      'oneshot',
      opts.sessionId,
      opts.convId,
      null,
      2,
    );
    tx.runSync(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
      opts.convId,
      opts.requestId,
      'd'.repeat(64),
      JSON.stringify({
        conversationId: opts.convId,
        requestId: opts.requestId,
        payloadHash: 'd'.repeat(64),
        authority: { actor: 'author', projectPath: projectDir, revisions: opts.revisions },
        runBudget: opts.runBudget,
      }),
      2,
    );
  });
}

export function insertEnhancedNormalChild(
  adapter: BetterSqliteAdapter,
  projectDir: string,
  opts: {
    convId: string;
    operation: { projectPath: string; sessionId: string; originalRequestId: string };
    goalId: string;
    parentConversationId: string;
    attempt?: number;
    axis?: string;
    roleSelection: Record<string, unknown>;
    enhancedGeneration: Record<string, unknown>;
    runBudget: Record<string, unknown>;
  },
) {
  const invocationKey = `${opts.goalId}:${opts.attempt ?? 2}:${opts.axis ?? 'physical'}`;
  const childSessionId = `oneshot:source-update-enhanced-normal:${invocationKey}`;
  const childRequestId = `${childSessionId}#1`;
  insertOneshotMember(adapter, projectDir, {
    convId: opts.convId,
    sessionId: childSessionId,
    requestId: childRequestId,
    runBudget: opts.runBudget,
    revisions: {
      [OPERATION_REVISION]: JSON.stringify({
        version: 1,
        projectPath: projectDir,
        planId: 'plan-su-1',
        ceilingTokens: 100_000,
        roles: { 'source-update-world': opts.roleSelection },
        authorPermissionMode: 'auto',
        enhancedGeneration: opts.enhancedGeneration,
        sessionId: childSessionId,
        originalRequestId: childRequestId,
        rootRole: 'source-update-world',
        rootCallKey: `${invocationKey}#1`,
        rootSource: 'source-update-enhanced-normal',
        rootInvocationKey: invocationKey,
        rootAttempt: 1,
        parentOperation: { operation: opts.operation, role: 'source-update-world' },
      }),
      [OPERATION_ORIGIN_REVISION]: JSON.stringify({
        kind: 'operation',
        operation: opts.operation,
        role: 'source-update-world',
      }),
      'origin-parent-conversation': opts.parentConversationId,
      'closure.turn-controls': JSON.stringify(makeRoleControls(projectDir, opts.roleSelection)),
    },
  });
}

export function seedRootSourceUpdateFixture(adapter: BetterSqliteAdapter, projectDir: string) {
  const doc = createEmptyProjectDocument('Enhanced Source Update Book');
  doc.meta.id = 'work-su-1';
  saveProject(projectDir, doc);

  const actionId = 'action-su-1';
  const sessionId = `source-update:${sha256Hex(actionId)}`;
  const originalRequestId = `${sessionId}:original`;
  const operation = { projectPath: projectDir, sessionId, originalRequestId };
  const chapterId = 'ch-0001';
  const rawChapterSha256 = 'a'.repeat(64);
  const basis = { version: 1, project: { meta: { id: 'work-su-1' } }, world: { state: 'absent' } };
  const roleSelection = {
    slot: 'extraction',
    modelRef: { keyId: 'k-cli', modelId: 'antigravity-pro' },
    thinkingLevel: 'off',
    fallbacks: [],
    generation: { temperature: 0.2 },
    permissionMode: 'readonly' as const,
    toolCandidates: [],
  };
  const enhancedGeneration = {
    version: 1 as const,
    config: {
      ...DEFAULT_ENHANCED_GENERATION_CONFIG,
      manualEnabled: true,
      executionMode: 'tagged-direct' as const,
    },
    generators: [],
  };
  const modelCapture = {
    version: 1 as const,
    projectPath: projectDir,
    planId: 'plan-su-1',
    ceilingTokens: 100_000,
    roles: { 'source-update-world': roleSelection },
    authorPermissionMode: 'auto' as const,
    enhancedGeneration,
  };
  const work = { namespace: 'project' as const, workId: 'work-su-1', registryId: '00001' };
  const packet = {
    version: 1 as const,
    purpose: 'source-update' as const,
    actionId,
    projectPath: projectDir,
    work,
    sourceBasisSha256: nativeSourceHash(basis),
    stages: ['world' as const],
    recipe: {
      id: 'world-extractor-v1' as const,
      parser: 'axis-extraction-v1' as const,
      sha256: 'e'.repeat(64),
    },
    capturedAtMs: 1,
    unavailableStages: [],
    selections: [
      {
        chapterId,
        episodeId: 'ep-1',
        episodeIndex: 0,
        rawChapterSha256,
        draftSha256: rawChapterSha256,
        sourceRefs: [
          {
            work,
            domain: 'chapter-file' as const,
            sourceId: chapterId,
            clock: 'chapter-file-sha' as const,
            revision: rawChapterSha256,
          },
        ],
      },
    ],
    steps: worldPatchAxisSchema.options.map((axis) => {
      const id = `${sha256Hex(chapterId).slice(0, 32)}:${axis}`;
      return {
        id,
        chapterId,
        episodeId: 'ep-1',
        stage: 'world' as const,
        axis,
        role: 'source-update-world' as const,
        invocationKey: `source-update:${sha256Hex(actionId)}:${id}`,
        attempt: 1 as const,
        systemSha256: sha256Hex('sys-prompt'),
        inputSha256: sha256Hex('user-prompt'),
      };
    }),
    models: [
      {
        role: 'source-update-world' as const,
        selectionSha256: nativeSourceHash(roleSelection),
        modelRef: roleSelection.modelRef,
        fallbacks: [],
      },
    ],
    budget: { planId: 'plan-su-1', ceilingTokens: 100_000 },
  };
  const artifact = {
    version: 1 as const,
    packet,
    basis,
    files: [{ chapterId, source: { sha256: rawChapterSha256, fingerprint: { size: 120 } } }],
    modelCapture,
    worldManifest: { id: 'write_world_events', description: 'write', parametersJson: {} },
  };
  const packetHash = nativeSourceHash(artifact);
  const runBudget = {
    version: 1 as const,
    unit: 'total-tokens' as const,
    budgetRef: `run-budget:100:${originalRequestId}`,
    ceilingTokens: 100_000,
    source: 'ordinary-run-plan' as const,
    sourceRef: 'plan-su-1',
    boundPolicy: { source: 'validated-hard-model-limits' as const, version: 1 as const },
  };
  const payloadHash = nativeSourceHash({
    type: 'write',
    requestId: originalRequestId,
    entry: { kind: SOURCE_UPDATE_ACTION_KIND, data: nativeSourceJson(artifact) },
  });
  const rootBinding = {
    conversationId: '100',
    requestId: originalRequestId,
    payloadHash,
    authority: {
      actor: 'author',
      projectPath: projectDir,
      revisions: { [SOURCE_UPDATE_REVISION]: packetHash },
    },
    runBudget,
  };
  const goalRef = { operation, goalKey: `world:${chapterId}` };
  const goalId = nativeEnhancedGoalId(goalRef);
  const goalState = {
    version: 1,
    ref: goalRef,
    family: 'world-extraction',
    stage: 'tagged',
    normalAttempts: 2,
    solverAttempts: 0,
    rejectedHashes: [],
    classificationReferences: [],
    continueActionIds: [],
    input: { role: 'source-update-world' },
  };
  adapter.transactionSync((tx) => {
    tx.runSync(
      'INSERT INTO closure_pi_authority(scope,scope_id,actor,project_path,cancelled,revisions_json,updated_at_ms) VALUES(?,?,?,?,?,?,?)',
      'conversation',
      '100',
      'author',
      projectDir,
      0,
      '{}',
      1,
    );
    tx.runSync(
      'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,parent_business_id,created_at_ms) VALUES(?,?,?,?,?,?)',
      projectDir,
      'oneshot',
      sessionId,
      '100',
      null,
      1,
    );
    tx.runSync(
      'INSERT INTO closure_pi_bindings(conversation_id,request_id,payload_hash,binding_json,created_at_ms) VALUES(?,?,?,?,?)',
      '100',
      originalRequestId,
      payloadHash,
      JSON.stringify(rootBinding),
      1,
    );
    tx.runSync(
      'INSERT INTO submissions(id,conversation_id,request_id,record) VALUES(?,?,?,?)',
      1,
      100,
      originalRequestId,
      JSON.stringify({
        id: 1,
        conversationId: 100,
        type: 'write',
        status: 'done',
        requestId: originalRequestId,
        entry: 10,
      }),
    );
    tx.runSync(
      'INSERT INTO entries(id,conversation_id,record) VALUES(?,?,?)',
      10,
      100,
      JSON.stringify({
        id: 10,
        conversationId: 100,
        kind: SOURCE_UPDATE_ACTION_KIND,
        data: nativeSourceJson(artifact),
      }),
    );
    tx.runSync(
      'INSERT INTO closure_pi_enhanced_goals(goal_id,operation_json,goal_key,revision,state_json,updated_at_ms) VALUES(?,?,?,?,?,?)',
      goalId,
      JSON.stringify(operation),
      goalRef.goalKey,
      1,
      JSON.stringify(goalState),
      1,
    );
  });
  return {
    operation,
    goalId,
    roleSelection,
    enhancedGeneration,
    runBudget,
    packet,
    artifact: artifact as unknown as NativeSourceUpdateArtifact,
  };
}
