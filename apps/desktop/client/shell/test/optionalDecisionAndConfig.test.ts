import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONTENT_RATING_RUBRIC_VERSION,
  DEFAULT_DECISION_ROUTING_CONFIG,
  FLAGSHIP_LOCKED_STAGES,
  WORKSPACE_DIRECTORY_NAME,
  type LintFullReport,
  type ModelConfig,
} from '@closure/shared-contracts';
import {
  LOCAL_LLAMA_RESOURCES_CHANNELS,
  OPENROUTER_CHANNELS,
} from '@closure/shared-contracts/contracts/channels';
import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';
import { rmBestEffort } from './rmBestEffort';

const {
  ipcMainHandlers,
  ipcMainHandle,
  ipcRenderer,
  exposeInMainWorld,
  showOpenDialog,
  safeStorage,
  projectLintReportForL2,
  resolveTaskModel,
  assignmentThinkingControl,
  assignmentFallbackChain,
  runRoutedNativeOneShot,
  resolveOrdinaryRunPlan,
  assertSafePath,
  allowPath,
  warn,
  info,
  error,
} = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const mainFrame = { id: 1, url: 'app://renderer/index.html' };
  const mainEvent = {
    sender: { id: 1, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  };
  return {
    ipcMainHandlers: handlers,
    ipcMainHandle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, (event?: unknown, ...rest: unknown[]) => {
        const normalized =
          event && typeof event === 'object' && ('sender' in event || 'senderFrame' in event)
            ? event
            : mainEvent;
        return fn(normalized, ...rest);
      });
    }),
    ipcRenderer: {
      invoke: vi.fn(),
      on: vi.fn(),
      send: vi.fn(),
      removeListener: vi.fn(),
    },
    exposeInMainWorld: vi.fn(),
    showOpenDialog: vi.fn(),
    safeStorage: {
      isEncryptionAvailable: vi.fn(() => true),
      getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
      encryptString: vi.fn((value: string) => Buffer.from(`v10${value}`)),
      decryptString: vi.fn((buf: Buffer) => buf.toString('utf8').slice(3)),
    },
    projectLintReportForL2: vi.fn(),
    resolveTaskModel: vi.fn(),
    assignmentThinkingControl: vi.fn(() => undefined),
    assignmentFallbackChain: vi.fn(() => undefined),
    runRoutedNativeOneShot: vi.fn(),
    resolveOrdinaryRunPlan: vi.fn(),
    assertSafePath: vi.fn(),
    allowPath: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
  };
});

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: () => path.join(os.tmpdir(), 'closure-s4-test-userdata'),
  },
  ipcMain: { handle: ipcMainHandle },
  ipcRenderer,
  contextBridge: { exposeInMainWorld },
  webUtils: { getPathForFile: vi.fn() },
  dialog: { showOpenDialog },
  safeStorage,
}));

vi.mock('@closure/storage-engine/db', () => ({
  getDb: vi.fn(),
  closeDb: vi.fn(),
  isDbOpen: () => false,
}));

vi.mock('../main/db/vectorRebuild', () => ({
  rebuildRegisteredVectorSources: vi.fn(async () => ({
    registeredWorks: 0,
    originalUnits: 0,
    gaps: 0,
    payloads: 0,
  })),
}));

vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn, info, error }),
}));

vi.mock('@closure/shell-core/core/pathGuard', () => ({
  assertSafePath,
  assertWritableSafePath: assertSafePath,
  allowPath,
  allowReadableStaticRoot: vi.fn(),
}));

vi.mock('@closure/desktop-agent', () => ({
  getLintEngine: vi.fn(),
  aggregateFullReport: vi.fn(),
  writeLintChapterLedger: vi.fn(async () => true),
  projectLintReportForL2,
  resolveTaskModel,
  assignmentThinkingControl,
  assignmentFallbackChain,
}));

vi.mock('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting', () => ({
  runRoutedNativeOneShot,
  deriveOneShotRequestId: (input: { source: string; invocationKey: string; attempt: number }) =>
    `oneshot:${input.source}:${input.invocationKey}#${input.attempt}`,
  mapThinkingControlToNative: (thinking?: { level: string }) =>
    thinking?.level === 'custom' ? undefined : thinking?.level,
  oneShotResultToTextResponse: (result: unknown) => result,
}));

