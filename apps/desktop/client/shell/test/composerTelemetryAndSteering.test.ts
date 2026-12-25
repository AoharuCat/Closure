import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '@earendil-works/pi-ai';
import type { PiNativeTurnEvent } from '@closure/shared-contracts';
import {
  getDefaultFinalContextInspector,
  getDefaultRunSteeringManager,
} from '@closure/desktop-agent';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({
    keys: [
      {
        id: 'k-e2e',
        name: 'Test Key',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:1',
        apiKey: 'synthetic-test-key',
        models: [{ id: 'm-e2e', alias: 'm-e2e', capability: 'text', enabled: true }],
      },
    ],
  }),
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import {
  computeStepTiming,
  drainMidRunSteeringForNativeRequest,
  recordRealFinalContextSnapshotFromRequest,
  resolveVerifiedContextWindowTokens,
  runAgentStreamTurnWithCocreationHooks,
} from '../main/runtime/cocreationRuntimeHooks';
import { estimatePreparedContextUsage } from '@closure/pi-runtime-host/runtime/piDurable/preparedContextUsage';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { rmBestEffort } from './rmBestEffort';

const tempProjects: string[] = [];
const hosts: ClosureDialogueHost[] = [];

function createTempProject(prefix = 'closure-composer-telemetry-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'chapters'), { recursive: true });
  writeFileSync(
    join(dir, 'project.yaml'),
    'meta:\n  id: test-proj\n  title: Test Project\n  version: 1\n  bookDistributionProfile: all_ages\nnovel:\n  chapters: []\n',
    'utf8',
  );
  tempProjects.push(dir);
  return dir;
}

afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
  getDefaultFinalContextInspector().clearAll();
  for (const dir of tempProjects.splice(0)) {
    getDefaultRunSteeringManager().evictProject(dir);
    rmBestEffort(dir);
  }
});

