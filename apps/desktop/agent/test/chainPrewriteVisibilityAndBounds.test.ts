import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rmBestEffort } from './rmBestEffort';
import {
  CHAIN_RUN_SENTINEL_NODE_ID,
  type ChainStreamEvent,
  type ChildStreamEvent,
  type ToolContext,
} from '../src/types';
import {
  createChapterChainEventEmitters,
  formatConciseSentinelError,
} from '../src/runtime/workflow/chapterChainEventEmitters';
import { createChapterChainSegmentRunner } from '../src/runtime/workflow/chapterChainSegmentRunner';
import { createChapterChainRuntime } from '../src/runtime/workflow/chapterChainRuntime';
import { createSession, evictSession } from '../src/agent/session';
import {
  CHAIN_CONSULTATION_DEFAULT_TIMEOUT_MS,
  CHAIN_CONSULTATION_HARD_CAPS,
  DEFAULT_CHAIN_CONSULTATION_LIMITS,
  POSTWRITE_CONSULTATION_LIMITS,
  PREWRITE_CONSULTATION_LIMITS,
  createChainConsultationBudget,
  currentChainConsultationContext,
  runPreWriteImportanceConsultation,
  type ChainConsultationContext,
} from '../src/tool/chain-consultation-tools';
import { inspectPlotTool } from '../src/tool/unified-retrieval';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import { registerInternalLegacyReadDelegates } from '../src/tool/internalLegacyDelegates';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import { executeChapterWorkflow } from '../src/tool/write-chapter';

afterEach(() => {
  setExecuteToolFn(undefined);
});

describe('ChainNodeDoneData additive error & phaseLabel + concise error formatting', () => {
  it('forwards error and phaseLabel when present and omits undefined keys', () => {
    const events: ChainStreamEvent[] = [];
    const emitters = createChapterChainEventEmitters('parent-1', (e) => events.push(e), {
      chainRunId: 'run-42',
      chainHistoryArtifacts: undefined,
      chainHistoryProjectPath: undefined,
    });

    emitters.onNodeDone?.(CHAIN_RUN_SENTINEL_NODE_ID, 'running', undefined, {
      phaseLabel: 'prewrite-consultation',
    });
    emitters.onNodeDone?.(CHAIN_RUN_SENTINEL_NODE_ID, 'error', undefined, {
      error: 'provider timeout',
    });
    emitters.onNodeDone?.(CHAIN_RUN_SENTINEL_NODE_ID, 'aborted');

    expect(events).toEqual([
      {
        type: 'chain-node-done',
        data: {
          nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
          status: 'running',
          runId: 'run-42',
          phaseLabel: 'prewrite-consultation',
        },
      },
      {
        type: 'chain-node-done',
        data: {
          nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
          status: 'error',
          runId: 'run-42',
          error: 'provider timeout',
        },
      },
      {
        type: 'chain-node-done',
        data: {
          nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
          status: 'aborted',
          runId: 'run-42',
        },
      },
    ]);
    expect('error' in (events[0]!.data as Record<string, unknown>)).toBe(false);
    expect('phaseLabel' in (events[1]!.data as Record<string, unknown>)).toBe(false);
  });

  it('strips stack lines, redacts secrets, and bounds sentinel error length', () => {
    const formatted = formatConciseSentinelError(
      new Error('Failed with Bearer secret_token_123 and sk-abcdefgh123456\n  at stack.ts:99'),
    );
    expect(formatted).toBe('Failed with Bearer [REDACTED] and sk-[REDACTED]');
    expect(formatted).not.toContain('stack.ts');
    const longFormatted = formatConciseSentinelError('x'.repeat(400));
    expect(longFormatted!.length).toBeLessThanOrEqual(240);
  });
});

