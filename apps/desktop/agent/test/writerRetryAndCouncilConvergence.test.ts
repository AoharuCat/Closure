import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import { createWorkflowRuntime } from '../src/runtime/workflow';
import { createReadonlyConvergenceGuard } from '../src/runtime/workflow/childReadonlyGuards';
import { postProcessNativeToolDispatch } from '../src/runtime/workflow/nativeToolDispatchPostProcess';
import { createAgentPathologyGuards } from '../src/runtime/agentPathologyGuards';
import { getSharedRuntimeThreePointTrace } from '../src/runtime/workflow/runtimeThreePointTrace';
import {
  createWriterNode,
  isTransientWriterTransportError,
  WRITER_PHASE1_COMPLETE_BRIEF_MAX_ROUNDS,
  WRITER_READONLY_TOOL_IDS,
} from '../src/nodes/writer-node';
import { closeDb } from '../src/agent/persistence';
import { scriptedNativePorts } from './scriptedNativeFixtures';
import { rmBestEffort } from './rmBestEffort';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { RunSnapshot } from '../src/contracts/run';
import type { ToolContext, ToolDefinition } from '../src/types';

registerBuiltinTools();

const SAMPLE_PROJECT_YAML = [
  'meta:',
  '  id: proj-retry-council',
  '  title: 测试书',
  '  version: 1',
  'episode_outlines:',
  '  - id: ep-1',
  '    index: 1',
  '    title: 第一章',
  '  - id: ep-2',
  '    index: 2',
  '    title: 第二章',
  '  - id: ep-3',
  '    index: 3',
  '    title: 第三章',
  'novel:',
  '  chapters:',
  '    - id: ch-1',
  '      title: 第一章',
  '      sort_order: 0',
  '      sections: [{ id: s1, sort_order: 0, content_file: chapters/ch-1.md }]',
  '    - id: ch-2',
  '      title: 第二章',
  '      sort_order: 1',
  '      sections: [{ id: s2, sort_order: 0, content_file: chapters/ch-2.md }]',
  '    - id: ch-3',
  '      title: 第三章',
  '      sort_order: 2',
  '      sections: [{ id: s3, sort_order: 0, content_file: chapters/ch-3.md }]',
  '',
].join('\n');

const VALID_BRIEF = {
  plan: '按规划起草本章',
  execution_plan: [{ scene_ref: 'sc-1', beat_coverage: '推开塔楼铁门' }],
  entries: [{ ref: 'ch-1', kind: 'chapter', key_facts: [{ fact: '雨夜潜入', source: '第1章' }] }],
  issues: [],
  deviations: [],
};

const VALID_DRAFT = {
  title: '第二章',
  text: '雨丝斜切过塔楼窗沿，沈砚合上手里的铜印，缓步推开铁门。'.repeat(20),
  summary: '沈砚推开铁门。',
};

const VALID_DECLARATION = {
  present: ['沈砚'],
  mentioned: [],
  synopsis: '沈砚在雨夜推开塔楼铁门。',
};

function makeProjectDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-w19b-agent-'));
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(path.join(dir, 'project.yaml'), SAMPLE_PROJECT_YAML, 'utf-8');
  return dir;
}

function makeAllWriterTools(): Map<string, ToolDefinition> {
  const m = new Map<string, ToolDefinition>();
  for (const id of WRITER_READONLY_TOOL_IDS) {
    m.set(id, {
      id,
      description: id,
      parameters: {} as ToolDefinition['parameters'],
      execute: async () => ({ title: id, output: 'ok', metadata: { ok: true } }),
    });
  }
  return m;
}

