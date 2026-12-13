import { createHash } from 'node:crypto';
import { describe, expect, it, beforeEach, vi } from 'vitest';
import {
  buildWorldStateSnapshot,
  buildNativeReadContext,
  episodeOutlineSchema,
  sceneNodeSchema,
  type NativeReadContext,
  type SceneGraph,
  type WorldPatch,
} from '@closure/shared-contracts';
import { buildCognitionSnapshot, buildPresenceSignal } from '@closure/shared-contracts/agent-tools';

// ─────────────────────────────────────────────────────────────────────────────
// Story 8.1 Step 5 + ReadContext + Wave 4 Block 1：fetch 等价性与实际时间域消费契约。
// ─────────────────────────────────────────────────────────────────────────────

let mockGet: ((id: string) => unknown) | undefined;
let mockReadContext: NativeReadContext | undefined;

function buildDefaultOrdinalContext(storyTime = 100): NativeReadContext {
  const res = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author', storyTime },
    projectPath: '/test',
    sessionId: 'sess-equiv',
    workId: 'work-equiv',
    originalRequestId: 'req-equiv',
    targetEpisodeId: 'ep2',
    episodeOutlines: [
      { id: 'ep1', index: 0 },
      { id: 'ep2', index: 1 },
    ],
    novelChapters: [],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
    hash: (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex'),
  });
  if (!res.ok) throw new Error(res.reason);
  return res.context;
}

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
    mockReadContext
      ? {
          readToolContext: () => ({
            sessionId: mockReadContext!.sessionId,
            readContext: mockReadContext,
            nativeTurnReference: {
              sessionId: mockReadContext!.sessionId,
              originalRequestId: mockReadContext!.originalRequestId,
            },
            abort: new AbortController().signal,
          }),
        }
      : undefined,
  runResearchArchivePreparedRead: async (
    _toolId: string,
    _params: Record<string, unknown>,
    execute: () => Promise<unknown>,
  ) => execute(),
}));

import {
  fetchWorldPatchesViaTool,
  fetchWorldStateSnapshotsViaTool,
  fetchWorldStateSnapshotViaTool,
  fetchCognitionSnapshotViaTool,
  fetchPresenceSignalViaTool,
} from '../src/nodes/world-state-query';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import type { RunSnapshot } from '../src/contracts/run';

// ── synthetic patches（3 subjects / storyTime 5-15 / 含 amendment / list append / increment）──

function basePatches(): WorldPatch[] {
  return [
    // erina（subject 1）：scalar replace + list（array replace 建基准 + append 重复值）+ remove + increment。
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
    },
    {
      id: 'p1b',
      sliceId: 'sl2',
      subjectId: 'erina',
      path: '/inventory',
      op: 'replace',
      value: [],
      axis: 'physical',
      source: 'derived',
      storyTime: 7,
    },
    {
      id: 'p2',
      sliceId: 'sl2',
      subjectId: 'erina',
      path: '/inventory',
      op: 'append',
      value: '地图',
      axis: 'physical',
      source: 'derived',
      storyTime: 8,
    },
    {
      id: 'p3',
      sliceId: 'sl2',
      subjectId: 'erina',
      path: '/inventory',
      op: 'append',
      value: '地图',
      axis: 'physical',
      source: 'derived',
      storyTime: 9,
    },
    {
      id: 'p4',
      sliceId: 'sl2',
      subjectId: 'erina',
      path: '/scout_badge',
      op: 'replace',
      value: true,
      axis: 'physical',
      source: 'derived',
      storyTime: 9,
    },
    {
      id: 'p5',
      sliceId: 'sl3',
      subjectId: 'erina',
      path: '/scout_badge',
      op: 'remove',
      axis: 'physical',
      source: 'derived',
      storyTime: 12,
    },
    {
      id: 'p6',
      sliceId: 'sl3',
      subjectId: 'erina',
      path: '/hp',
      op: 'increment',
      value: -30,
      axis: 'physical',
      source: 'derived',
      storyTime: 15,
    },
    // crow（subject 2）：cognitive evidenceSceneId ≠ presence_scene（presence 信号源）。
    {
      id: 'p7',
      sliceId: 'sl4',
      subjectId: 'crow',
      path: '/presence_scene',
      op: 'replace',
      value: 'sceneB',
      axis: 'physical',
      source: 'derived',
      storyTime: 5,
    },
    {
      id: 'p8',
      sliceId: 'sl4',
      subjectId: 'crow',
      path: '/knows/秘密',
      op: 'replace',
      value: true,
      axis: 'cognitive',
      source: 'derived',
      storyTime: 6,
      evidenceSceneId: 'sceneA',
    },
    // rin（subject 3）：relational + amendment 同 storyTime 覆盖（derived 40 → amendment 70）。
    {
      id: 'p9',
      sliceId: 'sl5',
      subjectId: 'rin',
      path: '/trust/erina',
      op: 'replace',
      value: 40,
      axis: 'relational',
      source: 'derived',
      storyTime: 10,
    },
    {
      id: 'p10',
      sliceId: 'sl5',
      subjectId: 'rin',
      path: '/trust/erina',
      op: 'replace',
      value: 70,
      axis: 'relational',
      source: 'amendment',
      storyTime: 10,
    },
    // erina cognitive：evidenceSceneId == presence_scene（不产 presence 信号）。
    {
      id: 'p11',
      sliceId: 'sl6',
      subjectId: 'erina',
      path: '/knows/密道',
      op: 'replace',
      value: true,
      axis: 'cognitive',
      source: 'derived',
      storyTime: 11,
      evidenceSceneId: 'sceneC',
    },
    {
      id: 'p12',
      sliceId: 'sl6',
      subjectId: 'erina',
      path: '/presence_scene',
      op: 'replace',
      value: 'sceneC',
      axis: 'physical',
      source: 'derived',
      storyTime: 11,
    },
  ];
}

