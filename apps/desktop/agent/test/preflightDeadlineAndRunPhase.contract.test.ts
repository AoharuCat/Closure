import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentRunPhaseEvent } from '@closure/shared-contracts';
import { createSession, deleteSession } from '../src/agent/session';
import { closeDb } from '../src/agent/persistence';
import type { generate as Generate } from '../src/provider/ipc-provider';
import {
  CLI_RECOMMENDATION_TIMEOUT_MS,
  resolveRecommendationTimeoutMs,
} from '../src/runtime/recommendationDeadline';
import {
  __clearMethodologyRecommendationCachesForTest,
  generateJudgedRecommendation,
  lookupJudgedRecommendation,
  METHODOLOGY_JUDGE_TIMEOUT_MS,
} from '../src/runtime/methodologyRecommendation';
import {
  __clearResearchRecommendationCachesForTest,
  fetchKaoguCoverageForExam,
  generateResearchRecommendation,
  KAOGU_FETCH_TIMEOUT_MS,
  lookupResearchRecommendation,
  RESEARCH_PRECHECK_TIMEOUT_MS,
} from '../src/runtime/researchRecommendation';
import { RECOMMENDATION_TIMEOUT_COOLDOWN_MS } from '../src/runtime/recommendationJudgeEngine';
import { appendSessionStateNote } from '../src/runtime/workflow/sessionStateNote';
import { PREFLIGHT_LOCAL_TOOL_TIMEOUT_MS } from '../src/runtime/workflow/sessionPreflightGuards';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import type { SkillCatalog } from '../src/skill/catalog';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import type { RuntimeStreamEvent, ToolDefinition } from '../src/types';
import { rmBestEffort } from './rmBestEffort';

const tempRoot = mkdtempSync(join(tmpdir(), 'preflight-deadline-run-phase-'));

function makeTestProject(name: string): string {
  const dir = join(tempRoot, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'project.yaml'),
    [
      'meta:',
      '  id: preflight-contract-proj',
      '  title: Preflight Contract',
      '  type: novel',
      'creative_brief:',
      '  rawRequirement: 写一本明代锦衣卫在江南查办钟表走私案的硬核历史悬疑小说',
      '  genre_tags:',
      '    - 历史悬疑',
      'asset_cards: []',
      'episode_outlines: []',
    ].join('\n'),
    'utf-8',
  );
  return dir;
}

function makeCatalog(): SkillCatalog {
  const skill = {
    name: 'four-causes-method',
    description: 'Four causes methodology',
    location: tempRoot,
    format: 'markdown' as const,
    source: 'builtin' as const,
    kind: 'methodology' as const,
    appliesTo: 'Cold start story premise',
    produces: 'story-premise',
    capabilities: [],
    allowedTools: ['creative_brief_update'],
    assets: { references: [], scripts: [] },
  };
  return {
    skills: [skill],
    byName: new Map([[skill.name, skill]]),
  };
}

const VALID_METHODOLOGY_JSON = JSON.stringify({
  items: [{ name: 'four-causes-method', reason: '适合冷启动搭核心冲突。' }],
});

const VALID_RESEARCH_JSON = JSON.stringify({
  suggestions: [
    {
      domain: '明代历史',
      point: '明代锦衣卫办案程序与江南自鸣钟传入史',
      covered: false,
      reason: '影响时代细节可信度。',
    },
  ],
});

