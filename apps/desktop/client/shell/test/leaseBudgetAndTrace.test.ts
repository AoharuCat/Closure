import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ModelConfig,
  ModelRef,
  NativeDialoguePorts,
  PiNativeOneShotInput,
} from '@closure/shared-contracts';

let mockModelConfig: ModelConfig = { keys: [] };

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => mockModelConfig,
}));

vi.mock('../main/ipc/modelGatewayIpc', async (importOriginal) => {
  const { mirrorModelMock } = await import('./piDurable/fixtures/mockModelPort');
  return mirrorModelMock(importOriginal, () => ({
    resolveModel: (ref: ModelRef, config?: ModelConfig) => {
      const cfg = config ?? mockModelConfig;
      const key = cfg.keys.find((k) => k.id === ref.keyId) ?? cfg.keys[0]!;
      const model = key.models.find((m) => m.id === ref.modelId) ?? key.models[0]!;
      return {
        keyId: key.id,
        modelId: model.id,
        protocol: key.protocol,
        baseUrl: key.baseUrl,
        apiKey: key.apiKey,
        name: key.name,
        vision: false,
      };
    },
    handleGenerateText: vi.fn(),
    handleGenerateTextStream: vi.fn(),
    isEnhancedSafetyRefusalSignal: () => false,
    resolveEnhancedSafetyFallbackModelRef: vi.fn(),
  }));
});

