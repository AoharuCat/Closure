// Actual native intake/model/owned tool/configured child/budget witness. Provider/config/process/auth fully mocked.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { setTaskSlotResolver } from '@closure/desktop-agent';
import type {
  ModelRef,
  PiNativeToolSpec,
  PiNativeLiveToolOccurrence,
} from '@closure/shared-contracts';
vi.mock('@closure/storage-engine/db', async (original) => {
  const actual = await original<typeof import('@closure/storage-engine/db')>();
  return {
    ...actual,
    closeDb: () => undefined,
    getDb: () => {
      throw new Error('unexpected machine DB use');
    },
  };
});
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('unexpected image');
    },
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'http://owned.invalid',
      apiKey: 'offline',
      capability: 'text',
    }),
    handleGenerateText: () => {
      throw new Error('unexpected provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected provider');
    },
  })),
);
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
const hosts: ClosureDialogueHost[] = [],
  cleanup: Array<() => void> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0)) done();
  while (hosts.length) await hosts.pop()!.close();
  setTaskSlotResolver(undefined);
});
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
it('qualifies only the actual continuing original-task tool after a durable author supplement', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'workbench-tool-source-'));
  saveProject(root, createEmptyProjectDocument('Owned continuing source'));
  const ref = { keyId: 'owned', modelId: 'bounded' };
  setTaskSlotResolver(() => ref);
  const entered = deferred(),
    release = deferred(),
    abort = new AbortController();
  cleanup.push(() => {
    release.resolve();
    abort.abort();
  });
  const events: unknown[] = [];
  let calls = 0,
    children = 0;
  const tool: PiNativeToolSpec = {
    id: 'owned_dispatch',
    description: 'Owned readonly dispatch',
    parametersJson: { type: 'object', properties: {} },
  };
  const capture = captureNativeOperation(
    {
      projectPath: root,
      roles: {
        dispatch: {
          slot: 'dispatch',
          permissionMode: 'discussion',
          toolCandidates: [],
          maxRounds: 5,
        },
      },
      runPlan: { planId: 'owned-plan' },
    },
    () => ({ ceilingTokens: 1000000 }),
  );
  const gateway = createGatewayModels({
    gatewayDispatch: async () => {
      calls++;
      if (calls === 1) {
        entered.resolve();
        await release.promise;
        return {
          model: 'bounded',
          text: 'Original answer.',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          finishReason: 'stop',
        };
      }
      if (calls === 2)
        return {
          model: 'bounded',
          text: 'Read the child for this exact supplement.',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          finishReason: 'tool_use',
          toolCalls: [{ id: 'dispatch', name: tool.id, arguments: '{}' }],
        };
      return {
        model: 'bounded',
        text: calls === 3 ? 'Real child answer.' : 'Original task supplement finished.',
        usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        finishReason: 'stop',
      };
    },
  });
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'owned-finite-continuation',
    contextWindow: 32768,
    maxOutputTokens: 4096,
  });
  const host = await openClosureDialogueHost({
    projectPath: root,
    gateway,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
  hosts.push(host);
  const operation = {
    projectPath: root,
    sessionId: 'R',
    originalRequestId: 'genuine-original-task',
  };
  const run = host.ports.runNativeTurn(
    {
      projectPath: root,
      sessionId: 'R',
      requestId: operation.originalRequestId,
      userContent: 'Read the notes.',
      permissionMode: 'discussion',
      modelRef: ref,
      tools: [tool],
      operationCapture: capture,
      runPlan: { planId: 'owned-plan' },
      maxRounds: 5,
      abort: abort.signal,
      onEvent: (event) => {
        events.push(event);
      },
    },
    async (call) => {
      const occurrence: PiNativeLiveToolOccurrence = {
        kind: 'live-tool',
        sourceMessageId: call.sourceMessageId,
        callId: call.callId,
        callIndex: call.callIndex,
        toolName: call.toolName,
      };
      await expect(
        host.ports.readNativeOperationRoleToolCandidates!({
          operation,
          role: 'dispatch',
          toolOccurrence: { ...occurrence, callId: 'foreign-call' },
        }),
      ).rejects.toThrow();
      expect(
        await host.ports.readNativeOperationRoleToolCandidates!({
          operation,
          role: 'dispatch',
          toolOccurrence: occurrence,
        }),
      ).toEqual([]);
      const child = await host.ports.runNativeChild(
        {
          projectPath: root,
          childSessionId: 'actual-child',
          parentSessionId: 'R',
          requestId: 'actual-child-request',
          role: 'readonly-child',
          systemPrompt: 'Read only.',
          taskPrompt: 'Use the precise supplemental instruction.',
          permissionMode: 'discussion',
          tools: [],
          maxRounds: 5,
          abort: abort.signal,
          operation: {
            ref: operation,
            role: 'dispatch',
            source: 'owned-child',
            invocationKey: 'actual-child-dispatch',
            attempt: 1,
            localRoot: true,
            toolOccurrence: occurrence,
          },
        },
        async () => {
          throw new Error('no child tools');
        },
      );
      if (child.status !== 'completed') throw new Error(JSON.stringify(child));
      children++;
      return { output: child.content };
    },
  );
  void run.catch(() => undefined);
  await Promise.race([
    entered.promise,
    run.then((result) => {
      throw new Error(JSON.stringify(result));
    }),
  ]);
  const target = await host.ports.readNativeWorkbenchTarget!({ projectPath: root, sessionId: 'R' });
  expect(target).toBeDefined();
  const input = {
    id: 'real-supplement',
    target: target!,
    text: 'Ask a readonly child about only this ending.',
  };
  await host.ports.sendNativeWorkbenchMessage!(input);
  release.resolve();
  const result = await run;
  if (result.status !== 'completed') throw new Error(JSON.stringify({ result, calls, children }));
  if (children !== 1) throw new Error(JSON.stringify({ result, calls, children, events }));
  expect(calls).toBe(4);
  expect(await host.ports.readNativeWorkbenchMessage!(input)).toMatchObject({ state: 'responded' });
  const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
  });
  try {
    const attempts = db
      .prepare(
        "SELECT task_id,outcome_json FROM closure_pi_attempts WHERE conversation_id=? AND phase='generation' AND status='settled' ORDER BY rowid",
      )
      .all(target!.conversationId) as { task_id: string; outcome_json: string }[];
    const inputOrigin = attempts
      .map((row) => JSON.parse(row.outcome_json).workbenchInputOrigin)
      .filter(Boolean);
    expect(inputOrigin.length).toBeGreaterThan(0);
    expect(
      inputOrigin.every((origin) => origin.originalRequestId === operation.originalRequestId),
    ).toBe(true);
  } finally {
    db.close();
  }
}, 30_000);