describe('Segment runner prewrite visibility (phaseLabel sentinel + emitChildEvent threading)', () => {
  it('emits prewrite-consultation running sentinel before beforeDagStart and threads emitChildEvent to consultation children', async () => {
    const callOrder: string[] = [];
    const seenChildEmitters: Array<((e: ChildStreamEvent) => void) | undefined> = [];
    const emitChildEvent = vi.fn();
    const onNodeDone = vi.fn(
      (nodeId: string, status: string, _pauseKind?: unknown, meta?: unknown) => {
        callOrder.push(`node-done:${nodeId}:${status}:${JSON.stringify(meta ?? {})}`);
      },
    );

    const runAgentWithExplicitSystem = vi.fn(
      async (
        _sid: string,
        _role: string,
        _vars: Record<string, string>,
        opts?: { emitChildEvent?: (e: ChildStreamEvent) => void },
      ) => {
        seenChildEmitters.push(opts?.emitChildEvent);
        return { content: 'memo ok' };
      },
    );

    const executeSegment = createChapterChainSegmentRunner({
      ctx: {
        generateImpl: vi.fn(),
        nativeDialogue: undefined,
        runtime: { runAgentWithExplicitSystem } as never,
      } as never,
      bridge: {
        makeInChainReadonlyLoopRunner: () => async () => ({ content: '' }),
      },
      chapterOps: {
        persistChainSnapshot: vi.fn(),
        persistDurableChainCheckpoint: vi.fn(async () => {}),
      } as never,
      chapterEnhanced: {} as never,
      parentSessionId: 'leader-1',
      childSession: { id: 'child-1', projectPath: '/proj' } as never,
      operation: { executionKey: 'k1' } as never,
      chainNodes: [],
      chainLoops: [],
      chainRoles: {
        route: 'route-agent',
        draftWriter: 'draft-writer',
        worldMerge: 'world-merge',
      } as never,
      emitterState: {
        chainRunId: undefined,
        chainHistoryArtifacts: undefined,
        chainHistoryProjectPath: undefined,
      },
      persistChainModelHistory: vi.fn(),
      onNodeDone,
      onNodeBlocked: undefined,
      onVerdictOverwritten: undefined,
      emitChildEvent,
      requirement: 'ep-1',
      nowISO: '2026-12-28T00:00:00.000Z',
      signal: new AbortController().signal,
      checkpointMode: undefined,
      onAccept: undefined,
      options: {
        beforeDagStart: async ({ emitPhase }) => {
          callOrder.push('beforeDagStart');
          const consult = currentChainConsultationContext();
          expect(consult).toBeDefined();
          await runPreWriteImportanceConsultation({
            assessment: {
              level: 'high',
              score: 3,
              reasons: ['golden-opening-first-3(index=0)'],
              mode: 'auto',
              autoTriggered: true,
            },
            episodeId: 'ep-1',
            episodeIndex: 0,
            onPhase: emitPhase,
            ctx: consult!,
          });
        },
      },
      originalCandidateArtifacts: {},
      preChainDirectTrigger: false,
      wasPreChainDirectExecuted: () => false,
      pausePublishedDerivedFailure: vi.fn(),
    });

    await executeSegment({}, undefined, false);

    expect(callOrder).toEqual([
      `node-done:${CHAIN_RUN_SENTINEL_NODE_ID}:running:{"phaseLabel":"prewrite-consultation"}`,
      'beforeDagStart',
      `node-done:${CHAIN_RUN_SENTINEL_NODE_ID}:running:{"phaseLabel":"prewrite-director"}`,
      `node-done:${CHAIN_RUN_SENTINEL_NODE_ID}:running:{"phaseLabel":"prewrite-research"}`,
      `node-done:${CHAIN_RUN_SENTINEL_NODE_ID}:running:{"phaseLabel":"prewrite-council"}`,
    ]);
    expect(seenChildEmitters.length).toBeGreaterThanOrEqual(4);
    expect(seenChildEmitters.every((fn) => fn === emitChildEvent)).toBe(true);
  });
});

