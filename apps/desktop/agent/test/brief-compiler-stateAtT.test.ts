import { describe, expect, it, beforeEach, vi } from 'vitest';
import {
  buildWorldStateSnapshot,
  nativeReadContextSchema,
  sceneNodeSchema,
  episodeOutlineSchema,
  type NativeReadContext,
  type SceneGraph,
  type WorldPatch,
} from '@closure/shared-contracts';

// ─────────────────────────────────────────────────────────────────────────────
// Exercise compiler consumption through the current build_world_snapshot port.
// The injected boundary supplies a qualified native scope; the shared reducer
// models the shell's snapshot output without a DB or model call. Missing authority
// or a failed producer must reject rather than silently invent an empty state.
// ─────────────────────────────────────────────────────────────────────────────

let mockGet: ((id: string) => unknown) | undefined;
let readContext: NativeReadContext | undefined;
vi.mock('../src/tool/registry', () => ({
  registry: {
    get: (id: string) => mockGet?.(id),
  },
}));
vi.mock('../src/gateway', () => ({
  executeChainToolCall: ({
    tool,
    params,
  }: {
    tool: { execute: (params: Record<string, unknown>) => Promise<unknown> };
    params: Record<string, unknown>;
  }) => tool.execute(params),
}));
vi.mock('../src/nodes/native-chapter-operation', () => ({
  currentNativeChapterOperation: () =>
    readContext
      ? {
          readToolContext: () => ({
            sessionId: readContext!.sessionId,
            readContext,
            nativeTurnReference: {
              sessionId: readContext!.sessionId,
              originalRequestId: readContext!.originalRequestId,
            },
            abort: new AbortController().signal,
          }),
        }
      : undefined,
}));

import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import type { RunSnapshot } from '../src/contracts/run';

function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_state',
    status: 'running',
    currentNodeId: null,
    projectPath: '/test',
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

const EPISODES = [episodeOutlineSchema.parse({ id: 'ep1', index: 0, title: '第一章' })];
const TARGET_EPISODE = 'ep1';

function scene(partial: Record<string, unknown>) {
  return sceneNodeSchema.parse({
    storyTime: 0,
    presentationOrder: { chapter: 0, pos: 0 },
    ...partial,
  });
}

/** 两场（s_a storyTime=10 / s_b storyTime=20），都挂 TARGET_EPISODE。 */
function buildSceneGraph(): SceneGraph {
  return {
    nodes: [
      scene({ id: 's_a', episodeId: TARGET_EPISODE, storyTime: 10 }),
      scene({ id: 's_b', episodeId: TARGET_EPISODE, storyTime: 20 }),
    ],
    edges: [],
    lines: [],
    art_overrides: [],
    version: 0,
    updatedBy: 'agent',
  };
}

/** Match the existing snapshot producer DTO, using the real shared fold. */
function mockToolReturning(patches: WorldPatch[]): unknown {
  return {
    execute: async (params: { ats: number[] }) => ({
      title: 'build_world_snapshot',
      output: '',
      metadata: {
        ok: true,
        snapshots: params.ats.map((at) => buildWorldStateSnapshot(patches, at)),
      },
    }),
  };
}

/** 前章状态 fixture：主角 hp 在 storyTime 5 设 100，storyTime 15 扣 30（=70）。 */
function priorChapterPatches(): WorldPatch[] {
  return [
    {
      id: 'p1',
      sliceId: 'sl1',
      subjectId: 'erina',
      path: '/hp',
      op: 'replace',
      value: 100,
      axis: 'physical',
      source: 'derived',
      storyTime: 5,
    } as WorldPatch,
    {
      id: 'p2',
      sliceId: 'sl1',
      subjectId: 'erina',
      path: '/hp',
      op: 'increment',
      value: -30,
      axis: 'physical',
      source: 'derived',
      storyTime: 15,
    } as WorldPatch,
  ];
}

beforeEach(() => {
  mockGet = undefined;
  readContext = nativeReadContextSchema.parse({
    version: 1,
    projectPath: '/test',
    sessionId: 'TEST-stateAtT',
    workId: 'TEST-work',
    originalRequestId: 'TEST-original',
    target: { episodeId: 'ep1', chapterId: 'chapter1', targetOrdinal: 0 },
    presentationOrder: { orderedEpisodeIds: ['ep1'], witnessSha256: 'b'.repeat(64) },
    h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: false },
    t: { kind: 'ordinal-bound', ceiling: 20 },
    pov: { kind: 'author' },
    provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
    contextSha256: 'c'.repeat(64),
  });
});

