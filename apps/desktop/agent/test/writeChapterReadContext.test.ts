import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  buildNativeReadContext,
  type NativeReadContext,
  type NativeReadContextResolution,
  type ReadContextSelection,
} from '@closure/shared-contracts';
import { fixtureChapterTool } from './chapterToolFixture';
import type { ToolContext } from '../src/types';
import type { RunSnapshotSummary } from '../src/contracts/run';

// Original context qualification precedes prefetch. Unknown T performs no narrative IO.
const testHash = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');

const OUTLINES = [
  { id: 'ep1', index: 0 },
  { id: 'ep2', index: 1 },
];
const CHAPTERS = [
  { id: 'ch-1', sort_order: 0 },
  { id: 'ch-2', sort_order: 1 },
];

/** 真 builder 铸 qualified 上下文（生产形态，非手拼镜像）：target ep2（ordinal 1），prior=[ep1]。 */
function buildQualified(
  storyTimeEndByEpisode: Array<{ episodeId: string; storyTimeEnd: number }>,
): NativeReadContext {
  const selection: ReadContextSelection = {
    version: 1,
    hBoundary: 'target-chapter',
    pov: 'author',
    ...(storyTimeEndByEpisode.length ? { storyTime: 5 } : {}),
  };
  const built = buildNativeReadContext({
    selection,
    projectPath: '/proj/alpha',
    sessionId: 'leader-session-1',
    workId: 'w1',
    originalRequestId: 'req-42',
    targetEpisodeId: 'ep2',
    episodeOutlines: OUTLINES,
    novelChapters: CHAPTERS,
    characterCardIds: [],
    storyTimeEndByEpisode,
    provenance: {
      source: 'workbench-answer',
      questionEntryId: '1',
      answerEntryId: '2',
      grantedAtMs: 1,
    },
    hash: testHash,
  });
  if (!built.ok) throw new Error(`fixture build failed: ${built.reason}`);
  return built.context;
}

const QUALIFIED_T5 = buildQualified([{ episodeId: 'ep1', storyTimeEnd: 5 }]); // T ordinal-bound ceiling 5
const QUALIFIED_T_UNKNOWN = buildQualified([]); // 无 time window → T unknown

const SUMMARY_OK: RunSnapshotSummary = {
  status: 'completed',
  routeDecision: { decision: 'accept_as_truth', reason: '正文升级' },
  reviewVerdict: 'pass',
  draftTitle: '第二章 B 城',
  draftWordCount: 2800,
  errors: [],
  chapter_accept: {
    chapterId: 'ch_001',
    candidate: { title: '第二章 B 城', content: '正文…', wordCount: 2800 },
    runId: 'run_mock',
  },
};

type ResolveImpl = () => Promise<NativeReadContextResolution>;
type ToolCallRecord = {
  params: Record<string, unknown>;
  sessionId: unknown;
  projectPath: unknown;
  abort: unknown;
};