/** 无 cognitive patches 的 fixture（cognition/presence 空数据 graceful 用）。 */
function physicalOnlyPatches(): WorldPatch[] {
  return [
    {
      id: 'q1',
      sliceId: 'slq',
      subjectId: 'erina',
      path: '/hp',
      op: 'replace',
      value: 100,
      axis: 'physical',
      source: 'derived',
      storyTime: 5,
    },
  ];
}

// ── mock 工具（metadata 形态 mirror Step 3 worldStateHandlers 实产）──

/** mock query_world_slice（旧路径基准）：execute 返 slices[{patches}]（fetchWorldPatchesViaTool 消费形态）。 */
function mockQueryWorldSlice(patches: WorldPatch[]): unknown {
  return {
    execute: async () => ({
      title: 'query_world_slice',
      output: '',
      metadata: { ok: true, count: 1, completeness: 'qualified-sources', slices: [{ patches }] },
    }),
  };
}

function mockBuildWorldSnapshotState(
  patches: WorldPatch[],
  onParams?: (params: Record<string, unknown>) => void,
  extraMeta?: Record<string, unknown>,
): unknown {
  return {
    execute: async (params: Record<string, unknown>) => {
      onParams?.(params);
      const ats: Array<number | undefined> = Array.isArray(params.ats)
        ? (params.ats as number[])
        : params.at !== undefined
          ? [params.at as number]
          : [undefined];
      const snapshots = ats.map((at) =>
        buildWorldStateSnapshot(patches, at, {
          ...(typeof params.subjectCap === 'number' ? { subjectCap: params.subjectCap } : {}),
          ...(Array.isArray(params.attrs) ? { attrs: params.attrs as string[] } : {}),
        }),
      );
      return {
        title: 'build_world_snapshot',
        output: '',
        metadata: {
          ok: true,
          projection: 'state',
          completeness: 'qualified-sources',
          count: snapshots.length,
          snapshots,
          ...extraMeta,
        },
      };
    },
  };
}

function mockBuildWorldSnapshotCognition(
  patches: WorldPatch[],
  extraMeta?: Record<string, unknown>,
): unknown {
  return {
    execute: async () => {
      const snapshot = buildCognitionSnapshot(patches);
      return {
        title: 'build_world_snapshot (cognition)',
        output: '',
        metadata: {
          ok: true,
          projection: 'cognition',
          completeness: 'qualified-sources',
          at: null,
          characterCount: snapshot?.characters.length ?? 0,
          snapshot: snapshot ?? null,
          ...extraMeta,
        },
      };
    },
  };
}

