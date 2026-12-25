import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finiteHttpModelResolver } from './finiteModelResolver';
import type { ThinkingControl } from '@closure/shared-contracts';

const mocks = vi.hoisted(() => ({
  resolveTaskModel: vi.fn(),
  assignmentThinkingControl: vi.fn(),
  assignmentFallbackChain: vi.fn(),
  runRoutedNativeOneShot: vi.fn(),
  handleGenerateText: vi.fn(),
  installMaterial: vi.fn(),
  installCraft: vi.fn(),
  handle: vi.fn(),
  projection: vi.fn(),
  warn: vi.fn(),
  readConfig: vi.fn(),
  operationRoot: vi.fn(),
  operationMember: vi.fn(),
  resolveModel: vi.fn(),
}));

vi.mock('@closure/desktop-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/desktop-agent')>()),
  resolveTaskModel: mocks.resolveTaskModel,
  assignmentThinkingControl: mocks.assignmentThinkingControl,
  assignmentFallbackChain: mocks.assignmentFallbackChain,
  projectLintReportForL2: mocks.projection,
  getLintEngine: vi.fn(),
  aggregateFullReport: vi.fn(),
  writeLintChapterLedger: vi.fn(),
}));
vi.mock('../../main/runtime/piDurable/nativeOneShotRouting', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../main/runtime/piDurable/nativeOneShotRouting')>();
  return {
    ...actual,
    runRoutedNativeOneShot: mocks.runRoutedNativeOneShot,
    runRoutedNativeOperationRoot: mocks.operationRoot.mockImplementation(
      actual.runRoutedNativeOperationRoot,
    ),
    runRoutedNativeOperationOneShot: mocks.operationMember.mockImplementation(
      actual.runRoutedNativeOperationOneShot,
    ),
  };
});
vi.mock('../../main/ipc/modelGatewayIpc', () => ({
  handleGenerateText: mocks.handleGenerateText,
  resolveModel: mocks.resolveModel,
  ModelResolutionError: class ModelResolutionError extends Error {},
}));
vi.mock('../../main/runtime/modelGateway/modelResolution', async (original) => ({
  ...(await original<typeof import('../../main/runtime/modelGateway/modelResolution')>()),
  resolveModel: mocks.resolveModel,
}));
vi.mock('../../main/ipc/toolHandlers/materialIngest', () => ({
  installMaterialLLMCore: mocks.installMaterial,
}));
vi.mock('../../main/ipc/toolHandlers/craftDistillPipeline', () => ({
  installCraftDistillLlmCore: mocks.installCraft,
}));
vi.mock('electron', () => ({ ipcMain: { handle: mocks.handle } }));
vi.mock('../../main/sync', () => ({ loadProject: vi.fn() }));
vi.mock('@closure/shared-contracts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shared-contracts')>()),
  lintFullReportSchema: { safeParse: () => ({ success: true, data: { chapters: [] } }) },
  lintFixPatchSchema: { array: () => ({ min: () => ({ safeParse: vi.fn() }) }) },
}));
vi.mock('@closure/shared-contracts/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@closure/shared-contracts/server')>()),
  lintFullReportSchema: { safeParse: () => ({ success: true, data: { chapters: [] } }) },
  lintFixPatchSchema: { array: () => ({ min: () => ({ safeParse: vi.fn() }) }) },
}));
vi.mock('@closure/shared-contracts/fs/atomicWrite', () => ({ atomicWriteFileSync: vi.fn() }));
vi.mock('../../main/ipc/configIpc', () => ({ readModelConfigFromDisk: mocks.readConfig }));
vi.mock('../../main/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => subject?.projectPath,
  isProjectBoundToSender: (_senderId: number, dir: string) => dir === subject?.projectPath,
}));
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../main/runtime/piDurable/dialogueHostRegistry')>()),
  resolveOrdinaryRunPlan: () => ({ planId: 'fixture-original-plan' }),
}));
vi.mock('../../main/fs/decodeText', () => ({ decodeFileToUtf8: vi.fn() }));
vi.mock('../../main/fs/projectWriteLock', async (original) => ({
  ...(await original<typeof import('../../main/fs/projectWriteLock')>()),
  withProjectLock: vi.fn(),
}));
vi.mock('../../main/logger', () => ({ getLogger: () => ({ warn: mocks.warn, info: vi.fn() }) }));

import { getDeconLlmCore, installDeconLlmCoreProduction } from '../../main/decon/deconLlmCore';
import { installMaterialLLMCoreProduction } from '../../main/ipc/toolHandlers/materialLLMCore';
import { installCraftDistillLlmCoreProduction } from '../../main/ipc/toolHandlers/craftDistillLlmCore';
import { registerLintIpc } from '../../main/ipc/lintIpc';

