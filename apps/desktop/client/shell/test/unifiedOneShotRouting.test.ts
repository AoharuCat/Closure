import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WRITING_RULES_CONFIG,
  enhancedGenerationConfigSchema,
  preserveChapterFrontmatter,
  type ModelConfig,
  type ModelRef,
  type ResolvedModel,
  type TaskModelSlot,
  type ToolFunction,
} from '@closure/shared-contracts';

const mocks = vi.hoisted(() => {
  class MockModelResolutionError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = 'ModelResolutionError';
    }
  }
  return {
    ModelResolutionError: MockModelResolutionError,
    config: { keys: [] } as ModelConfig,
    handleGenerateText: vi.fn(),
    prepareProductionChatgptPlan: vi.fn(),
    generateChatgptPlanAttempt: vi.fn(),
    registerSelfWrite: vi.fn(),
    notifyUI: vi.fn(),
    syncChapterMeta: vi.fn(async (..._a: unknown[]) => undefined),
    reportChapterWritten: vi.fn(),
    markStale: vi.fn(async (..._a: unknown[]) => undefined),
    scheduleNwm: vi.fn(async (..._a: unknown[]) => undefined),
    studioPrefs: { generation: { aiModelRef: undefined as ModelRef | undefined } },
    inquiryAssignment: undefined as
      | { ref: ModelRef; resolved: ResolvedModel; fallbacks?: Array<{ ref: ModelRef }> }
      | undefined,
  };
});

function resolveFromMockConfig(ref: ModelRef, cfg: ModelConfig = mocks.config): ResolvedModel {
  const key = cfg.keys.find((k) => k.id === ref.keyId);
  if (!key) throw new mocks.ModelResolutionError(`Missing key ${ref.keyId}`);
  const model = key.models.find((m) => m.id === ref.modelId && m.enabled !== false);
  if (!model) throw new mocks.ModelResolutionError(`Missing model ${ref.modelId}`);
  return {
    keyId: key.id,
    modelId: model.id,
    protocol: key.protocol,
    capability: model.capability ?? 'text',
    apiKey: key.apiKey ?? '',
    baseUrl: key.baseUrl ?? '',
  };
}

vi.mock('../main/ipc/configIpc', () => ({
  readModelConfigFromDisk: vi.fn(() => mocks.config),
  readTaskModelSlots: vi.fn(() => mocks.config.taskModels),
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  ModelResolutionError: mocks.ModelResolutionError,
  resolveModel: vi.fn((ref: ModelRef, cfg?: ModelConfig) => resolveFromMockConfig(ref, cfg)),
  handleGenerateText: (...args: unknown[]) => mocks.handleGenerateText(...args),
}));
vi.mock('../main/runtime/chatgptPlan/production', () => ({
  prepareProductionChatgptPlan: (...args: unknown[]) => mocks.prepareProductionChatgptPlan(...args),
}));
vi.mock('../main/runtime/chatgptPlan', () => ({
  generateChatgptPlanAttempt: (...args: unknown[]) => mocks.generateChatgptPlanAttempt(...args),
}));
vi.mock('../main/fs/projectWatcher', () => ({
  registerSelfWrite: (...args: unknown[]) => mocks.registerSelfWrite(...args),
}));
vi.mock('../main/core/toolNotify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/core/toolNotify')>();
  return { ...actual, notifyUI: (...args: unknown[]) => mocks.notifyUI(...args) };
});
vi.mock('../main/ipc/chapterTitleSync', () => ({
  extractChapterH1Title: vi.fn(() => undefined),
  syncChapterMetaInProjectDocumentUnlocked: (...args: unknown[]) => mocks.syncChapterMeta(...args),
}));
vi.mock('../main/fs/sourceObserver', () => ({
  reportChapterFileWritten: (...args: unknown[]) => mocks.reportChapterWritten(...args),
}));
vi.mock('../main/ipc/projectMetaIpc', () => ({
  markImportedChapterStaleNoLlm: (...args: unknown[]) => mocks.markStale(...args),
}));
vi.mock('../main/graphRag/applicationProduction', () => ({
  scheduleBestEffortSdkNwmPostWriteRefresh: (...args: unknown[]) => mocks.scheduleNwm(...args),
}));
vi.mock('../main/imageStudio/studioPreferencesStore', () => ({
  getStudioPreferences: () => mocks.studioPrefs,
  readStudioModelKeysFromDisk: () => mocks.config.keys,
}));
vi.mock('../main/runtime/deepInquiry/modelDriver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../main/runtime/deepInquiry/modelDriver')>();
  return {
    ...actual,
    resolveInquiryRoleAssignment: (
      ...args: Parameters<typeof actual.resolveInquiryRoleAssignment>
    ) => mocks.inquiryAssignment ?? actual.resolveInquiryRoleAssignment(...args),
  };
});
vi.mock('../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../main/runtime/piDurable/dialogueHostRegistry')>();
  return {
    ...actual,
    resolveOrdinaryRunPlan: vi.fn(() => ({ planId: 'plan-ordinary-test' })),
  };
});