function mockBuildWorldSnapshotPresence(patches: WorldPatch[]): unknown {
  return {
    execute: async () => {
      const signals = buildPresenceSignal(patches);
      return {
        title: 'build_world_snapshot (presence)',
        output: '',
        metadata: {
          ok: true,
          projection: 'presence',
          completeness: 'qualified-sources',
          at: null,
          count: signals.length,
          signals,
        },
      };
    },
  };
}

function normalizeSnapshot(snapshot: ReturnType<typeof buildWorldStateSnapshot>) {
  return snapshot.subjects.length > 0 ? snapshot : undefined;
}

beforeEach(() => {
  mockGet = undefined;
  mockReadContext = buildDefaultOrdinalContext(100);
});

describe('fetchWorldStateSnapshotsViaTool（批量 state 投影）等价性', () => {
  it('IPC 路径与 shared buildWorldStateSnapshot 纯函数全截断点等价', async () => {
    const patches = basePatches();
    const ats = [1, 5, 10, 15, 100];

    let received: Record<string, unknown> | undefined;
    mockGet = (id) =>
      id === 'build_world_snapshot'
        ? mockBuildWorldSnapshotState(patches, (p) => {
            received = p;
          })
        : undefined;
    const left = await fetchWorldStateSnapshotsViaTool('/test', ats);
    const pure = ats.map((at) => normalizeSnapshot(buildWorldStateSnapshot(patches, at)));

    expect(left).toEqual(pure);
    expect(left).toHaveLength(ats.length);
    expect(left![0]).toBeUndefined();
    expect(left![1]!.subjects.length).toBeGreaterThan(0);

    expect(received).toMatchObject({ projection: 'state', readOnly: true });
    expect(received!.ats).toEqual(ats);
    expect('subjectCap' in received!).toBe(false);
    expect('attrs' in received!).toBe(false);
  });

  it('fixture fold 语义锚：increment / list append 重复保留 / remove / amendment 覆盖全生效', async () => {
    const patches = basePatches();
    mockGet = (id) =>
      id === 'build_world_snapshot' ? mockBuildWorldSnapshotState(patches) : undefined;
    const snapshots = await fetchWorldStateSnapshotsViaTool('/test', [100]);
    const state = snapshots![0]!;
    const byId = Object.fromEntries(state.subjects.map((s) => [s.subjectId, s.state]));

    expect((byId.erina as Record<string, unknown>).hp).toBe(70);
    expect((byId.erina as Record<string, unknown>).inventory).toEqual(['地图', '地图']);
    expect('scout_badge' in (byId.erina as Record<string, unknown>)).toBe(false);
    expect((byId.rin as Record<string, { erina?: unknown }>).trust?.erina).toBe(70);
  });

  it('subjectCap/attrs 透传与纯函数投影等价', async () => {
    const patches = basePatches();
    const opts = { subjectCap: 2, attrs: ['hp', 'knows'] };

    mockGet = (id) =>
      id === 'build_world_snapshot' ? mockBuildWorldSnapshotState(patches) : undefined;
    const left = await fetchWorldStateSnapshotsViaTool('/test', [100], opts);
    const expected = normalizeSnapshot(buildWorldStateSnapshot(patches, 100, opts));

    expect(left![0]).toEqual(expected);
    const subjects = left![0]!.subjects.map((s) => s.subjectId);
    expect(subjects).toEqual(['erina', 'crow']);
    const erinaState = left![0]!.subjects[0]!.state as Record<string, unknown>;
    expect(Object.keys(erinaState).sort()).toEqual(['hp', 'knows']);
    expect(erinaState.hp).toBe(70);
  });

  it('ats 超 32 显式拒绝（read-context-world-batch-limit:32-unique-times）', async () => {
    const patches = basePatches();
    const ats = Array.from({ length: 40 }, (_, i) => i + 1);
    mockGet = (id) =>
      id === 'build_world_snapshot' ? mockBuildWorldSnapshotState(patches) : undefined;
    await expect(fetchWorldStateSnapshotsViaTool('/test', ats)).rejects.toThrow(
      'read-context-world-batch-limit:32-unique-times',
    );
  });

  it('ats 空 → 返 [] 不发 IPC', async () => {
    let called = 0;
    mockGet = () => ({
      execute: async () => {
        called += 1;
        return { metadata: { ok: true, snapshots: [] } };
      },
    });
    const result = await fetchWorldStateSnapshotsViaTool('/test', []);
    expect(result).toEqual([]);
    expect(called).toBe(0);
  });

  it('build_world_snapshot 未注册时显式拒而不静默回退旧 query_world_slice', async () => {
    const patches = basePatches();
    mockGet = (id) => (id === 'query_world_slice' ? mockQueryWorldSlice(patches) : undefined);
    await expect(fetchWorldStateSnapshotsViaTool('/test', [5, 15])).rejects.toThrow(
      'read-context-world-producer-unavailable',
    );
  });

  it('严格边界拒绝 execute 抛错 / ok:false / 坏 snapshots，allowPartial 时优雅降级 partial-unverified', async () => {
    mockGet = () => ({
      execute: async () => {
        throw new Error('IPC failed');
      },
    });
    await expect(fetchWorldStateSnapshotsViaTool('/test', [10])).rejects.toThrow('IPC failed');

    mockGet = () => ({
      execute: async () => ({ metadata: { ok: false, reason: 'project_not_registered' } }),
    });
    await expect(fetchWorldStateSnapshotsViaTool('/test', [10])).rejects.toThrow(
      'read-context-world-unavailable:project_not_registered',
    );

    mockGet = () => ({
      execute: async () => ({ metadata: { ok: true } }),
    });
    await expect(fetchWorldStateSnapshotsViaTool('/test', [10])).rejects.toThrow(
      'read-context-world-incomplete-snapshots',
    );

    // partial-unverified 在 allowPartial: true 时结构化记入 onDegraded 并降级返回
    const patches = basePatches();
    const warnings: Array<{ code: string; source: string }> = [];
    mockGet = (id) =>
      id === 'build_world_snapshot'
        ? mockBuildWorldSnapshotState(patches, undefined, { completeness: 'partial-unverified' })
        : undefined;
    const partialRes = await fetchWorldStateSnapshotsViaTool('/test', [100], {
      allowPartial: true,
      onDegraded: (w) => warnings.push({ code: w.code, source: w.source }),
    });
    expect(partialRes?.[0]?.subjects.length).toBe(3);
    expect(warnings).toEqual([
      { code: 'read-context-world-incomplete-projection', source: 'degraded-query' },
    ]);
  });
});