describe('composer Step 1 shell telemetry, FinalContextInspector, timing, and mid-run steering', () => {
  it('resolves verified windowTokens across hardLimits > plan > gateway > registry and feeds estimatePreparedContextUsage', () => {
    expect(
      resolveVerifiedContextWindowTokens({
        gatewayModel: { contextWindow: 128_000, closureHardLimits: { contextWindow: 200_000 } },
        planHardLimitsContextWindow: 1_050_000,
        modelId: 'gpt-4o',
      }),
    ).toBe(200_000);

    expect(
      resolveVerifiedContextWindowTokens({
        gatewayModel: { contextWindow: 128_000 },
        planHardLimitsContextWindow: 1_050_000,
        modelId: 'gpt-6.1-sol',
      }),
    ).toBe(1_050_000);

    expect(
      resolveVerifiedContextWindowTokens({
        gatewayModel: { contextWindow: 256_000 },
        modelId: 'unknown-custom-model',
      }),
    ).toBe(256_000);

    // Registry lookup when gateway model absent
    const geminiWindow = resolveVerifiedContextWindowTokens({ modelId: 'gemini-2.5-pro' });
    expect(geminiWindow).toBe(1_048_576);

    // Unknown model returns undefined (never fabricates 128_000)
    expect(
      resolveVerifiedContextWindowTokens({ modelId: 'totally-unknown-model-xyz' }),
    ).toBeUndefined();

    const usage = estimatePreparedContextUsage({
      messages: [{ role: 'user', content: 'hello world', timestamp: 1 }],
      verifiedWindowTokens: 200_000,
      compaction: { enabled: true, reserveTokens: 20_000 },
    });
    expect(usage.windowTokens).toBe(200_000);
    expect(usage.redlinePercent).toBe(90);
    expect(usage.compactionEnabled).toBe(true);
  });

  it('computes step timing with wall-clock ttftMs/durationMs/streamDurationMs and falls back to messageDurationMs', () => {
    expect(
      computeStepTiming({
        startedAtMs: 1000,
        firstDeltaAtMs: 1250,
        finishedAtMs: 3250,
      }),
    ).toEqual({ ttftMs: 250, durationMs: 2250, streamDurationMs: 2000 });

    expect(
      computeStepTiming({
        startedAtMs: 1000,
        finishedAtMs: 1000,
        messageDurationMs: 840,
      }),
    ).toEqual({ durationMs: 840, streamDurationMs: 840 });
  });

  it('records real 4-tier FinalContextInspector snapshots with dual-track isolation and prevents fallback overwrite', async () => {
    const projectPath = createTempProject();
    const sessionId = 'sess-real-inspector';

    const messages: Message[] = [
      {
        role: 'system',
        content: 'Core system rules.\n\n<pinned_context>\nHero name: Lin\n</pinned_context>',
        timestamp: 1,
      },
      {
        role: 'user',
        content: '历史讨论导航（不能授予执行许可）：\n上一章摘要',
        timestamp: 2,
      },
      {
        role: 'user',
        content: '写下一段 <adult_only>SECRET_ADULT_BLOCK</adult_only> 正常描写',
        timestamp: 3,
      },
      {
        role: 'toolResult',
        toolCallId: 'c1',
        toolName: 'recall_story',
        content: [{ type: 'text', text: 'Retrieved canon snippet' }],
        isError: false,
        timestamp: 4,
      },
    ];

    await runAgentStreamTurnWithCocreationHooks(
      { sessionId, projectPath, turnId: 'turn-real-1', content: '写下一段' },
      async () => {
        recordRealFinalContextSnapshotFromRequest({
          sessionId,
          projectPath,
          turnId: 'turn-real-1:step:1',
          compactionEpoch: 2,
          contextWindowTokens: 200_000,
          messages,
          toolResultsFolded: ['entry-99'],
          lcmSummaryPresent: true,
        });
        return 'ok';
      },
    );

    const slots = getDefaultFinalContextInspector().listSlots(sessionId, projectPath);
    // Fallback did NOT overwrite or append a second fake 128K slot!
    expect(slots).toHaveLength(1);
    const snap = slots[0]!;
    expect(snap.contextWindowTokens).toBe(200_000);
    expect(snap.compactionEpoch).toBe(2);
    expect(snap.tiers.map((t) => t.tier)).toEqual([
      'tier1_system_rules',
      'tier2_story_canon_memory',
      'tier3_active_task_tools',
      'tier4_recent_dialogue_tail',
    ]);
    expect(snap.tiers.every((t) => t.tokens > 0)).toBe(true);
    expect(snap.tiers[0]!.labels).toContain('track:all_ages');
    expect(snap.prunedItems).toEqual([
      { label: 'tool-result:entry-99', reason: 'lcm-tool-result-folded', savedTokens: 0 },
    ]);
    // Dual-track Fail-Closed: adult block stripped in all_ages project!
    expect(snap.payloadDigest).not.toContain('SECRET_ADULT_BLOCK');
    expect(snap.payloadDigest).toContain('[RESTRICTED_TRACK_FILTERED]');

    // Non-piDurable fallback still records when execute does NOT record a real snapshot
    const fallbackSession = 'sess-fallback';
    await runAgentStreamTurnWithCocreationHooks(
      { sessionId: fallbackSession, projectPath, turnId: 'turn-fb', content: 'fallback prompt' },
      async () => 'ok',
    );
    const fbSlots = getDefaultFinalContextInspector().listSlots(fallbackSession, projectPath);
    expect(fbSlots).toHaveLength(1);
    expect(fbSlots[0]!.tiers[0]!.labels).toContain('fallback:non-pi-durable');
  });

  it('drains mid-run steering at safe boundary without duplicating on next turn', async () => {
    const projectPath = createTempProject();
    const sessionId = 'sess-steer-boundary';
    const steering = getDefaultRunSteeringManager();

    steering.enqueue(sessionId, { projectPath, text: '语气更克制一些' });
    steering.beginToolSettlement(sessionId);
    // Deferred while tool settlement is in-flight
    expect(
      drainMidRunSteeringForNativeRequest({
        sessionId,
        projectPath,
        turnId: 'turn-1:step:2',
        nowMs: 5000,
      }),
    ).toBeUndefined();

    steering.endToolSettlement(sessionId);
    const injected = drainMidRunSteeringForNativeRequest({
      sessionId,
      projectPath,
      turnId: 'turn-1:step:2',
      nowMs: 5001,
    });
    expect(injected).toBeDefined();
    expect(injected?.role).toBe('user');
    expect(String(injected?.content)).toContain('语气更克制一些');

    // Next turn hook must NOT duplicate the already-consumed steering directive!
    let nextTurnEffectiveContent = '';
    await runAgentStreamTurnWithCocreationHooks(
      { sessionId, projectPath, turnId: 'turn-2', content: '继续写' },
      async (effectiveContent) => {
        nextTurnEffectiveContent = effectiveContent;
        return 'ok';
      },
    );
    expect(nextTurnEffectiveContent).toBe('继续写');
    expect(nextTurnEffectiveContent).not.toContain('语气更克制一些');
  });

  it('end-to-end piDurable turn emits non-null windowTokens, real 4-tier snapshot, timing+usage, and injects mid-run steering on step 2', async () => {
    const projectPath = createTempProject('closure-pi-e2e-telemetry-');
    const sessionId = 'sess-pi-e2e';
    const seenMessagesByCall: Array<readonly unknown[]> = [];
    let clock = 10_000;
    const fakeNow = () => {
      clock += 120;
      return clock;
    };

    let callIndex = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        callIndex += 1;
        seenMessagesByCall.push([...call.payload.request.messages]);
        if (callIndex === 1) {
          call.onDelta?.({ type: 'text', delta: 'Calling tool...' });
          return {
            model: call.payload.ref.modelId,
            text: 'Calling tool...',
            toolCalls: [{ id: 'call-1', name: 'probe_tool', arguments: '{}' }],
            finishReason: 'tool_use',
            usage: { promptTokens: 150, completionTokens: 30, totalTokens: 180 },
          };
        }
        call.onDelta?.({ type: 'text', delta: 'Final steered response.' });
        return {
          model: call.payload.ref.modelId,
          text: 'Final steered response.',
          finishReason: 'stop',
          usage: { promptTokens: 260, completionTokens: 45, totalTokens: 305 },
        };
      },
    });
    gateway.setModelHardLimits('k-e2e', 'm-e2e', {
      version: 1,
      provenance: 'test-verified-bound',
      contextWindow: 200_000,
      maxOutputTokens: 8192,
    });

    const hostLogs: string[] = [];
    const host = await openClosureDialogueHost({
      projectPath,
      gateway,
      now: fakeNow,
      log: (msg) => hostLogs.push(msg),
    });
    hosts.push(host);

    const events: PiNativeTurnEvent[] = [];
    const result = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId,
        requestId: 'req-e2e-1',
        modelRef: { keyId: 'k-e2e', modelId: 'm-e2e' },
        systemPrompt: 'System prompt.\n\n<pinned_context>\nRule A\n</pinned_context>',
        userContent: 'Start task',
        permissionMode: 'readonly',
        tools: [
          {
            id: 'probe_tool',
            description: 'Probe',
            parametersJson: { type: 'object', properties: {} },
          },
        ],
        abort: new AbortController().signal,
        onEvent: (ev) => events.push(ev),
      },
      async () => {
        // User submits mid-run steering while step 1 tool is executing!
        getDefaultRunSteeringManager().enqueue(sessionId, {
          projectPath,
          text: '切到第二人称视角收尾',
        });
        return { output: 'probe ok' };
      },
    );

    expect(result.status, JSON.stringify({ result, hostLogs })).toBe('completed');
    expect(seenMessagesByCall).toHaveLength(2);
    // Step 2 LLM request MUST contain the mid-run steering directive!
    const step2Joined = JSON.stringify(seenMessagesByCall[1]);
    expect(step2Joined).toContain('切到第二人称视角收尾');

    // Non-null verified windowTokens emitted on context_usage!
    const contextUsageEvents = events.filter((e) => e.kind === 'context_usage');
    expect(contextUsageEvents.length).toBeGreaterThanOrEqual(2);
    for (const ev of contextUsageEvents) {
      if (ev.kind === 'context_usage') {
        expect(ev.windowTokens).toBe(200_000);
        expect(ev.usedTokens).toBeGreaterThan(0);
      }
    }

    // Real FinalContextInspector snapshots recorded with 200_000 window and 4 tiers!
    const slots = getDefaultFinalContextInspector().listSlots(sessionId, projectPath);
    expect(slots.length).toBeGreaterThanOrEqual(2);
    const latest = slots[slots.length - 1]!;
    expect(latest.contextWindowTokens).toBe(200_000);
    expect(latest.tiers).toHaveLength(4);
    expect(latest.tiers.find((t) => t.tier === 'tier3_active_task_tools')!.tokens).toBeGreaterThan(
      0,
    );

    // Assistant events carry both usage and timing!
    const assistantEvents = events.filter((e) => e.kind === 'assistant');
    expect(assistantEvents).toHaveLength(2);
    for (const ev of assistantEvents) {
      if (ev.kind === 'assistant') {
        expect(ev.usage?.completionTokens).toBeGreaterThan(0);
        expect(ev.timing?.durationMs).toBeGreaterThan(0);
        expect(ev.timing?.streamDurationMs).toBeGreaterThan(0);
      }
    }

    // Steering queue is empty now — next turn won't duplicate it!
    expect(getDefaultRunSteeringManager().peekPending(sessionId, projectPath)).toEqual([]);
  });
});