describe('write_chapter：read-context 消费 seam（2026-10-22）', () => {
  let projectPath = '';
  let ctx: ToolContext;
  let orderLog: string[];
  let toolCalls: ToolCallRecord[];
  let resolveSpy: ReturnType<typeof vi.fn>;

  /** spy build_world_snapshot：记录调用序/参数/ctx 身份；三投影统一可注入产物 + 全等观测。 */
  async function registerSpyWorldTool(): Promise<void> {
    const { registry } = await import('../src/tool/registry');
    registry.register({
      id: 'build_world_snapshot',
      description: 'spy world snapshot (read-context seam test)',
      parameters: z
        .object({ projection: z.enum(['state', 'cognition', 'presence']) })
        .passthrough(),
      execute: async (input, toolCtx) => {
        const projection = (input as { projection: string }).projection;
        orderLog.push(`fetch:${projection}`);
        toolCalls.push({
          params: input as Record<string, unknown>,
          sessionId: toolCtx.sessionId,
          projectPath: toolCtx.projectPath,
          abort: toolCtx.abort,
        });
        const metadata = {
          ok: true,
          nativeChapterWorldSource: { projectId: 'native-p', valueSha256: 'sha-1' },
          ...(projection === 'state'
            ? { snapshots: [{ subjects: [{ subjectId: 'char-1' }] }] }
            : {}),
          ...(projection === 'cognition'
            ? { snapshot: { characters: [{ subjectId: 'char-1' }] } }
            : {}),
          ...(projection === 'presence'
            ? {
                signals: [
                  {
                    characterSubjectId: 'char-1',
                    factPath: 'world.foo',
                    evidenceSceneId: 's1',
                    presenceSceneId: 's9',
                    storyTime: 3,
                  },
                ],
              }
            : {}),
        };
        return { title: 'build_world_snapshot', output: '', metadata };
      },
    });
  }

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-write-chapter-rc-'));
    orderLog = [];
    toolCalls = [];
    resolveSpy = vi.fn();
    ctx = {
      sessionId: 'leader-session-1',
      projectPath,
      abort: new AbortController().signal,
      skillExecutor: {
        runChapterChain: vi.fn().mockResolvedValue(SUMMARY_OK),
        runSubagent: vi.fn(),
        executeSkillByName: vi.fn(),
        observeNativeChapterWorldSource: async () => {
          orderLog.push('observe');
          return { state: 'present', projectId: 'native-p', valueSha256: 'sha-1' };
        },
        prepareChapterOperation: async () => {}, // no-op（见文件头注）；write-chapter 自身守卫仍真跑
      },
    };
    const doc = {
      meta: {
        id: 'proj-1',
        name: 'demo',
        type: 'novel',
        version: 1,
        created_at: '2026-07-31T00:00:00Z',
        updated_at: '2026-07-31T00:00:00Z',
      },
      creative_brief: { genre: '都市奇幻', genre_tags: ['都市', '奇幻'] },
      world_setting: { premise: '灵气复苏的现代都市' },
      asset_cards: [
        {
          id: 'char-1',
          type: 'character',
          name: '林动',
          tier: 'core',
          summary: '坚韧少年',
          narrative: { storyFunction: '主角' },
          desireAndBottomline: { coreDesire: '变强守护家族' },
          personality: { coreTraits: ['坚韧'] },
        },
      ],
      scene_graph: {
        nodes: [
          { id: 's1', episodeId: 'ep2', storyTime: 0, presentationOrder: { chapter: 1, pos: 0 } },
        ],
        edges: [],
        lines: [{ id: 'l1', name: '主线', topology_role: 'converging' }],
      },
      promise_registry: { promises: [], beats: [], version: 0 },
      episode_outlines: [
        { id: 'ep1', index: 0, title: '前章' },
        { id: 'ep2', index: 1, title: '本卷' },
      ],
    };
    writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(doc), 'utf8');
  });

  afterEach(() => {
    // Task-private fixture retained for diagnosis.
    vi.resetModules();
  });

  /**
   * 通用执行。`impl === undefined` = seam 键缺席（legacy 未接线形态——skillExecutor 上根本不
   * 挂 resolveNativeReadContext）；否则包一层 orderLog.push('resolve') 记录解析时序。
   * author 一律 ctx.nativeTurnReference（ordinary 路；manual 双路由属 manualChapter 测试面）。
   */
  async function runChapter(
    impl?: ResolveImpl,
    expectedRun = true,
  ): Promise<Record<string, unknown>> {
    ctx.nativeTurnReference = { originalRequestId: 'req-42' };
    if (impl) {
      // 零参包装（vi.fn 记录完整调用参数与 arity 无关——toHaveBeenCalledWith 仍可断言三参）。
      resolveSpy = vi.fn(async () => {
        orderLog.push('resolve');
        return impl();
      });
      (ctx.skillExecutor as { resolveNativeReadContext?: unknown }).resolveNativeReadContext =
        resolveSpy;
    }
    await registerSpyWorldTool();
    const writeChapterTool = await fixtureChapterTool();
    const result = await writeChapterTool.execute(
      { episodeId: 'ep2', chapterBrief: { goal: 'G' } },
      ctx,
    );
    const runChapterChain = ctx.skillExecutor!.runChapterChain as ReturnType<typeof vi.fn>;
    expect(runChapterChain).toHaveBeenCalledTimes(expectedRun ? 1 : 0);
    if (!expectedRun) return result.metadata ?? {};
    return runChapterChain.mock.calls[0]![1] as Record<string, unknown>;
  }

  it('qualifies before world observation and passes the same scope and cancellation into all T projections', async () => {
    const artifacts = await runChapter(async () => ({
      status: 'qualified',
      context: QUALIFIED_T5,
    }));
    expect(orderLog).toEqual([
      'resolve',
      'observe',
      'fetch:state',
      'fetch:cognition',
      'fetch:presence',
    ]);
    for (const call of toolCalls) {
      expect(call.params).toMatchObject({ at: 5, readOnly: true });
      expect(call.sessionId).toBe(ctx.sessionId);
      expect(call.abort).toBe(ctx.abort);
    }
    expect(artifacts.read_context).toEqual({
      status: 'qualified',
      context: QUALIFIED_T5,
      delivery: 'prepared',
    });
    expect(artifacts.world_state_snapshot).toBeDefined();
    expect(artifacts.cognition_snapshot).toBeDefined();
    expect(artifacts.presence_signal).toBeDefined();
  });
  it('unknown T observes source identity and performs zero world, cognition or presence reads', async () => {
    const artifacts = await runChapter(async () => ({
      status: 'qualified',
      context: QUALIFIED_T_UNKNOWN,
    }));
    expect(orderLog).toEqual(['resolve', 'observe']);
    expect(toolCalls).toHaveLength(0);
    expect(artifacts.read_context).toMatchObject({
      status: 'qualified',
      worldProjections: 'omitted-time-unknown',
      delivery: 'prepared',
    });
    expect(artifacts.world_state_snapshot).toBeUndefined();
    expect(artifacts.cognition_snapshot).toBeUndefined();
    expect(artifacts.presence_signal).toBeUndefined();
  });
  it.each(['unavailable', 'missing'] as const)(
    'refuses %s scope before project preparation or world observation',
    async (scenario) => {
      const result = await runChapter(
        scenario === 'missing'
          ? undefined
          : async () => ({ status: 'unavailable', reason: 'legacy-missing-evidence' }),
        false,
      );
      expect(result).toMatchObject({
        type: 'read-context-unavailable',
        reason: 'legacy-missing-evidence',
      });
      expect(orderLog).toEqual(scenario === 'missing' ? [] : ['resolve']);
      expect(toolCalls).toHaveLength(0);
    },
  );
  it('propagates cancellation before any prefetch', async () => {
    const abort = new AbortController();
    ctx.abort = abort.signal;
    await expect(
      runChapter(async () => {
        abort.abort(new Error('author cancelled'));
        return { status: 'qualified', context: QUALIFIED_T5 };
      }),
    ).rejects.toThrow('author cancelled');
    expect(orderLog).toEqual(['resolve']);
    expect(ctx.skillExecutor!.runChapterChain).not.toHaveBeenCalled();
  });
  it('does not turn resolver failure into empty narrative context', async () => {
    await expect(
      runChapter(async () => {
        throw new Error('source offline');
      }),
    ).rejects.toThrow('source offline');
    expect(toolCalls).toHaveLength(0);
    expect(ctx.skillExecutor!.runChapterChain).not.toHaveBeenCalled();
  });
});
