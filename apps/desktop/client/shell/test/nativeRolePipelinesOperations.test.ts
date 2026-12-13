import { beforeEach, describe, expect, it, vi } from 'vitest';

const ports = vi.hoisted(() => ({
  capture: vi.fn(),
  read: vi.fn(),
  root: vi.fn(),
  child: vi.fn(),
  cancel: vi.fn(),
  response: { text: 'answer', finishReason: 'stop' as const, usage: { totalTokens: 23 } },
  craftCore: undefined as
    | import('../main/ipc/toolHandlers/craftDistillPipeline').CraftDistillLlmCore
    | undefined,
  materialCore: undefined as
    | import('../main/ipc/toolHandlers/materialIngest').MaterialLLMCore
    | undefined,
}));

vi.mock('../main/ipc/toolHandlers/craftDistillPipeline', () => ({
  installCraftDistillLlmCore: (
    core: import('../main/ipc/toolHandlers/craftDistillPipeline').CraftDistillLlmCore,
  ) => {
    ports.craftCore = core;
  },
  __getCraftDistillLlmCoreForTest: () => ports.craftCore,
}));
vi.mock('../main/ipc/toolHandlers/materialIngest', () => ({
  installMaterialLLMCore: (
    core: import('../main/ipc/toolHandlers/materialIngest').MaterialLLMCore,
  ) => {
    ports.materialCore = core;
  },
  __getMaterialLLMCoreForTest: () => ports.materialCore,
}));

vi.mock('../main/runtime/piDurable/nativeOneShotRouting', () => ({
  captureRoutedNativeOperation: ports.capture,
  readRoutedNativeOperation: ports.read,
  runRoutedNativeOperationRoot: ports.root,
  runRoutedNativeOperationOneShot: ports.child,
  cancelRoutedNativeOperation: ports.cancel,
  oneShotResultToTextResponse: vi.fn(() => ports.response),
}));

import { createNativePipelineOperation } from '../main/ipc/toolHandlers/nativePipelineOperation';
import { installDeconLlmCoreProduction, getDeconLlmCore } from '../main/decon/deconLlmCore';
import { installCraftDistillLlmCoreProduction } from '../main/ipc/toolHandlers/craftDistillLlmCore';
import { __getCraftDistillLlmCoreForTest } from '../main/ipc/toolHandlers/craftDistillPipeline';
import { installMaterialLLMCoreProduction } from '../main/ipc/toolHandlers/materialLLMCore';
import { __getMaterialLLMCoreForTest } from '../main/ipc/toolHandlers/materialIngest';
import { deconCostFromNativeUsage } from '../main/decon/deconNativeCost';
import type {
  PiNativeOperationUsage,
  PiNativeOperationUsageAttempt,
} from '@closure/shared-contracts';

const operationRef = {
  projectPath: 'fixture-native-workspace',
  sessionId: 'real-root-business-locator',
  originalRequestId: 'original-first-request',
};
const capture = { kind: 'native-operation-capture' as const };
const options = {
  projectPath: operationRef.projectPath,
  source: 'decon' as const,
  invocationKey: 'author-job-source-version',
  allowCreate: true,
};
const roles = {
  extraction: {
    slot: 'extraction' as const,
    maxOutputTokens: 20480,
    generation: { temperature: 0 },
  },
  'review-judge': {
    slot: 'review-judge' as const,
    maxOutputTokens: 20480,
    generation: { temperature: 0.2 },
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  ports.capture.mockReset().mockReturnValue(capture);
  ports.read.mockReset().mockResolvedValue(undefined);
  ports.root.mockReset().mockResolvedValue({ status: 'completed', operation: operationRef });
  ports.child.mockReset().mockResolvedValue({ status: 'completed' });
  ports.cancel
    .mockReset()
    .mockResolvedValue({ cancelledConversations: ['native-root', 'native-child'] });
});