vi.mock('../main/runtime/piDurable/dialogueHostRegistry', () => ({
  resolveOrdinaryRunPlan,
  captureNativeOperationForAuthor: vi.fn(),
}));

import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { registerConfigIpc } from '../main/ipc/configIpc';
import { updateModelConfigFromMain } from '../main/config/modelConfigWriters';
import { registerLintIpc } from '../main/ipc/lintIpc';
import { LocalLlamaError } from '@closure/shell-core/model/localLlama/catalog';
import {
  createOptionalDecisionRunner,
  setOptionalDecisionLocalRuntimeResolver,
} from '@closure/pi-runtime-host/model/optionalDecisionRunner';
import { exposedDesktopApi } from '../preload/index';

function makeFakeSender() {
  const emitter = new EventEmitter();
  const mainFrame = { isDestroyed: () => false };
  return Object.assign(emitter, { id: 1, mainFrame, isDestroyed: () => false });
}

function makeFakeMainFrameEvent() {
  const sender = makeFakeSender();
  return { sender, senderFrame: sender.mainFrame };
}

function makeSampleLintReport(): LintFullReport {
  return {
    chapters: [],
    generatedAt: '2026-11-14T10:00:00.000Z',
    stats: {
      chapters: 1,
      total: 2,
      high: 0,
      medium: 2,
      low: 0,
      densityIssues: 0,
    },
  };
}

