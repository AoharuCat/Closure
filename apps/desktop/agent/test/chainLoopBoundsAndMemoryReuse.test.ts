import { afterEach, describe, expect, it, vi } from 'vitest';
import { episodeOutlineSchema, sceneNodeSchema, type SceneGraph } from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import type { ToolContext } from '../src/types';
import type { WritingMemoryPacket } from '../src/nodes/writing-memory';

const mockCompileWritingMemory = vi.fn();
const mockRunBoundedLoop = vi.fn();

function makeHealthyWritingMemory(
  overrides?: Partial<WritingMemoryPacket['actual']>,
): WritingMemoryPacket {
  return {
    version: 1,
    authorPlan: {
      origin: 'author-plan-reference',
      constraints: {},
      scenes: [],
      connections: [],
      promiseTasks: [],
    },
    actual: {
      state: { subjects: [{ subjectId: 'char-hero', state: { location: 'dock' } }] },
      gaps: [],
      ...overrides,
    },
    acceptedPromise: undefined as unknown as WritingMemoryPacket['acceptedPromise'],
    gaps: [...(overrides?.gaps ?? [])],
  };
}

vi.mock('../src/nodes/writing-memory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/nodes/writing-memory')>();
  return {
    ...actual,
    compileWritingMemory: (...args: Parameters<typeof actual.compileWritingMemory>) =>
      mockCompileWritingMemory(...args),
  };
});

vi.mock('../src/nodes/revision-optimizer-node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/nodes/revision-optimizer-node')>();
  return {
    ...actual,
    runBoundedInChainReadonlyToolLoop: (
      ...args: Parameters<typeof actual.runBoundedInChainReadonlyToolLoop>
    ) => {
      mockRunBoundedLoop(...args);
      return actual.runBoundedInChainReadonlyToolLoop(...args);
    },
  };
});

import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import {
  buildWritingMemoryCacheKey,
  isSubstantiveHealthyWritingMemory,
} from '../src/nodes/briefWritingMemoryCacheHelper';
import { createMultiReviewNode } from '../src/nodes/multi-review-node';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import { dispatchDirectorAndAuthorInfoRelease } from '../src/tool/writeChapter/directorDispatch';

function makeSceneGraph(summary = '主角在码头核查旧账'): SceneGraph {
  return {
    nodes: [
      sceneNodeSchema.parse({
        id: 's1',
        episodeId: 'ep1',
        storyTime: 1,
        presentationOrder: { chapter: 0, pos: 0 },
        summary,
      }),
    ],
    edges: [],
    lines: [],
    art_overrides: [],
    version: 0,
    updatedBy: 'agent',
  };
}

function makeRun(
  artifacts: Record<string, unknown>,
  revisionCount = 0,
  runId = 'run-chain-bounds',
): RunSnapshot {
  return {
    runId,
    status: 'running',
    currentNodeId: null,
    projectPath: '/test-chain-bounds',
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
    revisionCount,
  };
}

afterEach(() => {
  mockCompileWritingMemory.mockReset();
  mockRunBoundedLoop.mockClear();
});

describe('RC-5A: directorDispatch round cap & prompt guidance', () => {
  const makeDirCtx = (
    runAgentWithExplicitSystem: NonNullable<
      ToolContext['skillExecutor']
    >['runAgentWithExplicitSystem'],
  ): ToolContext => ({
    sessionId: 'sess-dir',
    projectPath: '/test-dir',
    abort: new AbortController().signal,
    skillExecutor: {
      runChapterChain: vi.fn(),
      runAgentWithExplicitSystem,
      runSubagent: vi.fn(),
      executeSkillByName: vi.fn(),
    },
  });

  it('passes maxRounds: 4 in readonly mode and maxRounds: 6 in autoApply mode', async () => {
    const runAgentWithExplicitSystem = vi.fn(async () => ({
      content: JSON.stringify({
        entries: [],
        emotionPoints: [],
        emotionTarget: { emotion: '克制', steer: '稳中蓄压' },
      }),
    }));
    const ctx = makeDirCtx(runAgentWithExplicitSystem);
    const episodes = [episodeOutlineSchema.parse({ id: 'ep1', index: 0, title: '第一章' })];

    await dispatchDirectorAndAuthorInfoRelease(
      'ep1',
      { goal: '核查码头旧账' },
      { scene_graph: makeSceneGraph() },
      ctx,
      false,
      episodes,
    );
    await dispatchDirectorAndAuthorInfoRelease(
      'ep1',
      { goal: '核查码头旧账' },
      { scene_graph: makeSceneGraph() },
      ctx,
      true,
      episodes,
    );

    expect(runAgentWithExplicitSystem).toHaveBeenCalledTimes(2);
    const readonlyOpts = runAgentWithExplicitSystem.mock.calls[0]?.[3] as { maxRounds?: number };
    const autoOpts = runAgentWithExplicitSystem.mock.calls[1]?.[3] as { maxRounds?: number };
    expect(readonlyOpts?.maxRounds).toBe(4);
    expect(autoOpts?.maxRounds).toBe(6);
  });

  it('degrades gracefully to null if director hits round limit error', async () => {
    const ctx = makeDirCtx(
      vi.fn(async () => {
        throw new Error('turn-round-budget-exceeded:maxRounds=4');
      }),
    );
    const eps = [episodeOutlineSchema.parse({ id: 'ep1', index: 0, title: '第一章' })];
    const out = await dispatchDirectorAndAuthorInfoRelease(
      'ep1',
      { goal: '核查码头旧账' },
      { scene_graph: makeSceneGraph() },
      ctx,
      false,
      eps,
    );
    expect(out).toBeNull();
  });

  it('instructs director-agent prompt on 2-4 readonly and 4-6 autoApply convergence', async () => {
    const prompt = await loadAgentPrompt('director-agent');
    expect(prompt.system).toMatch(/并行批量/);
    expect(prompt.system).toMatch(/2–4/);
    expect(prompt.system).toMatch(/4–6/);
    expect(prompt.userTemplate).toMatch(/2–4/);
    expect(prompt.userTemplate).toMatch(/4–6/);
  });
});