beforeEach(() => {
  __clearMethodologyRecommendationCachesForTest();
  __clearResearchRecommendationCachesForTest();
  setExecuteToolFn(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  setExecuteToolFn(undefined);
  registry.__clearForTest();
});

afterAll(() => {
  rmBestEffort(tempRoot);
});

describe('preflight advisory deadline & short cooldown contract', () => {
  it('(a) CLI/ACP routes resolve to <= 15_000ms (never 5h), while HTTP stays 8_000ms', () => {
    expect(CLI_RECOMMENDATION_TIMEOUT_MS).toBe(15_000);
    expect(CLI_RECOMMENDATION_TIMEOUT_MS).toBeLessThanOrEqual(15_000);
    expect(METHODOLOGY_JUDGE_TIMEOUT_MS).toBe(8_000);
    expect(RESEARCH_PRECHECK_TIMEOUT_MS).toBe(8_000);
    expect(KAOGU_FETCH_TIMEOUT_MS).toBe(8_000);
    expect(PREFLIGHT_LOCAL_TOOL_TIMEOUT_MS).toBe(8_000);

    expect(resolveRecommendationTimeoutMs('text-only', 8_000)).toBe(15_000);
    expect(resolveRecommendationTimeoutMs('closure-tools', 8_000)).toBe(15_000);
    expect(resolveRecommendationTimeoutMs(undefined, 8_000)).toBe(8_000);
    // Caller timeout can only shorten, never exceed protocol ceiling
    expect(resolveRecommendationTimeoutMs('text-only', 8_000, 5_000)).toBe(5_000);
    expect(resolveRecommendationTimeoutMs('text-only', 8_000, 5 * 60 * 60 * 1000)).toBe(15_000);
    expect(resolveRecommendationTimeoutMs(undefined, 8_000, 12_000)).toBe(8_000);
  });

  it.each(['methodology', 'research'] as const)(
    '(b) slow CLI %s preflight aborts underlying signal at 15s, degrades cleanly, and uses 60s short cooldown instead of 15min lock',
    async (kind) => {
      vi.useFakeTimers();
      let observedSignal: AbortSignal | undefined;
      const generate = vi.fn<typeof Generate>(async (_msgs, _sys, _tools, signal) => {
        observedSignal = signal;
        return new Promise((resolve, reject) => {
          const onAbort = () => reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
          signal?.addEventListener('abort', onAbort, { once: true });
          setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve({
              content: kind === 'methodology' ? VALID_METHODOLOGY_JSON : VALID_RESEARCH_JSON,
              finishReason: 'stop',
            });
          }, 60_000);
        });
      });

      const input = { userPrompt: 'Slow CLI test', fingerprint: `slow-cli-${kind}` };
      const call = {
        generate,
        modelRef: { keyId: 'cli-key', modelId: 'cli-model' },
        projectPath: tempRoot,
        resolveExternalTurnMode: async () => 'text-only' as const,
      };
      const pending =
        kind === 'methodology'
          ? generateJudgedRecommendation(input, ['four-causes-method'], call)
          : generateResearchRecommendation(input, call);

      // Still running at 14.9s
      await vi.advanceTimersByTimeAsync(14_900);
      expect(observedSignal?.aborted).toBe(false);

      // Hits 15s ceiling -> genuinely aborts underlying signal and resolves undefined
      await vi.advanceTimersByTimeAsync(200);
      expect(await pending).toBeUndefined();
      expect(observedSignal?.aborted).toBe(true);
      expect(generate).toHaveBeenCalledTimes(1);

      const lookup =
        kind === 'methodology' ? lookupJudgedRecommendation : lookupResearchRecommendation;
      // Short cooldown (60s) is active right after timeout
      expect(lookup(input.fingerprint)?.kind).toBe('failed');
      // After 61s (< 15min), cooldown expires naturally so preflight can retry
      vi.setSystemTime(Date.now() + RECOMMENDATION_TIMEOUT_COOLDOWN_MS + 1_000);
      expect(lookup(input.fingerprint)).toBeUndefined();
    },
  );

  it.each(['methodology', 'research'] as const)(
    '(b2) single caller without explicit timeoutMs uses only the producer timer (1 route resolution) and reliably writes 60s cooldown on timeout',
    async (kind) => {
      vi.useFakeTimers();
      const resolveExternalTurnMode = vi.fn(async () => 'text-only' as const);
      const generate = vi.fn<typeof Generate>(async () => new Promise(() => undefined));
      const input = { userPrompt: 'Single timer test', fingerprint: `single-timer-${kind}` };
      const call = {
        generate,
        modelRef: { keyId: 'cli-key', modelId: 'cli-model' },
        projectPath: tempRoot,
        resolveExternalTurnMode,
      };
      const pending =
        kind === 'methodology'
          ? generateJudgedRecommendation(input, ['four-causes-method'], call)
          : generateResearchRecommendation(input, call);

      await vi.advanceTimersByTimeAsync(CLI_RECOMMENDATION_TIMEOUT_MS + 50);
      expect(await pending).toBeUndefined();
      // Only producer called resolveExternalTurnMode (no duplicate subscriber deadline timer race)
      expect(resolveExternalTurnMode).toHaveBeenCalledTimes(1);

      const lookup =
        kind === 'methodology' ? lookupJudgedRecommendation : lookupResearchRecommendation;
      const entry = lookup(input.fingerprint);
      expect(entry?.kind).toBe('failed');
      if (entry?.kind === 'failed') {
        expect(entry.ttlMs).toBe(RECOMMENDATION_TIMEOUT_COOLDOWN_MS);
      }
      vi.setSystemTime(Date.now() + RECOMMENDATION_TIMEOUT_COOLDOWN_MS + 1_000);
      expect(lookup(input.fingerprint)).toBeUndefined();
    },
  );
});

