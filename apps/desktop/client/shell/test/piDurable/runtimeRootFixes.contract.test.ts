import { createHash } from 'node:crypto';
import '../../main/ipc/modelGatewayIpc';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WORKSPACE_DIRECTORY_NAME,
  enhancedGenerationConfigSchema,
  type ModelConfig,
  type PiNativeEnhancedGoalConsumer,
  type PiNativeEnhancedGoalRunInput,
  type PiRunBudgetBindingBlock,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
const mocks = vi.hoisted(() => ({
  config: { keys: [] } as Pick<ModelConfig, 'keys' | 'enhancedGeneration'>,
  warn: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s: string) => Buffer.from(s, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  },
}));

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => mocks.config,
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: (v: string) => v,
  decrypt: (v: string) => v,
}));

vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
  getSenderWatchedProjectAssociation: () => undefined,
}));

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({
    info: vi.fn(),
    warn: mocks.warn,
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
  }),
}));

import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import {
  installNativeEnhancedGoalSchema,
  nativeEnhancedGoalId,
  readNativeEnhancedGoalState,
  writeNativeEnhancedGoalState,
  type NativeEnhancedGoalState,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import {
  classifyEnhancedStopReason,
  deriveEnhancedGoalTargetKey,
  isEnhancedGoalCancellationCause,
  isEnhancedGoalStopSaveState,
  reconcileOrphanEnhancedGoalsInTx,
  supersedePriorEnhancedGoalsInTx,
  type ArchivableNativeEnhancedGoalState,
} from '@closure/pi-runtime-host/runtime/piDurable/enhancedGoalLifecycle';
import { runNativeEnhancedGoal } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoal';
import { readNativeOperationUsageInTx } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperationUsage';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { resolveDocSummary } from '@closure/storage-engine/db/docSummary';
import { setDocSummaryNativeRouter } from '@closure/storage-engine/db/docSummaryNativeRoute';
import { rmBestEffort } from '../rmBestEffort';

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const cleanups: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

function makeProject(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  const doc = createEmptyProjectDocument('Contract Book', 'novel');
  saveProject(dir, doc);
  mkdirSync(path.join(dir, 'settings'), { recursive: true });
  return dir;
}

afterEach(async () => {
  setDocSummaryNativeRouter(undefined);
  mocks.warn.mockClear();
  mocks.config = { keys: [] };
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    rmBestEffort(tempDirs.pop()!);
  }
});