describe('RC-5B: multi-review-node tool round bounds scoped per run()', () => {
  const passReviewJson = JSON.stringify({
    verdict: 'pass',
    summary: 'ok',
    dimensions: [],
    reasons: [],
  });
  const reviewArtifacts = (text: string) => ({
    chapter_brief_input: { episodeId: 'ep1', brief: {} },
    'draft.initial': { text },
  });

  it('uses maxToolRounds=3 on R1, maxToolRounds=2 on R2+, and isolates concurrent runs', async () => {
    const generate = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { content: passReviewJson, finishReason: 'stop' as const };
    });
    const node = createMultiReviewNode({ generate });

    const r1Run = makeRun(reviewArtifacts('第一章正文。林动站在码头边翻阅旧账本。'));
    await node.run({ run: r1Run, requirement: '审校第一章' });
    expect(mockRunBoundedLoop).toHaveBeenCalledTimes(1);
    expect(mockRunBoundedLoop.mock.calls[0]?.[0].maxToolRounds).toBe(3);
    expect(r1Run.artifacts['dual_review_round']).toBe(1);

    await node.run({ run: r1Run, requirement: '复审第一章' });
    expect(mockRunBoundedLoop).toHaveBeenCalledTimes(2);
    expect(mockRunBoundedLoop.mock.calls[1]?.[0].maxToolRounds).toBe(2);

    const concurrentR1 = makeRun(reviewArtifacts('并发首轮正文。'), 0, 'run-concurrent-r1');
    const concurrentR2 = makeRun(reviewArtifacts('并发复审正文。'), 1, 'run-concurrent-r2');
    await Promise.all([
      node.run({ run: concurrentR1, requirement: '并发首审' }),
      node.run({ run: concurrentR2, requirement: '并发复审' }),
    ]);
    const rounds = mockRunBoundedLoop.mock.calls.slice(2).map((c) => c[0].maxToolRounds);
    expect(rounds.sort()).toEqual([2, 3]);
  });
});