type HelperInput = {
  projectPath?: string;
  subjectKey?: string;
  system?: string;
  user: string;
  maxTokens?: number;
  attempt?: number;
  slot?: 'review-judge';
};
type Helper = (
  input: HelperInput,
) => Promise<{ text: string; finishReason?: string; usage?: unknown }>;
let subject = { projectPath: '', subjectKey: 'material-original' };
const custom = { level: 'custom', custom: '8192' } as const;
const fallback = [{ ref: { keyId: 'fallback-key', modelId: 'fallback-model' }, thinking: custom }];
const helpers = [
  {
    name: 'decon',
    temperature: 0.3,
    cap: 8192,
    legacy: (input: HelperInput) =>
      getDeconLlmCore()!.generateText({ ...input, slot: 'writer-draft' }),
    create: () => getDeconLlmCore()!.createOperation!,
    slot: 'writer-draft',
  },
  {
    name: 'craft-distill',
    temperature: 0.2,
    cap: 8192,
    create: () =>
      mocks.installCraft.mock.calls.at(-1)![0].createOperation as (
        options: NativePipelineOperationOptions,
      ) => NativePipelineOperation,
    slot: 'review-judge',
    legacy: (input: HelperInput) =>
      (mocks.installCraft.mock.calls.at(-1)![0].generateText as Helper)({
        ...input,
        slot: 'review-judge',
      }),
  },
  {
    name: 'material-generate',
    temperature: 0,
    cap: 4096,
    create: () =>
      mocks.installMaterial.mock.calls.at(-1)![0].createOperation as (
        options: NativePipelineOperationOptions,
      ) => NativePipelineOperation,
    slot: 'extraction',
    legacy: (input: HelperInput) =>
      (mocks.installMaterial.mock.calls.at(-1)![0].generateText as Helper)(input),
  },
];

import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '../../main/runtime/piDurable/modelsGateway';
import { __setNativeRoutingPortsForTest } from '../../main/runtime/piDurable/nativeOneShotRouting';
import { rmBestEffort } from './piDurableFixture';
import { allowPath, revokePath } from '../../main/core/pathGuard';
import type {
  NativePipelineOperation,
  NativePipelineOperationOptions,
} from '../../main/ipc/toolHandlers/nativePipelineOperation';
let host: ClosureDialogueHost | undefined;
const calls: GatewayDispatchCall[] = [];
const operations = new Map<
  string,
  import('../../main/ipc/toolHandlers/nativePipelineOperation').NativePipelineOperation
>();
async function generate(helper: (typeof helpers)[number], input: HelperInput) {
  let operation = operations.get(helper.name);
  if (!operation) {
    operation = helper.create()({
      projectPath: subject.projectPath,
      source: helper.name as 'decon' | 'craft-distill' | 'material-generate',
      invocationKey: `${helper.name}:explicit-author-fixture`,
      allowCreate: true,
    });
    operations.set(helper.name, operation);
  }
  return operation.generateText({ ...input, slot: helper.slot });
}
afterEach(async () => {
  if (host) await host.close();
  host = undefined;
  __setNativeRoutingPortsForTest(undefined);
  operations.clear();
  (await import('../../../../agent/src/agent/persistence')).closeDb(subject.projectPath);
  revokePath(subject.projectPath);
  rmBestEffort(subject.projectPath);
});
beforeEach(async () => {
  vi.clearAllMocks();
  mocks.resolveTaskModel.mockReturnValue({ keyId: 'key', modelId: 'model' });
  mocks.assignmentThinkingControl.mockReturnValue(custom);
  mocks.assignmentFallbackChain.mockReturnValue(fallback);
  mocks.runRoutedNativeOneShot.mockResolvedValue({
    content: 'native',
    modelRef: { keyId: 'key', modelId: 'model' },
    finishReason: 'length',
    usage: { totalTokens: 9 },
  });
  mocks.handleGenerateText.mockResolvedValue({ text: 'raw' });
  mocks.projection.mockReturnValue({
    findings: [{ ruleId: 'r1', title: 'rule', count: 1, excerpts: ['a'] }],
    densityIssues: [],
  });
  installDeconLlmCoreProduction();
  installMaterialLLMCoreProduction();
  installCraftDistillLlmCoreProduction();
  registerLintIpc();
  subject = {
    projectPath: mkdtempSync(join(tmpdir(), 'native-helper-controls-')),
    subjectKey: 'material-original',
  };
  allowPath(subject.projectPath);
  mkdirSync(join(subject.projectPath, '.closure'));
  mkdirSync(join(subject.projectPath, '.closure/lint'));
  writeFileSync(
    join(subject.projectPath, '.closure/lint/full-report.json'),
    JSON.stringify({ chapters: [] }),
  );
  writeFileSync(
    join(subject.projectPath, '.closure/run-budget-plans.json'),
    JSON.stringify({
      schema: 1,
      defaultPlanId: 'fixture-original-plan',
      plans: { 'fixture-original-plan': { ceilingTokens: 1000000 } },
    }),
  );
  const refs = [{ keyId: 'key', modelId: 'model' }, fallback[0].ref];
  const resolve = finiteHttpModelResolver(refs);
  mocks.resolveModel.mockImplementation(resolve);
  mocks.readConfig.mockReturnValue({
    keys: refs.map((ref) => ({
      id: ref.keyId,
      name: ref.keyId,
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1/never',
      apiKey: 'fixture',
      models: [{ id: ref.modelId, alias: ref.modelId, capability: 'text', enabled: true }],
    })),
  });
  calls.length = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      calls.push(call);
      return {
        model: call.payload.ref.modelId,
        text: 'native',
        finishReason: 'length',
        usage: { promptTokens: 5, completionTokens: 4, totalTokens: 9 },
      };
    },
  });
  for (const ref of refs)
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'finite helper responder',
      contextWindow: 65536,
      maxOutputTokens: 65536,
    });
  host = await openClosureDialogueHost({
    projectPath: subject.projectPath,
    gateway,
    resolveExternalModel: resolve,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
  });
  __setNativeRoutingPortsForTest(host.ports);
});