describe('Pre-write consultation round caps, wall-clock timeout degradation, and parent abort propagation', () => {
  const triggeredAssessment = {
    level: 'high' as const,
    score: 3,
    reasons: ['golden-opening-first-3(index=0)'],
    mode: 'auto' as const,
    autoTriggered: true,
  };

  function makeConsultCtx(
    abort: AbortSignal,
    runChildAgent: ChainConsultationContext['runChildAgent'],
  ): ChainConsultationContext {
    return {
      projectPath: '/proj',
      leaderSessionId: 's1',
      episodeId: 'ep-1',
      abort,
      consultDepth: 0,
      budget: createChainConsultationBudget(),
      runChildAgent,
    };
  }

  it('caps prewrite research to 5 rounds (soft-warn at 4) and council members to 0-tool 1-round fast path', async () => {
    expect(DEFAULT_CHAIN_CONSULTATION_LIMITS.maxRounds).toBe(8);
    expect(CHAIN_CONSULTATION_HARD_CAPS.researchMaxRounds).toBe(8);
    expect(CHAIN_CONSULTATION_HARD_CAPS.councilMaxRounds).toBe(2);
    expect(CHAIN_CONSULTATION_DEFAULT_TIMEOUT_MS.research).toBe(180_000);
    expect(CHAIN_CONSULTATION_DEFAULT_TIMEOUT_MS.council).toBe(180_000);
    expect(PREWRITE_CONSULTATION_LIMITS.researchMaxRounds).toBe(5);
    expect(PREWRITE_CONSULTATION_LIMITS.researchSoftWarnRound).toBe(4);
    expect(PREWRITE_CONSULTATION_LIMITS.councilMaxRounds).toBe(1);
    expect(PREWRITE_CONSULTATION_LIMITS.researchTimeoutMs).toBe(180_000);
    expect(PREWRITE_CONSULTATION_LIMITS.councilTimeoutMs).toBe(180_000);
    expect(POSTWRITE_CONSULTATION_LIMITS.researchMaxRounds).toBe(6);
    expect(POSTWRITE_CONSULTATION_LIMITS.councilMaxRounds).toBe(2);
    expect(POSTWRITE_CONSULTATION_LIMITS.researchTimeoutMs).toBe(150_000);
    expect(POSTWRITE_CONSULTATION_LIMITS.councilTimeoutMs).toBe(150_000);
    const researcherPrompt = await loadAgentPrompt('researcher-agent');
    expect(researcherPrompt.system).toContain('并行批量查询');

    const seen: Array<{
      role: string;
      maxRounds: number;
      allowedTools: readonly string[];
      vars: Record<string, string>;
    }> = [];
    const phases: string[] = [];
    const res = await runPreWriteImportanceConsultation({
      assessment: triggeredAssessment,
      episodeId: 'ep-1',
      episodeIndex: 0,
      onPhase: (phase) => phases.push(phase),
      ctx: makeConsultCtx(new AbortController().signal, async (args) => {
        seen.push({
          role: args.operationRole,
          maxRounds: args.maxRounds,
          allowedTools: args.allowedTools,
          vars: args.vars,
        });
        return { content: '方向：紧凑开局\n理由：抓力优先\n展开：前500字起冲突' };
      }),
    });

    expect(res).toContain('【高难章战前导演执行决议】');
    expect(phases).toEqual(['prewrite-director', 'prewrite-research', 'prewrite-council']);
    expect(seen.filter((s) => s.role === 'chain-researcher').map((s) => s.maxRounds)).toEqual([5]);
    expect(seen.find((s) => s.role === 'chain-researcher')?.vars.brief).toContain('第 4 轮起');
    // Populated research memo activates the 0-tool 1-round council fast path.
    const councilCalls = seen.filter((s) => s.role === 'chain-council-member');
    expect(councilCalls.map((s) => s.maxRounds)).toEqual([1, 1, 1]);
    expect(councilCalls.every((c) => c.allowedTools.length === 0)).toBe(true);
    expect(councilCalls.every((c) => c.vars.instruction?.includes('零工具直出优先'))).toBe(true);
  });

  it('degrades gracefully on researcher timeout while keeping prewrite council on 0-tool 1-round fast path with fallback context', async () => {
    let councilIdx = 0;
    const councilRoundsWhenNoMemo: number[] = [];
    const councilToolsWhenNoMemo: number[] = [];
    const councilTopicsWhenNoMemo: string[] = [];
    const res = await runPreWriteImportanceConsultation({
      assessment: triggeredAssessment,
      episodeId: 'ep-1',
      episodeIndex: 0,
      researchTimeoutMs: 25,
      councilTimeoutMs: 40,
      fallbackContextSummary: '本集梗概：暴雨夜城门封锁，主角被迫借伪造通行证过关',
      ctx: makeConsultCtx(new AbortController().signal, async (args) => {
        if (args.operationRole === 'chain-researcher') {
          return await new Promise(() => {}); // hangs until stage timeout
        }
        councilRoundsWhenNoMemo.push(args.maxRounds);
        councilToolsWhenNoMemo.push(args.allowedTools.length);
        councilTopicsWhenNoMemo.push(args.vars.topic ?? '');
        const idx = councilIdx++;
        if (idx === 0) {
          return { content: '方向：保留席位1\n理由：快速完成\n展开：有效建议' };
        }
        return await new Promise(() => {}); // members 2 & 3 hang until stage timeout
      }),
    });

    expect(res).not.toBeNull();
    expect(res).toContain('保留席位1');
    // Even when researcher times out, prewrite council MUST stay on 0-tool 1-round fast path!
    expect(councilRoundsWhenNoMemo).toEqual([1, 1, 1]);
    expect(councilToolsWhenNoMemo).toEqual([0, 0, 0]);
    expect(councilTopicsWhenNoMemo.every((t) => t.includes('暴雨夜城门封锁'))).toBe(true);
  });

  it('gives research and council independent per-stage timers instead of sharing one budget', async () => {
    const res = await runPreWriteImportanceConsultation({
      assessment: triggeredAssessment,
      episodeId: 'ep-1',
      episodeIndex: 0,
      researchTimeoutMs: 70,
      councilTimeoutMs: 70,
      ctx: makeConsultCtx(new AbortController().signal, async (args) => {
        await new Promise((resolve) => setTimeout(resolve, 45));
        if (args.operationRole === 'chain-researcher') {
          return { content: '研究员独立完成' };
        }
        return { content: '方向：议会独立完成\n理由：各自计时\n展开：总耗时超过单阶段预算仍成功' };
      }),
    });

    expect(res).toContain('研究员独立完成');
    expect(res).toContain('议会独立完成');
  });

  it('propagates parent AbortSignal immediately and never swallows user stop', async () => {
    const parent = new AbortController();
    const promise = runPreWriteImportanceConsultation({
      assessment: triggeredAssessment,
      episodeId: 'ep-1',
      episodeIndex: 0,
      researchTimeoutMs: 5_000,
      councilTimeoutMs: 5_000,
      ctx: makeConsultCtx(parent.signal, async (args) => {
        return await new Promise((_resolve, reject) => {
          args.abort.addEventListener('abort', () => {
            reject(new DOMException('user stopped', 'AbortError'));
          });
        });
      }),
    });

    setTimeout(() => parent.abort(new DOMException('user stopped', 'AbortError')), 15);
    await expect(promise).rejects.toThrow();
    expect(parent.signal.aborted).toBe(true);
  });
});