describe('RC-7: brief-compiler-node writing_memory Fail-Closed reuse', () => {
  function baseArtifacts(extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      chapter_brief_input: {
        episodeId: 'ep1',
        brief: { goal: '核查旧账', ending: '发现缺页', doNotWrite: '不剧透内鬼' },
      },
      scene_graph: makeSceneGraph('v1 摘要'),
      episode_outlines: [episodeOutlineSchema.parse({ id: 'ep1', index: 0, title: '第一章' })],
      native_chapter_source_revision: 'rev-abc-123',
      ...extra,
    };
  }

  it('reuses healthy substantive writing_memory on R2 when all inputs are unchanged', async () => {
    mockCompileWritingMemory.mockImplementation(async () => makeHealthyWritingMemory());
    const node = createBriefCompilerNode();
    const run = makeRun(baseArtifacts());

    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(1);
    const firstMemory = run.artifacts['writing_memory'];
    const meta = run.artifacts['writing_memory_meta'] as {
      key?: string;
      runId?: string;
      episodeId?: string;
    };
    expect(meta?.runId).toBe(run.runId);
    expect(meta?.episodeId).toBe('ep1');
    expect(meta?.key).toMatch(/^[a-f0-9]{64}$/);

    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(1);
    expect(run.artifacts['writing_memory']).toBe(firstMemory);
  });

  it('invalidates cache when compiled chapter_brief fields change', async () => {
    mockCompileWritingMemory.mockImplementation(async () => makeHealthyWritingMemory());
    const node = createBriefCompilerNode();
    const run = makeRun(baseArtifacts());
    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(1);

    run.artifacts['chapter_brief_input'] = {
      episodeId: 'ep1',
      brief: { goal: '追踪密使', ending: '发现缺页', doNotWrite: '不剧透内鬼' },
    };
    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(2);

    run.artifacts['chapter_brief_input'] = {
      episodeId: 'ep1',
      brief: { goal: '追踪密使', ending: '码头遇伏', doNotWrite: '不剧透内鬼' },
    };
    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(3);

    run.artifacts['chapter_brief_input'] = {
      episodeId: 'ep1',
      brief: { goal: '追踪密使', ending: '码头遇伏', doNotWrite: '禁写枪战' },
    };
    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(4);

    run.artifacts['episode_outlines'] = [
      episodeOutlineSchema.parse({
        id: 'ep1',
        index: 0,
        title: '第一章',
        character_progressions: [{ characterId: 'char-hero', from: '怀疑', to: '警觉' }],
      }),
    ];
    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(5);

    const baseKeyIn = {
      runId: 'r1',
      episodeId: 'ep1',
      artifacts: baseArtifacts(),
      allowAdult: false,
    };
    const k1 = buildWritingMemoryCacheKey({
      ...baseKeyIn,
      briefData: { characterProgressions: [{ characterId: 'c1', from: '怀疑', to: '警觉' }] },
    });
    const k2 = buildWritingMemoryCacheKey({
      ...baseKeyIn,
      briefData: { characterProgressions: [{ characterId: 'c1', from: '怀疑', to: '决断' }] },
    });
    expect(k1).not.toBe(k2);
  });

  it('invalidates cache on read_context, distributionPolicy, profile/allowAdult, or runId change', async () => {
    mockCompileWritingMemory.mockImplementation(async () => makeHealthyWritingMemory());
    const node = createBriefCompilerNode();
    const run = makeRun(baseArtifacts());
    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(1);

    run.artifacts['read_context'] = {
      context: {
        contextSha256: 'sha-ctx-1',
        h: { kind: 'full' },
        t: { kind: 'ordinal-bound', ceiling: 2 },
        pov: { kind: 'author' },
      },
    };
    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(2);

    run.artifacts['chapter_rule_overrides'] = {
      distributionPolicy: { distributionMode: 'internal_unlocked' },
    };
    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(3);

    run.artifacts['book_distribution_profile'] = 'adult_native_r18';
    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(4);

    const otherRun = makeRun(run.artifacts, 1, 'run-different-id');
    await node.run({ run: otherRun, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(5);
  });

  it('refuses reuse when R1 actual has timeout/unavailable gaps or empty actual, and clears meta', async () => {
    mockCompileWritingMemory
      .mockResolvedValueOnce(
        makeHealthyWritingMemory({ gaps: ['writing-memory-evidence-timeout'] }),
      )
      .mockResolvedValueOnce(
        makeHealthyWritingMemory({ gaps: ['writing-memory-world-unavailable'] }),
      )
      .mockResolvedValueOnce(makeHealthyWritingMemory());
    const node = createBriefCompilerNode();
    const run = makeRun(baseArtifacts());

    await node.run({ run, requirement: '' });
    expect(run.artifacts['writing_memory_meta']).toBeUndefined();

    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(2);
    expect(run.artifacts['writing_memory_meta']).toBeUndefined();

    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(3);
    expect(run.artifacts['writing_memory_meta']).toBeDefined();

    expect(isSubstantiveHealthyWritingMemory({ actual: { gaps: [] } })).toBe(false);
    expect(
      isSubstantiveHealthyWritingMemory(
        makeHealthyWritingMemory({ gaps: ['writing-memory-native-scope-unavailable'] }),
      ),
    ).toBe(false);
  });

  it('fail-closed returns empty key and refuses reuse in native mode without stamped revision', async () => {
    mockCompileWritingMemory.mockImplementation(async () => makeHealthyWritingMemory());
    const nativeArtifacts = baseArtifacts({
      native_chapter_operation: {
        operation: { projectPath: '/p', sessionId: 's1', originalRequestId: 'req-1' },
      },
    });
    delete nativeArtifacts['native_chapter_source_revision'];
    const keyWithoutRev = buildWritingMemoryCacheKey({
      runId: 'run-native',
      episodeId: 'ep1',
      artifacts: nativeArtifacts,
      allowAdult: false,
      briefData: { goal: '核查旧账' },
      nativeOp: { operation: { projectPath: '/p', sessionId: 's1', originalRequestId: 'req-1' } },
    });
    expect(keyWithoutRev).toBe('');

    const node = createBriefCompilerNode();
    const run = makeRun(nativeArtifacts, 0, 'run-native');
    await node.run({ run, requirement: '' });
    expect(run.artifacts['writing_memory_meta']).toBeUndefined();
    await node.run({ run, requirement: '' });
    expect(mockCompileWritingMemory).toHaveBeenCalledTimes(2);
  });
});