describe('fetchWorldStateSnapshotViaTool（单点 state 投影）等价性', () => {
  it.each([
    { label: 'at 指定（中段截断）', at: 10 },
    { label: 'at 缺省（ceiling=100）', at: undefined },
    { label: '早期 at（subjects 空 → undefined）', at: 1 },
  ])('$label：IPC 路径 ≡ shared 纯函数', async ({ at }) => {
    const patches = basePatches();
    mockGet = (id) =>
      id === 'build_world_snapshot' ? mockBuildWorldSnapshotState(patches) : undefined;
    const left = await fetchWorldStateSnapshotViaTool('/test', at);
    expect(left).toEqual(normalizeSnapshot(buildWorldStateSnapshot(patches, at ?? 100)));
  });

  it('调用方契约：签名 (projectPath, at?, opts?) 正常返回', async () => {
    const patches = basePatches();
    mockGet = (id) =>
      id === 'build_world_snapshot' ? mockBuildWorldSnapshotState(patches) : undefined;
    const snapshot = await fetchWorldStateSnapshotViaTool('/test');
    expect(snapshot!.subjects.length).toBe(3);
  });
});

describe('fetchCognitionSnapshotViaTool（cognition 投影）等价性', () => {
  it('IPC 路径 ≡ buildCognitionSnapshot 纯函数（多角色 first-seen 序）', async () => {
    const patches = basePatches();
    mockGet = (id) =>
      id === 'build_world_snapshot' ? mockBuildWorldSnapshotCognition(patches) : undefined;
    const left = await fetchCognitionSnapshotViaTool('/test');
    expect(left).toEqual(buildCognitionSnapshot(patches));
    expect(left!.characters.map((c) => c.characterSubjectId)).toEqual(['crow', 'erina']);
  });

  it('无 cognitive patches → undefined', async () => {
    const patches = physicalOnlyPatches();
    mockGet = (id) =>
      id === 'build_world_snapshot' ? mockBuildWorldSnapshotCognition(patches) : undefined;
    expect(await fetchCognitionSnapshotViaTool('/test')).toBeUndefined();
  });
});

