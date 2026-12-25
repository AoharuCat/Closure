import { AsyncResource } from 'node:async_hooks';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WorkflowRuntime } from '@closure/desktop-agent';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const TEST_HOME = vi.hoisted(
  () =>
    `${process.cwd()}${process.platform === 'win32' ? '\\' : '/'}test-tmp-write-guard-${process.pid}`,
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME },
}));
vi.mock('@closure/shell-core/core/showcaseExecutionPolicy', () => ({
  isShowcaseSandboxTarget: () => false,
  resolveProjectEffectiveRatingTrack: () => ({ track: 'general', allowAdult: false }),
}));

import { installAgentIncidentBridge } from '../main/ipc/agentIncidentBridge';
import {
  classifyObservationFailureKind,
  classifyProviderFailureCategory,
  clearRuntimeIncidentListenersForTests,
  isLocalWriteGuardError,
} from '@closure/shell-core/observability/incidentSink';
import { createRuntimeIncidentInbox } from '../main/observability/runtimeIncidentInbox';
import { extractSafeCliErrorInfo } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpDiagnostics';
import {
  applyClosurePiHostSchema,
  BetterSqliteAdapter,
  ClosurePiAuthority,
  PiGatewayServices,
} from '../main/runtime/piDurable';
import {
  assertNativeOperationToolsSettledInTx,
  currentNativeToolOccurrence,
  executeNativeOperationTool,
  nativeSourceHash,
  resolveActiveDerivedSummaryOccurrenceKey,
  type NativeToolProducer,
} from '../main/runtime/piDurable/nativeOperationTool';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { nativeSettingFileMutation } from '../main/runtime/nativeChapterSourceReceipt';
import { preserveStructuredAdmissionError } from '../../../agent/src/runtime/workflow/admissionError';

const tempDirs: string[] = [];

beforeAll(() => {
  if (existsSync(TEST_HOME)) rmSync(TEST_HOME, { recursive: true, force: true });
  mkdirSync(TEST_HOME, { recursive: true });
});

