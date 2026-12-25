// Actual native resolver/accounting transaction; provider/config/process/auth wholly mocked.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { setTaskSlotResolver } from '@closure/desktop-agent';
import type { PiNativeToolCall, PiNativeToolSpec, ModelRef } from '@closure/shared-contracts';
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
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
const hosts: ClosureDialogueHost[] = [],
  done: Array<() => void> = [];
afterEach(async () => {
  for (const release of done.splice(0)) release();
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
});
vi.mock('@closure/storage-engine/db', async (original) => {
  const actual = await original<typeof import('@closure/storage-engine/db')>();
  return {
    ...actual,
    closeDb: vi.fn(),
    getDb: () => {
      throw new Error('unowned machine database');
    },
  };
});
async function waitCurrent(call: GatewayDispatchCall, waiting: Promise<void>) {
  const signal = call.signal;
  if (!signal) throw new Error('missing native cancellation');
  signal.throwIfAborted();
  let rejectAbort!: (reason: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  const onAbort = () => rejectAbort(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([waiting, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};
it.each(['completed', 'stopped'] as const)(
  'resolves actual root-to-grandchild ancestry and only the selected native task usage when %s',
  async (terminal) => {
    const root = mkdtempSync(path.join(tmpdir(), 'workbench-view-'));
    saveProject(root, createEmptyProjectDocument('Owned selected child view'));
    const ref = { keyId: 'owned', modelId: 'bounded' };
    setTaskSlotResolver(() => ref);
    const entered = deferred(),
      release = deferred(),
      abort = new AbortController();
    done.push(() => {
      release.resolve();
      abort.abort();
    });
    const spawn: PiNativeToolSpec = {
      id: 'spawn_fixture',
      description: 'Owned readonly child dispatcher',
      parametersJson: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    };
    const capture = captureNativeOperation(
      {
        projectPath: root,
        roles: {
          dispatch: {
            slot: 'dispatch',
            toolCandidates: [spawn],
            permissionMode: 'discussion',
            maxRounds: 8,
          },
        },
        runPlan: { planId: 'owned-view' },
      },
      () => ({ ceilingTokens: 1000000 }),
    );
    const childResults: unknown[] = [];
    let calls = 0;
    const counts = new Map<string, number>();
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        calls++;
        const users = call.payload.request.messages.filter((message) => message.role === 'user');
        const text = users.at(-1)?.content;
        const id = typeof text === 'string' ? text : '';
        const count = (counts.get(id) ?? 0) + 1;
        counts.set(id, count);
        if (id === 'START G') {
          entered.resolve();
          await waitCurrent(call, release.promise);
        }
        const children =
          id === 'START R' && count === 1
            ? ['A', 'B']
            : id === 'START A' && count === 1
              ? ['G']
              : [];
        return {
          model: 'bounded',
          text: children.length ? 'Dispatch exact child.' : `Finished ${id}`,
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          finishReason: children.length ? 'tool_use' : 'stop',
          ...(children.length
            ? {
                toolCalls: children.map((child) => ({
                  id: `spawn-${child}`,
                  name: spawn.id,
                  arguments: JSON.stringify({ id: child }),
                })),
              }
            : {}),
        };
      },
    });
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'owned-view-bounds',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
    });
    hosts.push(host);
    const execute = async (call: PiNativeToolCall) => {
      const child = (call.args as { id: string }).id;
      const parent = child === 'G' ? 'A' : 'R';
      const request = parent === 'R' ? 'author-root' : `child:${parent}`;
      const result = await host.ports.runNativeChild(
        {
          projectPath: root,
          childSessionId: child,
          parentSessionId: parent,
          requestId: `child:${child}`,
          role: 'same-role',
          systemPrompt: 'Readonly owned fixture',
          taskPrompt: `START ${child}`,
          permissionMode: 'discussion',
          tools: [spawn],
          maxRounds: 8,
          abort: abort.signal,
          operation: {
            ref: { projectPath: root, sessionId: parent, originalRequestId: request },
            role: 'dispatch',
            source: 'owned-view',
            invocationKey: `owned:${child}`,
            attempt: 1,
            localRoot: true,
            toolOccurrence: {
              kind: 'live-tool',
              sourceMessageId: call.sourceMessageId,
              callId: call.callId,
              callIndex: call.callIndex,
              toolName: call.toolName,
            },
          },
        },
        execute,
      );
      childResults.push({ child, result });
      if (child === 'G' && terminal === 'stopped' && result.status === 'aborted')
        return { output: 'The exact selected grandchild was stopped by the author.' };
      if (result.status !== 'completed') throw new Error(JSON.stringify(result));
      return { output: result.content };
    };
    const run = host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: 'R',
        requestId: 'author-root',
        userContent: 'START R',
        modelRef: ref,
        tools: [spawn],
        permissionMode: 'discussion',
        maxRounds: 8,
        operationCapture: capture,
        runPlan: { planId: 'owned-view' },
        abort: abort.signal,
        onEvent: () => undefined,
      },
      execute,
    );
    void run.catch(() => undefined);
    await Promise.race([
      entered.promise,
      run.then((result) => {
        throw new Error(JSON.stringify({ result, counts: [...counts], calls, childResults }));
      }),
    ]);
    const target = await host.ports.readNativeWorkbenchTarget!({
      projectPath: root,
      sessionId: 'G',
    });
    expect(target).toBeDefined();
    const view = await host.ports.readNativeWorkbenchTaskView!({
      projectPath: root,
      parentSessionId: 'R',
      sessionId: 'G',
      expectedTarget: target,
    });
    if (view.status !== 'ok') throw new Error(JSON.stringify(view));
    expect(view.view.ancestry.map((node) => node.sessionId)).toEqual(['R', 'A', 'G']);
    expect(view.view.goal).toMatchObject({ status: 'available', value: { text: 'START G' } });
    expect(view.view.current).toMatchObject({ status: 'available', value: { target } });
    expect(view.view.usage).toMatchObject({ status: 'available', value: { calls: 1 } });
    if (view.view.usage.status === 'available')
      expect(
        view.view.usage.value.attempts.every(
          (attempt) => attempt.conversationId === target!.conversationId,
        ),
      ).toBe(true);
    expect(view.view.boundary).toMatchObject({
      status: 'available',
      value: { authorities: [{ authority: null }, { authority: null }, { authority: null }] },
    });
    const nested = await host.ports.readNativeWorkbenchTaskView!({
      projectPath: root,
      parentSessionId: 'A',
      sessionId: 'G',
      expectedTarget: target,
    });
    expect(nested.status).toBe('ok');
    const foreign = await host.ports.readNativeWorkbenchTaskView!({
      projectPath: root,
      parentSessionId: 'A',
      sessionId: 'B',
    });
    expect(foreign).toMatchObject({ status: 'refused', reason: 'foreign-child' });
    if (terminal === 'stopped')
      expect(
        await host.ports.controlNativeWorkbenchTask!({ command: 'stop', target: target! }),
      ).toMatchObject({ target });
    release.resolve();
    expect(await run).toMatchObject({ status: 'completed' });
    expect(counts.get('START G')).toBe(1);
    expect(calls).toBe(6);
    const historical = await host.ports.readNativeWorkbenchTaskView!({
      projectPath: root,
      parentSessionId: 'R',
      sessionId: 'G',
      operation: target!.operation,
    });
    expect(historical.status).toBe('ok');
    if (historical.status === 'ok') {
      expect(historical.view.current.status).toBe('unavailable');
      expect(historical.view.tasks.some((task) => task.nativeState === 'terminal')).toBe(true);
      if (terminal === 'stopped')
        expect(
          historical.view.tasks.some((task) => task.terminalOutcome?.status === 'aborted'),
        ).toBe(true);
    }
  },
  30_000,
);