describe('runtime root fixes contract guardrails (Groups 1-4)', () => {
  it('Group 1: all-ages setting-summary writes 0 rows to closure_pi_enhanced_goals and missing nativeRoute.context silently short-circuits with 0 warns', async () => {
    const body = '# 港口规则\n\n潮汐钟每日三次鸣响，指引商船出入外港。';
    // Background rescan without nativeRoute.context must silently short-circuit without warn.
    const bgRes = await resolveDocSummary({
      curated: undefined,
      body,
      existing: undefined,
      resolveModel: () => ({
        keyId: 'k1',
        modelId: 'm1',
        protocol: 'openai-compatible',
        baseUrl: 'https://offline.invalid/v1',
        apiKey: 'test',
        capability: 'text',
      }),
      nativeRoute: undefined,
      logLabel: 'setting_md reindex',
    });
    expect(bgRes).toEqual({ text: null, source: null, hash: null });
    expect(mocks.warn).not.toHaveBeenCalled();

    // Real failure emits static 'doc-summary-failed' with normalized Error object.
    const realFail = new Error('provider-503');
    setDocSummaryNativeRouter(async () => {
      throw realFail;
    });
    const projectDir = makeProject('rt-fix-g1-');
    const failed = await resolveDocSummary({
      curated: undefined,
      body,
      existing: undefined,
      resolveModel: () => ({
        keyId: 'k1',
        modelId: 'm1',
        protocol: 'openai-compatible',
        baseUrl: 'https://offline.invalid/v1',
        apiKey: 'test',
        capability: 'text',
      }),
      nativeRoute: {
        projectPath: projectDir,
        docKey: 'port',
        context: {
          projectPath: projectDir,
          originalRequestId: 'req-1',
          origin: { sessionId: 's1', requireNativeParent: true },
          runPlan: { planId: 'plan-1' },
          abortSignal: new AbortController().signal,
        },
        target: {
          version: 1,
          kind: 'setting-md',
          projectId: 'p1',
          settingId: 'port',
          filePath: path.join(projectDir, 'settings', 'port.md'),
          relativePath: 'settings/port.md',
          fileSha256: sha256(body),
          bodySha256: sha256(body),
          assemblyHash: sha256('asm'),
          baselineSha256: sha256('base'),
          source: '{}',
          baseline: { projection: 'null', vectors: '[]' },
        },
        indexPublication: {
          assertCurrent() {},
          publish: async () => ({ ok: true }),
          validatePublished: async () => true,
        },
      },
      logLabel: 'setting_md reindex',
    });
    expect(failed).toEqual({ text: null, source: null, hash: null });
    expect(mocks.warn).toHaveBeenCalledOnce();
    expect(mocks.warn.mock.calls[0]?.[1]).toBe('doc-summary-failed');
    expect(mocks.warn.mock.calls[0]?.[0]?.err).toBe(realFail);

    // Real DialogueHost with safetyRefusalFallback: true + enhancedGeneration configured:
    // setting-summary stays decoupled and writes 0 rows to closure_pi_enhanced_goals.
    mocks.config = {
      keys: [
        {
          id: 'primary',
          name: 'Primary',
          protocol: 'openai-compatible',
          baseUrl: 'https://offline.invalid/v1',
          apiKey: 'test-key',
          models: [{ id: 'p1', alias: 'P1', capability: 'text', enabled: true }],
        },
      ],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        manualEnabled: false,
        safetyRefusalFallback: true,
        executionMode: 'tagged-direct',
      }),
    };
    const settingFile = path.join(projectDir, 'settings', 'port.md');
    writeFileSync(settingFile, `---\nid: port\ntype: location\n---\n${body}\n`, 'utf8');
    let summaryInvocations = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        const isSummary = call.payload.request.messages.some(
          (m) => m.role === 'system' && String(m.content).includes('写作参考资料文档'),
        );
        if (isSummary) {
          summaryInvocations++;
          return {
            model: 'p1',
            text: '潮汐钟每日三次鸣响，指引商船出入外港。',
            finishReason: 'stop',
            usage: { promptTokens: 10, completionTokens: 8, totalTokens: 18 },
          };
        }
        return {
          model: 'p1',
          text: 'done',
          finishReason: 'stop',
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
      },
    });
    gateway.setModelHardLimits('primary', 'p1', {
      version: 1,
      provenance: 'fixture',
      contextWindow: 8192,
      maxOutputTokens: 1024,
    });
    const host = await openClosureDialogueHost({
      projectPath: projectDir,
      actor: 'g1-actor',
      gateway,
      resolveExternalModel: () => ({
        keyId: 'primary',
        modelId: 'p1',
        protocol: 'openai-compatible',
        baseUrl: 'https://offline.invalid/v1',
        apiKey: 'test-key',
        capability: 'text',
      }),
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 100_000 }) },
    });
    cleanups.push(() => host.close());

    const capture = captureNativeOperation(
      {
        projectPath: projectDir,
        runPlan: { planId: 'plan-g1' },
        roles: {
          'dialogue-root': {
            slot: 'configured-default',
            permissionMode: 'execution',
            maxRounds: 2,
          },
          'setting-summary': {
            slot: 'configured-default',
            permissionMode: 'readonly',
            maxRounds: 1,
          },
        },
      },
      () => ({ ceilingTokens: 100_000 }),
    );
    await host.ports.runNativeTurn(
      {
        projectPath: projectDir,
        sessionId: 'sess-g1',
        requestId: 'req-g1',
        userContent: 'hello',
        systemPrompt: 'sys',
        modelRef: { keyId: 'primary', modelId: 'p1' },
        tools: [],
        toolCandidates: [],
        resolveTools: async () => [],
        permissionMode: 'execution',
        operationCapture: capture,
        runPlan: { planId: 'plan-g1' },
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async () => {
        throw new Error('unused');
      },
    );
    expect(summaryInvocations).toBe(0);
    const dbPath = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    const sqlite = new Database(dbPath, { readonly: true });
    try {
      const count = sqlite
        .prepare(
          "SELECT COUNT(*) AS n FROM closure_pi_enhanced_goals WHERE state_json LIKE '%setting-summary%'",
        )
        .get() as { n: number };
      expect(count.n).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  it('Group 2: stopReason classifies all cancellation causes and host.save commits terminal state after parent turn exits', async () => {
    const cancelCases = [
      'pi one-shot: turn-parent-conversation-cancelled',
      'turn-parent-aborted',
      'model request admission denied: turn-parent-cancelled',
      'turn-conversation-cancelled',
      'native-original-request-cancelled',
      'native-budget-original-cancelled',
      'pi one-shot: aborted',
    ];
    for (const msg of cancelCases) {
      expect(isEnhancedGoalCancellationCause(new Error(msg))).toBe(true);
      expect(classifyEnhancedStopReason(new Error(msg), false, () => undefined)).toEqual({
        kind: 'cancelled',
      });
    }
    expect(classifyEnhancedStopReason(new Error('provider-500'), false, () => undefined)).toEqual({
      kind: 'host-fault',
      step: 'provider-500',
    });

    // Verify runNativeEnhancedGoal persists terminal 'cancelled' state even if parent turn exited
    // (history-binding stop save allowed for cancelled and non-resuming resource-paused states).
    const adapter = BetterSqliteAdapter.open(':memory:');
    cleanups.push(() => adapter.close());
    await adapter.transactionSyncQueued(installNativeEnhancedGoalSchema);
    let parentTurnLive = true;
    const goalRef = {
      operation: { projectPath: '/proj', sessionId: 'sess-g2', originalRequestId: 'req-g2' },
      goalKey: 'chat:g2',
    };
    const input: PiNativeEnhancedGoalRunInput = {
      ref: goalRef,
      family: 'chat',
      role: 'dialogue-root',
      fields: [{ name: 'content', type: 'string' }],
      materials: [],
      abort: new AbortController().signal,
      validateSource: async () => {},
    };
    const consumer: PiNativeEnhancedGoalConsumer = {
      normal: async () => {
        parentTurnLive = false;
        throw new Error('pi one-shot: turn-parent-conversation-cancelled');
      },
      executeTool: async () => {
        throw new Error('unused');
      },
      publish: async () => ({ ok: true }),
      validatePublished: async () => true,
    };
    const runResult = await runNativeEnhancedGoal(input, consumer, {
      capture: {
        version: 1,
        config: enhancedGenerationConfigSchema.parse({
          manualEnabled: false,
          executionMode: 'tagged-direct',
        }),
        generators: [],
      },
      scope: { operationId: 'op-g2', requestId: 'chat:g2', signal: input.abort },
      sources: [{ id: 'orig', revision: 'r1', kind: 'requirements', text: 'test' }],
      read: () => adapter.transactionSyncQueued((tx) => readNativeEnhancedGoalState(tx, goalRef)),
      save: (state, rev) =>
        adapter.transactionSyncQueued((tx) => {
          if (!isEnhancedGoalStopSaveState(state) && !parentTurnLive) {
            throw new Error('native-one-shot-original-live-generation-unavailable');
          }
          return writeNativeEnhancedGoalState(tx, state, rev, Date.now());
        }),
      assertCurrent: async () => {},
      decide: async () => {
        throw new Error('unused');
      },
      propose: async () => {
        throw new Error('unused');
      },
      solve: async () => {
        throw new Error('unused');
      },
      classify: async () => ({ effective: false, pending: false, references: [] }),
      // Even if a caller's stopReason misclassifies turn-parent-*, nativeEnhancedGoal normalizes it.
      stopReason: (cause) => ({
        kind: 'host-fault',
        step: cause instanceof Error ? cause.message : String(cause),
      }),
    });
    expect(runResult.view.stage).toBe('cancelled');
    expect(runResult.view.completed).toBe(false);
    const persisted = await adapter.transactionSyncQueued((tx) =>
      readNativeEnhancedGoalState(tx, goalRef),
    );
    expect(persisted?.state.stage).toBe('cancelled');
    expect(persisted?.state.completed).toBe(false);
    expect(persisted?.revision).toBeGreaterThanOrEqual(2);
  });

  it('Group 3: cold-restart orphan rows auto-converge to archived cancelled and same-target launch supersedes stale rows', async () => {
    const projectDir = makeProject('rt-fix-g3-');
    mocks.config = {
      keys: [
        {
          id: 'primary',
          name: 'Primary',
          protocol: 'openai-compatible',
          baseUrl: 'https://offline.invalid/v1',
          apiKey: 'k',
          models: [{ id: 'p1', alias: 'P1', capability: 'text', enabled: true }],
        },
      ],
      enhancedGeneration: enhancedGenerationConfigSchema.parse({
        manualEnabled: true,
        executionMode: 'tagged-direct',
        directModel: { keyId: 'primary', modelId: 'p1' },
      }),
    };
    const gateway = createGatewayModels({
      gatewayDispatch: async () => ({
        model: 'p1',
        text: 'ok',
        finishReason: 'stop',
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
      }),
    });
    gateway.setModelHardLimits('primary', 'p1', {
      version: 1,
      provenance: 'fixture',
      contextWindow: 8192,
      maxOutputTokens: 1024,
    });
    const host = await openClosureDialogueHost({
      projectPath: projectDir,
      actor: 'g3-actor',
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 100_000 }) },
    });
    cleanups.push(() => host.close());

    const capture = captureNativeOperation(
      {
        projectPath: projectDir,
        runPlan: { planId: 'plan-g3' },
        roles: {
          'dialogue-root': { slot: 'configured-default', permissionMode: 'readonly', maxRounds: 1 },
        },
      },
      () => ({ ceilingTokens: 100_000 }),
    );
    await host.ports.runNativeTurn(
      {
        projectPath: projectDir,
        sessionId: 'sess-g3',
        requestId: 'req-g3-1',
        userContent: 'turn 1',
        systemPrompt: 'sys',
        modelRef: { keyId: 'primary', modelId: 'p1' },
        tools: [],
        toolCandidates: [],
        resolveTools: async () => [],
        permissionMode: 'readonly',
        operationCapture: capture,
        runPlan: { planId: 'plan-g3' },
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async () => {
        throw new Error('unused');
      },
    );

    const dbPath = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
    const db = BetterSqliteAdapter.open(dbPath);
    cleanups.push(() => db.close());

    const orphanNormalRef = {
      operation: { projectPath: projectDir, sessionId: 'sess-g3', originalRequestId: 'req-g3-1' },
      goalKey: 'orphan:normal',
    };
    const orphanTvdRef = {
      operation: { projectPath: projectDir, sessionId: 'sess-g3', originalRequestId: 'req-g3-1' },
      goalKey: 'orphan:tvd',
    };
    const legitimatePausedRef = {
      operation: { projectPath: projectDir, sessionId: 'sess-g3', originalRequestId: 'req-g3-1' },
      goalKey: 'chapter:ch_001',
    };
    const baseState = (
      ref: typeof orphanNormalRef,
      family: NativeEnhancedGoalState['family'],
      stage: NativeEnhancedGoalState['stage'],
      processingReason?: string,
    ): NativeEnhancedGoalState => ({
      ref,
      family,
      originalSha256: sha256(ref.goalKey),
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
    await db.transactionSyncQueued((tx) => {
      installNativeEnhancedGoalSchema(tx);
      writeNativeEnhancedGoalState(tx, baseState(orphanNormalRef, 'chat', 'normal'), 0, Date.now());
      writeNativeEnhancedGoalState(tx, baseState(orphanTvdRef, 'chat', 'tvd'), 0, Date.now());
      writeNativeEnhancedGoalState(
        tx,
        baseState(legitimatePausedRef, 'write', 'resource-paused', 'no-progress'),
        0,
        Date.now(),
      );
    });

    // Resolving goals must converge both orphan rows to archived cancelled and omit them from UI.
    const wildcard = await host.ports.resolveNativeEnhancedGoals!({
      projectPath: projectDir,
      sessionId: '*',
    });
    expect(wildcard.status).toBe('available');
    if (wildcard.status === 'available') {
      expect(wildcard.goals.map((g) => g.ref.goalKey)).toEqual(['chapter:ch_001']);
    }
    const concrete = await host.ports.resolveNativeEnhancedGoals!({
      projectPath: projectDir,
      sessionId: 'sess-g3',
    });
    expect(concrete.status).toBe('available');
    if (concrete.status === 'available') {
      const keys = concrete.goals.map((g) => g.ref.goalKey);
      expect(keys).not.toContain('orphan:normal');
      expect(keys).not.toContain('orphan:tvd');
      expect(keys).toContain('chapter:ch_001');
    }

    // SQLite rows must still exist for audit, marked stage='cancelled' & archiveReason='orphan-cold-reconciled'.
    await db.transactionSyncQueued((tx) => {
      const r1 = readNativeEnhancedGoalState(tx, orphanNormalRef);
      const r2 = readNativeEnhancedGoalState(tx, orphanTvdRef);
      expect((r1?.state as ArchivableNativeEnhancedGoalState).stage).toBe('cancelled');
      expect((r1?.state as ArchivableNativeEnhancedGoalState).archiveReason).toBe(
        'orphan-cold-reconciled',
      );
      expect((r2?.state as ArchivableNativeEnhancedGoalState).stage).toBe('cancelled');
      expect((r2?.state as ArchivableNativeEnhancedGoalState).archiveReason).toBe(
        'orphan-cold-reconciled',
      );
      expect(nativeEnhancedGoalId(orphanNormalRef)).toBeTruthy();
    });

    // Starting a new goal for the same (sessionId='sess-g3', family='write', targetKey='chapter:ch_001')
    // must supersede & archive the prior paused goal.
    await host.ports.runNativeTurn(
      {
        projectPath: projectDir,
        sessionId: 'sess-g3',
        requestId: 'req-g3-2',
        userContent: 'turn 2',
        systemPrompt: 'sys',
        modelRef: { keyId: 'primary', modelId: 'p1' },
        tools: [],
        toolCandidates: [],
        resolveTools: async () => [],
        permissionMode: 'readonly',
        operationCapture: capture,
        runPlan: { planId: 'plan-g3' },
        abort: new AbortController().signal,
        onEvent: () => {},
      },
      async () => {
        throw new Error('unused');
      },
    );
    const replacementRef = {
      operation: { projectPath: projectDir, sessionId: 'sess-g3', originalRequestId: 'req-g3-2' },
      goalKey: 'chapter-write:ch_001',
    };
    const replacementRes = await host.ports.runNativeEnhancedGoal!(
      {
        ref: replacementRef,
        family: 'write',
        role: 'dialogue-root',
        fields: [{ name: 'content', type: 'string' }],
        materials: [],
        abort: new AbortController().signal,
        validateSource: async () => {},
      },
      {
        normal: async () => ({ kind: 'candidate', data: { content: 'new chapter prose' } }),
        executeTool: async () => {
          throw new Error('unused');
        },
        publish: async () => ({ published: true }),
        validatePublished: async () => true,
      },
    );
    expect(replacementRes.view.completed).toBe(true);
    await db.transactionSyncQueued((tx) => {
      const superseded = readNativeEnhancedGoalState(tx, legitimatePausedRef);
      expect(superseded?.state.stage).toBe('cancelled');
      expect((superseded?.state as ArchivableNativeEnhancedGoalState).archiveReason).toBe(
        'superseded',
      );
    });
    const afterSupersede = await host.ports.resolveNativeEnhancedGoals!({
      projectPath: projectDir,
      sessionId: '*',
    });
    expect(afterSupersede).toEqual({ status: 'available', goals: [] });

    // Regression (Major #3): `write` goals referencing the same prior chapter material (basis.priorChapters[0])
    // must NOT derive that prior chapter as targetKey or supersede a different chapter's paused write goal.
    const priorChapterMaterial = {
      source: {
        work: { namespace: 'project' as const, workId: 'w-g3', registryId: '00001' },
        domain: 'chapter-file' as const,
        sourceId: 'ch_001',
        revision: sha256('ch1'),
      },
      text: 'prior chapter prose',
    };
    const writeCh2Ref = {
      operation: {
        projectPath: projectDir,
        sessionId: 'sess-write-iso',
        originalRequestId: 'req-w2',
      },
      goalKey: 'chapter:{"sessionId":"sess-write-iso","runId":"run-ch2"}',
    };
    const writeCh3Ref = {
      operation: {
        projectPath: projectDir,
        sessionId: 'sess-write-iso',
        originalRequestId: 'req-w3',
      },
      goalKey: 'chapter:{"sessionId":"sess-write-iso","runId":"run-ch3"}',
    };
    const writeCh2State: NativeEnhancedGoalState = {
      ...baseState(writeCh2Ref, 'write', 'resource-paused', 'no-progress'),
      input: {
        ref: writeCh2Ref,
        family: 'write',
        role: 'writer',
        fields: [{ name: 'content', type: 'string' }],
        materials: [priorChapterMaterial],
      },
    };
    expect(
      deriveEnhancedGoalTargetKey(writeCh2Ref.goalKey, 'write', undefined, writeCh2State),
    ).toBe(writeCh2Ref.goalKey);
    expect(
      deriveEnhancedGoalTargetKey(writeCh2Ref.goalKey, 'revise', undefined, writeCh2State),
    ).toBe('chapter:ch_001');
    await db.transactionSyncQueued((tx) => {
      writeNativeEnhancedGoalState(tx, writeCh2State, 0, Date.now());
      const supersededCount = supersedePriorEnhancedGoalsInTx(tx, {
        projectPath: projectDir,
        sessionId: 'sess-write-iso',
        family: 'write',
        targetKey: deriveEnhancedGoalTargetKey(writeCh3Ref.goalKey, 'write'),
        excludeGoalId: nativeEnhancedGoalId(writeCh3Ref),
        liveGoalIds: new Set(),
        nowMs: Date.now(),
      });
      expect(supersededCount).toBe(0);
      expect(readNativeEnhancedGoalState(tx, writeCh2Ref)?.state.stage).toBe('resource-paused');
    });

    // Regression (Minor #3): orphan owned by checkpoint.operation.sessionId is reconciled when included.
    const checkpointOrphanRef = {
      operation: {
        projectPath: projectDir,
        sessionId: 'child-checkpoint-sess',
        originalRequestId: 'req-ckpt',
      },
      goalKey: 'chapter:ckpt-orphan',
    };
    await db.transactionSyncQueued((tx) => {
      writeNativeEnhancedGoalState(
        tx,
        baseState(checkpointOrphanRef, 'write', 'tvd'),
        0,
        Date.now(),
      );
      const count = reconcileOrphanEnhancedGoalsInTx(tx, {
        projectPath: projectDir,
        sessionIds: ['parent-only-sess', 'child-checkpoint-sess'],
        liveGoalIds: new Set(),
        nowMs: Date.now(),
      });
      expect(count).toBe(1);
      const converged = readNativeEnhancedGoalState(tx, checkpointOrphanRef);
      expect(converged?.state.stage).toBe('cancelled');
      expect((converged?.state as ArchivableNativeEnhancedGoalState).archiveReason).toBe(
        'orphan-cold-reconciled',
      );
    });
  });

  it('Group 4: terminal unknown/aborted cli-observed attempts report heldTokens === 0 while preserving hasUnknown === true', async () => {
    const adapter = BetterSqliteAdapter.open(':memory:');
    cleanups.push(() => adapter.close());
    await adapter.transactionSyncQueued((tx) => applyClosurePiHostSchema(tx, 0));

    const budgetRef = 'budget:cli-observed-g4';
    const domain: PiRunBudgetBindingBlock = {
      version: 1,
      budgetRef,
      unit: 'total-tokens',
      ceilingTokens: 100_000,
      source: 'ordinary-run-plan',
      sourceRef: 'plan-g4',
      boundPolicy: {
        version: 1,
        source: 'validated-hard-model-limits',
      },
    };
    const makeHold = (observedTokens?: number) =>
      JSON.stringify({
        runBudget: {
          version: 1,
          budgetRef,
          unit: 'total-tokens',
          ceilingTokens: 100_000,
          reservedTokens: 8192,
          bound: {
            source: 'cli-observed',
            mode: 'cli-observed',
            deadlineMs: 60_000,
            maxVisibleRounds: 4,
            reservationTokens: 8192,
          },
          ...(observedTokens !== undefined ? { observedTokens } : {}),
        },
      });
    const insertAttempt = (
      tx: Parameters<Parameters<typeof adapter.transactionSyncQueued>[0]>[0],
      attemptId: string,
      status: string,
      observedTokens?: number,
    ) => {
      tx.runSync(
        `INSERT INTO closure_pi_attempts
         (attempt_id, conversation_id, task_id, phase, model_provider, model_id, carrier_attempt, status, admitted_at_ms, usage_json, outcome_json, actor)
         VALUES (?, '1', 'task-1', 'generation', 'cli-claude', 'claude-sonnet', 1, ?, ?, ?, ?, 'g4-actor')`,
        attemptId,
        status,
        Date.now(),
        observedTokens !== undefined
          ? JSON.stringify({ input: observedTokens, output: 0, totalTokens: observedTokens })
          : null,
        makeHold(observedTokens),
      );
    };

    await adapter.transactionSyncQueued((tx) => {
      insertAttempt(tx, 'att-unknown', 'unknown', 1200);
      insertAttempt(tx, 'att-aborted', 'aborted');
    });

    const terminalProjection = await adapter.transactionSyncQueued((tx) =>
      readNativeOperationUsageInTx(tx, {
        operations: [{ projectPath: '/proj', sessionId: 's4', originalRequestId: 'req-4' }],
        domains: new Map([[budgetRef, domain]]),
        qualify: () => ({
          callKey: 'dialogue',
          modelRef: { keyId: 'cli-claude', modelId: 'claude-sonnet' },
        }),
        classifyAmbiguous: () => undefined,
      }),
    );
    expect(terminalProjection.heldTokens).toBe(0);
    expect(terminalProjection.hasUnknown).toBe(true);
    expect(terminalProjection.totalTokens).toBe(1200);
    expect(terminalProjection.budgetUnits?.held).toEqual({});
    expect(terminalProjection.budgetUnits?.hasUnknown).toBe(true);
    for (const attempt of terminalProjection.byCallKey[0]!.attempts) {
      expect(attempt.heldTokens).toBe(0);
      expect(attempt.reservedTokens).toBe(8192);
    }

    const services = new PiGatewayServices(adapter);
    const dynamicTerminal = services.readDynamicRunBudgetAccounting(budgetRef);
    expect(dynamicTerminal.heldTokens).toBe(0);

    // Physically in-flight ('dispatching') attempt MUST still count toward heldTokens.
    await adapter.transactionSyncQueued((tx) => {
      insertAttempt(tx, 'att-inflight', 'dispatching');
    });
    const mixedProjection = await adapter.transactionSyncQueued((tx) =>
      readNativeOperationUsageInTx(tx, {
        operations: [{ projectPath: '/proj', sessionId: 's4', originalRequestId: 'req-4' }],
        domains: new Map([[budgetRef, domain]]),
        qualify: () => ({
          callKey: 'dialogue',
          modelRef: { keyId: 'cli-claude', modelId: 'claude-sonnet' },
        }),
        classifyAmbiguous: () => undefined,
      }),
    );
    expect(mixedProjection.heldTokens).toBe(8192);
    expect(mixedProjection.hasUnknown).toBe(true);
    expect(services.readDynamicRunBudgetAccounting(budgetRef).heldTokens).toBe(8192);
  });
});