describe.each(helpers)('$name native generation controls', (helper) => {
  it('forwards full custom thinking, temperature, caller cap and fallback without raw dispatch', async () => {
    const result = await generate(helper, {
      ...subject,
      system: 'system',
      user: 'original input',
      maxTokens: 1234,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].payload.ref).toEqual({ keyId: 'key', modelId: 'model' });
    expect(calls[0].payload.request).toMatchObject({
      maxTokens: 1234,
      temperature: helper.temperature,
      thinking: custom,
    });
    expect(calls[0].payload.fallbacks).toEqual(fallback);
    expect(result).toMatchObject({ text: 'native', finishReason: 'length' });
    if (helper.name === 'decon')
      expect(result.usage).toEqual({ promptTokens: 5, completionTokens: 4, totalTokens: 9 });
    expect(mocks.handleGenerateText).not.toHaveBeenCalled();
  });
  it('preserves default cap and omission of unconfigured thinking', async () => {
    mocks.assignmentThinkingControl.mockReturnValue(undefined);
    await generate(helper, { ...subject, user: 'default input' });
    expect(calls[0].payload.request.maxTokens).toBe(helper.cap);
    expect(calls[0].payload.request.thinking).toBeUndefined();
  });
  it('retains fixed thinking in the native tier and full generation controls', async () => {
    mocks.assignmentThinkingControl.mockReturnValue({ level: 'high' });
    await generate(helper, { ...subject, user: 'fixed input' });
    expect(calls[0].payload.request.thinking).toEqual({ level: 'high' });
    expect(calls[0].payload.request.temperature).toBe(helper.temperature);
  });
  it.each([
    { subjectKey: 'material-original' },
    { projectPath: 'unused' },
    { projectPath: '', subjectKey: 'material-original' },
    { projectPath: 'unused', subjectKey: '' },
  ])('refuses incomplete native subject %j before routing or raw dispatch', async (context) => {
    await expect(helper.legacy({ ...context, user: 'input' })).rejects.toMatchObject({
      name: 'ProtocolNotImplementedError',
    });
    expect(mocks.operationRoot).not.toHaveBeenCalled();
    expect(mocks.runRoutedNativeOneShot).not.toHaveBeenCalled();
    expect(mocks.handleGenerateText).not.toHaveBeenCalled();
  });
  it('propagates native authority refusal without raw retry', async () => {
    const refusal = new Error('native originating-domain-missing');
    mocks.operationRoot.mockRejectedValueOnce(refusal);
    await expect(generate(helper, { ...subject, user: 'input' })).rejects.toBe(refusal);
    expect(mocks.operationRoot).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(0);
    expect(mocks.handleGenerateText).not.toHaveBeenCalled();
  });
  it('refuses even complete standalone input without the explicit author operation', async () => {
    await expect(helper.legacy({ ...subject, user: 'input' })).rejects.toMatchObject({
      name: 'ProtocolNotImplementedError',
    });
    expect(mocks.operationRoot).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });
});
it('decon escalation preserves the original invocation and its caller attempt/cap', async () => {
  await generate(helpers[0], { ...subject, user: 'same original', attempt: 1, maxTokens: 1000 });
  await generate(helpers[0], { ...subject, user: 'same original', attempt: 2, maxTokens: 2000 });
  const first = mocks.operationRoot.mock.calls[0][0];
  const second = mocks.operationMember.mock.calls[0][0];
  expect(first).toMatchObject({ attempt: 1, apiDefaultMaxOutputTokens: 1000 });
  expect(second).toMatchObject({ attempt: 2, apiDefaultMaxOutputTokens: 2000 });
  expect(second.operation.originalRequestId).toContain(first.invocationKey);
  expect(second).not.toHaveProperty('runPlan');
  expect(second).not.toHaveProperty('origin');
  expect(calls.map((call) => call.payload.request.maxTokens)).toEqual([1000, 2000]);
});