afterEach(() => {
  clearRuntimeIncidentListenersForTests();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

afterAll(() => {
  if (existsSync(TEST_HOME)) rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('setting-summary detached-ALS exemption & local write-guard incident classification', () => {
  it('allows active non-uncertain setting_md_update after ALS detachment while keeping uncertain/finished/foreign/other-tool rows strictly fail-closed', async () => {
    const projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-derived-sum-'));
    tempDirs.push(projectPath);
    const otherProjectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-derived-sum-other-'));
    tempDirs.push(otherProjectPath);

    // Pre-created outside executeNativeOperationTool so callbacks run completely detached from occurrenceScope ALS.
    const detachedSocketResource = new AsyncResource('external-socket-callback');
    const runDetached = <T>(fn: () => T): T => detachedSocketResource.runInAsyncScope(fn);

    const adapter = BetterSqliteAdapter.open(':memory:');
    adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, Date.now()));
    const authority = new ClosurePiAuthority(adapter, {
      defaultActor: 'test-actor',
      defaultProjectPath: projectPath,
    });
    const services = new PiGatewayServices(adapter, {
      authority,
      actor: 'test-actor',
      projectPath,
    });

    const operation = {
      projectPath,
      sessionId: 'sess-summary-als',
      originalRequestId: 'req-summary-als',
    };
    const toolOccurrence = {
      kind: 'live-tool' as const,
      sourceMessageId: 'msg-setting-1',
      callIndex: 0,
      callId: 'call-setting-1',
      toolName: 'setting_md_update',
    };
    const params = { autoApply: true, settingId: 'world-rules', actions: [] };
    const producer: NativeToolProducer = {
      version: 1,
      operation,
      role: 'dialogue-leader',
      conversationId: '7',
      requestId: 'req-summary-als',
      invocationKey: 'inv-setting-1',
      toolId: 'setting_md_update',
      paramsHash: nativeSourceHash(params),
      manifestRevision: 'manifest-v1',
      toolOccurrence,
      lineage: [operation],
      params: params as never,
    };

    let qualifyCalls = 0;
    let shouldQualifyFail = false;

    await executeNativeOperationTool({
      adapter,
      authority,
      services,
      actor: 'test-actor',
      projectPath,
      producer,
      params: params as never,
      qualify: () => {
        qualifyCalls += 1;
        if (shouldQualifyFail) throw new Error('parent-authority-cancelled');
      },
      execute: async (ctx) => {
        const nativeCtx = currentNativeToolOccurrence()!;
        expect(nativeCtx).toBeDefined();

        // 1. Before markEffectStarted: active=true, uncertain=false -> detached ALS passes!
        runDetached(() => {
          expect(currentNativeToolOccurrence()).toBeUndefined();
          const ownKey = resolveActiveDerivedSummaryOccurrenceKey({
            projectPath,
            operation,
            toolOccurrence,
          });
          expect(ownKey).toBe(ctx.occurrenceKey);
          const beforeQualify = qualifyCalls;
          expect(() =>
            adapter.transactionSync((tx) => {
              assertNativeOperationToolsSettledInTx(tx, [operation], ownKey);
            }),
          ).not.toThrow();
          expect(qualifyCalls).toBe(beforeQualify + 1);

          // Strict mode without derivedSummaryOccurrenceKey STILL fails closed!
          expect(() =>
            adapter.transactionSync((tx) => {
              assertNativeOperationToolsSettledInTx(tx, [operation]);
            }),
          ).toThrow('native-operation-tool-effect-unknown');

          // Foreign projectPath MUST fail closed!
          expect(
            resolveActiveDerivedSummaryOccurrenceKey({
              projectPath: otherProjectPath,
              operation,
              toolOccurrence,
            }),
          ).toBeUndefined();
        });

        // 2. While uncertain=true (between markEffectStarted and recordSourceMutation) -> MUST fail closed!
        nativeCtx.markEffectStarted();
        runDetached(() => {
          expect(currentNativeToolOccurrence()).toBeUndefined();
          expect(
            resolveActiveDerivedSummaryOccurrenceKey({
              projectPath,
              operation,
              toolOccurrence,
            }),
          ).toBeUndefined();
          expect(() =>
            adapter.transactionSync((tx) => {
              assertNativeOperationToolsSettledInTx(tx, [operation], ctx.occurrenceKey);
            }),
          ).toThrow('native-operation-tool-effect-unknown');
        });

        // 3. After recordSourceMutation: active=true, uncertain=false -> detached ALS passes again!
        const settingsDir = path.join(projectPath, 'settings');
        mkdirSync(settingsDir, { recursive: true });
        const settingFile = path.join(settingsDir, 'world-rules.md');
        const beforeState = readNativeConsumedFile(settingFile, projectPath);
        writeFileSync(settingFile, '# World Rules\n\nTide clock notes.\n', 'utf8');
        const afterState = readNativeConsumedFile(settingFile, projectPath);
        const mutation = nativeSettingFileMutation(
          'world-rules',
          'settings/world-rules.md',
          beforeState.source,
          afterState.source,
        );
        await nativeCtx.recordSourceMutation(mutation);

        runDetached(() => {
          expect(currentNativeToolOccurrence()).toBeUndefined();
          const ownKey = resolveActiveDerivedSummaryOccurrenceKey({
            projectPath,
            operation,
            toolOccurrence,
          });
          expect(ownKey).toBe(ctx.occurrenceKey);
          expect(() =>
            adapter.transactionSync((tx) => {
              assertNativeOperationToolsSettledInTx(tx, [operation], ownKey);
            }),
          ).not.toThrow();

          // If parent qualify(tx) fails, detached summary MUST fail closed!
          shouldQualifyFail = true;
          expect(() =>
            adapter.transactionSync((tx) => {
              assertNativeOperationToolsSettledInTx(tx, [operation], ownKey);
            }),
          ).toThrow('parent-authority-cancelled');
          shouldQualifyFail = false;
        });

        return {
          title: 'setting_md_update',
          output: 'saved',
          metadata: {
            ok: true,
            applied: true,
            nativeChapterSourceMutation: mutation,
            nativeLeafDisposition: {
              status: 'confirmed',
              evidence: {
                kind: 'native-chapter-source-mutation',
                version: 1,
                operation,
                occurrenceKey: ctx.occurrenceKey,
                toolId: 'setting_md_update',
                paramsHash: producer.paramsHash,
                manifestRevision: producer.manifestRevision,
                mutation,
              },
            },
          },
        };
      },
    });

    // 4. After execute finishes (cleaned up in finally): orphaned dispatching row MUST fail closed!
    adapter.transactionSync((tx) => {
      tx.runSync(
        "UPDATE closure_pi_occurrences SET status='dispatching' WHERE tool_id='setting_md_update'",
      );
    });
    runDetached(() => {
      expect(
        resolveActiveDerivedSummaryOccurrenceKey({
          projectPath,
          operation,
          toolOccurrence,
        }),
      ).toBeUndefined();
      expect(() =>
        adapter.transactionSync((tx) => {
          assertNativeOperationToolsSettledInTx(tx, [operation]);
        }),
      ).toThrow('native-operation-tool-effect-unknown');
    });

    // 5. Ordinary write tool (scene_graph_update) is NEVER exempted by derived summary registry!
    const otherOp = {
      projectPath,
      sessionId: 'sess-normal-write',
      originalRequestId: 'req-normal-write',
    };
    const otherToolOcc = {
      kind: 'live-tool' as const,
      sourceMessageId: 'msg-sg-1',
      callIndex: 0,
      callId: 'call-sg-1',
      toolName: 'scene_graph_update',
    };
    const sgParams = { autoApply: true, actions: [] };
    await executeNativeOperationTool({
      adapter,
      authority,
      services,
      actor: 'test-actor',
      projectPath,
      producer: {
        version: 1,
        operation: otherOp,
        role: 'dialogue-leader',
        conversationId: '8',
        requestId: 'req-normal-write',
        invocationKey: 'inv-sg-1',
        toolId: 'scene_graph_update',
        paramsHash: nativeSourceHash(sgParams),
        manifestRevision: 'manifest-v1',
        toolOccurrence: otherToolOcc,
        lineage: [otherOp],
        params: sgParams as never,
      },
      params: sgParams as never,
      qualify: () => {},
      execute: async (ctx) => {
        runDetached(() => {
          expect(
            resolveActiveDerivedSummaryOccurrenceKey({
              projectPath,
              operation: otherOp,
              toolOccurrence: otherToolOcc,
            }),
          ).toBeUndefined();
          expect(() =>
            adapter.transactionSync((tx) => {
              assertNativeOperationToolsSettledInTx(tx, [otherOp], ctx.occurrenceKey);
            }),
          ).toThrow('native-operation-tool-effect-unknown');
        });
        return {
          title: 'scene_graph_update',
          output: 'no-op',
          isError: true,
          metadata: {
            ok: false,
            applied: false,
            nativeLeafDisposition: { status: 'failed-no-effect' },
          },
        };
      },
    });

    adapter.close();
  });

  it('stops classifying local write-guard errors as provider and suppresses duplicate dialogue Tier-D cards', () => {
    const unknownEffectMsg =
      'model request admission denied: run-budget-native-operation-tool-effect-unknown';
    const unsettledSourceMsg =
      'model request admission denied: native-chapter-source-occurrence-unsettled';

    expect(isLocalWriteGuardError(unknownEffectMsg)).toBe(true);
    expect(isLocalWriteGuardError(unsettledSourceMsg)).toBe(true);
    expect(isLocalWriteGuardError('HTTP 401 unauthorized')).toBe(false);

    expect(classifyProviderFailureCategory(undefined, unknownEffectMsg)).toBeNull();
    expect(classifyProviderFailureCategory(undefined, unsettledSourceMsg)).toBeNull();
    expect(classifyProviderFailureCategory('budget', unknownEffectMsg)).toBeNull();
    expect(classifyObservationFailureKind({ errorMessage: unknownEffectMsg })).toBe('bug');

    const streamEvents: Array<Record<string, unknown>> = [];
    const inbox = createRuntimeIncidentInbox();
    const projectPath = path.resolve('/tmp/closure-write-guard-incident');
    const mockRuntime = {
      getSession: () => undefined,
      listSessions: () => ({ sessions: [] }),
    } as unknown as WorkflowRuntime;

    const bridge = installAgentIncidentBridge({
      getRuntime: () => mockRuntime,
      isProjectLeaderRunActive: () => false,
      emitStreamEvent: (payload) => streamEvents.push(payload),
      inbox,
      useIsolatedCoordinator: true,
    });
    try {
      // Local write-guard errors on main dialogue stream must NOT emit duplicate Tier-D provider cards!
      bridge.agentHooks.onDialogueStreamError?.({
        projectPath,
        sessionId: 'sess-1',
        errorMessage: unknownEffectMsg,
      });
      bridge.agentHooks.onDialogueStreamError?.({
        projectPath,
        sessionId: 'sess-1',
        errorMessage: unsettledSourceMsg,
      });
      expect(streamEvents).toHaveLength(0);
      expect(inbox.getPendingSummaryForSession(projectPath, 'sess-1').incidentIds).toEqual([]);

      // Real provider auth error on dialogue stream MUST still emit a dialogue Tier-D card.
      bridge.agentHooks.onDialogueStreamError?.({
        projectPath,
        sessionId: 'sess-1',
        errorMessage: 'HTTP 401 unauthorized invalid api key',
      });
      expect(streamEvents).toHaveLength(1);
      expect(streamEvents[0]).toMatchObject({
        type: 'runtime_incident_card',
        card: { subsystem: 'dialogue', category: 'auth', tier: 'D' },
      });

      // Background task local write-guard failure still emits as task_failed (never provider).
      const bgEmitted = bridge.agentHooks.onBgTaskFailed?.({
        projectPath,
        parentSessionId: 'sess-1',
        taskId: 'bg-task-1',
        role: 'researcher',
        error: unknownEffectMsg,
        autoResumeCount: 1,
      });
      expect(bgEmitted).toBe(true);
    } finally {
      bridge.dispose();
    }
  });

  it('preserves structured admission code from bare runNativeTurn error for extractSafeCliErrorInfo', () => {
    const bare = new Error(
      'model request admission denied: run-budget-native-operation-tool-effect-unknown',
    );
    const preserved = preserveStructuredAdmissionError(bare);
    expect(preserved).toBeInstanceOf(Error);
    expect((preserved as Error).name).toBe('ModelAdmissionDeniedError');
    expect((preserved as { code?: string }).code).toBe(
      'model-admission-denied:run-budget-native-operation-tool-effect-unknown',
    );
    const diag = extractSafeCliErrorInfo(preserved);
    expect(diag).toMatchObject({
      errorCode: 'model-admission-denied:run-budget-native-operation-tool-effect-unknown',
      failureKind: 'model-admission',
      stage: 'admission',
    });
  });
});