describe('fetchPresenceSignalViaTool（presence 投影）等价性', () => {
  it('IPC 路径 ≡ buildPresenceSignal 纯函数（evidence ≠ presence 产信号）', async () => {
    const patches = basePatches();
    mockGet = (id) =>
      id === 'build_world_snapshot' ? mockBuildWorldSnapshotPresence(patches) : undefined;
    const left = await fetchPresenceSignalViaTool('/test');
    expect(left).toEqual(buildPresenceSignal(patches));
    expect(left).toHaveLength(1);
    expect(left![0]).toMatchObject({
      characterSubjectId: 'crow',
      evidenceSceneId: 'sceneA',
      presenceSceneId: 'sceneB',
    });
  });

  it('无可疑信号 → undefined', async () => {
    const patches = basePatches().filter((p) => p.subjectId !== 'crow');
    mockGet = (id) =>
      id === 'build_world_snapshot' ? mockBuildWorldSnapshotPresence(patches) : undefined;
    expect(await fetchPresenceSignalViaTool('/test')).toBeUndefined();
  });

  it('presence 坏元素显式拒收（read-context-world-invalid-presence）', async () => {
    const good = buildPresenceSignal(basePatches())[0]!;
    mockGet = () => ({
      execute: async () => ({
        title: 'build_world_snapshot (presence)',
        output: '',
        metadata: {
          ok: true,
          projection: 'presence',
          completeness: 'qualified-sources',
          at: null,
          count: 2,
          signals: [{ junk: true }, good],
        },
      }),
    });
    await expect(fetchPresenceSignalViaTool('/test')).rejects.toThrow(
      'read-context-world-invalid-presence',
    );
  });
});