describe('Slice S4: configIpc persistence, optionalDecisionRunner, lintIpc acceleration, preload exposure', () => {
  let tempRoot: string;
  let modelDir: string;
  let projectDir: string;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    ipcMainHandlers.clear();
    ipcMainHandle.mockClear();
    ipcRenderer.invoke.mockReset();
    ipcRenderer.on.mockReset();
    ipcRenderer.removeListener.mockReset();
    projectLintReportForL2.mockReset();
    resolveTaskModel.mockReset();
    runRoutedNativeOneShot.mockReset();
    resolveOrdinaryRunPlan.mockReset();
    assertSafePath.mockReset();
    setOptionalDecisionLocalRuntimeResolver(undefined);

    tempRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-s4-suite-'));
    modelDir = path.join(tempRoot, 'model');
    projectDir = path.join(tempRoot, 'project');
    mkdirSync(modelDir, { recursive: true });
    mkdirSync(path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'lint'), { recursive: true });

    safeStorage.isEncryptionAvailable.mockReturnValue(true);
    safeStorage.encryptString.mockImplementation((value: string) => Buffer.from(`v10${value}`));
    safeStorage.decryptString.mockImplementation((buf: Buffer) => buf.toString('utf8').slice(3));

    _setModelConfigDirForTest(modelDir);
    registerConfigIpc();
    registerLintIpc();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setOptionalDecisionLocalRuntimeResolver(undefined);
    _setModelConfigDirForTest(null);
    rmBestEffort(tempRoot);
  });

  it('round-trips decisionRouting, tagged-direct enhancedGeneration fields, and openrouter-decisions key secrets', async () => {
    const saveModel = ipcMainHandlers.get('config:save-model')!;
    const loadModel = ipcMainHandlers.get('config:load-model')!;

    const initialConfig: ModelConfig = {
      keys: [
        {
          id: 'openrouter-dec',
          name: 'OpenRouter Decisions',
          protocol: 'openai-compatible',
          apiKey: 'sk-or-v1-secret-token',
          decision: {
            backend: 'openrouter-decisions',
            endpoint: 'https://openrouter.ai/api/v1/decisions',
          },
          models: [
            {
              id: 'liquid/lfm-3b-decision',
              capability: 'decision',
              alias: 'LFM 3B Decision',
              enabled: true,
            },
          ],
        },
        {
          id: 'direct-writer',
          name: 'Direct Writer',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-writer-secret',
          models: [
            {
              id: 'deepseek-chat',
              capability: 'text',
              alias: 'DeepSeek Chat',
              enabled: true,
            },
          ],
        },
      ],
      enhancedGeneration: {
        manualEnabled: true,
        sexAuto: { enabled: true, threshold: 'S3' },
        violenceAuto: { enabled: false, threshold: 'V3' },
        executionMode: 'tagged-direct',
        classifier: { keyId: 'openrouter-dec', modelId: 'liquid/lfm-3b-decision' },
        directModel: { keyId: 'direct-writer', modelId: 'deepseek-chat' },
        r18TagDirectTrigger: false,
        postGenerationTagging: true,
        safetyRefusalFallback: false,
        refusalSameModelRetries: 1,
        taggedRetry: { enabled: false },
        tvdModel: { mode: 'original' },
        rubricVersion: CONTENT_RATING_RUBRIC_VERSION,
      },
      decisionRouting: {
        defaultModel: { keyId: 'openrouter-dec', modelId: 'liquid/lfm-3b-decision' },
        lintClassify: { enabled: true },
        retrievalTriage: {
          enabled: true,
          model: { keyId: 'openrouter-dec', modelId: 'liquid/lfm-3b-decision' },
        },
        worldGrounding: { enabled: false },
        visionTriage: { enabled: true },
      },
    };

    await saveModel({}, initialConfig);

    expect(existsSync(path.join(modelDir, 'decision-routing.yaml'))).toBe(true);
    expect(existsSync(path.join(modelDir, 'enhanced-generation.yaml'))).toBe(true);
    const rawKeyFile = readFileSync(path.join(modelDir, 'keys', 'openrouter-dec.yaml'), 'utf8');
    expect(rawKeyFile).not.toContain('sk-or-v1-secret-token');

    const redacted = (await loadModel({})) as ModelConfig;
    expect(redacted.keys.find((k) => k.id === 'openrouter-dec')?.apiKey).toBe('');
    expect(redacted.decisionRouting).toEqual(initialConfig.decisionRouting);
    expect(redacted.enhancedGeneration).toEqual(initialConfig.enhancedGeneration);

    const diskConfig = readModelConfigFromDisk();
    expect(diskConfig.keys.find((k) => k.id === 'openrouter-dec')?.apiKey).toBe(
      'sk-or-v1-secret-token',
    );

    // Legacy caller save omitting decisionRouting & sending redacted apiKey='' preserves both!
    const legacyCallerPayload: ModelConfig = {
      keys: redacted.keys,
    };
    await saveModel({}, legacyCallerPayload);

    const afterLegacySave = readModelConfigFromDisk();
    expect(afterLegacySave.decisionRouting).toEqual(initialConfig.decisionRouting);
    expect(afterLegacySave.enhancedGeneration).toEqual(initialConfig.enhancedGeneration);
    expect(afterLegacySave.keys.find((k) => k.id === 'openrouter-dec')?.apiKey).toBe(
      'sk-or-v1-secret-token',
    );
  });

  it('allows unconfigured decisionRouting saves with 0 issues, rejects broken ModelRefs, and supports updateModelConfigFromMain', async () => {
    const saveModel = ipcMainHandlers.get('config:save-model')!;
    const applyPreset = ipcMainHandlers.get('taskPresets:apply')!;
    const savePreset = ipcMainHandlers.get('taskPresets:save')!;

    await saveModel({}, {
      keys: [
        {
          id: 'text-key',
          name: 'Text Key',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-text',
          models: [{ id: 'gpt-4.1', capability: 'text', alias: 'GPT-4.1', enabled: true }],
        },
      ],
      taskModels: {
        'review-judge': { keyId: 'text-key', modelId: 'gpt-4.1' },
      },
      pools: {
        council: [{ keyId: 'text-key', modelId: 'gpt-4.1' }],
      },
      decisionRouting: {
        ...DEFAULT_DECISION_ROUTING_CONFIG,
        lintClassify: { enabled: true },
        retrievalTriage: { enabled: false },
      },
    } satisfies ModelConfig);

    expect(savePreset({}, { name: 'editorial-preset' })).toEqual({ ok: true });
    expect(applyPreset({}, { name: 'editorial-preset' })).toEqual({ ok: true });
    expect(readModelConfigFromDisk().activePreset).toBe('editorial-preset');

    const updated = updateModelConfigFromMain((current) => ({
      ...current,
      keys: [
        ...current.keys,
        {
          id: 'local-h2o',
          name: 'Local H2O-Lightning-4B',
          protocol: 'openai-compatible',
          apiKey: '',
          decision: {
            backend: 'llama-systemone',
            endpoint: 'http://127.0.0.1:38451/v1/systemone',
          },
          models: [
            {
              id: 'h2o-lightning-4b',
              capability: 'decision',
              alias: 'H2O Lightning 4B',
              enabled: true,
            },
          ],
        },
      ],
      decisionRouting: {
        ...(current.decisionRouting ?? DEFAULT_DECISION_ROUTING_CONFIG),
        defaultModel: { keyId: 'local-h2o', modelId: 'h2o-lightning-4b' },
      },
    }));

    expect(updated.decisionRouting?.defaultModel).toEqual({
      keyId: 'local-h2o',
      modelId: 'h2o-lightning-4b',
    });
    expect(updated.pools).toEqual({
      council: [{ keyId: 'text-key', modelId: 'gpt-4.1' }],
    });
    expect(updated.activePreset).toBe('editorial-preset');

    await expect(
      saveModel(
        {},
        {
          keys: updated.keys,
          decisionRouting: {
            defaultModel: { keyId: 'non-existent-key', modelId: 'missing' },
          },
        },
      ),
    ).rejects.toThrow();
  });

  it('hard-locks all 5 flagship literary & creative stages with flagship-locked reason and zero I/O', async () => {
    const fetchSpy = vi.fn();
    const readConfigSpy = vi.fn();
    const runner = createOptionalDecisionRunner({
      readModelConfig: readConfigSpy,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    for (const lockedStage of FLAGSHIP_LOCKED_STAGES) {
      const outcome = await runner({
        stage: lockedStage,
        input: [{ type: 'text', text: '文学章节正文审读' }],
        questions: [{ id: 'q_0', type: 'noul', claim: '应当降级' }],
      });
      expect(outcome).toEqual({ status: 'fallback', reason: 'flagship-locked' });
    }

    expect(readConfigSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('100% silently falls back on unconfigured, stage-disabled, missing-key, local-unloaded, HTTP 500, timeout, and malformed JSON', async () => {
    const sampleInput = [{ type: 'text' as const, text: '待初筛片段' }];
    const sampleQuestions = [
      {
        id: 'q_0',
        type: 'choice' as const,
        choices: ['true_positive', 'false_positive'],
        instructions: '判定是否误报',
      },
    ];

    // 1. Unconfigured
    const unconfiguredRunner = createOptionalDecisionRunner({
      readModelConfig: () => ({ keys: [] }),
    });
    await expect(
      unconfiguredRunner({ stage: 'lintClassify', input: sampleInput, questions: sampleQuestions }),
    ).resolves.toEqual({ status: 'fallback', reason: 'unconfigured' });

    // 2. Stage disabled
    const disabledRunner = createOptionalDecisionRunner({
      readModelConfig: () => ({
        keys: [],
        decisionRouting: {
          defaultModel: { keyId: 'or', modelId: 'm1' },
          lintClassify: { enabled: false },
        },
      }),
    });
    await expect(
      disabledRunner({ stage: 'lintClassify', input: sampleInput, questions: sampleQuestions }),
    ).resolves.toEqual({ status: 'fallback', reason: 'stage-disabled' });

    // 3. Missing API key on hosted backend
    const missingKeyRunner = createOptionalDecisionRunner({
      readModelConfig: () => ({
        keys: [
          {
            id: 'or',
            name: 'OR',
            protocol: 'openai-compatible',
            apiKey: '',
            decision: {
              backend: 'openrouter-decisions',
              endpoint: 'https://openrouter.ai/api/v1/decisions',
            },
            models: [{ id: 'm1', capability: 'decision', alias: 'M1', enabled: true }],
          },
        ],
        decisionRouting: { defaultModel: { keyId: 'or', modelId: 'm1' } },
      }),
    });
    await expect(
      missingKeyRunner({
        stage: 'retrievalTriage',
        input: sampleInput,
        questions: sampleQuestions,
      }),
    ).resolves.toEqual({ status: 'fallback', reason: 'missing-key' });

    // 4. Local H2O-Lightning-4B unloaded / runtime unavailable
    const localConfig = {
      keys: [
        {
          id: 'local-h2o',
          name: 'Local H2O',
          protocol: 'openai-compatible' as const,
          apiKey: '',
          decision: {
            backend: 'llama-systemone' as const,
            endpoint: 'http://127.0.0.1:38451/v1/systemone',
          },
          models: [
            {
              id: 'h2o-lightning-4b',
              capability: 'decision' as const,
              alias: 'H2O-Lightning-4B',
              enabled: true,
            },
          ],
        },
      ],
      decisionRouting: {
        ...DEFAULT_DECISION_ROUTING_CONFIG,
        defaultModel: { keyId: 'local-h2o', modelId: 'h2o-lightning-4b' },
      },
    };

    const unloadedLocalRunner = createOptionalDecisionRunner({
      readModelConfig: () => localConfig,
      getLocalRuntime: () => undefined,
    });
    await expect(
      unloadedLocalRunner({
        stage: 'worldGrounding',
        input: sampleInput,
        questions: sampleQuestions,
      }),
    ).resolves.toEqual({ status: 'fallback', reason: 'local-runtime-unavailable' });

    const throwingLocalRunner = createOptionalDecisionRunner({
      readModelConfig: () => localConfig,
      getLocalRuntime: () => ({
        assertSelection: () => {
          throw new LocalLlamaError('runtime-unavailable');
        },
        runDecision: async () => {
          throw new LocalLlamaError('runtime-unavailable');
        },
      }),
    });
    await expect(
      throwingLocalRunner({
        stage: 'worldGrounding',
        input: sampleInput,
        questions: sampleQuestions,
      }),
    ).resolves.toEqual({
      status: 'fallback',
      reason: 'local-runtime-unavailable',
      detail: 'runtime-unavailable',
    });

    // 5. HTTP 500
    const hostedConfig = {
      keys: [
        {
          id: 'or',
          name: 'OpenRouter',
          protocol: 'openai-compatible' as const,
          apiKey: 'sk-or-valid',
          decision: {
            backend: 'openrouter-decisions' as const,
            endpoint: 'https://openrouter.ai/api/v1/decisions',
          },
          models: [{ id: 'm1', capability: 'decision' as const, alias: 'M1', enabled: true }],
        },
      ],
      decisionRouting: {
        ...DEFAULT_DECISION_ROUTING_CONFIG,
        defaultModel: { keyId: 'or', modelId: 'm1' },
      },
    };

    const http500Runner = createOptionalDecisionRunner({
      readModelConfig: () => hostedConfig,
      fetchImpl: (async () =>
        new Response('Internal Server Error', { status: 500 })) as typeof fetch,
    });
    await expect(
      http500Runner({ stage: 'visionTriage', input: sampleInput, questions: sampleQuestions }),
    ).resolves.toEqual({
      status: 'fallback',
      reason: 'http-error',
      detail: 'http-status-500',
    });

    // 6. Timeout
    const timeoutRunner = createOptionalDecisionRunner({
      readModelConfig: () => hostedConfig,
      fetchImpl: ((_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new Error('aborted'));
          });
        })) as typeof fetch,
    });
    await expect(
      timeoutRunner({
        stage: 'lintClassify',
        input: sampleInput,
        questions: sampleQuestions,
        timeoutMs: 25,
      }),
    ).resolves.toEqual({
      status: 'fallback',
      reason: 'timeout',
    });

    // 7. Malformed response JSON
    const malformedRunner = createOptionalDecisionRunner({
      readModelConfig: () => hostedConfig,
      fetchImpl: (async () => new Response('{broken-json', { status: 200 })) as typeof fetch,
    });
    await expect(
      malformedRunner({ stage: 'lintClassify', input: sampleInput, questions: sampleQuestions }),
    ).resolves.toEqual({
      status: 'fallback',
      reason: 'invalid-response',
      detail: 'response-json-invalid',
    });
  });

  it('parses valid openrouter-decisions and owned llama-systemone responses cleanly', async () => {
    const openrouterRunner = createOptionalDecisionRunner({
      readModelConfig: () => ({
        keys: [
          {
            id: 'or',
            name: 'OpenRouter',
            protocol: 'openai-compatible',
            apiKey: 'sk-or-live',
            decision: {
              backend: 'openrouter-decisions',
              endpoint: 'https://openrouter.ai/api/v1/decisions',
            },
            models: [
              { id: 'or/dec-model', capability: 'decision', alias: 'OR Dec', enabled: true },
            ],
          },
        ],
        decisionRouting: {
          defaultModel: { keyId: 'or', modelId: 'or/dec-model' },
        },
      }),
      fetchImpl: (async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        expect(headers.Authorization).toBe('Bearer sk-or-live');
        return new Response(
          JSON.stringify({
            answers: {
              q_0: {
                type: 'choice',
                value: 'false_positive',
                probabilities: { true_positive: 0.1, false_positive: 0.9 },
              },
            },
            usage: { prompt_tokens: 48, completion_tokens: 2 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const orOutcome = await openrouterRunner({
      stage: 'retrievalTriage',
      input: [{ type: 'text', text: '检索候选卡片' }],
      questions: [
        {
          id: 'q_0',
          type: 'choice',
          choices: ['true_positive', 'false_positive'],
          instructions: '相关性初筛',
        },
      ],
    });
    expect(orOutcome.status).toBe('ok');
    if (orOutcome.status === 'ok') {
      expect(orOutcome.backend).toBe('openrouter-decisions');
      expect(orOutcome.result.answers).toEqual([
        {
          id: 'q_0',
          type: 'choice',
          value: 'false_positive',
          distribution: [
            { choice: 'true_positive', probability: 0.1 },
            { choice: 'false_positive', probability: 0.9 },
          ],
        },
      ]);
    }

    // Owned local H2O-Lightning-4B runtime with private session headers & revision binding
    const observedHeaders: Array<Record<string, string>> = [];
    const localRunner = createOptionalDecisionRunner({
      readModelConfig: () => ({
        keys: [
          {
            id: 'local-h2o',
            name: 'Local H2O',
            protocol: 'openai-compatible',
            apiKey: '',
            decision: {
              backend: 'llama-systemone',
              endpoint: 'http://127.0.0.1:38451/v1/systemone',
            },
            models: [
              {
                id: 'h2o-lightning-4b',
                capability: 'decision',
                alias: 'H2O Lightning 4B',
                enabled: true,
              },
            ],
          },
        ],
        decisionRouting: {
          defaultModel: { keyId: 'local-h2o', modelId: 'h2o-lightning-4b' },
        },
      }),
      getLocalRuntime: () => ({
        registration: {
          endpoint: 'http://127.0.0.1:38451/v1/systemone',
          modelRevision: 'rev-h2o-q4km-v1',
          llama: {
            modelId: 'h2o-lightning-4b',
            serverRevision: LLAMA_DECISION_SOURCE_REVISION,
            questionTypes: ['noul', 'choice', 'score'],
            maxChoices: 255,
          },
        },
        assertSelection: vi.fn(),
        runDecision: async (_binding, signal, physical) =>
          physical(signal, { Authorization: 'Bearer owned-ephemeral-session-key' }),
      }),
      fetchImpl: (async (_url, init) => {
        observedHeaders.push(init?.headers as Record<string, string>);
        return new Response(
          JSON.stringify({
            answers: {
              q_noul: {
                type: 'noul',
                noul: 0.82,
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const localOutcome = await localRunner({
      stage: 'worldGrounding',
      input: [{ type: 'text', text: '世界状态对齐检查' }],
      questions: [{ id: 'q_noul', type: 'noul', claim: '角色当前仍在王都' }],
    });
    expect(localOutcome.status).toBe('ok');
    expect(observedHeaders[0]?.Authorization).toBe('Bearer owned-ephemeral-session-key');
    if (localOutcome.status === 'ok') {
      expect(localOutcome.result.modelRevision).toBe('rev-h2o-q4km-v1');
      expect(localOutcome.result.answers).toEqual([
        { id: 'q_noul', type: 'noul', value: true, probability: 0.82 },
      ]);
    }
  });

  it('accelerates lint:classify with lintClassify pre-filtering and 100% falls back to review-judge on failure', async () => {
    const classifyHandler = ipcMainHandlers.get('lint:classify')!;
    const reportPath = path.join(projectDir, WORKSPACE_DIRECTORY_NAME, 'lint', 'full-report.json');
    writeFileSync(reportPath, JSON.stringify(makeSampleLintReport()), 'utf8');

    projectLintReportForL2.mockReturnValue({
      findings: [
        { ruleId: 'cliche.eyes', count: 2, quotes: ['目光如炬'] },
        { ruleId: 'rhythm.stutter', count: 3, quotes: ['他走着走着'] },
      ],
      densityIssues: [],
      truncated: false,
    });
    resolveTaskModel.mockReturnValue({ keyId: 'judge-key', modelId: 'claude-judge' });
    resolveOrdinaryRunPlan.mockReturnValue({ planId: 'plan-1' });

    updateModelConfigFromMain((current) => ({
      ...current,
      keys: [
        {
          id: 'or-dec',
          name: 'OpenRouter Decision',
          protocol: 'openai-compatible',
          apiKey: 'sk-or-lint',
          decision: {
            backend: 'openrouter-decisions',
            endpoint: 'https://openrouter.ai/api/v1/decisions',
          },
          models: [
            {
              id: 'liquid/lfm-decision',
              capability: 'decision',
              alias: 'LFM Decision',
              enabled: true,
            },
          ],
        },
      ],
      decisionRouting: {
        ...DEFAULT_DECISION_ROUTING_CONFIG,
        lintClassify: {
          enabled: true,
          model: { keyId: 'or-dec', modelId: 'liquid/lfm-decision' },
        },
      },
    }));

    // Case A: All rules classified as false_positive -> 0 calls to review-judge!
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          answers: {
            q_0: {
              type: 'choice',
              value: 'false_positive',
              probabilities: { true_positive: 0.05, false_positive: 0.95 },
            },
            q_1: {
              type: 'choice',
              value: 'false_positive',
              probabilities: { true_positive: 0.08, false_positive: 0.92 },
            },
          },
        }),
        { status: 200 },
      )) as typeof fetch;

    const allFpResult = await classifyHandler(makeFakeMainFrameEvent(), {
      projectPath: projectDir,
    });
    expect(runRoutedNativeOneShot).not.toHaveBeenCalled();
    expect(allFpResult).toEqual({
      degraded: false,
      verdicts: [
        expect.objectContaining({ ruleId: 'cliche.eyes', truePositiveRatio: 0 }),
        expect.objectContaining({ ruleId: 'rhythm.stutter', truePositiveRatio: 0 }),
      ],
    });

    // Case B: Mixed triage -> q_0 false_positive filtered out, only q_1 ('rhythm.stutter') sent to review-judge!
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          answers: {
            q_0: {
              type: 'choice',
              value: 'false_positive',
              probabilities: { true_positive: 0.1, false_positive: 0.9 },
            },
            q_1: {
              type: 'choice',
              value: 'true_positive',
              probabilities: { true_positive: 0.85, false_positive: 0.15 },
            },
          },
        }),
        { status: 200 },
      )) as typeof fetch;

    runRoutedNativeOneShot.mockResolvedValueOnce({
      text: JSON.stringify({
        verdicts: [
          {
            ruleId: 'rhythm.stutter',
            truePositiveRatio: 0.67,
            note: '第三段连续叠词略显拖沓，建议精简一处',
          },
        ],
      }),
      finishReason: 'stop',
    });

    const mixedResult = await classifyHandler(makeFakeMainFrameEvent(), {
      projectPath: projectDir,
    });
    expect(runRoutedNativeOneShot).toHaveBeenCalledTimes(1);
    const judgeUserPrompt = String(runRoutedNativeOneShot.mock.calls[0]?.[0]?.user ?? '');
    expect(judgeUserPrompt).toContain('rhythm.stutter');
    expect(judgeUserPrompt).not.toContain('cliche.eyes');
    expect(mixedResult).toEqual({
      degraded: false,
      verdicts: [
        expect.objectContaining({ ruleId: 'cliche.eyes', truePositiveRatio: 0 }),
        {
          ruleId: 'rhythm.stutter',
          truePositiveRatio: 0.67,
          note: '第三段连续叠词略显拖沓，建议精简一处',
        },
      ],
    });

    // Case C: Decision HTTP 500 -> 100% seamless fallback to full review-judge path!
    runRoutedNativeOneShot.mockClear();
    globalThis.fetch = (async () => new Response('Upstream Down', { status: 500 })) as typeof fetch;
    runRoutedNativeOneShot.mockResolvedValueOnce({
      text: JSON.stringify({
        verdicts: [
          { ruleId: 'cliche.eyes', truePositiveRatio: 0.2, note: '人物特写语境自然' },
          { ruleId: 'rhythm.stutter', truePositiveRatio: 0.75, note: '叠词过密' },
        ],
      }),
      finishReason: 'stop',
    });

    const fallbackResult = await classifyHandler(makeFakeMainFrameEvent(), {
      projectPath: projectDir,
    });
    expect(runRoutedNativeOneShot).toHaveBeenCalledTimes(1);
    const fullFallbackPrompt = String(runRoutedNativeOneShot.mock.calls[0]?.[0]?.user ?? '');
    expect(fullFallbackPrompt).toContain('cliche.eyes');
    expect(fullFallbackPrompt).toContain('rhythm.stutter');
    expect(fallbackResult).toEqual({
      degraded: false,
      verdicts: [
        { ruleId: 'cliche.eyes', truePositiveRatio: 0.2, note: '人物特写语境自然' },
        { ruleId: 'rhythm.stutter', truePositiveRatio: 0.75, note: '叠词过密' },
      ],
    });
  });

  it('exposes openrouter and localLlamaResources (with progress subscribe/unsubscribe) on preload desktop API', async () => {
    ipcRenderer.invoke.mockResolvedValue({ ok: true });

    await exposedDesktopApi.models.openrouterGetSnapshot();
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(OPENROUTER_CHANNELS.GET_SNAPSHOT);

    await exposedDesktopApi.models.openrouterSignIn({
      keyName: 'Closure Studio',
      autoSyncConnection: true,
    });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(OPENROUTER_CHANNELS.SIGN_IN, {
      keyName: 'Closure Studio',
      autoSyncConnection: true,
    });

    await exposedDesktopApi.models.openrouterCancelSignIn({ attemptId: 'att-1' });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(OPENROUTER_CHANNELS.CANCEL_SIGN_IN, {
      attemptId: 'att-1',
    });

    await exposedDesktopApi.models.openrouterSignOut();
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(OPENROUTER_CHANNELS.SIGN_OUT);

    await exposedDesktopApi.models.openrouterListDecisionModels({ refresh: true });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(OPENROUTER_CHANNELS.LIST_DECISION_MODELS, {
      refresh: true,
    });

    await exposedDesktopApi.models.openrouterSyncConnection({
      enabledModelIds: ['liquid/lfm-3b-decision'],
    });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(OPENROUTER_CHANNELS.SYNC_CONNECTION, {
      enabledModelIds: ['liquid/lfm-3b-decision'],
    });

    await exposedDesktopApi.localMl.llamaGetStatus();
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(LOCAL_LLAMA_RESOURCES_CHANNELS.GET_STATUS);

    await exposedDesktopApi.localMl.llamaDownload();
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD);

    await exposedDesktopApi.localMl.llamaDownloadRuntime();
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(
      LOCAL_LLAMA_RESOURCES_CHANNELS.DOWNLOAD_RUNTIME,
    );

    await exposedDesktopApi.localMl.llamaCancelDownload({ operationId: 'op-1' });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(
      LOCAL_LLAMA_RESOURCES_CHANNELS.CANCEL_DOWNLOAD,
      { operationId: 'op-1' },
    );

    await exposedDesktopApi.localMl.llamaLoad();
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(LOCAL_LLAMA_RESOURCES_CHANNELS.LOAD);

    await exposedDesktopApi.localMl.llamaUnload();
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(LOCAL_LLAMA_RESOURCES_CHANNELS.UNLOAD);

    await exposedDesktopApi.localMl.llamaBindDefault({ bindDefaultDecision: true });
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(
      LOCAL_LLAMA_RESOURCES_CHANNELS.BIND_DEFAULT,
      { bindDefaultDecision: true },
    );

    const progressEvents: unknown[] = [];
    const listener = (progress: unknown) => {
      progressEvents.push(progress);
    };
    const unsubscribe = exposedDesktopApi.localMl.llamaOnProgress(listener as never);
    expect(ipcRenderer.on).toHaveBeenCalledTimes(1);
    const [channel, wrapper] = ipcRenderer.on.mock.calls[0]!;
    expect(channel).toBe(LOCAL_LLAMA_RESOURCES_CHANNELS.PROGRESS_EVENT);

    wrapper(
      {},
      {
        operationId: 'op-1',
        phase: 'downloading',
        downloadedBytes: 512,
        totalBytes: 1024,
        percent: 50,
      },
    );
    expect(progressEvents).toHaveLength(1);

    unsubscribe();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith(
      LOCAL_LLAMA_RESOURCES_CHANNELS.PROGRESS_EVENT,
      wrapper,
    );
  });
});