describe('normal pipeline native port wiring (mock ports, no native/App acceptance)', () => {
  it('captures before the first asynchronous lookup and admits actual first work exactly once', async () => {
    const validateSource = vi.fn();
    const pipeline = createNativePipelineOperation(
      { ...options, sourceRevisions: { material: 'source-v1' }, validateSource },
      roles,
      8192,
    );
    expect(ports.capture).toHaveBeenCalledExactlyOnceWith({
      projectPath: options.projectPath,
      roles,
      authorIntake: true,
    });
    expect(ports.read).not.toHaveBeenCalled();
    const answer = await pipeline.generateText({
      slot: 'extraction',
      system: 'extract-system',
      user: 'the actual source',
      requestKey: 'p1b:0',
      maxTokens: 10240,
    });
    expect(answer).toBe(ports.response);
    expect(ports.root).toHaveBeenCalledOnce();
    expect(ports.root.mock.calls[0][0]).toMatchObject({
      capture,
      role: 'extraction',
      invocationKey: options.invocationKey,
      attempt: 1,
      rootCallKey: `${options.invocationKey}:extraction:p1b:0#1`,
      userContent: 'the actual source',
      systemPrompt: 'extract-system',
      apiDefaultMaxOutputTokens: 10240,
      sourceRevisions: { material: 'source-v1' },
      validateSource,
    });
    expect(validateSource).toHaveBeenCalledTimes(2);
    expect(ports.child).not.toHaveBeenCalled();
  });

  it('carries different roles, repaired prompts and escalation caps in one exact original operation', async () => {
    const pipeline = createNativePipelineOperation(options, roles, 8192);
    await pipeline.generateText({
      slot: 'extraction',
      user: 'facts',
      requestKey: 'p1b:0',
      maxTokens: 10240,
    });
    await pipeline.generateText({
      slot: 'extraction',
      user: 'facts',
      requestKey: 'p1b:0',
      maxTokens: 20480,
      attempt: 2,
    });
    await pipeline.generateText({
      slot: 'review-judge',
      user: 'repair JSON with the supplied candidates',
      requestKey: 'p1c:batch:0',
      maxTokens: 16384,
      attempt: 2,
    });
    expect(ports.capture).toHaveBeenCalledOnce();
    expect(ports.root).toHaveBeenCalledOnce();
    expect(ports.child).toHaveBeenCalledTimes(2);
    for (const [input] of ports.child.mock.calls) {
      expect(input.operation).toBe(operationRef);
      for (const field of [
        'capture',
        'runPlan',
        'modelRef',
        'fallbacks',
        'thinkingLevel',
        'generation',
      ])
        expect(input).not.toHaveProperty(field);
    }
    expect(ports.child.mock.calls[0][0]).toMatchObject({
      role: 'extraction',
      attempt: 2,
      apiDefaultMaxOutputTokens: 20480,
    });
    expect(ports.child.mock.calls[1][0]).toMatchObject({
      role: 'review-judge',
      attempt: 2,
      apiDefaultMaxOutputTokens: 16384,
    });
  });

  it('recovers the exact root without selecting a current plan/model or reminting a root', async () => {
    ports.read.mockResolvedValue(operationRef);
    const pipeline = createNativePipelineOperation({ ...options, allowCreate: false }, roles, 8192);
    await pipeline.generateText({
      slot: 'review-judge',
      user: 'next phase',
      requestKey: 'p4:style',
    });
    expect(ports.capture).not.toHaveBeenCalled();
    expect(ports.root).not.toHaveBeenCalled();
    expect(ports.child.mock.calls[0][0].operation).toBe(operationRef);
  });

  it('returns the original first-call logical identity to the core on cold retry', async () => {
    const first = createNativePipelineOperation(options, roles, 8192);
    await first.generateText({ slot: 'extraction', user: 'facts', requestKey: 'p1b:0' });
    ports.read.mockResolvedValue(operationRef);
    const cold = createNativePipelineOperation({ ...options, allowCreate: false }, roles, 8192);
    await cold.generateText({ slot: 'extraction', user: 'facts', requestKey: 'p1b:0' });
    const root = ports.root.mock.calls[0][0];
    const resumed = ports.child.mock.calls[0][0];
    expect(`${resumed.invocationKey}#${resumed.attempt}`).toBe(root.rootCallKey);
    expect(resumed.userContent).toBe(root.userContent);
  });

  it('uses retained configuration for an existing root after current capture becomes invalid', async () => {
    ports.capture.mockImplementation(() => {
      throw new Error('current model removed');
    });
    ports.read.mockResolvedValue(operationRef);
    const pipeline = createNativePipelineOperation(options, roles, 8192);
    await expect(
      pipeline.generateText({ slot: 'extraction', user: 'next', requestKey: 'p2:world' }),
    ).resolves.toBe(ports.response);
    expect(ports.root).not.toHaveBeenCalled();
    expect(ports.child).toHaveBeenCalledOnce();
  });

  it.each([
    'damaged-original-binding',
    'not-operation-member',
    'unknown-held-usage',
    'cancelled-original',
  ])('refuses %s before any root/child effect', async (reason) => {
    ports.read.mockRejectedValue(new Error(reason));
    const pipeline = createNativePipelineOperation(options, roles, 8192);
    await expect(pipeline.generateText({ user: 'would cost tokens' })).rejects.toThrow(reason);
    expect(ports.root).not.toHaveBeenCalled();
    expect(ports.child).not.toHaveBeenCalled();
  });

  it('does not treat positive absence on a paid/cold resume as a new author root', async () => {
    const pipeline = createNativePipelineOperation({ ...options, allowCreate: false }, roles, 8192);
    await expect(pipeline.generateText({ user: 'paid previous phase' })).rejects.toThrow(
      'original-operation-missing',
    );
    expect(ports.capture).not.toHaveBeenCalled();
    expect(ports.root).not.toHaveBeenCalled();
  });

  it('checks source again after asynchronous lookup and forwards the main callback to physical preparation', async () => {
    let fresh = true;
    const validateSource = () => {
      if (!fresh) throw new Error('source drift');
    };
    ports.read.mockImplementation(async () => {
      fresh = false;
      return undefined;
    });
    const pipeline = createNativePipelineOperation({ ...options, validateSource }, roles, 8192);
    await expect(pipeline.generateText({ user: 'old source' })).rejects.toThrow('source drift');
    expect(ports.root).not.toHaveBeenCalled();
    expect(ports.child).not.toHaveBeenCalled();
  });

  it('durably stops idle work through the exact operation and the same active signal', async () => {
    const pipeline = createNativePipelineOperation(options, roles, 8192);
    await pipeline.generateText({ user: 'actual first work' });
    const signal = ports.root.mock.calls[0][0].abort as AbortSignal;
    await pipeline.cancel('author-stop');
    expect(signal.aborted).toBe(true);
    expect(ports.cancel).toHaveBeenCalledExactlyOnceWith({
      operation: operationRef,
      reason: 'author-stop',
    });
    await expect(pipeline.generateText({ user: 'later phase' })).rejects.toThrow(
      'pipeline-cancelled',
    );
    expect(ports.child).not.toHaveBeenCalled();
  });

  it('rereads committed facts after failed admission when cancelling instead of claiming zero charge', async () => {
    ports.root.mockRejectedValue(new Error('unknown admission outcome'));
    const pipeline = createNativePipelineOperation(options, roles, 8192);
    await expect(pipeline.generateText({ user: 'first work' })).rejects.toThrow(
      'unknown admission outcome',
    );
    ports.read.mockResolvedValue(operationRef);
    await pipeline.cancel('author-stop');
    expect(ports.read).toHaveBeenLastCalledWith({
      projectPath: options.projectPath,
      source: options.source,
      invocationKey: options.invocationKey,
      attempt: 1,
      forCancellation: true,
    });
    expect(ports.cancel).toHaveBeenCalledExactlyOnceWith({
      operation: operationRef,
      reason: 'author-stop',
    });
  });

  it('propagates a cancellation read refusal rather than swallowing damaged/unknown native facts', async () => {
    ports.read.mockRejectedValue(new Error('damaged hold'));
    const pipeline = createNativePipelineOperation({ ...options, allowCreate: false }, roles, 8192);
    await expect(pipeline.cancel('delete')).rejects.toThrow('damaged hold');
    expect(ports.cancel).not.toHaveBeenCalled();
  });
});

