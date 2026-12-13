import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  __clearGenerateTextSeamForTest,
  generate,
  messagesToPayload,
  setGenerateTextFn,
  type GenerateTextFn,
  type GenerateTextRequest,
} from '../src/provider/ipc-provider';
import { drawVariantsTool, setDrawVariantGeneratorForTest } from '../src/tool/draw-variants';
import {
  createIpcWorldSimLlmDriver,
  createWorldClockEngine,
  type WorldSimEngineStateSnapshot,
} from '../src/worldSim/worldClockEngine';
import type { SessionMessage, ToolContext, ToolDefinition } from '../src/types';

afterEach(() => {
  __clearGenerateTextSeamForTest();
  setDrawVariantGeneratorForTest(undefined);
  vi.restoreAllMocks();
});

describe('Round 32 [Micro P2-2]: ipc-provider bidirectional Gemini thoughtSignature', () => {
  const signal = new AbortController().signal;

  it('ipc-provider messagesToPayload and generate round-trip thoughtSignature across generateText seam', async () => {
    const history: SessionMessage[] = [
      { id: 'u1', role: 'user', content: '查剧情', createdAt: 1 },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        toolCalls: [
          {
            id: 'gc_prev',
            name: 'inspect_plot',
            arguments: '{"mode":"overview"}',
            ...({ thoughtSignature: 'sig-hist-0' } as Record<string, unknown>),
          },
          {
            id: 'oa_prev',
            name: 'inspect_world',
            arguments: '{"mode":"bundle"}',
            ...({ thoughtSignature: '' } as Record<string, unknown>),
          },
        ],
        createdAt: 2,
      },
      {
        id: 't1',
        role: 'tool',
        content: '',
        toolResults: [
          { toolCallId: 'gc_prev', toolName: 'inspect_plot', output: 'ok1' },
          { toolCallId: 'oa_prev', toolName: 'inspect_world', output: 'ok2' },
        ],
        createdAt: 3,
      },
    ];

    const payload = messagesToPayload(history, 'SYS', []);
    const assistantMsg = (
      payload.messages as Array<{ role: string; toolCalls?: Array<Record<string, unknown>> }>
    ).find((m) => m.role === 'assistant');
    expect(assistantMsg?.toolCalls).toEqual([
      {
        id: 'gc_prev',
        name: 'inspect_plot',
        arguments: '{"mode":"overview"}',
        thoughtSignature: 'sig-hist-0',
      },
      { id: 'oa_prev', name: 'inspect_world', arguments: '{"mode":"bundle"}' },
    ]);
    expect('thoughtSignature' in assistantMsg!.toolCalls![1]!).toBe(false);

    const sampleTool: ToolDefinition<{ count: number }> = {
      id: 'inspect_plot',
      description: 'Inspect plot',
      parameters: z.object({ count: z.number() }),
      execute: async () => ({ title: 'ok', output: 'ok' }),
    };

    const seam = vi.fn<GenerateTextFn>(async () => ({
      text: '',
      finishReason: 'tool_calls',
      toolCalls: [
        {
          id: 'gc_seam',
          name: 'inspect_plot',
          arguments: '{"count":7}',
          thoughtSignature: 'sig-seam-2',
        },
        { id: 'oa_seam', name: 'inspect_plot', arguments: '{"count":8}', thoughtSignature: '  ' },
      ],
    }));
    setGenerateTextFn(seam);

    const seamRes = await generate(history, 'SYS', [sampleTool], signal);
    const seamBody = seam.mock.calls[0]![0] as GenerateTextRequest;
    const seamAssistant = (
      seamBody.request.messages as Array<{
        role: string;
        toolCalls?: Array<Record<string, unknown>>;
      }>
    ).find((m) => m.role === 'assistant');
    expect(seamAssistant?.toolCalls?.[0]?.thoughtSignature).toBe('sig-hist-0');
    expect('thoughtSignature' in seamAssistant!.toolCalls![1]!).toBe(false);

    expect(seamRes.toolCalls).toEqual([
      {
        id: 'gc_seam',
        name: 'inspect_plot',
        arguments: '{"count":7}',
        thoughtSignature: 'sig-seam-2',
      },
      { id: 'oa_seam', name: 'inspect_plot', arguments: '{"count":8}' },
    ]);
    expect('thoughtSignature' in seamRes.toolCalls![1]!).toBe(false);
  });
});