import { transformParagraphAsync } from '../main/imageStudio/studioAiService';
import { runScopedStudioAiCommand } from '../main/ipc/imageStudioIpc';
import { createAuditRescueCandidateGenerator } from '../main/ipc/toolHandlers/writingRulesAndBatchHandlers';
import {
  createProductionDrawVariantGenerator,
  preserveChapterFrontmatterForWrite,
  runChapterPostWriteSyncUnlocked,
} from '../main/runtime/cocreationKernelRuntimeHelpers';
import { CocreationKernelService } from '../main/runtime/cocreationKernelService';
import { createProductionBranchModelTurnDriver } from '../main/runtime/deepInquiry/branchAgentRunner';
import {
  __setNativeRoutingPortsForTest,
  resolveTaskSlotWithFallbacks,
  runUnifiedSlotOneShot,
} from '../main/runtime/piDurable/nativeOneShotRouting';

const makeModel = (id: string, alias: string, enabled = true) => ({
  id,
  alias,
  enabled,
  capability: 'text' as const,
});

const makeMultiProtocolConfig = (): ModelConfig => ({
  keys: [
    {
      id: 'k-http',
      name: 'Anthropic HTTP',
      protocol: 'anthropic-compatible',
      apiKey: 'sk-ant',
      baseUrl: 'https://api.anthropic.test',
      models: [
        makeModel('claude-primary', 'Claude Primary'),
        makeModel('claude-fallback', 'Claude Fallback'),
      ],
    },
    {
      id: 'k-chatgpt',
      name: 'ChatGPT Plan',
      protocol: 'openai-chatgpt',
      apiKey: '',
      baseUrl: '',
      models: [makeModel('gpt-5.4', 'GPT-5.4 Plan')],
    },
    {
      id: 'k-cli',
      name: 'Claude CLI',
      protocol: 'claude-code-cli',
      apiKey: '',
      baseUrl: '',
      cliExecutable: 'claude',
      models: [makeModel('claude-cli-sonnet', 'CLI Sonnet')],
    },
    {
      id: 'k-codex',
      name: 'Retired Codex CLI',
      protocol: 'codex-cli',
      apiKey: '',
      baseUrl: '',
      models: [makeModel('codex-1', 'Codex')],
    },
  ],
  taskModels: {
    'writer-draft': {
      keyId: 'k-http',
      modelId: 'claude-primary',
      thinking: 'high',
      fallbacks: [{ keyId: 'k-http', modelId: 'claude-fallback', thinking: 'low' }],
    },
  },
  enhancedGeneration: enhancedGenerationConfigSchema.parse({
    safetyRefusalFallback: true,
    directModel: { keyId: 'k-http', modelId: 'claude-fallback' },
  }),
});

const makeChatgptReg = (modelId = 'gpt-5.4') => {
  const binding = { keyId: 'k-chatgpt', connectionId: 'conn-1', registrationId: 'reg-1', modelId };
  return {
    binding,
    vision: false,
    reasoning: true,
    withLease: vi.fn(
      async (_signal: AbortSignal, fn: (lease: { binding: typeof binding }) => Promise<unknown>) =>
        fn({ binding }),
    ),
  };
};

