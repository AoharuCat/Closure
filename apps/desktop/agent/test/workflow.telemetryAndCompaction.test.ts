import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PiNativeTurnEvent, PiNativeTurnInput } from '@closure/shared-contracts';
import { setTaskSlotResolver } from '../src/runtime/taskModelRouting';
import { accumulateTurnTelemetry } from '../src/runtime/workflow/dialogueStreamRuntime';
import {
  getLastManualCompactionOutcome,
  type ManualCompactionStructuredResult,
} from '../src/runtime/workflow/skillAndCompactionRuntime';
import { addMessage, updateStatus } from '../src/agent/session';
import type { RuntimeStreamEvent } from '../src/types';
import { rmBestEffort } from './rmBestEffort';
import { createWorkflowRuntime } from './nativeWorkflowFixture';
import { scriptedNativePorts } from './scriptedNativeFixtures';

describe('composer Step 1 telemetry, thinkingOverride, and manual compaction refresh', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'closure-telemetry-compaction-'));
  });

  afterEach(async () => {
    setTaskSlotResolver(undefined);
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
  });

  it('forwards thinkingOverride for auto, custom, and high levels without dropping auto/custom', async () => {
    const capturedInputs: PiNativeTurnInput[] = [];
    const cases: Array<{
      thinking: 'auto' | 'custom' | 'high';
      thinkingCustom?: string;
      expectedLevel: string;
    }> = [
      { thinking: 'auto', expectedLevel: 'auto' },
      { thinking: 'custom', thinkingCustom: '4096', expectedLevel: 'custom' },
      { thinking: 'high', expectedLevel: 'high' },
    ];

    for (const c of cases) {
      setTaskSlotResolver(() => ({
        keyId: 'k1',
        modelId: 'claude-sonnet-4-5',
        thinking: c.thinking,
        ...(c.thinkingCustom !== undefined ? { thinkingCustom: c.thinkingCustom } : {}),
      }));
      const generate = vi.fn(async () => ({ content: 'ok', finishReason: 'stop' }));
      const ports = scriptedNativePorts(generate);
      const original = ports.runNativeTurn;
      ports.runNativeTurn = async (input, execute) => {
        capturedInputs.push(input);
        return original(input, execute);
      };
      const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      await runtime.streamMessage({
        sessionId: session.id,
        content: `test ${c.expectedLevel}`,
        abortSignal: new AbortController().signal,
        sendEvent: () => undefined,
      });
    }

    expect(capturedInputs).toHaveLength(3);
    expect(capturedInputs[0]!.thinkingOverride).toEqual({ level: 'auto' });
    expect(capturedInputs[0]!.thinkingLevel).toBeUndefined();
    expect(capturedInputs[1]!.thinkingOverride).toEqual({ level: 'custom', custom: '4096' });
    expect(capturedInputs[1]!.thinkingLevel).toBeUndefined();
    expect(capturedInputs[2]!.thinkingOverride).toEqual({ level: 'high' });
    expect(capturedInputs[2]!.thinkingLevel).toBe('high');
  });

  it('normalizes omitted assignment.thinking and unconfigured dialogue slot to explicit thinkingOverride: { level: "auto" }', async () => {
    const capturedInputs: PiNativeTurnInput[] = [];
    const resolvers = [
      // UI/config omits `thinking` key to represent auto
      () => ({ keyId: 'k1', modelId: 'claude-sonnet-4-5' }),
      // Unconfigured slot returns undefined
      () => undefined,
    ];

    for (const resolver of resolvers) {
      setTaskSlotResolver(resolver);
      const generate = vi.fn(async () => ({ content: 'ok', finishReason: 'stop' }));
      const ports = scriptedNativePorts(generate);
      const original = ports.runNativeTurn;
      ports.runNativeTurn = async (input, execute) => {
        capturedInputs.push(input);
        return original(input, execute);
      };
      const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
      const session = runtime.createSession({ agentName: 'writer', projectPath });
      await runtime.streamMessage({
        sessionId: session.id,
        content: 'test omitted thinking auto normalization',
        abortSignal: new AbortController().signal,
        sendEvent: () => undefined,
      });
    }

    expect(capturedInputs).toHaveLength(2);
    expect(capturedInputs[0]!.thinkingOverride).toEqual({ level: 'auto' });
    expect(capturedInputs[0]!.thinkingLevel).toBeUndefined();
    expect(capturedInputs[1]!.thinkingOverride).toEqual({ level: 'auto' });
    expect(capturedInputs[1]!.thinkingLevel).toBeUndefined();
  });

  it('accumulates multi-step usage and timing (preserving first-step ttftMs) and forwards them on assistant and done events', async () => {
    const pure = accumulateTurnTelemetry([
      {
        usage: { promptTokens: 100, completionTokens: 40, thinkingTokens: 15, totalTokens: 155 },
        timing: { ttftMs: 180, durationMs: 1200, streamDurationMs: 1020 },
      },
      {
        usage: { promptTokens: 200, completionTokens: 60, thinkingTokens: 25, totalTokens: 285 },
        timing: { ttftMs: 320, durationMs: 1800, streamDurationMs: 1480 },
      },
    ]);
    expect(pure).toEqual({
      usage: { promptTokens: 300, completionTokens: 100, thinkingTokens: 40, totalTokens: 440 },
      timing: { ttftMs: 180, durationMs: 3000, streamDurationMs: 2500 },
    });

    const generate = vi.fn(async () => ({ content: 'unused', finishReason: 'stop' }));
    const ports = scriptedNativePorts(generate);
    ports.runNativeTurn = async (input) => {
      const step1: PiNativeTurnEvent = {
        kind: 'assistant',
        messageId: 'pi@101',
        nativeEntryId: '101',
        text: 'Step 1 thinking',
        toolCalls: [{ id: 'tc-1', name: 'recall_story', arguments: '{}' }],
        usage: { promptTokens: 120, completionTokens: 50, thinkingTokens: 10, totalTokens: 180 },
        timing: { ttftMs: 150, durationMs: 900, streamDurationMs: 750 },
      };
      const step2: PiNativeTurnEvent = {
        kind: 'assistant',
        messageId: 'pi@102',
        nativeEntryId: '102',
        text: 'Final answer',
        toolCalls: [],
        usage: { promptTokens: 220, completionTokens: 80, thinkingTokens: 20, totalTokens: 320 },
        timing: { ttftMs: 410, durationMs: 1500, streamDurationMs: 1090 },
      };
      input.onEvent(step1);
      input.onEvent(step2);
      return { status: 'completed', answerEntryId: '102' };
    };

    const runtime = createWorkflowRuntime({ generate, nativeDialogue: ports });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    const events: RuntimeStreamEvent[] = [];
    await runtime.streamMessage({
      sessionId: session.id,
      content: 'multi-step telemetry test',
      abortSignal: new AbortController().signal,
      sendEvent: (event) => events.push(event),
    });

    const assistantEvents = events.filter((e) => e.type === 'assistant');
    expect(assistantEvents).toHaveLength(2);
    expect(assistantEvents[0]!.data).toMatchObject({
      usage: { promptTokens: 120, completionTokens: 50, thinkingTokens: 10, totalTokens: 180 },
      timing: { ttftMs: 150, durationMs: 900, streamDurationMs: 750 },
    });
    expect(assistantEvents[1]!.data).toMatchObject({
      usage: { promptTokens: 220, completionTokens: 80, thinkingTokens: 20, totalTokens: 320 },
      timing: { ttftMs: 410, durationMs: 1500, streamDurationMs: 1090 },
    });

    const doneEvent = events.find((e) => e.type === 'done');
    expect(doneEvent?.type).toBe('done');
    if (doneEvent?.type === 'done') {
      expect(doneEvent.data.status).toBe('completed');
      expect(doneEvent.data.usage).toEqual({
        promptTokens: 340,
        completionTokens: 130,
        thinkingTokens: 30,
        totalTokens: 500,
      });
      expect(doneEvent.data.timing).toEqual({
        ttftMs: 150,
        durationMs: 2400,
        streamDurationMs: 1840,
      });
    }
  });

  it('manualCompactSession emits immediate context-usage refresh on success and records structured failure reasons', async () => {
    const runtimeEvents: Array<{ sessionId: string; event: RuntimeStreamEvent }> = [];
    const generate = vi.fn(async () => ({
      content: '## Compacted Summary\n- Kept key decision.',
      finishReason: 'stop',
    }));
    const runtime = createWorkflowRuntime({
      generate,
      onRuntimeEvent: (sessionId, event) => runtimeEvents.push({ sessionId, event }),
    });

    // Failure case 1: session not found
    expect(await runtime.manualCompactSession('missing-session-id')).toBe(false);
    expect(getLastManualCompactionOutcome('missing-session-id')).toMatchObject({
      ok: false,
      reason: 'session-not-found',
    });

    // Failure case 2: empty session
    const emptySession = runtime.createSession({ agentName: 'writer', projectPath });
    expect(await runtime.manualCompactSession(emptySession.id)).toBe(false);
    expect(getLastManualCompactionOutcome(emptySession.id)).toMatchObject({
      ok: false,
      reason: 'empty-session',
    });

    // Failure case 3: nativeCompact throws -> structured reason recorded
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    for (let i = 0; i < 10; i += 1) {
      addMessage(session.id, {
        id: `m-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn ${i}: ` + 'story canon detail '.repeat(40),
        createdAt: Date.now() + i,
      });
    }
    expect(
      await runtime.manualCompactSession(session.id, {
        windowTokens: 200_000,
        nativeCompact: async () => {
          throw new Error('provider-offline');
        },
      }),
    ).toBe(false);
    expect(getLastManualCompactionOutcome(session.id)).toMatchObject({
      ok: false,
      reason: 'native-compaction-refused',
      detail: 'provider-offline',
    });

    // Success case: nativeCompact succeeds -> emits compaction + immediate context-usage refresh
    runtimeEvents.length = 0;
    expect(
      await runtime.manualCompactSession(session.id, {
        windowTokens: 200_000,
        nativeCompact: async () => ({ changed: true, compactedCount: 6 }),
      }),
    ).toBe(true);
    expect(getLastManualCompactionOutcome(session.id)).toMatchObject({
      ok: true,
      compactedCount: 6,
    });
    const eventTypes = runtimeEvents.map((e) => e.event.type);
    expect(eventTypes).toEqual(['compaction', 'context-usage']);
    const usageEv = runtimeEvents[1]!.event;
    if (usageEv.type === 'context-usage') {
      expect(usageEv.data.windowTokens).toBe(200_000);
      expect(usageEv.data.usedTokens).toBeGreaterThan(0);
      expect(usageEv.data.compactionEnabled).toBe(true);
    }
  });

  it('manualCompactSessionWithOutcome returns exact structured failure reasons and details', async () => {
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async () => {
        throw new Error('upstream-summary-502');
      }),
    }) as ReturnType<typeof createWorkflowRuntime> & {
      manualCompactSessionWithOutcome: (
        sessionId: string,
        opts?: Parameters<ReturnType<typeof createWorkflowRuntime>['manualCompactSession']>[1],
      ) => Promise<ManualCompactionStructuredResult>;
    };

    await expect(runtime.manualCompactSessionWithOutcome('missing-id')).resolves.toMatchObject({
      ok: false,
      reason: 'session-not-found',
    });

    const emptySession = runtime.createSession({ agentName: 'writer', projectPath });
    await expect(runtime.manualCompactSessionWithOutcome(emptySession.id)).resolves.toMatchObject({
      ok: false,
      reason: 'no-compactable-messages',
    });

    const session = runtime.createSession({ agentName: 'writer', projectPath });
    for (let i = 0; i < 10; i += 1) {
      addMessage(session.id, {
        id: `mo-${i}`,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `Turn ${i}: ` + 'story canon detail '.repeat(40),
        createdAt: Date.now() + i,
      });
    }

    updateStatus(session.id, 'running');
    await expect(runtime.manualCompactSessionWithOutcome(session.id)).resolves.toMatchObject({
      ok: false,
      reason: 'session-running',
    });
    updateStatus(session.id, 'idle');

    await expect(
      runtime.manualCompactSessionWithOutcome(session.id, {
        nativeCompact: async () => ({ changed: false, compactedCount: 0 }),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'no-compactable-messages',
    });

    await expect(
      runtime.manualCompactSessionWithOutcome(session.id, {
        nativeCompact: async () => {
          throw new DOMException('manual-compaction-stopped', 'AbortError');
        },
      }),
    ).resolves.toEqual({
      ok: false,
      reason: 'error',
      detail: 'manual-compaction-stopped',
    });
    expect(getLastManualCompactionOutcome(session.id)).toMatchObject({
      ok: false,
      reason: 'source-changed-or-aborted',
      detail: 'manual-compaction-stopped',
    });

    const abortController = new AbortController();
    abortController.abort();
    await expect(
      runtime.manualCompactSessionWithOutcome(session.id, {
        abort: abortController.signal,
        nativeCompact: async () => ({ changed: true, compactedCount: 1 }),
      }),
    ).resolves.toMatchObject({
      ok: false,
      reason: 'error',
    });
    expect(getLastManualCompactionOutcome(session.id)).toMatchObject({
      ok: false,
      reason: 'source-changed-or-aborted',
    });

    await expect(
      runtime.manualCompactSessionWithOutcome(session.id, {
        nativeCompact: async () => {
          throw new Error('cli-acp-input-transfer-unqualified');
        },
      }),
    ).resolves.toEqual({
      ok: false,
      reason: 'native-compaction-refused',
      detail: 'cli-acp-input-transfer-unqualified',
    });

    await expect(
      runtime.manualCompactSessionWithOutcome(session.id, {
        validateSource: () => {
          throw new Error('upstream-summary-502');
        },
      }),
    ).resolves.toEqual({
      ok: false,
      reason: 'error',
      detail: 'upstream-summary-502',
    });

    await expect(
      runtime.manualCompactSessionWithOutcome(session.id, {
        nativeCompact: async () => ({ changed: true, compactedCount: 7 }),
      }),
    ).resolves.toEqual({
      ok: true,
      compactedCount: 7,
    });
  });
});
