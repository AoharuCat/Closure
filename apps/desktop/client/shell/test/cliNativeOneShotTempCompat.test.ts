import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  CliProtocol,
  CliTurnInput,
  ModelRef,
  ResolvedModel,
  TextGenerationResponse,
} from '@closure/shared-contracts';

const state = vi.hoisted(() => ({
  projectPath: '',
  protocol: 'antigravity-cli' as ResolvedModel['protocol'],
  sessionProjectPath: '',
}));

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => state.projectPath || tmpdir() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./piDurable/fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      keyId: ref.keyId,
      modelId: ref.modelId,
      protocol: state.protocol,
      baseUrl: state.protocol === 'openai-compatible' ? 'https://fixture.local/v1' : '',
      apiKey: state.protocol === 'openai-compatible' ? 'fixture-key' : '',
      capability: 'text',
      cliExecutable: 'owned-no-process-fixture',
    }),
    handleGenerateText: () => {
      throw new Error('unexpected direct HTTP');
    },
    handleGenerateTextStream: () => {
      throw new Error('unexpected direct HTTP');
    },
  })),
);
vi.mock('../main/ipc/agentIpc/runLeaseRegistry', () => ({
  getAgentRuntime: () => ({
    getSession: () => ({ projectPath: state.sessionProjectPath }),
  }),
}));

import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import {
  addWatchedProjectDir,
  deleteSenderWatchedProjectRegistration,
  deleteWatchedProjectDir,
  registerWatchedProjectSender,
} from '@closure/shell-core/core/watchedProjectRegistry';

import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  __setNativeRoutingPortsForTest,
  runRoutedHostContextOneShot,
  runRoutedNativeOneShot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { createGenerateTextImpl } from '../main/ipc/agentIpc/generateTextAdapter';
import { runModelGenerateTextWithEnhancedFallback } from '../main/ipc/modelGatewayIpc';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { rmBestEffort } from './rmBestEffort';

const dirs: string[] = [];
const hosts: ClosureDialogueHost[] = [];
const unregisterAdapters: Array<() => void> = [];

afterEach(async () => {
  __setNativeRoutingPortsForTest(undefined);
  deleteSenderWatchedProjectRegistration(4242);
  if (state.projectPath) deleteWatchedProjectDir(state.projectPath);
  _setModelConfigDirForTest(null);
  while (hosts.length) await hosts.pop()!.close();
  while (unregisterAdapters.length) unregisterAdapters.pop()!();
  while (dirs.length) rmBestEffort(dirs.pop()!);
});

async function openFixture(protocol: ResolvedModel['protocol']) {
  const projectPath = mkdtempSync(join(tmpdir(), 'cli-oneshot-temp-'));
  dirs.push(projectPath);
  state.projectPath = projectPath;
  state.sessionProjectPath = projectPath;
  state.protocol = protocol;
  _setModelConfigDirForTest(projectPath);
  addWatchedProjectDir(projectPath);
  registerWatchedProjectSender(
    { id: 4242, once: () => undefined, isDestroyed: () => false },
    4242,
    projectPath,
  );

  const cliCalls: CliTurnInput[] = [];
  const httpCalls: GatewayDispatchCall[] = [];

  if (protocol === 'antigravity-cli' || protocol === 'claude-code-cli') {
    const cliProtocol: CliProtocol = protocol;
    unregisterAdapters.push(
      registerCliProviderAdapter({
        protocol: cliProtocol,
        capabilities: {
          text: true,
          closureTools: true,
          streaming: true,
          structuredOutput: false,
          vision: false,
          toolIsolation: 'verified',
          dynamicTools: 'live',
          roundLimit: 'provider',
          usage: 'turn',
          exactResume: false,
          thinkingLevels: [],
          outputTokenLimit: false,
        },
        discover: async () => ({
          protocol: cliProtocol,
          status: 'catalog',
          checkedAt: 1,
          models: [],
        }),
        runTurn: async (input) => {
          cliCalls.push(input);
          return {
            text: `cli-ok:${cliProtocol}`,
            usage: { promptTokens: 5, completionTokens: 6, totalTokens: 11 },
            usageComplete: true,
          };
        },
      }),
    );
  }

  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      httpCalls.push(call);
      call.native.onUsage?.({ promptTokens: 5, completionTokens: 6, totalTokens: 11 });
      return {
        model: call.payload.ref.modelId,
        text: 'http-ok',
        usage: { promptTokens: 5, completionTokens: 6, totalTokens: 11 },
      };
    },
  });

  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    actor: 'cli-temp-compat-test',
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 4000 }) },
    resolveExternalModel: (ref) => ({
      ...ref,
      protocol,
      cliExecutable: 'owned-no-process-fixture',
      baseUrl: protocol === 'openai-compatible' ? 'https://fixture.local/v1' : '',
      apiKey: protocol === 'openai-compatible' ? 'fixture-key' : '',
      capability: 'text',
    }),
    resolveExternalTurnMode: (_ref, tools) =>
      protocol === 'openai-compatible' ? undefined : tools ? 'closure-tools' : 'text-only',
    qualifyExternalTurn: () => undefined,
  });
  hosts.push(host);
  __setNativeRoutingPortsForTest(host.ports);

  return { projectPath, host, cliCalls, httpCalls };
}