describe('actual-ordinal-bound 真实时间域快照与 presence 安全跳过（Wave 4 P2-6）', () => {
  function buildActualContext(): NativeReadContext {
    const domainRef = {
      workId: 'work-actual',
      domainId: 'publication',
      revision: '1',
      registrationSource: {
        work: { namespace: 'project' as const, workId: 'work-actual', registryId: '10001' },
        domain: 'project-document' as const,
        sourceId: 'project.yaml',
        clock: 'project-document-version' as const,
        revision: '1',
        contentHash: 'a'.repeat(64),
      },
    };
    const res = buildNativeReadContext({
      selection: {
        version: 1,
        hBoundary: 'target-chapter',
        pov: 'author',
        ordinalDomainRef: domainRef,
        ordinalPoint: '3',
      },
      projectPath: '/test',
      sessionId: 'sess-actual',
      workId: 'work-actual',
      originalRequestId: 'req-actual',
      targetEpisodeId: 'ep2',
      episodeOutlines: [
        { id: 'ep1', index: 0 },
        { id: 'ep2', index: 1 },
      ],
      novelChapters: [
        { id: 'ch1', sort_order: 0 },
        { id: 'ch2', sort_order: 1 },
      ],
      characterCardIds: [],
      ordinalDomainRegistrations: [domainRef],
      storyTimeEndByEpisode: [],
      provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
      hash: (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex'),
    });
    if (!res.ok) throw new Error(res.reason);
    return res.context;
  }

  it('actual-ordinal-bound 下 state 与 cognition 正常预取，presence 合理跳过不崩溃', async () => {
    mockReadContext = buildActualContext();
    const patches = basePatches();
    const calledProjections: string[] = [];

    mockGet = (id) =>
      id === 'build_world_snapshot'
        ? {
            execute: async (params: Record<string, unknown>) => {
              calledProjections.push(String(params.projection));
              if (params.projection === 'state') {
                return {
                  title: 'build_world_snapshot',
                  output: '',
                  metadata: {
                    ok: true,
                    projection: 'state',
                    completeness: 'qualified-sources',
                    time: mockReadContext!.t,
                    snapshots: [buildWorldStateSnapshot(patches, 100)],
                  },
                };
              }
              if (params.projection === 'cognition') {
                return {
                  title: 'build_world_snapshot (cognition)',
                  output: '',
                  metadata: {
                    ok: true,
                    projection: 'cognition',
                    completeness: 'qualified-sources',
                    time: mockReadContext!.t,
                    snapshot: buildCognitionSnapshot(patches),
                  },
                };
              }
              throw new Error(`unexpected projection: ${String(params.projection)}`);
            },
          }
        : undefined;

    const singleState = await fetchWorldStateSnapshotViaTool('/test', undefined, {
      allowPartial: true,
    });
    const batchStates = await fetchWorldStateSnapshotsViaTool('/test', [10, 20], {
      allowPartial: true,
    });
    const cognition = await fetchCognitionSnapshotViaTool('/test', undefined, {
      allowPartial: true,
    });
    const presence = await fetchPresenceSignalViaTool('/test', undefined, { allowPartial: true });

    expect(singleState?.subjects.length).toBe(3);
    expect(batchStates).toHaveLength(2);
    expect(batchStates![0]?.subjects.length).toBe(3);
    expect(cognition?.characters.length).toBe(2);
    expect(presence).toBeUndefined();
    expect(calledProjections).not.toContain('presence');
  });

  it('brief-compiler 在 actual-ordinal-bound 下拿到 stateAtT 快照且 partial-unverified 优雅降级写入 preflightStaleWarnings', async () => {
    mockReadContext = buildActualContext();
    const patches = basePatches();

    mockGet = (id) =>
      id === 'build_world_snapshot'
        ? {
            execute: async (params: Record<string, unknown>) => {
              if (params.projection === 'state') {
                return {
                  title: 'build_world_snapshot',
                  output: '',
                  metadata: {
                    ok: true,
                    projection: 'state',
                    completeness: 'partial-unverified',
                    time: mockReadContext!.t,
                    snapshots: [buildWorldStateSnapshot(patches, 100)],
                  },
                };
              }
              return {
                title: 'unexpected',
                output: '',
                metadata: { ok: false, reason: 'unexpected' },
              };
            },
          }
        : undefined;

    const scene = (partial: Record<string, unknown>) =>
      sceneNodeSchema.parse({
        storyTime: 0,
        presentationOrder: { chapter: 0, pos: 0 },
        ...partial,
      });
    const node = createBriefCompilerNode();
    const result = await node.run({
      run: {
        runId: 'run_actual_brief',
        status: 'running',
        currentNodeId: null,
        projectPath: '/test',
        completedNodes: [],
        pendingNodes: [],
        artifacts: {
          chapter_brief_input: { episodeId: 'ep2', brief: { goal: '潜伏进城' } },
          scene_graph: {
            nodes: [scene({ id: 's_act', episodeId: 'ep2', storyTime: 10 })],
            edges: [],
            lines: [],
            art_overrides: [],
            version: 0,
            updatedBy: 'agent',
          },
          episode_outlines: [
            episodeOutlineSchema.parse({ id: 'ep1', index: 0, title: '第一章' }),
            episodeOutlineSchema.parse({ id: 'ep2', index: 1, title: '第二章' }),
          ],
          read_context: { context: mockReadContext },
        },
        review: null,
        archive: null,
        delivery: null,
        feedback: null,
      },
      requirement: '',
    });

    const brief = result.artifact as {
      plotPoints: Array<{
        sceneId: string;
        stateAtT?: { subjects?: Array<{ subjectId: string }> };
      }>;
      preflightStaleWarnings?: Array<{ code: string; source: string }>;
    };
    expect(brief.plotPoints[0]?.stateAtT?.subjects?.length).toBe(3);
    expect(brief.preflightStaleWarnings).toEqual([
      expect.objectContaining({
        code: 'read-context-world-incomplete-projection',
        source: 'degraded-query',
      }),
    ]);
  });
});

describe('未注册拒绝 / allowPartial 降级', () => {
  it('allowPartial 对 actual-world-presence-unavailable 与 project_not_registered 优雅降级，AbortError 仍严格传播', async () => {
    mockGet = () => ({
      execute: async () => ({
        metadata: { ok: false, reason: 'actual-world-presence-unavailable' },
      }),
    });
    const warnings: string[] = [];
    const res = await fetchCognitionSnapshotViaTool('/test', undefined, {
      allowPartial: true,
      onDegraded: (w) => warnings.push(w.code),
    });
    expect(res).toBeUndefined();
    expect(warnings).toEqual(['read-context-world-unavailable:actual-world-presence-unavailable']);

    mockGet = () => ({
      execute: async () => ({ metadata: { ok: false, reason: 'project_not_registered' } }),
    });
    const unregWarnings: string[] = [];
    const resUnreg = await fetchWorldStateSnapshotViaTool('/test', undefined, {
      allowPartial: true,
      onDegraded: (w) => unregWarnings.push(w.code),
    });
    expect(resUnreg).toBeUndefined();
    expect(unregWarnings).toEqual(['read-context-world-unavailable:project_not_registered']);

    mockGet = () => ({
      execute: async () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      },
    });
    await expect(
      fetchWorldStateSnapshotViaTool('/test', undefined, { allowPartial: true }),
    ).rejects.toThrow('aborted');
  });

  it('全工具未注册（registry 空）抛出 read-context-world-producer-unavailable', async () => {
    mockGet = () => undefined;
    await expect(fetchWorldStateSnapshotViaTool('/test')).rejects.toThrow(
      'read-context-world-producer-unavailable',
    );
    await expect(fetchCognitionSnapshotViaTool('/test')).rejects.toThrow(
      'read-context-world-producer-unavailable',
    );
    await expect(fetchPresenceSignalViaTool('/test')).rejects.toThrow(
      'read-context-world-producer-unavailable',
    );
  });
});