describe('write_chapter catch sentinel abort vs error + inspect_plot scene_graph episodeId forwarding', () => {
  it('forwards episodeId from inspect_plot(mode="scene_graph") to scene_graph_read', async () => {
    registerInternalLegacyReadDelegates();
    let capturedParams: unknown;
    setExecuteToolFn(async (toolId, params) => {
      if (toolId === 'scene_graph_read') capturedParams = params;
      return { title: toolId, output: JSON.stringify({ nodes: [], edges: [] }) };
    });

    const ctx: ToolContext = {
      sessionId: 's-plot',
      projectPath: '/proj',
      abort: new AbortController().signal,
    };
    expect(registry.get('scene_graph_read')).toBeDefined();
    await inspectPlotTool.execute({ mode: 'scene_graph', episodeId: 'ep-7' }, ctx);
    expect(capturedParams).toMatchObject({ episodeId: 'ep-7' });
  });

  it('chapterChainRuntime settles as aborted (not error) when beforeDagStart aborts, and forwards redacted error on genuine failure', async () => {
    const abortDir = mkdtempSync(path.join(os.tmpdir(), 'closure-proj-abort-rt-'));
    const errorDir = mkdtempSync(path.join(os.tmpdir(), 'closure-proj-error-rt-'));
    const parentAbort = createSession({
      agentName: 'leader',
      projectPath: abortDir,
      mode: 'execution',
    });
    const parentError = createSession({
      agentName: 'leader',
      projectPath: errorDir,
      mode: 'execution',
    });
    const sealedStatuses: string[] = [];

    const makeRuntime = (projectPath: string) =>
      createChapterChainRuntime(
        {
          runState: { getChainSnapshot: () => undefined },
          chapterOperations: new Map(),
          chapterCheckpointClaims: new Map(),
          chapterOperationControls: new Map(),
          inFlightChainSessions: new Set(),
          generateImpl: vi.fn(),
          nativeDialogue: undefined,
          runtime: {
            dispatchSubagent: async ({
              complete,
            }: {
              complete: (a: { session: unknown }) => Promise<unknown>;
            }) => ({
              result: await complete({
                session: { id: `child-${projectPath}`, projectPath, permissionMode: 'execution' },
              }),
            }),
          },
        } as never,
        {
          requireNativeDialogue: async () => ({}) as never,
          makeChainNativeLoopFactory: () => undefined,
          makeInChainReadonlyLoopRunner: () => async () => ({ content: '' }),
        } as never,
        {
          persistChainSnapshot: vi.fn(),
          persistDurableChainCheckpoint: vi.fn(async () => {}),
          releaseChapterSnapshotClaim: vi.fn(async () => {}),
          sealDurableChainRun: vi.fn(async (_sid: string, status: string) => {
            sealedStatuses.push(status);
          }),
        } as never,
        { isChapterSafetyRefusalCause: () => false } as never,
      );

    try {
      const abortEvents: ChainStreamEvent[] = [];
      const ac = new AbortController();
      const abortSummary = await makeRuntime(abortDir).methods.runChapterChain(
        parentAbort.id,
        {},
        {
          requirement: 'ep-1',
          abort: ac.signal,
          emitChainEvent: (e) => abortEvents.push(e),
          beforeDagStart: async () => {
            ac.abort(new DOMException('user clicked stop', 'AbortError'));
            throw new DOMException('user clicked stop', 'AbortError');
          },
        },
      );
      expect(abortSummary.status).toBe('aborted');
      expect(abortEvents.at(-1)).toEqual({
        type: 'chain-node-done',
        data: { nodeId: CHAIN_RUN_SENTINEL_NODE_ID, status: 'aborted' },
      });
      expect(sealedStatuses.at(-1)).toBe('aborted');

      const errorEvents: ChainStreamEvent[] = [];
      await expect(
        makeRuntime(errorDir).methods.runChapterChain(
          parentError.id,
          {},
          {
            requirement: 'ep-1',
            emitChainEvent: (e) => errorEvents.push(e),
            beforeDagStart: async () => {
              throw new Error('upstream 502 Bearer tok_abc123\n  at stack.ts:12');
            },
          },
        ),
      ).rejects.toThrow('upstream 502');
      expect(errorEvents.at(-1)).toEqual({
        type: 'chain-node-done',
        data: {
          nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
          status: 'error',
          error: 'upstream 502 Bearer [REDACTED]',
        },
      });
      expect(sealedStatuses.at(-1)).toBe('error');
    } finally {
      evictSession(parentAbort.id);
      evictSession(parentError.id);
      rmBestEffort(abortDir);
      rmBestEffort(errorDir);
    }
  });

  it('write_chapter catch emits sentinel aborted on AbortError and sentinel error with concise reason on failure', async () => {
    const frozenProject = {
      meta: { name: 'TestBook', id: 'proj-1' },
      episode_outlines: [
        { id: 'ep-1', index: 0, title: 'Ch1', summary: 'start', core_event: 'hook' },
      ],
      scene_graph: {
        version: 1,
        updatedBy: 'user',
        art_overrides: [],
        lines: [{ id: 'main', name: '主线' }],
        nodes: [
          {
            id: 'sc-1',
            episodeId: 'ep-1',
            title: 'Scene 1',
            lineTags: ['main'],
            storyTime: 1,
            presentationOrder: { chapter: 0, pos: 0 },
            role: 'normal',
          },
        ],
        edges: [],
      },
      asset_cards: [{ id: 'c1', type: 'character', name: 'Hero' }],
      novel: { chapters: [] },
    };

    const runWithThrow = async (ac: AbortController, throwFn: () => never) => {
      const events: ChainStreamEvent[] = [];
      const emitChildEvent = vi.fn();
      let capturedEmitChild: unknown;
      const res = await executeChapterWorkflow(
        { episodeId: 'ep-1', skipReadinessValve: true } as never,
        {
          sessionId: 's-wc',
          projectPath: '/proj-wc',
          abort: ac.signal,
          emitChainEvent: (e) => events.push(e),
          emitChildEvent,
          manualChapter: {
            author: {
              kind: 'manual-chapter',
              operation: { sessionId: 's-wc', originalRequestId: 'r1', projectPath: '/proj-wc' },
            } as never,
            basis: { project: frozenProject } as never,
            validateSource: async () => {},
          },
          skillExecutor: {
            observeNativeChapterWorldSource: async () => ({ kind: 'world-source', hash: 'h1' }),
            prepareChapterOperation: async () => {},
            qualifyChapterLanding: async () => false,
            resolveNativeReadContext: async () => ({
              status: 'qualified',
              context: {
                version: 1,
                workId: 'w1',
                h: { kind: 'whole-book-author-plan' },
                t: { kind: 'unknown' },
                pov: { kind: 'author' },
                presentationOrder: { orderedEpisodeIds: ['ep-1'] },
              },
            }),
            runChapterChain: async (
              _sid: string,
              _artifacts: unknown,
              opts?: { emitChildEvent?: unknown },
            ) => {
              capturedEmitChild = opts?.emitChildEvent;
              throwFn();
            },
          } as never,
        },
      );
      return { res, events, emitChildEvent, capturedEmitChild };
    };

    const ac1 = new AbortController();
    const abortedRun = await runWithThrow(ac1, () => {
      ac1.abort(new DOMException('stopped', 'AbortError'));
      throw new DOMException('stopped', 'AbortError');
    });
    expect(abortedRun.capturedEmitChild).toBe(abortedRun.emitChildEvent);
    expect(abortedRun.events).toEqual([
      { type: 'chain-node-done', data: { nodeId: CHAIN_RUN_SENTINEL_NODE_ID, status: 'aborted' } },
    ]);
    expect(abortedRun.res.metadata?.type).toBe('workbench-chapter-aborted');

    const ac2 = new AbortController();
    const errorRun = await runWithThrow(ac2, () => {
      throw new Error('rate limit sk-secret999999\nstack line');
    });
    expect(errorRun.events).toEqual([
      {
        type: 'chain-node-done',
        data: {
          nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
          status: 'error',
          error: 'rate limit sk-[REDACTED]',
        },
      },
    ]);
    expect(errorRun.res.metadata?.type).toBe('workbench-chapter-recovery');
  });
});