describe('CLI-native one-shot temperature and advisory control compatibility', () => {
  it.each(['antigravity-cli', 'claude-code-cli'] as const)(
    'strips advisory temperature, maxTokens, and cacheControl on %s for model:generate-text / inline AI calls',
    async (protocol) => {
      const { cliCalls } = await openFixture(protocol);
      const response = await runModelGenerateTextWithEnhancedFallback(
        {
          ref: { keyId: 'cli-key', modelId: 'cli-model' },
          request: {
            model: 'cli-model',
            messages: [{ role: 'user', content: 'Polish this paragraph.' }],
            temperature: 0.7,
            maxTokens: 1024,
            cacheControl: true,
          },
        },
        4242,
        { readConfig: () => ({ keys: [] }) },
      );

      expect(response.text).toBe(`cli-ok:${protocol}`);
      expect(cliCalls).toHaveLength(1);
      expect(cliCalls[0].generation?.temperature).toBeUndefined();
      expect(cliCalls[0].generation?.cacheControl).toBeUndefined();
      expect(cliCalls[0].maxOutputTokens).toBeUndefined();
    },
  );

  it('preserves temperature and maxTokens for HTTP API providers via model:generate-text', async () => {
    const { httpCalls } = await openFixture('openai-compatible');
    const response = await runRoutedHostContextOneShot(
      {
        ref: { keyId: 'http-key', modelId: 'gpt-fixture' },
        request: {
          model: 'gpt-fixture',
          messages: [{ role: 'user', content: 'Expand this beat.' }],
          temperature: 0.7,
          maxTokens: 1024,
        },
      },
      4242,
    );

    expect(response.text).toBe('http-ok');
    expect(httpCalls).toHaveLength(1);
    expect(httpCalls[0].payload.request.temperature).toBe(0.7);
    expect(httpCalls[0].payload.request.maxTokens).toBe(1024);
  });

  it('strips advisory temperature and maxTokens on CLI-native for agent-generate one-shots', async () => {
    const { cliCalls } = await openFixture('antigravity-cli');
    const generateText = createGenerateTextImpl();
    const response = await generateText(
      {
        ref: { keyId: 'cli-key', modelId: 'cli-model' },
        request: {
          model: 'cli-model',
          sessionId: 'sess-1',
          messages: [{ role: 'user', content: 'Generate session title.' }],
          temperature: 0.2,
          maxTokens: 256,
          cacheControl: true,
        },
      },
      new AbortController().signal,
    );

    expect(response.text).toBe('cli-ok:antigravity-cli');
    expect(cliCalls).toHaveLength(1);
    expect(cliCalls[0].generation?.temperature).toBeUndefined();
    expect(cliCalls[0].generation?.cacheControl).toBeUndefined();
    expect(cliCalls[0].maxOutputTokens).toBeUndefined();
  });

  it('keeps strict rejection when an explicit temperature is authored on runRoutedNativeOneShot', async () => {
    const { projectPath, cliCalls } = await openFixture('claude-code-cli');
    await expect(
      runRoutedNativeOneShot({
        projectPath,
        source: 'explicit-temp-check',
        invocationKey: 'explicit-temp-1',
        attempt: 1,
        modelRef: { keyId: 'cli-key', modelId: 'cli-model' },
        system: undefined,
        history: undefined,
        user: 'Strict temperature test',
        generation: { temperature: 0.2 },
        origin: undefined,
      }),
    ).rejects.toThrow('cli-native-temperature-unsupported');
    expect(cliCalls).toHaveLength(0);
  });
});
