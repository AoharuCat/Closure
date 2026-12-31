import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import type { PiNativeChildInput, PiNativeToolExecute } from '@closure/shared-contracts';
import { finiteHttpModelResolver } from './finiteModelResolver';

vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: vi.fn(() => {
      throw new Error('raw live model forbidden');
    }),
    handleGenerateTextStream: vi.fn(() => {
      throw new Error('raw live model forbidden');
    }),
  })),
);
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: () => {
    throw new Error('credentials forbidden');
  },
  decrypt: () => {
    throw new Error('credentials forbidden');
  },
}));

import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { createWorkflowRuntime } from '../../../../agent/src/runtime/workflow';
import { setTaskSlotResolver } from '../../../../agent/src/runtime/taskModelRouting';
import { registerBuiltinTools } from '../../../../agent/src/tool/builtin';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { closeAllDbs } from '../../../../agent/src/agent/persistence';
import { closeDb as closeShellDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { createResearchToolBudget } from '../../../../agent/src/tool/searchBoostParallel';

const ref = { keyId: 'offline-search-boost', modelId: 'offline-model' };
registerBuiltinTools();
let host: ClosureDialogueHost | undefined;
const roots: string[] = [];
function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'search-boost-host-'));
  const doc = createEmptyProjectDocument('Search boost fixture');
  saveProject(root, doc);
  doc.meta.project_id = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    localFingerprint: path.resolve(root),
    path: path.resolve(root),
  }).projectId;
  saveProject(root, doc);
  roots.push(root);
  return root;
}
afterEach(async () => {
  await host?.close();
  host = undefined;
  setTaskSlotResolver(undefined);
  setExecuteToolFn(undefined);
  closeAllDbs();
  closeShellDb();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe('installed native host child final evidence (offline model transport)', () => {
  it.each(['child', 'parent'] as const)(
    'cancels the actual %s mapping while preserving the requested cancellation scope',
    async (scope) => {
      const projectPath = project();
      const refs = ['parent', 'target', 'sibling'].map((role) => ({
        ...ref,
        modelId: `offline-cancel-${role}`,
      }));
      const gates = new Map<string, { signal: AbortSignal; release: () => void }>();
      const controllers = refs.map(() => new AbortController());
      host = await openClosureDialogueHost({
        projectPath,
        resolveExternalModel: finiteHttpModelResolver(refs),
        gateway: createGatewayModels({
          gatewayDispatch: (call) =>
            new Promise((resolve, reject) => {
              const signal = call.signal!;
              const abort = () =>
                reject(new DOMException('actual provider signal cancelled', 'AbortError'));
              const release = () => {
                signal.removeEventListener('abort', abort);
                resolve({
                  model: call.payload.ref.modelId,
                  text: 'uncancelled work completes',
                  finishReason: 'stop',
                  usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
                });
              };
              gates.set(call.payload.ref.modelId, { signal, release });
              if (signal.aborted) abort();
              else signal.addEventListener('abort', abort, { once: true });
            }),
        }),
      });
      const parentId = 'actual-cancel-parent';
      const execute = vi.fn(async () => ({ output: 'no tools expected' }));
      const parent = host.ports.runNativeTurn(
        {
          projectPath,
          sessionId: parentId,
          requestId: 'parent-active',
          userContent: 'Parent work.',
          systemPrompt: 'Offline cancellation fixture.',
          tools: [],
          toolCandidates: [],
          resolveTools: () => [],
          modelRef: refs[0],
          permissionMode: 'readonly',
          abort: controllers[0].signal,
          onEvent: () => {},
        },
        execute,
      );
      const child = (index: number, childSessionId: string) =>
        host!.ports.runNativeChild(
          {
            projectPath,
            parentSessionId: parentId,
            childSessionId,
            requestId: `${childSessionId}-active`,
            role: 'search-boost-searcher-agent',
            systemPrompt: 'Offline cancellation fixture.',
            taskPrompt: 'Independent child work.',
            tools: [],
            toolCandidates: [],
            resolveTools: () => [],
            modelRef: refs[index],
            permissionMode: 'readonly',
            abort: controllers[index].signal,
          },
          execute,
        );
      const target = child(1, 'actual-cancel-target');
      const sibling = child(2, 'actual-cancel-sibling');
      const runs = [parent, target, sibling];
      const settledRuns = Promise.allSettled(runs);
      try {
        await vi.waitFor(() => expect(gates.size).toBe(3), { timeout: 30_000 });
        const cancelled = await host.ports.cancelNativeRun({
          projectPath,
          sessionId: scope === 'child' ? 'actual-cancel-target' : parentId,
          reason: 'actual mapped scope cancellation',
        });
        expect(cancelled.cancelledConversations).toHaveLength(scope === 'child' ? 1 : 3);
        await vi.waitFor(() => expect(gates.get(refs[1].modelId)!.signal.aborted).toBe(true), {
          timeout: 30_000,
        });
        expect((await target).status).not.toBe('completed');
        if (scope === 'child') {
          expect(gates.get(refs[0].modelId)!.signal.aborted).toBe(false);
          expect(gates.get(refs[2].modelId)!.signal.aborted).toBe(false);
          gates.get(refs[0].modelId)!.release();
          gates.get(refs[2].modelId)!.release();
          expect((await parent).status).toBe('completed');
          expect((await sibling).status).toBe('completed');
        } else {
          expect(gates.get(refs[0].modelId)!.signal.aborted).toBe(true);
          expect(gates.get(refs[2].modelId)!.signal.aborted).toBe(true);
          expect((await parent).status).not.toBe('completed');
          expect((await sibling).status).not.toBe('completed');
        }
        expect(execute).not.toHaveBeenCalled();
      } finally {
        controllers.forEach((controller) => controller.abort());
        gates.forEach((gate) => gate.release());
        await settledRuns;
      }
    },
    30_000,
  );

  it('preserves final provider length and exact committed rounds on silent replay, with zero new physical/tool budget consumption', async () => {
    const projectPath = project();
    let models = 0;
    const remote = vi.fn(async () => ({
      title: 'search',
      output: 'actual snippet',
      metadata: { hits: [{ url: 'https://primary.example/', snippet: 'source' }] },
    }));
    setExecuteToolFn(remote);
    setTaskSlotResolver((slot) => (slot === 'dispatch' ? ref : undefined));
    host = await openClosureDialogueHost({
      projectPath,
      resolveExternalModel: finiteHttpModelResolver([ref]),
      gateway: createGatewayModels({
        gatewayDispatch: async (call) => {
          models++;
          return models === 1
            ? {
                model: ref.modelId,
                text: 'intermediate',
                finishReason: 'tool_use',
                toolCalls: [{ id: 'search', name: 'web_search', arguments: '{"query":"Q"}' }],
                usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
              }
            : {
                model: ref.modelId,
                text: 'actual final partial',
                finishReason: 'length',
                usage: { promptTokens: 12, completionTokens: 3, totalTokens: 15 },
              };
        },
      }),
    });
    let captured: { input: PiNativeChildInput; execute: PiNativeToolExecute } | undefined;
    const runtime = createWorkflowRuntime({
      nativeDialogue: {
        ...host.ports,
        readNativeWorkbenchPolicy: async () => 'discussion',
        runNativeChild: (input, execute) => {
          captured = { input, execute };
          return host!.ports.runNativeChild(input, execute);
        },
      },
    });
    const parent = runtime.createSession({ projectPath, agentName: 'writer', mode: 'auto' });
    const budget = createResearchToolBudget(
      'fast',
      new AbortController().signal,
      Date.now() + 60_000,
    );
    const callback = vi.fn();
    const result = await runtime.runAgentWithExplicitSystem(
      parent.id,
      'search-boost-searcher-agent',
      { brief: 'Q' },
      {
        allowedTools: ['web_search', 'web_fetch'],
        maxRounds: 6,
        onTerminal: callback,
        researchTools: { beforeExecute: budget.beforeExecute, onResult: () => {} },
      },
    );
    expect(result.content).toBe('actual final partial');
    expect(result.terminal).toMatchObject({
      status: 'stopped',
      reason: 'output-limit',
      providerStopReason: 'length',
      committedRounds: 2,
    });
    expect(callback).toHaveBeenCalledTimes(1);
    expect(models).toBe(2);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(budget.used.web_search).toBe(1);
    expect(captured).toBeDefined();
    const replayEvents = vi.fn();
    const replay = await host.ports.runNativeChild(
      { ...captured!.input, onEvent: replayEvents },
      captured!.execute,
    );
    expect(replay).toMatchObject({
      status: 'completed',
      content: 'actual final partial',
      stopReason: 'length',
      committedRounds: 2,
    });
    expect(replayEvents).not.toHaveBeenCalled();
    expect(models).toBe(2);
    expect(remote).toHaveBeenCalledTimes(1);
    expect(budget.used.web_search).toBe(1);
  });

  it('keeps an actual no-tools child unable to execute forged provider tools and refreshes an empty face', async () => {
    const projectPath = project();
    let models = 0;
    const execute = vi.fn(async () => ({ output: 'forbidden execution' }));
    const faces: string[][] = [];
    host = await openClosureDialogueHost({
      projectPath,
      resolveExternalModel: finiteHttpModelResolver([ref]),
      gateway: createGatewayModels({
        gatewayDispatch: async (call) => {
          models++;
          faces.push((call.payload.request.tools ?? []).map((tool) => tool.function.name));
          return models === 1
            ? {
                model: ref.modelId,
                text: '',
                toolCalls: [{ id: 'forged', name: 'web_search', arguments: '{"query":"Q"}' }],
                finishReason: 'tool_use',
              }
            : { model: ref.modelId, text: 'assessment without sources', finishReason: 'stop' };
        },
      }),
    });
    const result = await host.ports.runNativeChild(
      {
        projectPath,
        childSessionId: 'zero-tools',
        parentSessionId: 'offline-parent',
        role: 'search-boost-summarizer-agent',
        systemPrompt: 'Use supplied evidence only.',
        taskPrompt: 'Assess.',
        requestId: 'zero-tools-1',
        tools: [],
        toolCandidates: [],
        resolveTools: () => [],
        modelRef: ref,
        permissionMode: 'readonly',
        maxRounds: 2,
        abort: new AbortController().signal,
      },
      execute,
    );
    expect(execute).not.toHaveBeenCalled();
    expect(faces.length).toBeGreaterThan(0);
    expect(faces.every((face) => face.length === 0)).toBe(true);
    expect(result.status).toBe('completed');
  });
});