function makeRun(projectPath: string, chapterBrief: Record<string, unknown>): RunSnapshot {
  return {
    id: 'run-w19b',
    workflowId: 'chapter-chain',
    projectPath,
    status: 'running',
    artifacts: {
      chapter_brief: chapterBrief,
      chapter_brief_input: { episodeId: 'ep-2' },
    },
    checkpoints: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as unknown as RunSnapshot;
}

describe('Worker 19B agent convergence, retrieval & writer retry guards', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    setExecuteToolFn(undefined);
    for (const dir of tempDirs.splice(0)) {
      closeDb(dir);
      rmBestEffort(dir);
    }
  });

  it('strips tools on readonly council final round and never marks final-round guidance as isError', async () => {
    const projectPath = makeProjectDir();
    tempDirs.push(projectPath);
    setExecuteToolFn(async () => ({
      title: 'ok',
      output: '真实证据：角色A在第1章持有钥匙。',
      metadata: { ok: true },
    }));

    const dummyTool: ToolDefinition = {
      id: 'recall_story',
      description: 'recall',
      parameters: {} as ToolDefinition['parameters'],
      execute: async () => ({ title: 'recall_story', output: '证据A', metadata: { ok: true } }),
    };
    const guard = createReadonlyConvergenceGuard({
      role: 'council-member-agent',
      maxRounds: 3,
      tools: [dummyTool],
    });
    expect(guard.isFinalRoundDisabled()).toBe(false);
    await guard.wrappedTools[0]!.execute({}, { projectPath } as ToolContext);
    expect(guard.isFinalRoundDisabled()).toBe(false);
    await guard.wrappedTools[0]!.execute({}, { projectPath } as ToolContext);
    expect(guard.isFinalRoundDisabled()).toBe(true);

    // Even if a tool call still arrives on the final round, post-processing must return isError: false
    const finalRes = await guard.wrappedTools[0]!.execute({}, { projectPath } as ToolContext);
    expect(finalRes.metadata?.reason).toBe('readonly-final-round-tools-disabled');
    const guards = createAgentPathologyGuards();
    const post = postProcessNativeToolDispatch({
      args: {
        sessionId: 's-council',
        session: { id: 's-council', projectPath, messages: [] } as never,
        requestId: 'req-1',
        lane: 'child',
        tools: guard.wrappedTools,
        modelRef: undefined,
        abort: new AbortController().signal,
        maxRounds: 3,
      } as never,
      call: { callId: 'c1', toolName: 'recall_story', args: {}, sourceMessageId: 'm3' },
      dispatched: {
        content: finalRes.output,
        toolResults: [
          {
            toolCallId: 'c1',
            toolName: 'recall_story',
            output: finalRes.output,
            metadata: finalRes.metadata,
          },
        ],
      },
      ephemeralCarrier: false,
      traceCallId: 'trace-1',
      repeatedVerdict: { status: 'ok', count: 1 },
      researchResults: [],
      exemptGateHoldRounds: new Set(),
      seenToolRoundIds: new Set(['m1', 'm2', 'm3']),
      pathologyGuards: guards,
      threePointTrace: getSharedRuntimeThreePointTrace(),
      hasPendingQuestion: () => false,
      state: {
        activeMethodology: undefined,
        activeOverlay: undefined,
        pendingMidTurnMethodologyCallId: undefined,
        presentedResult: false,
        currentToolRoundHadProgress: false,
        lastToolOutcomeSignature: undefined,
        pendingPathologyConvergenceNote: undefined,
        pathologyConvergenceTriggered: false,
        fallbackGateHoldCount: 0,
      },
    });
    expect(post.isError).toBe(false);

    // End-to-end: resolveTools() returns [] once readonly child enters final round
    const observedResolvedToolCounts: number[] = [];
    let step = 0;
    const gen = vi.fn<GenerateFn>(async () => {
      step += 1;
      if (step <= 2) {
        return {
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [
            { id: `tc-${step}`, name: 'recall_story', arguments: JSON.stringify({ mode: 'list' }) },
          ],
        };
      }
      return { content: '最终议会结论：按证据执行。', finishReason: 'stop' };
    });
    const ports = scriptedNativePorts(gen);
    const origRunChild = ports.runNativeChild;
    ports.runNativeChild = vi.fn(async (input, execTool) => {
      const wrappedExec = async (call: Parameters<typeof execTool>[0]) => {
        const out = await execTool(call);
        if (input.resolveTools) {
          observedResolvedToolCounts.push((await input.resolveTools()).length);
        }
        return out;
      };
      return origRunChild(input, wrappedExec);
    });
    const runtime = createWorkflowRuntime({ generate: gen, nativeDialogue: ports });
    const parent = runtime.createSession({ agentName: 'leader', projectPath });
    const result = await runtime.runAgentWithExplicitSystem(
      parent.id,
      'researcher-agent',
      { brief: '分析本章转折' },
      { allowedTools: ['recall_story'], maxRounds: 3 },
    );
    expect(result.content).toContain('最终议会结论');
    expect(observedResolvedToolCounts).toEqual([1, 0]);
  });

  it('supports read_chapters(full_text) with fromIndex/toIndex, enforces range cap & horizon, and mitigates snapshot/atlas friction', async () => {
    const projectPath = makeProjectDir();
    tempDirs.push(projectPath);
    const delegated: Array<{ toolId: string; params: Record<string, unknown> }> = [];
    setExecuteToolFn(async (toolId, params) => {
      delegated.push({ toolId, params: params as Record<string, unknown> });
      if (toolId === 'chapter_read') {
        const chId = String((params as { chapterId?: string }).chapterId ?? '');
        return {
          title: `chapter_read:${chId}`,
          output: `正文内容(${chId}): ${'甲'.repeat(200)}`,
          metadata: { ok: true },
        };
      }
      if (toolId === 'build_world_snapshot') {
        return {
          title: 'build_world_snapshot',
          output: '快照查询失败: workbench-session-not-found',
          metadata: { ok: false, error: 'workbench-session-not-found' },
        };
      }
      if (toolId === 'query_world_slice') {
        return {
          title: 'query_world_slice',
          output: '## 世界切片\n- ep-1: 沈砚到达黑塔',
          metadata: { ok: true },
        };
      }
      if (toolId === 'atlas_scene_readback') {
        return {
          title: 'atlas_scene_readback',
          output: 'atlas-read-budget',
          metadata: { ok: false, error: 'atlas-read-budget' },
        };
      }
      return { title: toolId, output: 'ok', metadata: { ok: true } };
    });

    const readChapters = registry.get('read_chapters')!;
    const ctx = { sessionId: 's1', projectPath } as ToolContext;

    // Single chapter via fromIndex === toIndex
    const single = await readChapters.execute({ mode: 'full_text', fromIndex: 2, toIndex: 2 }, ctx);
    expect(single.metadata?.ok).toBe(true);
    expect(single.output).toContain('正文内容(ch-2)');

    // Multi-chapter range 1..3 bounded by chapter-bounded horizon (only ep-1, ep-2 allowed)
    const bounded = await readChapters.execute(
      { mode: 'full_text', fromIndex: 1, toIndex: 3 },
      {
        ...ctx,
        readContext: {
          h: { kind: 'chapter-bounded', targetOrdinal: 1, includeTargetPreEdit: false },
          pov: { kind: 'author' },
          t: { kind: 'unknown', reason: 'none' },
          presentationOrder: { orderedEpisodeIds: ['ep-1', 'ep-2', 'ep-3'] },
        } as unknown as ToolContext['readContext'],
      },
    );
    expect(bounded.metadata?.ok).toBe(true);
    expect(bounded.output).toContain('ch-1');
    expect(bounded.output).toContain('ch-2');
    expect(bounded.output).not.toContain('ch-3');

    // Too wide range (>5) returns clear self-correction guidance
    const tooWide = await readChapters.execute(
      { mode: 'full_text', fromIndex: 1, toIndex: 8 },
      ctx,
    );
    expect(tooWide.metadata?.ok).toBe(false);
    expect(tooWide.metadata?.reason).toBe('index-range-too-wide');

    // inspect_world(snapshot) falls back to query_world_slice on workbench-session-not-found
    const inspectWorld = registry.get('inspect_world')!;
    const snap = await inspectWorld.execute({ mode: 'snapshot' }, ctx);
    expect(snap.metadata?.ok).toBe(true);
    expect(snap.metadata?.fallbackFrom).toBe('build_world_snapshot');
    expect(snap.output).toContain('沈砚到达黑塔');

    // inspect_atlas(scene_readback) passes bounded default limit=20 and appends self-correction hint
    const inspectAtlas = registry.get('inspect_atlas')!;
    const atlasRes = await inspectAtlas.execute({ mode: 'scene_readback' }, ctx);
    const atlasCall = delegated.find((d) => d.toolId === 'atlas_scene_readback');
    expect(atlasCall?.params.limit).toBe(20);
    expect(atlasRes.output).toContain('inspect_atlas(mode="capabilities")');
  });

  it('auto-retries writer-node once on pre-prose acp-spike transport drop, bounds Phase 1 budget, and never retries abort', async () => {
    expect(isTransientWriterTransportError(new Error('acp-spike-terminal-with-pending-tool'))).toBe(
      true,
    );
    expect(isTransientWriterTransportError(new DOMException('aborted', 'AbortError'))).toBe(false);
    expect(
      isTransientWriterTransportError(new Error('read-context-unavailable:source-changed')),
    ).toBe(false);

    const projectPath = makeProjectDir();
    tempDirs.push(projectPath);
    const tools = makeAllWriterTools();

    // 1. Phase 1 transient drop -> 1 clean retry succeeds with bounded Phase 1 budget (<= 8)
    let phase1Calls = 0;
    let observedPhase1Budget: number | undefined;
    const createLoop1 = vi.fn(async () => ({
      loop: (loopArgs: { phase?: string; budget: number }) => async () => {
        if (loopArgs.phase === 'verification') {
          observedPhase1Budget = loopArgs.budget;
          phase1Calls += 1;
          if (phase1Calls === 1) throw new Error('acp-spike-terminal-with-pending-tool');
          return {
            status: 'stopped' as const,
            content: `${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`,
            messages: [],
            rounds: 1,
          };
        }
        if (loopArgs.phase === 'writing') {
          return {
            status: 'stopped' as const,
            content: `${JSON.stringify(VALID_DRAFT)}\n<DRAFT_READY>`,
            messages: [],
            rounds: 1,
          };
        }
        return {
          status: 'stopped' as const,
          content: `${JSON.stringify(VALID_DECLARATION)}\n<CAST_DECLARATION_READY>`,
          messages: [],
          rounds: 1,
        };
      },
    }));
    const node1 = createWriterNode({
      generate: vi.fn() as unknown as GenerateFn,
      createNativeLoop: createLoop1 as never,
      resolveTool: (id) => tools.get(id),
    });
    const res1 = await node1.run({
      run: makeRun(projectPath, { goal: '推进调查线', scenes: [{ id: 'sc-1', summary: '推门' }] }),
    } as never);
    expect(res1.stateKey).toBe('draft.initial');
    expect(phase1Calls).toBe(2);
    expect(observedPhase1Budget).toBe(WRITER_PHASE1_COMPLETE_BRIEF_MAX_ROUNDS);

    // 2. AbortError must never retry
    let abortCalls = 0;
    const createLoopAbort = vi.fn(async () => ({
      loop: () => async () => {
        abortCalls += 1;
        throw new DOMException('cancelled', 'AbortError');
      },
    }));
    const nodeAbort = createWriterNode({
      generate: vi.fn() as unknown as GenerateFn,
      createNativeLoop: createLoopAbort as never,
      resolveTool: (id) => tools.get(id),
    });
    await expect(
      nodeAbort.run({ run: makeRun(projectPath, { goal: '推进' }) } as never),
    ).rejects.toThrow();
    expect(abortCalls).toBe(1);
  });
});