import { CircuitOpenError } from '@closure/model-protocols';
import {
  BREAKER_COOLDOWN_MS,
  BREAKER_THRESHOLD,
  _resetBreakerForTest,
  _setBreakerClockForTest,
  peekBreakerState,
  recordFailureFor,
} from '@closure/shell-core/ipc/circuitBreaker';
import { handleGenerateText } from '../main/ipc/modelGatewayIpc';
import {
  DynamicRequestLeaseTracker,
  LEASE_BUDGET_CATEGORIES,
  LeaseBudgetSoftCeilingError,
  RuntimeThreePointTrace,
  getDeepInquiryModelDriver,
  setDeepInquiryModelDriverForTests,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import { __setNativeRoutingPortsForTest } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';

describe('Wave 18A: Category Lease Budget Gate & RuntimeThreePointTrace', () => {
  afterEach(() => {
    mockModelConfig = { keys: [] };
    setDeepInquiryModelDriverForTests(null);
    __setNativeRoutingPortsForTest(undefined);
    _setBreakerClockForTest(undefined);
    _resetBreakerForTest();
    vi.mocked(handleGenerateText).mockReset();
  });

  it('tracks all 6 categories, returns exact soft_ceiling_reached payload, releases on error, and resumes after updateBudget', async () => {
    expect(LEASE_BUDGET_CATEGORIES).toEqual([
      'leader',
      'sister',
      'followup',
      'red_team',
      'compaction',
      'vision',
    ]);

    const tracker = new DynamicRequestLeaseTracker({
      unlimitedCeiling: false,
      softCeilingTokens: 50_000,
    });

    // Reserve across multiple categories concurrently
    const leaderLease = tracker.reserve({
      category: 'leader',
      estimatedInputTokens: 4_000,
      requestedMaxOutputTokens: 8_000,
    });
    const visionLease = tracker.reserve({
      category: 'vision',
      estimatedInputTokens: 3_000,
      requestedMaxOutputTokens: 5_000,
    });
    const compactionLease = tracker.reserve({
      category: 'compaction',
      estimatedInputTokens: 10_000,
      requestedMaxOutputTokens: 10_000,
    });
    expect(leaderLease.ok).toBe(true);
    expect(visionLease.ok).toBe(true);
    expect(compactionLease.ok).toBe(true);
    expect(tracker.snapshot().heldTokens).toBe(40_000);
    expect(tracker.snapshot().byCategory.leader.heldTokens).toBe(12_000);
    expect(tracker.snapshot().byCategory.vision.heldTokens).toBe(8_000);
    expect(tracker.snapshot().byCategory.compaction.heldTokens).toBe(20_000);

    // Concurrent red_team request pushing beyond 50k -> exact structured soft_ceiling_reached
    const gated = tracker.reserve({
      category: 'red_team',
      estimatedInputTokens: 6_000,
      requestedMaxOutputTokens: 8_000,
    });
    expect(gated).toMatchObject({
      ok: false,
      reason: 'soft_ceiling_reached',
      category: 'red_team',
      usedTokens: 40_000,
      softCeilingTokens: 50_000,
    });

    // Settle leader with actual usage (5,500 instead of 12,000 reserved) -> frees unused headroom
    if (leaderLease.ok) tracker.settle(leaderLease.leaseId, 5_500);
    expect(tracker.snapshot().settledTokens).toBe(5_500);
    expect(tracker.snapshot().byCategory.leader.settledTokens).toBe(5_500);
    expect(tracker.snapshot().byCategory.leader.heldTokens).toBe(0);

    // Release vision on failure -> zero tokens charged!
    if (visionLease.ok) tracker.release(visionLease.leaseId);
    expect(tracker.snapshot().byCategory.vision.heldTokens).toBe(0);
    expect(tracker.snapshot().byCategory.vision.settledTokens).toBe(0);

    // withLease guarantees release on thrown error
    await expect(
      tracker.withLease(
        { category: 'followup', estimatedInputTokens: 2_000, requestedMaxOutputTokens: 4_000 },
        async () => {
          throw new Error('transient upstream failure');
        },
      ),
    ).rejects.toThrow('transient upstream failure');
    expect(tracker.snapshot().byCategory.followup.heldTokens).toBe(0);
    expect(tracker.snapshot().byCategory.followup.settledTokens).toBe(0);

    // Hot updateBudget raises softCeilingTokens -> lossless continuation succeeds
    tracker.updateBudget({ addTokensDelta: 30_000 });
    const resumed = tracker.reserve({
      category: 'red_team',
      estimatedInputTokens: 6_000,
      requestedMaxOutputTokens: 8_000,
    });
    expect(resumed.ok).toBe(true);
    if (compactionLease.ok) tracker.release(compactionLease.leaseId);
    if (resumed.ok) tracker.settle(resumed.leaseId, 7_200);
    expect(tracker.snapshot().heldTokens).toBe(0);
    expect(tracker.snapshot().settledTokens).toBe(12_700);
  });

  it('modelDriver.complete integrates category lease reserve/settle/release and 3-point trace end-to-end', async () => {
    mockModelConfig = {
      keys: [
        {
          id: 'key-http',
          name: 'HTTP Test',
          protocol: 'openai-compatible',
          baseUrl: 'https://api.example/v1',
          apiKey: 'sk-test',
          models: [{ id: 'test-model', alias: 'Test', capability: 'text', enabled: true }],
        },
      ],
    };

    const tracker = new DynamicRequestLeaseTracker({
      unlimitedCeiling: false,
      softCeilingTokens: 20_000,
    });
    const trace = new RuntimeThreePointTrace();

    vi.mocked(handleGenerateText).mockResolvedValueOnce({
      model: 'test-model',
      text: '{"ok":true}',
      modelRef: { keyId: 'key-http', modelId: 'test-model' },
      usage: { promptTokens: 500, completionTokens: 300, totalTokens: 800 },
    });

    const result = await getDeepInquiryModelDriver().complete({
      projectPath: 'c:/Workspace/Demo',
      role: 'coordinator',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      maxOutputTokens: 16_384,
      leaseTracker: tracker,
      leaseCategory: 'leader',
      trace,
      traceContext: {
        callId: 'call-leader-1',
        runId: 'run-42',
        nodeId: 'node-root',
        idempotencyKey: 'run-42:node-root:1',
      },
    });

    expect(result.totalTokens).toBe(800);
    expect(tracker.snapshot().settledTokens).toBe(800);
    expect(tracker.snapshot().heldTokens).toBe(0);
    expect(tracker.snapshot().byCategory.leader.settledTokens).toBe(800);

    const events = trace.listEvents({ callId: 'call-leader-1' });
    expect(events.map((e) => e.stage)).toEqual([
      'started',
      'executor_returned',
      'receipt_persisted',
    ]);
    expect(events[0]?.runId).toBe('run-42');
    expect(events[0]?.nodeId).toBe('node-root');
    expect(events[0]?.idempotencyKey).toBe('run-42:node-root:1');
    expect(trace.listIncompleteCalls({ runId: 'run-42' })).toHaveLength(0);

    // Budget exceeded -> throws LeaseBudgetSoftCeilingError without invoking upstream gateway
    tracker.updateBudget({ softCeilingTokens: 1_000 });
    await expect(
      getDeepInquiryModelDriver().complete({
        projectPath: 'c:/Workspace/Demo',
        role: 'review',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        maxOutputTokens: 4_096,
        leaseTracker: tracker,
        leaseCategory: 'red_team',
        trace,
        traceContext: { callId: 'call-gated-1', runId: 'run-42', nodeId: 'node-2' },
      }),
    ).rejects.toBeInstanceOf(LeaseBudgetSoftCeilingError);
    expect(handleGenerateText).toHaveBeenCalledTimes(1);
    expect(trace.getCall('call-gated-1')?.outcome).toBe('budget_gated');
    expect(trace.getCall('call-gated-1')?.lastStage).toBe('receipt_persisted');

    // Error during upstream call releases lease cleanly (zero held tokens leaked)
    tracker.updateBudget({ softCeilingTokens: 50_000 });
    vi.mocked(handleGenerateText).mockRejectedValueOnce(new Error('HTTP 503 Service Unavailable'));
    await expect(
      getDeepInquiryModelDriver().complete({
        projectPath: 'c:/Workspace/Demo',
        role: 'research',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        maxOutputTokens: 4_096,
        leaseTracker: tracker,
        leaseCategory: 'sister',
        trace,
        traceContext: { callId: 'call-err-1', runId: 'run-42', cardId: 'card-7' },
      }),
    ).rejects.toThrow('HTTP 503');
    expect(tracker.snapshot().heldTokens).toBe(0);
    expect(tracker.snapshot().settledTokens).toBe(800);
    expect(trace.getCall('call-err-1')?.outcome).toBe('error');
    expect(trace.getCall('call-err-1')?.cardId).toBe('card-7');
  });

  it('non-API native channel in modelDriver enforces half-open single-probe lock without leaking on failure', async () => {
    let now = 100_000;
    _setBreakerClockForTest(() => now);
    mockModelConfig = {
      keys: [
        {
          id: 'key-chatgpt',
          name: 'ChatGPT Native',
          protocol: 'openai-chatgpt',
          baseUrl: '',
          apiKey: '',
          models: [{ id: 'gpt-5.4', alias: 'GPT-5.4', capability: 'text', enabled: true }],
        },
      ],
    };

    // Open the breaker and advance past cooldown -> half-open
    for (let i = 0; i < BREAKER_THRESHOLD; i += 1) {
      recordFailureFor('key-chatgpt', 'gpt-5.4');
    }
    now += BREAKER_COOLDOWN_MS;

    let releaseFirst!: () => void;
    let calls = 0;
    __setNativeRoutingPortsForTest({
      supportsNativeModel: async (ref: ModelRef) => ref.keyId === 'key-chatgpt',
      supportsExternalModel: async () => false,
      runNativeOneShot: async (input: PiNativeOneShotInput) => {
        calls += 1;
        await new Promise<void>((r) => {
          releaseFirst = r;
        });
        return {
          requestId: 'req-1',
          replayed: false,
          content: 'probe recovered',
          modelRef: input.modelRef!,
          usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
        };
      },
    } as unknown as NativeDialoguePorts);

    const driver = getDeepInquiryModelDriver();
    const p1 = driver.complete({
      projectPath: 'c:/Workspace/Demo',
      role: 'coordinator',
      systemPrompt: 'sys',
      userPrompt: 'probe 1',
    });

    // Wait a microtask so p1 holds the single half-open probe lock
    await new Promise((r) => setTimeout(r, 15));
    expect(peekBreakerState('key-chatgpt', 'gpt-5.4').probing).toBe(true);

    // Concurrent second request MUST immediately fail with CircuitOpenError (never fires 2nd upstream call)
    await expect(
      driver.complete({
        projectPath: 'c:/Workspace/Demo',
        role: 'research',
        systemPrompt: 'sys',
        userPrompt: 'concurrent 2',
      }),
    ).rejects.toBeInstanceOf(CircuitOpenError);
    expect(calls).toBe(1);

    // Release probe 1 -> succeeds and closes breaker cleanly
    releaseFirst();
    const res1 = await p1;
    expect(res1.text).toBe('probe recovered');
    expect(peekBreakerState('key-chatgpt', 'gpt-5.4')).toEqual({ failures: [] });
  });
});