describe('user cancellation & local preflight tool timeout guards', () => {
  it('(c) user AbortSignal immediately aborts preflight generate, query_craft, and hindsight without swallowing cancellation', async () => {
    const projectPath = makeTestProject('abort-preflight');
    const session = createSession({ projectPath, agentName: 'writer' });
    session.messages.push({
      id: 'u-1',
      role: 'user',
      content: '帮我查一下明代锦衣卫的历史细节和创作方向',
      createdAt: Date.now(),
    });
    const controller = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    const hangingGenerate = vi.fn<typeof Generate>(async (_msgs, _sys, _tools, signal) => {
      capturedSignal = signal;
      return new Promise(() => undefined);
    });

    try {
      const pending = appendSessionStateNote(
        session,
        makeCatalog(),
        hangingGenerate,
        { keyId: 'cli', modelId: 'cli-model' },
        true,
        {
          signal: controller.signal,
          resolveExternalTurnMode: async () => 'text-only',
        },
      );
      await vi.waitFor(() => expect(hangingGenerate).toHaveBeenCalledTimes(1));
      controller.abort(new DOMException('Author clicked Stop', 'AbortError'));
      await expect(pending).rejects.toThrow();
      expect(capturedSignal?.aborted).toBe(true);
    } finally {
      deleteSession(session.id);
      closeDb(projectPath);
    }
  });

  it('(c2) fetchKaoguCoverageForExam aborts immediately on external signal and degrades at 8s timeout', async () => {
    vi.useFakeTimers();
    let toolSignal: AbortSignal | undefined;
    registry.register({
      id: 'query_craft',
      description: 'stub query_craft',
      parameters: {} as ToolDefinition['parameters'],
      execute: async (_params, ctx) => {
        toolSignal = ctx.abort;
        return new Promise(() => undefined);
      },
    } as ToolDefinition);

    // 1) Timeout degradation at 8s
    const timedPending = fetchKaoguCoverageForExam(tempRoot, '明代锦衣卫考据');
    await vi.advanceTimersByTimeAsync(KAOGU_FETCH_TIMEOUT_MS + 10);
    expect(await timedPending).toEqual({ coverage: '' });
    expect(toolSignal?.aborted).toBe(true);

    // 2) External user Stop aborts immediately and rethrows
    const stopController = new AbortController();
    const abortPending = fetchKaoguCoverageForExam(tempRoot, '明代钟表考据', undefined, {
      signal: stopController.signal,
    });
    await Promise.resolve();
    stopController.abort(new DOMException('Stop during kaogu', 'AbortError'));
    await expect(abortPending).rejects.toThrow(/Stop during kaogu/);
    expect(toolSignal?.aborted).toBe(true);
  });

  it('(c3) hindsight_read_summary enforces 8s timeout degradation and rethrows external user Stop', async () => {
    vi.useFakeTimers();
    const projectPath = makeTestProject('hindsight-guard');
    const session = createSession({ projectPath, agentName: 'writer' });
    const phases: AgentRunPhaseEvent[] = [];
    let remoteSignal: AbortSignal | undefined;
    let notifyCalled: (() => void) | undefined;
    setExecuteToolFn(async (_toolId, _params, ctx) => {
      remoteSignal = ctx.abort;
      notifyCalled?.();
      return new Promise(() => undefined);
    });
    const noopGenerate = vi.fn<typeof Generate>(async () => ({
      content: VALID_RESEARCH_JSON,
      finishReason: 'stop',
    }));

    try {
      // 1) Hanging hindsight_read_summary degrades at 8s so appendSessionStateNote finishes
      const firstCalled = new Promise<void>((resolve) => {
        notifyCalled = resolve;
      });
      const pending = appendSessionStateNote(
        session,
        makeCatalog(),
        noopGenerate,
        undefined,
        false,
        {
          signal: new AbortController().signal,
          onRunPhase: (e) => phases.push(e),
        },
      );
      await firstCalled;
      await vi.advanceTimersByTimeAsync(PREFLIGHT_LOCAL_TOOL_TIMEOUT_MS + 100);
      await pending;
      expect(remoteSignal?.aborted).toBe(true);
      expect(phases.some((p) => p.phase === 'preflight' && p.detailKey === 'memory_summary')).toBe(
        true,
      );

      // 2) External user Stop during hindsight_read_summary rethrows immediately
      const secondCalled = new Promise<void>((resolve) => {
        notifyCalled = resolve;
      });
      const stopController = new AbortController();
      const pendingAbort = appendSessionStateNote(
        session,
        makeCatalog(),
        noopGenerate,
        undefined,
        false,
        {
          signal: stopController.signal,
        },
      );
      await secondCalled;
      expect(remoteSignal?.aborted).toBe(false);
      stopController.abort(new DOMException('Stop during hindsight', 'AbortError'));
      await expect(pendingAbort).rejects.toThrow(/Stop during hindsight/);
      expect(remoteSignal?.aborted).toBe(true);
    } finally {
      deleteSession(session.id);
      closeDb(projectPath);
    }
  });
});