describe('Round 32 [Micro P2-3]: draw-variants & worldClockEngine sessionId forwarding', () => {
  it('draw_variants defaultVariantGenerator forwards ctx.sessionId when present and omits when blank/undefined', async () => {
    const captured: GenerateTextRequest[] = [];
    setGenerateTextFn(async (body) => {
      captured.push(body);
      return { text: '候选叙事文本段落，节奏紧绷而富有张力。', finishReason: 'stop' };
    });

    const baseCtx: ToolContext = {
      sessionId: 'sess-draw-42',
      projectPath: 'c:/tmp/novel-project',
      abort: new AbortController().signal,
    };

    const drawParams = {
      action: 'draw' as const,
      basePrompt: '写一段雨夜潜行开场。',
      directions: [
        { id: 'v1', label: '冷峻悬疑', stylePrompt: '短句克制' },
        { id: 'v2', label: '心理细描', stylePrompt: '内心独白' },
      ],
    };

    const resWithSession = await drawVariantsTool.execute(drawParams, baseCtx);
    expect(resWithSession.metadata?.ok).toBe(true);
    expect(captured).toHaveLength(2);
    expect(captured.every((req) => req.request.sessionId === 'sess-draw-42')).toBe(true);
    expect(captured.every((req) => req.request.taskType === 'draw-variants')).toBe(true);

    // Undefined / whitespace sessionId remains backward compatible and omits sessionId on wire
    captured.length = 0;
    const resWithoutSession = await drawVariantsTool.execute(drawParams, {
      ...baseCtx,
      sessionId: undefined as unknown as string,
    });
    expect(resWithoutSession.metadata?.ok).toBe(true);
    expect(captured).toHaveLength(2);
    expect(captured.every((req) => req.request.sessionId === undefined)).toBe(true);
  });

  it('createIpcWorldSimLlmDriver forwards sessionId from driver options, per-endpoint options, and runTick input', async () => {
    const captured: GenerateTextRequest[] = [];
    setGenerateTextFn(async (body) => {
      captured.push(body);
      if (body.request.taskType === 'world-sim-v2-audit') {
        return { text: JSON.stringify({ verdict: 'pass', note: 'clean' }), finishReason: 'stop' };
      }
      return {
        text: JSON.stringify({
          decisions: [
            {
              actorId: 'char_rival',
              interactionKind: 'step_advance',
              summary: '暗中调度情报网',
              evidenceFactIds: [],
            },
          ],
        }),
        finishReason: 'stop',
      };
    });

    // 1. Driver-level options.sessionId reaches both tick and audit calls
    const driver = createIpcWorldSimLlmDriver({ sessionId: 'sess-world-driver' });
    await driver.proposeActorMoves!({
      projectId: 'proj_1',
      simTickId: 'tick_1',
      autonomyMode: 'undercurrent_auto',
      storyTimeDeltaDays: 3,
      actorId: 'char_rival',
      actorName: '陆沉',
      isolatedActorViewsText: '已知事实：城门戒严。',
      encounters: [],
      factionClocks: [],
    });
    await driver.auditProposal!({
      projectId: 'proj_1',
      simTickId: 'tick_1',
      autonomyMode: 'undercurrent_auto',
      proposalSummary: { actorClocks: [], factionClocks: [], patches: [], edges: [], ripples: [] },
      cognitionWhitelistSummary: 'whitelist',
    });

    expect(captured).toHaveLength(2);
    expect(captured[0]!.request.taskType).toBe('world-sim-v2-tick');
    expect(captured[0]!.request.sessionId).toBe('sess-world-driver');
    expect(captured[1]!.request.taskType).toBe('world-sim-v2-audit');
    expect(captured[1]!.request.sessionId).toBe('sess-world-driver');

    // 2. Per-call runTick request.sessionId overrides driver default on both tick and audit
    captured.length = 0;
    const state: WorldSimEngineStateSnapshot = {
      projectId: 'proj_1',
      configuredAutonomyMode: 'undercurrent_auto',
      isNewOrEnabledProject: true,
      currentStoryTimeDays: 10,
      assetCards: [
        {
          id: 'char_rival',
          type: 'character',
          name: '陆沉',
          importance: 'major',
          npcAutonomy: {
            independentAgenda: '夺取城防控制权',
            localSuperiority: '掌握暗桩网络',
          },
        } as unknown as WorldSimEngineStateSnapshot['assetCards'][number],
      ],
      actorClocks: [],
      factionClocks: [],
      ripples: [],
      worldFacts: [],
    };

    const engine = createWorldClockEngine({
      loadState: () => state,
      createSafetyAnchor: () => ({ saved: true }),
      commitTick: () => ({ committed: true, customDeltaIds: [] }),
      llm: driver,
    });

    const tickRes = await engine.runTick({
      projectId: 'proj_1',
      triggerKind: 'manual',
      storyTimeDeltaDays: 3,
      sessionId: 'sess-run-override',
    });

    expect(tickRes.ok).toBe(true);
    expect(captured.length).toBeGreaterThanOrEqual(2);
    expect(
      captured.find((c) => c.request.taskType === 'world-sim-v2-tick')?.request.sessionId,
    ).toBe('sess-run-override');
    expect(
      captured.find((c) => c.request.taskType === 'world-sim-v2-audit')?.request.sessionId,
    ).toBe('sess-run-override');

    // 3. Zero-argument backward compatibility omits sessionId cleanly
    captured.length = 0;
    const defaultDriver = createIpcWorldSimLlmDriver();
    await defaultDriver.proposeActorMoves!({
      projectId: 'proj_1',
      simTickId: 'tick_2',
      autonomyMode: 'undercurrent_auto',
      storyTimeDeltaDays: 1,
      actorId: 'char_rival',
      isolatedActorViewsText: '已知事实。',
      encounters: [],
      factionClocks: [],
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.request.sessionId).toBeUndefined();
  });
});