describe('brief-compiler-node #6 stateAtT（Phase D 接通）', () => {
  it('snapshot producer fills each scene stateAtT at its authored ordinal', async () => {
    const patches = priorChapterPatches();
    mockGet = (id: string) =>
      id === 'build_world_snapshot' ? mockToolReturning(patches) : undefined;

    const node = createBriefCompilerNode();
    const result = await node.run({
      run: makeRun({
        chapter_brief_input: { episodeId: TARGET_EPISODE, brief: { goal: 'g' } },
        scene_graph: buildSceneGraph(),
        episode_outlines: EPISODES,
      }),
      requirement: '',
    });

    const brief = result.artifact as {
      plotPoints: Array<{
        sceneId: string;
        stateAtT?: {
          at: number;
          subjects: Array<{ subjectId: string; state: Record<string, unknown> }>;
        };
      }>;
    };
    const byId = Object.fromEntries(brief.plotPoints.map((p) => [p.sceneId, p.stateAtT]));

    // s_a storyTime=10：erina hp=100（5 的 replace 已生效；15 的 increment -30 被截断 storyTime 10<15）。
    expect(byId.s_a?.at).toBe(10);
    const erinaAtA = byId.s_a.subjects.find((s) => s.subjectId === 'erina');
    expect(erinaAtA?.state.hp).toBe(100);

    // s_b storyTime=20：erina hp=70（5 + 15 都生效，100-30）。
    expect(byId.s_b?.at).toBe(20);
    const erinaAtB = byId.s_b.subjects.find((s) => s.subjectId === 'erina');
    expect(erinaAtB?.state.hp).toBe(70);
  });

  it('rejects when the required snapshot producer is unavailable', async () => {
    mockGet = () => undefined; // 工具未注册。

    const node = createBriefCompilerNode();
    await expect(
      node.run({
        run: makeRun({
          chapter_brief_input: { episodeId: TARGET_EPISODE, brief: { goal: 'g' } },
          scene_graph: buildSceneGraph(),
          episode_outlines: EPISODES,
        }),
        requirement: '',
      }),
    ).rejects.toThrow('read-context-world-producer-unavailable');
  });

  it('工具返空 patches（首章无前章状态）→ stateAtT undefined（graceful）', async () => {
    mockGet = (id: string) => (id === 'build_world_snapshot' ? mockToolReturning([]) : undefined);

    const node = createBriefCompilerNode();
    const result = await node.run({
      run: makeRun({
        chapter_brief_input: { episodeId: TARGET_EPISODE, brief: { goal: 'g' } },
        scene_graph: buildSceneGraph(),
        episode_outlines: EPISODES,
      }),
      requirement: '',
    });

    const brief = result.artifact as { plotPoints: Array<{ stateAtT?: unknown }> };
    for (const p of brief.plotPoints) {
      expect(p.stateAtT).toBeUndefined();
    }
  });

  it('preserves an IPC failure instead of compiling an unverified empty state', async () => {
    mockGet = (id: string) =>
      id === 'build_world_snapshot'
        ? {
            execute: async () => {
              throw new Error('IPC failed');
            },
          }
        : undefined;

    const node = createBriefCompilerNode();
    await expect(
      node.run({
        run: makeRun({
          chapter_brief_input: { episodeId: TARGET_EPISODE, brief: { goal: 'g' } },
          scene_graph: buildSceneGraph(),
          episode_outlines: EPISODES,
        }),
        requirement: '',
      }),
    ).rejects.toThrow('IPC failed');
  });

  it('该场 storyTime 前无 populated 状态 → stateAtT undefined（snapshot subjects 空 → graceful）', async () => {
    // patches 全在 storyTime 100+（两场 storyTime 10/20 都截断完）→ snapshot subjects 空 → undefined。
    const patches: WorldPatch[] = [
      {
        id: 'p_late',
        sliceId: 'sl_late',
        subjectId: 'erina',
        path: '/hp',
        op: 'replace',
        value: 100,
        axis: 'physical',
        source: 'derived',
        storyTime: 100,
      } as WorldPatch,
    ];
    mockGet = (id: string) =>
      id === 'build_world_snapshot' ? mockToolReturning(patches) : undefined;

    const node = createBriefCompilerNode();
    const result = await node.run({
      run: makeRun({
        chapter_brief_input: { episodeId: TARGET_EPISODE, brief: { goal: 'g' } },
        scene_graph: buildSceneGraph(),
        episode_outlines: EPISODES,
      }),
      requirement: '',
    });

    const brief = result.artifact as { plotPoints: Array<{ stateAtT?: unknown }> };
    for (const p of brief.plotPoints) {
      expect(p.stateAtT).toBeUndefined();
    }
  });
});