describe('installed role factory caller contract', () => {
  it('declares every original decon role with its distinct temperature and escalation maximum', () => {
    installDeconLlmCoreProduction();
    getDeconLlmCore()!.createOperation!(options);
    expect(ports.capture.mock.calls[0][0].roles).toEqual({
      extraction: {
        slot: 'extraction',
        apiDefaults: { maxOutputTokens: 20480, generation: { temperature: 0 } },
      },
      'review-judge': {
        slot: 'review-judge',
        apiDefaults: { maxOutputTokens: 20480, generation: { temperature: 0.2 } },
      },
      'writer-draft': {
        slot: 'writer-draft',
        apiDefaults: { maxOutputTokens: 32768, generation: { temperature: 0.3 } },
      },
    });
  });

  it('retains both distill roles and material polish/heading caps without a standalone fallback', async () => {
    installCraftDistillLlmCoreProduction();
    installMaterialLLMCoreProduction();
    const craft = __getCraftDistillLlmCoreForTest()!;
    const material = __getMaterialLLMCoreForTest()!;
    craft.createOperation!({ ...options, source: 'craft-distill' });
    material.createOperation!({ ...options, source: 'material-generate' });
    expect(ports.capture.mock.calls[0][0].roles).toEqual({
      extraction: {
        slot: 'extraction',
        apiDefaults: { maxOutputTokens: 16384, generation: { temperature: 0 } },
      },
      'review-judge': {
        slot: 'review-judge',
        apiDefaults: { maxOutputTokens: 4096, generation: { temperature: 0.2 } },
      },
    });
    expect(ports.capture.mock.calls[1][0].roles.extraction).toMatchObject({
      apiDefaults: { maxOutputTokens: 8000, generation: { temperature: 0 } },
    });
    await expect(
      craft.generateText({
        slot: 'extraction',
        projectPath: options.projectPath,
        subjectKey: 'path-only-watcher',
        user: 'text',
      }),
    ).rejects.toThrow('author-intake-required');
    await expect(
      material.generateText({
        projectPath: options.projectPath,
        subjectKey: 'path-only-watcher',
        user: 'text',
      }),
    ).rejects.toThrow('author-intake-required');
    expect(ports.root).not.toHaveBeenCalled();
    expect(ports.child).not.toHaveBeenCalled();
  });
});