describe('run_phase event sequence contract', () => {
  it('(d) appendSessionStateNote emits methodology_precheck -> research_precheck -> memory_summary in order', async () => {
    const projectPath = makeTestProject('run-phase-sequence');
    const session = createSession({ projectPath, agentName: 'writer' });
    session.messages.push({
      id: 'u-seq-1',
      role: 'user',
      content: '我想写明代锦衣卫在江南查办自鸣钟走私案，先帮我梳理方法论和考据点。',
      createdAt: Date.now(),
    });
    setExecuteToolFn(async (name) =>
      name === 'hindsight_read_summary'
        ? { output: '【作者偏好】多用潜台词。', metadata: { ok: true, hasHindsightData: true } }
        : { output: '' },
    );
    const generate = vi.fn<typeof Generate>(async (_msgs, system) => ({
      content: system.includes('方法论') ? VALID_METHODOLOGY_JSON : VALID_RESEARCH_JSON,
      finishReason: 'stop',
    }));
    const phases: AgentRunPhaseEvent[] = [];

    try {
      await appendSessionStateNote(
        session,
        makeCatalog(),
        generate,
        { keyId: 'k', modelId: 'm' },
        true,
        {
          signal: new AbortController().signal,
          onRunPhase: (event) => phases.push(event),
        },
      );
      expect(phases.map((p) => [p.phase, p.detailKey])).toEqual([
        ['preflight', 'methodology_precheck'],
        ['preflight', 'research_precheck'],
        ['preflight', 'memory_summary'],
      ]);
      for (const p of phases) {
        expect(Number.isFinite(p.startedAtMs) && p.startedAtMs > 0).toBe(true);
      }
    } finally {
      deleteSession(session.id);
      closeDb(projectPath);
    }
  });

  it('(d2) dialogueStreamRuntime emits preflight run_phase events followed by waiting_first_token before main model turn', async () => {
    const projectPath = makeTestProject('stream-run-phase');
    setExecuteToolFn(async () => ({ output: '', metadata: { ok: true, hasHindsightData: false } }));
    const generate = vi.fn<typeof Generate>(async (_msgs, system) => ({
      content: system.includes('方法论') ? VALID_METHODOLOGY_JSON : VALID_RESEARCH_JSON,
      finishReason: 'stop',
    }));
    const events: RuntimeStreamEvent[] = [];
    let mainTurnSawWaitingFirstToken = false;
    const runtime = createWorkflowRuntime({
      generate,
      nativeDialogue: {
        isProjectNativeActive: async () => true,
        supportsExternalModel: async () => true,
        resolveExternalTurnMode: async () => 'text-only',
        runNativeTurn: async (input) => {
          mainTurnSawWaitingFirstToken = events.some(
            (e) =>
              e.type === 'run_phase' &&
              e.data.phase === 'waiting_first_token' &&
              e.data.detailKey === 'model_wait',
          );
          input.onEvent({
            kind: 'assistant',
            text: '主模型回复完成。',
            toolCalls: [],
          });
          return {
            status: 'completed',
            finalText: '主模型回复完成。',
          };
        },
      } as unknown as Parameters<typeof createWorkflowRuntime>[0]['nativeDialogue'],
    });
    const session = runtime.createSession({ projectPath, agentName: 'writer' });

    try {
      await runtime.streamMessage({
        sessionId: session.id,
        content: '我想写明代锦衣卫在江南查办自鸣钟走私案，先帮我梳理思路。',
        abortSignal: new AbortController().signal,
        sendEvent: (event) => events.push(event),
      });
      expect(mainTurnSawWaitingFirstToken).toBe(true);
      const runPhases = events
        .filter(
          (e): e is Extract<RuntimeStreamEvent, { type: 'run_phase' }> => e.type === 'run_phase',
        )
        .map((e) => [e.data.phase, e.data.detailKey]);
      expect(runPhases).toContainEqual(['preflight', 'research_precheck']);
      expect(runPhases).toContainEqual(['preflight', 'memory_summary']);
      expect(runPhases.at(-1)).toEqual(['waiting_first_token', 'model_wait']);
    } finally {
      deleteSession(session.id);
      closeDb(projectPath);
    }
  });

  it('(d3) nativeDialogueBridge forwards PiNativeTurnEvent.kind === "run_phase" verbatim to stream events', async () => {
    const projectPath = makeTestProject('bridge-run-phase-forward');
    setExecuteToolFn(async () => ({ output: '', metadata: { ok: true, hasHindsightData: false } }));
    const generate = vi.fn<typeof Generate>(async (_msgs, system) => ({
      content: system.includes('方法论') ? VALID_METHODOLOGY_JSON : VALID_RESEARCH_JSON,
      finishReason: 'stop',
    }));
    const events: RuntimeStreamEvent[] = [];
    const queuedPhase: AgentRunPhaseEvent = {
      phase: 'queued_slot',
      detailKey: 'acp_queue',
      startedAtMs: 1700000001000,
      queuePosition: 2,
      activeHolders: 1,
      slotLimit: 1,
    };
    const connectingPhase: AgentRunPhaseEvent = {
      phase: 'connecting',
      detailKey: 'acp_handshake',
      startedAtMs: 1700000002000,
    };
    const runtime = createWorkflowRuntime({
      generate,
      nativeDialogue: {
        isProjectNativeActive: async () => true,
        supportsExternalModel: async () => true,
        resolveExternalTurnMode: async () => 'text-only',
        runNativeTurn: async (input) => {
          input.onEvent({ kind: 'run_phase', phase: queuedPhase });
          input.onEvent({ kind: 'run_phase', phase: connectingPhase });
          input.onEvent({ kind: 'assistant', text: '桥接透传完成。', toolCalls: [] });
          return { status: 'completed', finalText: '桥接透传完成。' };
        },
      } as unknown as Parameters<typeof createWorkflowRuntime>[0]['nativeDialogue'],
    });
    const session = runtime.createSession({ projectPath, agentName: 'writer' });

    try {
      await runtime.streamMessage({
        sessionId: session.id,
        content: '测试 nativeDialogueBridge 透传 run_phase。',
        abortSignal: new AbortController().signal,
        sendEvent: (event) => events.push(event),
      });
      const forwarded = events
        .filter(
          (e): e is Extract<RuntimeStreamEvent, { type: 'run_phase' }> => e.type === 'run_phase',
        )
        .map((e) => e.data);
      expect(forwarded).toContainEqual(queuedPhase);
      expect(forwarded).toContainEqual(connectingPhase);
    } finally {
      deleteSession(session.id);
      closeDb(projectPath);
    }
  });
});