function classify(input: { projectPath?: string }) {
  const handler = mocks.handle.mock.calls.find(([channel]) => channel === 'lint:classify')![1];
  const mainFrame = {};
  return handler(
    {
      sender: Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, mainFrame }),
      senderFrame: mainFrame,
    },
    input,
  );
}

describe('lint native generation controls', () => {
  it('forwards full custom thinking and temperature with the existing classify cap', async () => {
    mocks.runRoutedNativeOneShot.mockResolvedValue({
      content: '{"verdicts":[]}',
      modelRef: { keyId: 'key', modelId: 'model' },
    });
    expect(
      await classify({ projectPath: subject.projectPath }),
      JSON.stringify(mocks.warn.mock.calls),
    ).toEqual({ verdicts: [], degraded: false });
    expect(mocks.runRoutedNativeOneShot).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'lint-classify',
        attempt: 1,
        maxOutputTokens: undefined,
        apiDefaults: { maxOutputTokens: 8192, generation: { temperature: 0.2 } },
        generation: { thinking: custom },
        fallbacks: fallback,
      }),
    );
    expect(mocks.handleGenerateText).not.toHaveBeenCalled();
  });

  it('attaches the JSON nudge to its original native request without selecting another plan', async () => {
    mocks.runRoutedNativeOneShot
      .mockResolvedValueOnce({ content: 'bad JSON', modelRef: { keyId: 'key', modelId: 'model' } })
      .mockResolvedValueOnce({
        content: '{"verdicts":[]}',
        modelRef: { keyId: 'key', modelId: 'model' },
      });
    expect(await classify({ projectPath: subject.projectPath })).toEqual({
      verdicts: [],
      degraded: false,
    });
    const [first, second] = mocks.runRoutedNativeOneShot.mock.calls.map(([input]) => input);
    expect(first.attempt).toBe(1);
    expect(second.attempt).toBe(2);
    expect(second.invocationKey).toBe(`${first.invocationKey}:json-nudge`);
    expect(first.runPlan).toEqual({ planId: 'fixture-original-plan' });
    expect(second).not.toHaveProperty('runPlan');
    expect(second.origin).toMatchObject({
      sessionId: `oneshot:lint-classify:${first.invocationKey}`,
      originalRequestId: `oneshot:lint-classify:${first.invocationKey}#1`,
      requireNativeParent: true,
    });
    expect(second.abortSignal).toBe(first.abortSignal);
    expect(second.user).toContain(first.user);
    expect(second.generation).toEqual(first.generation);
    expect(mocks.handleGenerateText).not.toHaveBeenCalled();
  });

  it('degrades on native authority refusal without retry or raw dispatch', async () => {
    mocks.runRoutedNativeOneShot.mockRejectedValue(new Error('native originating-domain-missing'));
    expect(await classify({ projectPath: subject.projectPath })).toEqual({
      verdicts: [],
      degraded: true,
    });
    expect(mocks.runRoutedNativeOneShot).toHaveBeenCalledTimes(1);
    expect(mocks.handleGenerateText).not.toHaveBeenCalled();
  });

  it('degrades on truncation without retry', async () => {
    expect(await classify({ projectPath: subject.projectPath })).toEqual({
      verdicts: [],
      degraded: true,
    });
    expect(mocks.runRoutedNativeOneShot).toHaveBeenCalledTimes(1);
    expect(mocks.handleGenerateText).not.toHaveBeenCalled();
  });

  it('degrades on missing project before routing or raw dispatch', async () => {
    expect(await classify({})).toEqual({ verdicts: [], degraded: true });
    expect(mocks.runRoutedNativeOneShot).not.toHaveBeenCalled();
    expect(mocks.handleGenerateText).not.toHaveBeenCalled();
  });
});