describe('decon native accounting display projection', () => {
  const jobId = 'decon-123456789abc';
  const attempt = (id: string, tokens: number): PiNativeOperationUsageAttempt => ({
    attemptId: id,
    conversationId: 'native-conversation',
    taskId: 'native-task',
    phase: 'generation',
    modelRef: { keyId: 'configured', modelId: 'selected-model' },
    providerId: 'scripted',
    status: 'settled',
    tokens,
    reservedTokens: 100,
    heldTokens: 0,
  });
  const usage = (): PiNativeOperationUsage => ({
    operations: [
      operationRef,
      {
        ...operationRef,
        sessionId: 'second-source-version',
        originalRequestId: 'second-source-request',
      },
    ],
    complete: true,
    totalTokens: 30,
    calls: 3,
    estimated: false,
    heldTokens: 0,
    hasUnknown: false,
    hasViolation: false,
    byCallKey: [
      {
        callKey: `decon:${jobId}:sha256:old:sha256:old:extraction:p1b:0:call-a`,
        totalTokens: 10,
        calls: 1,
        heldTokens: 0,
        hasUnknown: false,
        hasViolation: false,
        attempts: [attempt('first', 10)],
      },
      {
        callKey: `decon:${jobId}:sha256:new:sha256:new:review-judge:p4:style:all:call-b`,
        totalTokens: 20,
        calls: 2,
        heldTokens: 0,
        hasUnknown: false,
        hasViolation: false,
        attempts: [attempt('fallback-primary', 7), attempt('fallback-secondary', 13)],
      },
    ],
  });

  it('replaces aggregate display totals across source versions and physical fallback rows without replay addition', () => {
    const projection = usage();
    const first = deconCostFromNativeUsage(jobId, projection);
    const replayAfterCrash = deconCostFromNativeUsage(jobId, projection);
    expect(first).toEqual(replayAfterCrash);
    expect(first.totalTokens).toBe(30);
    expect(first.calls).toBe(3);
    expect(first.byPass).toEqual({
      p1b: { tokens: 10, calls: 1 },
      'p4:style': { tokens: 20, calls: 2 },
    });
    expect(first.nativeAccounting?.nativeOperations).toHaveLength(2);
    expect(first.estimated).toBe(false);
  });

  it('keeps known zero separate from an unknown held request and a violation', () => {
    const projection = usage();
    const result = deconCostFromNativeUsage(jobId, {
      ...projection,
      totalTokens: 0,
      calls: 1,
      heldTokens: 400,
      hasUnknown: true,
      hasViolation: true,
      estimated: true,
      byCallKey: [
        {
          ...projection.byCallKey[0],
          totalTokens: 0,
          calls: 1,
          heldTokens: 400,
          hasUnknown: true,
          hasViolation: true,
          attempts: [
            {
              ...attempt('unknown', 0),
              status: 'unknown',
              tokens: undefined,
              heldTokens: 400,
              reservedTokens: 400,
            },
          ],
        },
      ],
    });
    expect(result.totalTokens).toBe(0);
    expect(result.estimated).toBe(true);
    expect(result.nativeAccounting).toMatchObject({
      complete: true,
      knownSettledTokens: 0,
      heldTokens: 400,
      hasUnknown: true,
      hasViolation: true,
    });
  });

  it('refuses a foreign call or incomplete sums without publishing complete zero', () => {
    const projection = usage();
    expect(() =>
      deconCostFromNativeUsage(jobId, {
        ...projection,
        byCallKey: [{ ...projection.byCallKey[0], callKey: 'decon:foreign:p1b:0' }],
      }),
    ).toThrow('foreign-call');
    expect(() => deconCostFromNativeUsage(jobId, { ...projection, totalTokens: 31 })).toThrow(
      'incomplete',
    );
  });
});