describe('fetchWorldPatchesViaTool', () => {
  it('query_world_slice 注册 → 返回 fixture 全集', async () => {
    const patches = basePatches();
    mockGet = (id) => (id === 'query_world_slice' ? mockQueryWorldSlice(patches) : undefined);
    const fetched = await fetchWorldPatchesViaTool('/test');
    expect(fetched).toHaveLength(patches.length);
  });

  it('未注册 → read-context-world-producer-unavailable', async () => {
    mockGet = () => undefined;
    await expect(fetchWorldPatchesViaTool('/test')).rejects.toThrow(
      'read-context-world-producer-unavailable',
    );
  });
});

describe('brief-compiler #6 批量贴回（Step 5 等价重构）', () => {
  function makeRun(artifacts: Record<string, unknown>): RunSnapshot {
    return {
      runId: 'run_equiv',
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

  it('多场共享 storyTime → 同 snapshot 引用；ats 去重单次批量请求', async () => {
    const patches = basePatches();
    const receivedAts: number[][] = [];
    mockGet = (id) =>
      id === 'build_world_snapshot'
        ? mockBuildWorldSnapshotState(patches, (p) => {
            if (Array.isArray(p.ats)) receivedAts.push(p.ats as number[]);
          })
        : undefined;

    const scene = (partial: Record<string, unknown>) =>
      sceneNodeSchema.parse({
        storyTime: 0,
        presentationOrder: { chapter: 0, pos: 0 },
        ...partial,
      });
    const sceneGraph: SceneGraph = {
      nodes: [
        scene({ id: 's_a', episodeId: 'ep2', storyTime: 10 }),
        scene({ id: 's_b', episodeId: 'ep2', storyTime: 10 }),
        scene({ id: 's_c', episodeId: 'ep2', storyTime: 20 }),
      ],
      edges: [],
      lines: [],
      art_overrides: [],
      version: 0,
      updatedBy: 'agent',
    };

    const node = createBriefCompilerNode();
    const result = await node.run({
      run: makeRun({
        chapter_brief_input: { episodeId: 'ep2', brief: { goal: 'g' } },
        scene_graph: sceneGraph,
        episode_outlines: [
          episodeOutlineSchema.parse({ id: 'ep1', index: 0, title: '第一章' }),
          episodeOutlineSchema.parse({ id: 'ep2', index: 1, title: '第二章' }),
        ],
      }),
      requirement: '',
    });
    expect(result.stateKey).toBe('chapter_brief');

    expect(receivedAts).toEqual([[10, 20]]);

    const brief = result.artifact as {
      plotPoints: Array<{ sceneId: string; stateAtT?: { at?: number } }>;
    };
    const byId = Object.fromEntries(brief.plotPoints.map((p) => [p.sceneId, p.stateAtT]));

    expect(byId.s_a).toBe(byId.s_b);
    expect(byId.s_a).toEqual(buildWorldStateSnapshot(patches, 10));
    expect(byId.s_c).toEqual(buildWorldStateSnapshot(patches, 20));
    expect((byId.s_a as { at?: number }).at).toBe(10);
  });
});