const makePiAssistant = (
  modelId: string,
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'stop',
): AssistantMessage => ({
  role: 'assistant',
  content,
  api: 'openai-responses',
  provider: 'k-chatgpt',
  model: modelId,
  usage: {
    input: 10,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 30,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason,
  timestamp: 1,
});

describe('unified all-protocol one-shot gateway and caller integration', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.config = makeMultiProtocolConfig();
    mocks.studioPrefs = { generation: { aiModelRef: undefined } };
    mocks.inquiryAssignment = undefined;
    __setNativeRoutingPortsForTest(undefined);
  });

  afterEach(() => {
    __setNativeRoutingPortsForTest(undefined);
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('resolveTaskSlotWithFallbacks preserves slot priority, fallbacks, thinking, and skips codex-cli/disabled models', () => {
    const cfg = makeMultiProtocolConfig();
    cfg.keys[0]!.models[0]!.enabled = false;
    cfg.taskModels = {
      dialogue: { keyId: 'k-codex', modelId: 'codex-1' },
      'writer-draft': {
        keyId: 'k-http',
        modelId: 'claude-primary',
        fallbacks: [
          { keyId: 'k-http', modelId: 'claude-fallback', thinking: 'medium' },
          { keyId: 'k-chatgpt', modelId: 'gpt-5.4' },
        ],
      },
    };
    const resolved = resolveTaskSlotWithFallbacks({
      config: cfg,
      taskSlots: cfg.taskModels,
      slotPriority: ['dialogue', 'writer-draft'] as readonly TaskModelSlot[],
      resolveModelFn: resolveFromMockConfig,
    });
    expect(resolved.matchedSlot).toBe('writer-draft');
    expect(resolved.ref).toEqual({ keyId: 'k-http', modelId: 'claude-fallback' });
    expect(resolved.thinking).toEqual({ level: 'medium' });
    expect(resolved.fallbacks).toEqual([{ ref: { keyId: 'k-chatgpt', modelId: 'gpt-5.4' } }]);
  });

  it('routes HTTP one-shot preserving systemParts, cacheControl: true, thinking, and HTTP fallbacks', async () => {
    mocks.handleGenerateText.mockResolvedValue({ text: 'HTTP output', model: 'claude-primary' });
    const res = await runUnifiedSlotOneShot({
      source: 'test-http',
      slotPriority: ['writer-draft'],
      system: 'Stable system header',
      systemParts: ['Grounded story bible'],
      user: 'Write opening beat.',
      cacheControl: true,
      lane: 'dialogue',
    });
    expect(res.text).toBe('HTTP output');
    expect(mocks.handleGenerateText).toHaveBeenCalledTimes(1);
    const payload = mocks.handleGenerateText.mock.calls[0]![0] as {
      ref: ModelRef;
      fallbacks?: Array<{ ref: ModelRef }>;
      request: {
        messages: Array<{ role: string; content: string }>;
        cacheControl?: boolean;
        thinking?: { level: string };
      };
    };
    expect(payload.ref).toEqual({ keyId: 'k-http', modelId: 'claude-primary' });
    expect(payload.fallbacks?.[0]?.ref).toEqual({ keyId: 'k-http', modelId: 'claude-fallback' });
    expect(payload.request.cacheControl).toBe(true);
    expect(payload.request.thinking).toEqual({ level: 'high' });
    expect(payload.request.messages[0]).toEqual({
      role: 'system',
      content: 'Stable system header\n\nGrounded story bible',
    });
  });

  it('routes openai-chatgpt without projectPath via Main OAuth lease and fails loud on projectless CLI', async () => {
    mocks.config.taskModels = { 'writer-draft': { keyId: 'k-chatgpt', modelId: 'gpt-5.4' } };
    mocks.prepareProductionChatgptPlan.mockResolvedValue(makeChatgptReg('gpt-5.4'));
    mocks.generateChatgptPlanAttempt.mockResolvedValue({
      status: 'completed',
      message: makePiAssistant('gpt-5.4', [{ type: 'text', text: 'Plan prose output' }]),
      usage: { tokens: { promptTokens: 12, completionTokens: 18, totalTokens: 30 } },
    });
    const res = await runUnifiedSlotOneShot({
      source: 'test-chatgpt-projectless',
      slotPriority: ['writer-draft'],
      system: 'System rules',
      user: 'Draft paragraph.',
    });
    expect(res.text).toBe('Plan prose output');
    expect(mocks.handleGenerateText).not.toHaveBeenCalled();

    mocks.config.taskModels = { 'writer-draft': { keyId: 'k-cli', modelId: 'claude-cli-sonnet' } };
    await expect(
      runUnifiedSlotOneShot({
        source: 'test-cli-projectless',
        slotPriority: ['writer-draft'],
        user: 'Hi',
      }),
    ).rejects.toThrow('cli-requires-project-context');
  });

  it('routes CLI with projectPath through runRoutedNativeOneShot and strips API-only controls', async () => {
    mocks.config.taskModels = { 'writer-draft': { keyId: 'k-cli', modelId: 'claude-cli-sonnet' } };
    const runNativeOneShot = vi.fn(async (_input: Record<string, unknown>) => ({
      content: 'CLI native result',
      modelRef: { keyId: 'k-cli', modelId: 'claude-cli-sonnet' },
      finishReason: 'stop',
      replayed: false,
    }));
    __setNativeRoutingPortsForTest({
      supportsNativeModel: vi.fn(async () => true),
      runNativeOneShot,
    } as never);
    const res = await runUnifiedSlotOneShot({
      projectPath: 'c:/tmp/proj-cli',
      source: 'test-cli',
      slotPriority: ['writer-draft'],
      system: 'Sys',
      user: 'Run CLI one-shot',
      temperature: 0.4,
      maxOutputTokens: 1024,
      cacheControl: true,
    });
    expect(res.text).toBe('CLI native result');
    const input = runNativeOneShot.mock.calls[0]?.[0];
    expect(input?.projectPath).toBe('c:/tmp/proj-cli');
    expect(input?.maxOutputTokens).toBeUndefined();
    expect(input?.generation).toBeUndefined();
  });

  it('supports mixed-protocol fallback chain (ChatGPT Plan -> HTTP) and single-layer safetyRefusalFallback', async () => {
    mocks.config.taskModels = {
      'writer-draft': {
        keyId: 'k-chatgpt',
        modelId: 'gpt-5.4',
        fallbacks: [{ keyId: 'k-http', modelId: 'claude-fallback' }],
      },
    };
    mocks.prepareProductionChatgptPlan.mockResolvedValue(null);
    mocks.handleGenerateText.mockResolvedValueOnce({
      text: 'Recovered via HTTP',
      model: 'claude-fallback',
    });
    const mixed = await runUnifiedSlotOneShot({
      source: 'test-mixed-fb',
      slotPriority: ['writer-draft'],
      user: 'Hi',
    });
    expect(mixed.text).toBe('Recovered via HTTP');

    mocks.config = makeMultiProtocolConfig();
    mocks.handleGenerateText
      .mockResolvedValueOnce({ text: '', finishReason: 'content_filter', model: 'claude-primary' })
      .mockResolvedValueOnce({
        text: 'Fallback prose',
        finishReason: 'stop',
        model: 'claude-fallback',
      });
    const recovered = await runUnifiedSlotOneShot({
      source: 'test-safety',
      slotPriority: ['writer-draft'],
      user: 'Dramatic combat beat',
    });
    expect(recovered.text).toBe('Fallback prose');
    expect(recovered.safetyFallbackUsed).toBe(true);

    mocks.handleGenerateText.mockReset();
    mocks.handleGenerateText.mockRejectedValueOnce(
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
    );
    await expect(
      runUnifiedSlotOneShot({ source: 'test-abort', slotPriority: ['writer-draft'], user: 'Stop' }),
    ).rejects.toThrow('aborted');
    expect(mocks.handleGenerateText).toHaveBeenCalledTimes(1);
  });

  it('Draw Mode supports ChatGPT Plan, reuses single-source preserveChapterFrontmatter, and emits paired post-write sync', async () => {
    expect(preserveChapterFrontmatterForWrite).toBe(preserveChapterFrontmatter);
    mocks.config.taskModels = { 'writer-draft': { keyId: 'k-chatgpt', modelId: 'gpt-5.4' } };
    mocks.prepareProductionChatgptPlan.mockResolvedValue(makeChatgptReg('gpt-5.4'));
    mocks.generateChatgptPlanAttempt.mockResolvedValue({
      status: 'completed',
      message: makePiAssistant('gpt-5.4', [{ type: 'text', text: 'ChatGPT draw variant' }]),
      usage: { tokens: { promptTokens: 20, completionTokens: 15, totalTokens: 35 } },
    });
    const out = await createProductionDrawVariantGenerator()({
      variantId: 'var-1',
      index: 0,
      direction: {
        id: 'dir-1',
        label: '悬疑转折',
        stylePrompt: '紧张留白、短句推进',
        focusTags: ['悬疑'],
      },
      basePrompt: '写开篇第一场',
      mode: 'opening',
      effectiveRatingTrack: 'all_ages',
      abort: new AbortController().signal,
    });
    expect(out).toBe('ChatGPT draw variant');

    const tmpProj = mkdtempSync(path.join(os.tmpdir(), 'closure-sync-'));
    tempDirs.push(tmpProj);
    mkdirSync(path.join(tmpProj, 'chapters'), { recursive: true });
    writeFileSync(path.join(tmpProj, 'chapters', 'ch-001.md'), '# 第一章\n\n正文', 'utf8');
    await runChapterPostWriteSyncUnlocked(tmpProj, ['chapters/ch-001.md'], 'test-sync');

    expect(mocks.registerSelfWrite).toHaveBeenCalledWith(
      path.join(tmpProj, 'chapters', 'ch-001.md'),
    );
    expect(mocks.registerSelfWrite).toHaveBeenCalledWith(path.join(tmpProj, 'project.yaml'));
    expect(mocks.notifyUI).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'file:changed',
        projectPath: tmpProj,
        path: 'chapters/ch-001.md',
        paths: ['chapters/ch-001.md'],
      }),
    );
    expect(mocks.notifyUI).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'chapter:changed',
        projectPath: tmpProj,
        chapterId: 'ch-001',
      }),
    );
  });

  it('Image Studio routes ChatGPT Plan through unified gateway and fails closed on 00000 showcase sandbox', async () => {
    mocks.studioPrefs = { generation: { aiModelRef: { keyId: 'k-chatgpt', modelId: 'gpt-5.4' } } };
    mocks.prepareProductionChatgptPlan.mockResolvedValue(makeChatgptReg('gpt-5.4'));
    mocks.generateChatgptPlanAttempt.mockResolvedValue({
      status: 'completed',
      message: makePiAssistant('gpt-5.4', [
        { type: 'text', text: 'moonlit cathedral, silver hair' },
      ]),
      usage: { tokens: { promptTokens: 10, completionTokens: 10, totalTokens: 20 } },
    });
    expect(
      (await transformParagraphAsync({ text: '月光下的大教堂，银发少女', direction: 'zh_to_en' }))
        .text,
    ).toBe('moonlit cathedral, silver hair');
    mocks.generateChatgptPlanAttempt.mockClear();
    const sandboxRes = await transformParagraphAsync({
      text: '月光下的大教堂，银发少女',
      direction: 'zh_to_en',
      projectId: '00000',
    });
    expect(sandboxRes.ok).toBe(true);
    expect(mocks.generateChatgptPlanAttempt).not.toHaveBeenCalled();
    expect(mocks.handleGenerateText).not.toHaveBeenCalled();
  });

  it('DeepInquiry branch driver supports openai-chatgpt multi-turn tool replay, folded-history recap, and CLI native fallback', async () => {
    const sampleTool: ToolFunction = {
      type: 'function',
      function: {
        name: 'discover_tools',
        description: 'Discover tools',
        parameters: { type: 'object', properties: {} },
      },
    };
    mocks.inquiryAssignment = {
      ref: { keyId: 'k-chatgpt', modelId: 'gpt-5.4' },
      resolved: resolveFromMockConfig({ keyId: 'k-chatgpt', modelId: 'gpt-5.4' }),
    };
    const reg = makeChatgptReg('gpt-5.4');
    mocks.prepareProductionChatgptPlan.mockResolvedValue(reg);
    const turn1Msg = makePiAssistant(
      'gpt-5.4',
      [{ type: 'toolCall', id: 'call1|fc_abc123', name: 'discover_tools', arguments: {} }],
      'toolUse',
    );
    const turn2Msg = makePiAssistant('gpt-5.4', [{ type: 'text', text: 'Branch summary done.' }]);
    mocks.generateChatgptPlanAttempt
      .mockResolvedValueOnce({
        status: 'completed',
        message: turn1Msg,
        usage: { tokens: { totalTokens: 25 } },
      })
      .mockResolvedValueOnce({
        status: 'completed',
        message: turn2Msg,
        usage: { tokens: { totalTokens: 30 } },
      })
      .mockResolvedValueOnce({
        status: 'completed',
        message: turn2Msg,
        usage: { tokens: { totalTokens: 20 } },
      });

    const driver = createProductionBranchModelTurnDriver({
      mainProjectPath: 'c:/tmp/proj-di',
      runId: 'run-1',
    });
    const out1 = await driver({
      messages: [
        { role: 'system', content: 'Branch sys' },
        { role: 'user', content: 'Apply outline update' },
      ],
      tools: [sampleTool],
      turnIndex: 1,
    });
    expect(out1.toolCalls?.[0]?.name).toBe('discover_tools');
    expect(mocks.generateChatgptPlanAttempt.mock.calls[0]![0].historyBinding).toBeUndefined();

    const out2 = await driver({
      messages: [
        { role: 'system', content: 'Branch sys' },
        { role: 'user', content: 'Apply outline update' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call1|fc_abc123', name: 'discover_tools', arguments: '{}' }],
        },
        { role: 'tool', toolCallId: 'call1|fc_abc123', content: 'Loaded tools' },
      ],
      tools: [sampleTool],
      turnIndex: 2,
    });
    expect(out2.text).toBe('Branch summary done.');
    expect(mocks.generateChatgptPlanAttempt.mock.calls[1]![0].historyBinding).toEqual(reg.binding);

    await driver({
      messages: [
        { role: 'system', content: 'Branch sys' },
        { role: 'user', content: '[folded summary]' },
        { role: 'assistant', content: 'mutated' },
      ],
      tools: [sampleTool],
      turnIndex: 3,
    });
    expect(mocks.generateChatgptPlanAttempt.mock.calls[2]![0].historyBinding).toBeUndefined();

    mocks.inquiryAssignment = {
      ref: { keyId: 'k-cli', modelId: 'claude-cli-sonnet' },
      resolved: resolveFromMockConfig({ keyId: 'k-cli', modelId: 'claude-cli-sonnet' }),
    };
    const runNativeOneShot = vi.fn(async (_input: Record<string, unknown>) => ({
      content: 'CLI branch synthesis summary',
      modelRef: { keyId: 'k-cli', modelId: 'claude-cli-sonnet' },
      finishReason: 'stop',
      replayed: false,
    }));
    __setNativeRoutingPortsForTest({
      supportsNativeModel: vi.fn(async () => true),
      runNativeOneShot,
    } as never);
    const cliOut = await createProductionBranchModelTurnDriver({
      mainProjectPath: 'c:/tmp/proj-di',
      runId: 'run-cli',
    })({
      messages: [
        { role: 'system', content: 'Branch sys' },
        { role: 'user', content: 'Summarize branch changes' },
      ],
      tools: [sampleTool],
      turnIndex: 1,
    });
    expect(cliOut.text).toBe('CLI branch synthesis summary');
    expect(runNativeOneShot).toHaveBeenCalledTimes(1);
  });

  it('enforces 00000 showcase sandbox billing Fail-Closed inside runUnifiedSlotOneShot defense-in-depth', async () => {
    await expect(
      runUnifiedSlotOneShot({
        projectPath: 'c:/tmp/showcase-sandbox/magical-girl-rice-shower',
        source: 'test-sandbox-billing',
        slotPriority: ['writer-draft'],
        user: 'Should never bill',
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');
    expect(mocks.handleGenerateText).not.toHaveBeenCalled();
    expect(mocks.prepareProductionChatgptPlan).not.toHaveBeenCalled();
  });

  it('audit-rescue candidate generator routes through runUnifiedSlotOneShot (HTTP safety fallback, ChatGPT Plan & CLI control stripping + runPlan)', async () => {
    const rescueCtx = {
      anchor: {
        spanId: 'sp-1',
        startOffset: 0,
        endOffset: 10,
        originalText: '激烈的敏感冲突片段。',
        riskLevel: 'high_redline' as const,
        matchedTerms: ['冲突'],
      },
      strategy: 'violence_sensitive_soft' as const,
      surroundingBefore: '前文。',
      surroundingAfter: '后文。',
      preserveWordCount: true,
      strictnessLevel: 'standard_platform' as const,
    };

    // 1. HTTP with safetyRefusalFallback single retry
    mocks.handleGenerateText
      .mockResolvedValueOnce({ text: '', finishReason: 'content_filter', model: 'claude-primary' })
      .mockResolvedValueOnce({
        text: '柔化后的合法改写片段。',
        finishReason: 'stop',
        model: 'claude-fallback',
      });
    const httpGen = createAuditRescueCandidateGenerator(
      'c:/tmp/proj-rescue',
      DEFAULT_WRITING_RULES_CONFIG,
      'adult_only',
    );
    expect(await httpGen(rescueCtx)).toBe('柔化后的合法改写片段。');
    expect(mocks.handleGenerateText).toHaveBeenCalledTimes(2);

    // 2. ChatGPT Plan & CLI strip API-only temperature/maxOutputTokens and pass runPlan
    for (const [keyId, modelId, expected] of [
      ['k-chatgpt', 'gpt-5.4', 'ChatGPT Plan 转译结果。'],
      ['k-cli', 'claude-cli-sonnet', 'CLI 转译结果。'],
    ] as const) {
      mocks.config.taskModels = { 'writer-draft': { keyId, modelId } };
      const runNativeOneShot = vi.fn(async (_input: Record<string, unknown>) => ({
        content: expected,
        modelRef: { keyId, modelId },
        finishReason: 'stop',
        replayed: false,
      }));
      __setNativeRoutingPortsForTest({
        supportsNativeModel: vi.fn(async () => true),
        runNativeOneShot,
      } as never);
      const gen = createAuditRescueCandidateGenerator(
        'c:/tmp/proj-rescue',
        DEFAULT_WRITING_RULES_CONFIG,
        'all_ages',
      );
      expect(await gen(rescueCtx)).toBe(expected);
      const nativeCall = runNativeOneShot.mock.calls[0]?.[0];
      expect(nativeCall?.maxOutputTokens).toBeUndefined();
      expect(nativeCall?.generation).toBeUndefined();
      expect(nativeCall?.runPlan).toEqual({ planId: 'plan-ordinary-test' });
    }
  });

  it('CocreationKernelService.runDrawVariants binds projectPath & effectiveRatingTrack per call (CLI + R18 safety fallback)', async () => {
    mocks.config.taskModels = { 'writer-draft': { keyId: 'k-cli', modelId: 'claude-cli-sonnet' } };
    const runNativeOneShot = vi.fn(async (_input: Record<string, unknown>) => ({
      content: 'CLI 抽卡变体正文。',
      modelRef: { keyId: 'k-cli', modelId: 'claude-cli-sonnet' },
      finishReason: 'stop',
      replayed: false,
    }));
    __setNativeRoutingPortsForTest({
      supportsNativeModel: vi.fn(async () => true),
      runNativeOneShot,
    } as never);

    const tmpProj = mkdtempSync(path.join(os.tmpdir(), 'closure-draw-cli-'));
    tempDirs.push(tmpProj);
    const svc = new CocreationKernelService();
    const session = await svc.runDrawVariants(
      {
        projectPath: tmpProj,
        basePrompt: '写开篇第一幕',
        mode: 'opening',
        variantCount: 2,
        directions: [
          { id: 'd1', label: '冷峻开篇', stylePrompt: '短句克制', focusTags: ['悬疑'] },
          { id: 'd2', label: '炽烈开篇', stylePrompt: '情绪张力', focusTags: ['冲突'] },
        ],
      },
      {
        projectPath: tmpProj,
        ratingTrack: { track: 'adult_only', allowAdult: true, reason: 'test' },
        executionPolicy: { mode: 'normal', projectPath: tmpProj },
      } as never,
    );
    expect(session.variants[0]?.text).toBe('CLI 抽卡变体正文。');
    expect(runNativeOneShot.mock.calls[0]?.[0]?.projectPath).toBe(tmpProj);
  });

  it('imageStudioIpc runScopedStudioAiCommand injects authoritative projectPath & senderId for CLI models', async () => {
    mocks.studioPrefs = {
      generation: { aiModelRef: { keyId: 'k-cli', modelId: 'claude-cli-sonnet' } },
    };
    const runNativeOneShot = vi.fn(async (_input: Record<string, unknown>) => ({
      content: 'starlit harbor, painterly brushstrokes',
      modelRef: { keyId: 'k-cli', modelId: 'claude-cli-sonnet' },
      finishReason: 'stop',
      replayed: false,
    }));
    __setNativeRoutingPortsForTest({
      supportsNativeModel: vi.fn(async () => true),
      runNativeOneShot,
    } as never);

    const call = runScopedStudioAiCommand(
      'paragraph.transform',
      { text: '星光海港', direction: 'zh_to_en' },
      'c:/tmp/proj-studio-cli',
      42,
    );
    expect(call).toBeDefined();
    const res = (await call) as { ok: true; text: string };
    expect(res.text).toBe('starlit harbor, painterly brushstrokes');
    expect(runNativeOneShot.mock.calls[0]?.[0]?.projectPath).toBe('c:/tmp/proj-studio-cli');
  });
});
