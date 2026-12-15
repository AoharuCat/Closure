import { createHash } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// vi.hoisted so the mock factories (run before imports) can reference the stubs
// (mirror queryStoryHandler.test.ts / modelGatewayIpc.test.ts pattern).
const {
  getProject,
  readQualifiedWorld,
  openScope,
  qualifySummary,
  readChapterSummaryGeneration,
  reduceWorldSubject,
  listWorldSlices,
  listWorldPatches,
  findWorldRefs,
  insertWorldSlice,
  warn,
  // Story 8.1 Step 3 handlers 的 repo 依赖（同模式追加）。
  buildWorldSnapshotCheckpointed,
  listChapterSummaries,
  listWorldSubjects,
  reduceWorldSubjectCheckpointed,
  getLatestWorldCheckpoint,
  getWorldPatchRowidHigh,
  upsertChapterSummaryWithCheckpoints,
  backfillWorldSliceEpisodeIds,
  // CR-8（8.1 修复批）：materialize 核心下潜 db/worldStateMaterialize 后新增的 repo 依赖（slice.id
  // 硬化前缀解析——fixture slice 均带 episodeId 列，实际不被调用，占位防 mock 缺导出）。
  parseEpisodeIdFromSliceId,
  // dogfood R2 #91：写入面 subject 身份解析（write handler 落 insertWorldSlice 前调用）。
  resolveWorldSubjectIdentity,
  // S4 整章发布路径（envelope dispatch）的 repo 依赖（handler 顶层 import——mock 工厂必须同步
  // 导出，否则模块加载即 undefined binding 红）。真实现的发布/attempt 事务行为在
  // worldGenerationPublication.test.ts 对真 db 测试；此处只验证 handler 接线与 gate 序。
  publishWorldGeneration,
  recordWorldGenerationAttempt,
  loadProject,
  // dogfood R2 #91：write handler remap 时 getLogger().info（原 mock 只有 warn）。
  info,
  // S5 门 2.5：enrichment 的两个 lazy import 面（handler 动态 import；vi.mock 拦截动态导入）。
  // 真 observeSourceLive/observeDependencyRefs/映射行为在 sourceObserver.test.ts /
  // worldGenerationPublication.test.ts 对真源测试；此处只验证 handler 接线。
  observeDependencyRefs,
  resolveChapterIdForEpisodeInProject,
  // producer-proof 轮（2026-10-21）：门 2.5 证明读（readChapterSource observeRaw 单读取
  // 归一正文 + 原始字节）同属 chapterChunkIndexer lazy import 面。
  readChapterSource,
} = vi.hoisted(() => ({
  getProject: vi.fn(),
  readQualifiedWorld: vi.fn(),
  openScope: vi.fn(),
  qualifySummary: vi.fn(),
  readChapterSummaryGeneration: vi.fn(),
  reduceWorldSubject: vi.fn(),
  listWorldSlices: vi.fn(),
  listWorldPatches: vi.fn(),
  findWorldRefs: vi.fn(),
  insertWorldSlice: vi.fn(),
  warn: vi.fn(),
  buildWorldSnapshotCheckpointed: vi.fn(),
  listChapterSummaries: vi.fn(),
  listWorldSubjects: vi.fn(),
  reduceWorldSubjectCheckpointed: vi.fn(),
  getLatestWorldCheckpoint: vi.fn(),
  getWorldPatchRowidHigh: vi.fn(),
  upsertChapterSummaryWithCheckpoints: vi.fn(),
  backfillWorldSliceEpisodeIds: vi.fn(),
  parseEpisodeIdFromSliceId: vi.fn(),
  resolveWorldSubjectIdentity: vi.fn(),
  publishWorldGeneration: vi.fn(),
  recordWorldGenerationAttempt: vi.fn(),
  loadProject: vi.fn(),
  info: vi.fn(),
  observeDependencyRefs: vi.fn(),
  resolveChapterIdForEpisodeInProject: vi.fn(),
  readChapterSource: vi.fn(),
}));

// Mock the handler's real deps. With projectRepository + worldStateRepository
// replaced, their transitive imports (getDb, modelGatewayIpc, sqliteVecLoader)
// never load — so this suite runs under plain vitest with NO better-sqlite3 ABI
// concern and ZERO network. The logger is mocked too. getCognitionAtTime /
// compileCognitionForScene / buildCognitionSnapshot / buildPresenceSignal /
// assembleChapterStateSummary come from @orison/shared-contracts (real, pure) —
// they process the synthetic patches/fixture returned by the repo mocks,
// exercising the real reduce/projection (DRY, mirror brief-compiler-stateAtT.test.ts).
vi.mock('../main/db/qualifiedWorldRead', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/db/qualifiedWorldRead')>()),
  readQualifiedWorld,
  readQualifiedWorldAmendmentOverlay: undefined,
}));
vi.mock('../main/db/narrativeReadQualification', () => ({
  NarrativeReadScope: { open: openScope },
}));
vi.mock('../main/db/index', () => ({
  getDb: () => handlerFixtureDb,
  isDbOpen: () => Boolean(handlerFixtureDb),
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.TEMP, isPackaged: false },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../main/db/projectRepository', () => ({ getProject }));
vi.mock('../main/db/worldStateRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../main/db/worldStateRepository')>()),
  readChapterSummaryGeneration,
  readWorldSourceProjection: () => ({ subjects: [], slices: [], patches: [] }),
  readWithWorldSourceProjection: (_projectId: string, read: () => unknown) => ({
    result: read(),
    source: { subjects: [], slices: [], patches: [] },
  }),
  reduceWorldSubject,
  listWorldSlices,
  listWorldPatches,
  findWorldRefs,
  insertWorldSlice,
  buildWorldSnapshotCheckpointed,
  listChapterSummaries,
  listWorldSubjects,
  reduceWorldSubjectCheckpointed,
  getLatestWorldCheckpoint,
  getWorldPatchRowidHigh,
  upsertChapterSummaryWithCheckpoints,
  backfillWorldSliceEpisodeIds,
  parseEpisodeIdFromSliceId,
  resolveWorldSubjectIdentity,
  publishWorldGeneration,
  recordWorldGenerationAttempt,
}));
vi.mock('../main/logger', () => ({ getLogger: () => ({ warn, info }) }));
// materialize 的 project.yaml 三源经 local-bff loadProject（handler 内动态 import；mirror
// assetCardsHandlers.test.ts 顶层 mock + per-test 控制模式）。
vi.mock('../main/sync', () => ({ loadProject }));
// S5 门 2.5 的 lazy import 面（真源行为在真源套件；mocked 套件只验证接线与合并/去重逻辑）。
vi.mock('../main/fs/sourceObserver', () => ({
  observeDependencyRefs,
  validateExpectedSources: vi.fn(async () => []),
}));
vi.mock('../main/db/chapterChunkIndexer', () => ({
  resolveChapterIdForEpisodeInProject,
  readChapterSource,
}));

import {
  amendWorldStateHandler,
  buildWorldSnapshotHandler,
  findWorldRefsHandler,
  materializeChapterSummaryHandler,
  queryChapterSummaryHandler,
  queryCognitionGraphHandler,
  queryCognitionHandler,
  queryWorldSliceHandler,
  queryWorldStateHandler,
  writeWorldEventsHandler,
} from '../main/ipc/toolHandlers/worldStateHandlers';
import {
  buildNativeReadContext,
  type NativeReadContext,
  type WorldPatch,
  type WorldSlice,
} from '@closure/shared-contracts';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

// Actual SQLite ownership checks remain live even though downstream effect ports are mocked.
const handlerFixtureDb = new Database(':memory:');
handlerFixtureDb.exec(
  'CREATE TABLE closure_world_slice (project_id TEXT, id TEXT, episode_id TEXT, PRIMARY KEY(project_id,id))',
);
afterAll(() => handlerFixtureDb.close());
let materializeProjectDir = '';
function materializeContext(params: Record<string, unknown>): ToolHandlerContext {
  return { ...ctx(params), projectDir: materializeProjectDir };
}

/** listWorldSlices withPatches 返回形态（repo 内联类型，测试侧同构别名）。 */
type SliceWithPatches = WorldSlice & { patches?: WorldPatch[] };

// This is an already-qualified downstream read port, not a native proof fixture.
// Real source closure/H/T qualification is exercised by retrievalNarrativeEvidence.test.ts.
let qualifiedPatches: WorldPatch[] = [];
let qualifiedSlices: WorldSlice[] = [];
function setQualifiedPatches(patches: WorldPatch[]): void {
  qualifiedPatches = patches;
}
function qualifiedContext(): NativeReadContext {
  const built = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'target-chapter', pov: 'author', storyTime: 500 },
    projectPath: '/proj/alpha',
    sessionId: 's1',
    workId: 'w1',
    originalRequestId: 'req-1',
    targetEpisodeId: 'ep-target',
    episodeOutlines: [
      { id: 'ep-prev', index: 0 },
      { id: 'ep-target', index: 1 },
    ],
    novelChapters: [
      { id: 'ch-prev', sort_order: 0 },
      { id: 'ch-target', sort_order: 1 },
    ],
    characterCardIds: [],
    storyTimeEndByEpisode: [{ episodeId: 'ep-prev', storyTimeEnd: 500 }],
    provenance: {
      source: 'workbench-answer',
      questionEntryId: '1',
      answerEntryId: '2',
      grantedAtMs: 1,
    },
    hash: (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex'),
  });
  if (!built.ok) throw new Error(built.reason);
  return built.context;
}
function ctx(params: Record<string, unknown>, projectDir = '/proj/alpha'): ToolHandlerContext {
  return {
    params,
    projectDir,
    sessionId: 's1',
    abort: new AbortController().signal,
    readContext: qualifiedContext(),
    validateReadContext: vi.fn(async () => undefined),
  };
}
beforeEach(() => {
  qualifiedPatches = [];
  qualifiedSlices = [];
  qualifySummary.mockReset().mockResolvedValue(true);
  readChapterSummaryGeneration
    .mockReset()
    .mockImplementation((_projectId: string, episodeId: string) => {
      const rows = listChapterSummaries.mock.results.at(-1)?.value as
        | Array<{ episodeId: string; summary: unknown }>
        | undefined;
      const row = rows?.find((item) => item.episodeId === episodeId);
      return row
        ? {
            episodeId,
            generation: 1,
            basisJson: '{"sourceRefs":[]}',
            summaryJson: JSON.stringify(row.summary),
          }
        : undefined;
    });
  openScope.mockReset().mockImplementation(async (_projectId: string, host: ToolHandlerContext) => {
    if (!host.readContext || !host.validateReadContext) throw new Error('read-context-unavailable');
    host.abort.throwIfAborted();
    await host.validateReadContext();
    return {
      context: host.readContext,
      revalidate: host.validateReadContext,
      assertSourcesCurrent: vi.fn(),
      // This suite starts after source qualification. Preserve the archive read
      // surface of that same downstream scope, without claiming native authority.
      archiveReadBasis: () => ({
        context: host.readContext,
        sources: [],
        products: [],
        generations: [],
        summaries: [],
        entries: [],
      }),
      assertArchiveSourcesCurrent: vi.fn(),
      diagnostics: { examined: 0, eligible: 0, exclusions: {} },
      exclude: vi.fn(),
      qualifySummary,
    };
  });
  readQualifiedWorld
    .mockReset()
    .mockImplementation(
      async (
        projectId: string,
        host: ToolHandlerContext,
        opts: { at?: number; subjectIds?: string[]; axis?: string } = {},
      ) => {
        const scope = await openScope(projectId, host);
        if (scope.context.t.kind !== 'ordinal-bound') throw new Error('world-time-unavailable');
        const at = Math.min(opts.at ?? scope.context.t.ceiling, scope.context.t.ceiling);
        return {
          scope,
          at,
          sourceProjection: { subjects: [], slices: [], patches: [] },
          truncated: false,
          patchWitnesses: new Map(
            qualifiedPatches.map((patch) => [
              patch.id,
              {
                episodeId: 'ep-prev',
                generation: 1,
                sourceRef: {
                  work: { namespace: 'project', registryId: projectId, workId: 'w1' },
                  domain: 'world-generation',
                  sourceId: 'ep-prev',
                  clock: 'source-generation',
                  revision: '1:published',
                },
                basis: { sourceRefs: [] },
              },
            ]),
          ),
          slices: qualifiedSlices.filter((slice) => slice.storyTime <= at),
          patches: qualifiedPatches.filter(
            (patch) =>
              patch.storyTime <= at &&
              (!opts.subjectIds || opts.subjectIds.includes(patch.subjectId)) &&
              (!opts.axis || patch.axis === opts.axis),
          ),
          diagnostics: scope.diagnostics,
          completeness: 'qualified-sources',
          domain: 'published-world-evidence',
        };
      },
    );
});

describe('worldStateHandlers (Story 6.6 Phase B)', () => {
  beforeEach(() => {
    getProject.mockReset();
    reduceWorldSubject.mockReset();
    listWorldSlices.mockReset();
    listWorldPatches.mockReset();
    findWorldRefs.mockReset();
    insertWorldSlice
      .mockReset()
      .mockImplementation(
        (_projectId: string, slice: unknown, patches: unknown[], subjects: unknown[]) => ({
          before: { subjects: [], slices: [], patches: [] },
          after: { subjects, slices: [slice], patches },
        }),
      );
    warn.mockReset();
    // dogfood R2 #91：身份解析默认直通（subjects/patches 原样、零改写）——具体 remap 行为由
    // worldSubjectIdMigration.test.ts 对真实现测试；此处只验证 handler 接线。
    resolveWorldSubjectIdentity.mockReset();
    resolveWorldSubjectIdentity.mockImplementation(
      (_pid: string, subjects: unknown, patches: unknown) => ({
        subjects,
        patches,
        remaps: [],
        reusedCount: 0,
      }),
    );
    // S4 envelope 路径 repo 桩默认：发布成功返回带 transition 的 published 记录（native occurrence
    // 缺席 → handler 侧 optional chaining 安全）；attempt 记录默认形态——gate-1/gate-2 只读 .generation。
    publishWorldGeneration
      .mockReset()
      .mockImplementation((_projectId: string, _episodeId: string, writes: unknown[]) => ({
        generation: 3,
        status: 'published',
        zeroEvent: writes.length === 0,
        withdrawnSliceCount: 2,
        amendmentsPreserved: 1,
        axisOutcomes: {},
        createdAtMs: 0,
        transition: {
          before: { subjects: [], slices: [], patches: [] },
          after: { subjects: [], slices: [], patches: [] },
        },
      }));
    recordWorldGenerationAttempt
      .mockReset()
      .mockImplementation((_projectId: string, _episodeId: string, status: string) => ({
        generation: 9,
        status,
        zeroEvent: false,
        axisOutcomes: {},
        createdAtMs: 0,
      }));
  });

  it('query_world_state derives projectId + returns reduced state + issues in metadata', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setQualifiedPatches([
      {
        id: 'hp',
        sliceId: 's1',
        subjectId: 'erina',
        path: '/hp',
        op: 'replace',
        value: 70,
        axis: 'physical',
        source: 'derived',
        storyTime: 100,
      },
      {
        id: 'location',
        sliceId: 's1',
        subjectId: 'erina',
        path: '/location',
        op: 'replace',
        value: 'subject://altar',
        axis: 'physical',
        source: 'derived',
        storyTime: 100,
      },
    ]);

    const res = await queryWorldStateHandler(
      ctx({ subjectId: 'erina', attrs: ['hp', 'location'] }),
    );

    expect(getProject).toHaveBeenCalledWith(expect.stringContaining('alpha'));
    // The qualified read port receives the exact registered project ID.
    expect(readQualifiedWorld).toHaveBeenCalledWith(
      '00001',
      expect.objectContaining({ validateReadContext: expect.any(Function) }),
      {
        at: undefined,
        subjectIds: ['erina'],
        attrs: ['hp', 'location'],
        maxPatches: 8192,
        allowPartial: true,
        scope: expect.objectContaining({ context: qualifiedContext() }),
      },
    );
    expect(res.metadata).toMatchObject({ ok: true, subjectId: 'erina', state: { hp: 70 } });
    expect((res.metadata as { issues: unknown[] }).issues).toEqual([]);
  });

  it('query_world_state degrades to a friendly miss when project not registered (never throws)', async () => {
    getProject.mockReturnValue(undefined);
    const res = await queryWorldStateHandler(ctx({ subjectId: 'erina' }));
    expect(reduceWorldSubject).not.toHaveBeenCalled();
    expect(res.metadata).toMatchObject({ ok: false, reason: 'project_not_registered' });
  });

  it('query_world_state degrades on invalid params (missing subjectId)', async () => {
    const res = await queryWorldStateHandler(ctx({ at: 100 }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'invalid_params' });
  });

  it('query_world_slice lists slices + returns count + slices array', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    qualifiedSlices = [{ id: 's1', projectId: '00001', storyTime: 100, title: '出生' }];
    listWorldSlices.mockReturnValue(qualifiedSlices);
    listWorldSubjects.mockReturnValue([{ id: 'erina', type: 'character', firstSeenStoryTime: 0 }]);

    const res = await queryWorldSliceHandler(ctx({ subjectIds: ['erina'], withPatches: true }));

    expect(readQualifiedWorld).toHaveBeenCalledWith('00001', expect.any(Object), {
      subjectIds: ['erina'],
      type: undefined,
      axis: undefined,
      at: undefined,
      maxPatches: 8192,
      allowPartial: true,
      scope: expect.objectContaining({ context: qualifiedContext() }),
    });
    expect(res.metadata?.slices).toEqual([{ ...qualifiedSlices[0], patches: [] }]);
    expect(res.metadata).toMatchObject({ ok: true, count: 1 });
  });

  it('find_world_refs returns refs + count', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setQualifiedPatches([
      {
        id: 'weapon',
        subjectId: 'erina',
        path: '/equipment/weapon',
        sliceId: 's1',
        storyTime: 100,
        value: 'subject://sword-01',
        op: 'replace',
        axis: 'physical',
        source: 'derived',
      },
    ]);

    const res = await findWorldRefsHandler(ctx({ subjectId: 'sword-01' }));
    expect(readQualifiedWorld).toHaveBeenCalledWith('00001', expect.any(Object));
    expect(res.metadata?.refs).toEqual(qualifiedPatches);
    expect(res.metadata).toMatchObject({ ok: true, count: 1, subjectId: 'sword-01' });
  });

  it('write_world_events forces source="derived" + injects infra (patches omit source)', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    const slice = { id: 'slice-x', storyTime: 100, title: '事件' };
    const patches = [
      { subjectId: 'erina', path: '/hp', op: 'replace', value: 50, axis: 'physical' as const },
    ];

    const res = await writeWorldEventsHandler(ctx({ slice, patches, subjects: [] }));

    expect(insertWorldSlice).toHaveBeenCalledWith('00001', slice, patches, [], 'derived', true);
    expect(res.metadata).toMatchObject({
      ok: true,
      source: 'derived',
      patchCount: 1,
      sliceId: 'slice-x',
    });
  });

  it('real slice ownership guard refuses a foreign stored episode before mocked insertion', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    handlerFixtureDb
      .prepare('INSERT INTO closure_world_slice(project_id,id,episode_id) VALUES(?,?,?)')
      .run('00001', 'foreign-owned', 'ep-other');
    const result = await writeWorldEventsHandler(
      ctx({
        slice: { id: 'foreign-owned', storyTime: 100, title: 'owned elsewhere' },
        patches: [],
      }),
    );
    expect(result.metadata).toMatchObject({
      ok: false,
      reason: 'write_failed',
      error: expect.stringContaining('foreign-episode-slice-row'),
    });
    expect(insertWorldSlice).not.toHaveBeenCalled();
  });

  it('amend_world_state forces source="amendment" (same shape, different source)', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    const slice = { id: 'slice-amend', storyTime: 200, title: '修补' };
    const patches = [
      { subjectId: 'erina', path: '/hp', op: 'replace', value: 50, axis: 'physical' as const },
    ];

    const res = await amendWorldStateHandler(ctx({ slice, patches }));

    expect(insertWorldSlice).toHaveBeenCalledWith('00001', slice, patches, [], 'amendment', true);
    expect(res.metadata).toMatchObject({ ok: true, source: 'amendment' });
  });

  it('dogfood R2 #91: write gate resolves subject identity before insert (remaps flow into insert + metadata)', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    const slice = { id: 'slice-gate', storyTime: 100, title: '变体形态' };
    const rawSubjects = [
      { id: 'shenyan', type: 'character', name: '沈砚', firstSeenStoryTime: 100 },
    ];
    const rawPatches = [
      {
        subjectId: 'shenyan',
        path: '/mood',
        op: 'replace',
        value: '警惕',
        axis: 'emotional' as const,
      },
    ];
    // 身份解析 mock：shenyan 变体 → 复用既有 canonical id character:shen-yan。
    resolveWorldSubjectIdentity.mockImplementation(
      (_pid: string, subjects: unknown, patches: unknown) => ({
        subjects: [{ ...(rawSubjects[0] as object), id: 'character:shen-yan' }],
        patches: [{ ...(rawPatches[0] as object), subjectId: 'character:shen-yan' }],
        remaps: [{ from: 'shenyan', to: 'character:shen-yan' }],
        reusedCount: 1,
      }),
    );

    const res = await writeWorldEventsHandler(
      ctx({ slice, patches: rawPatches, subjects: rawSubjects }),
    );

    // insert 收到解析后的 canonical id（非请求原样）。
    const call = insertWorldSlice.mock.calls[0];
    expect((call[2] as Array<{ subjectId: string }>)[0].subjectId).toBe('character:shen-yan');
    expect((call[3] as Array<{ id: string }>)[0].id).toBe('character:shen-yan');
    // remap 进 metadata（运行阶段可见性——leader/审计可察身份归并）。
    expect(res.metadata).toMatchObject({
      ok: true,
      subjectRemaps: [{ from: 'shenyan', to: 'character:shen-yan' }],
      subjectReusedCount: 1,
    });
  });

  it('write_world_events rejects patches carrying a `source` field is NOT trusted — handler injects regardless', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    // Even if a caller tries to pass source on a patch, the write schema omits
    // `source` so it is stripped (z.object default strip); the handler always
    // passes 'derived'. This proves source is never trusted from the caller.
    const slice = { id: 'slice-y', storyTime: 100, title: 't' };
    const patches = [
      {
        subjectId: 'erina',
        path: '/hp',
        op: 'replace',
        value: 1,
        axis: 'physical' as const,
        source: 'amendment',
      },
    ];

    await writeWorldEventsHandler(ctx({ slice, patches }));

    const call = insertWorldSlice.mock.calls[0];
    expect(call[4]).toBe('derived'); // source forced to derived despite caller's amendment attempt
    // strip mode dropped the bogus source key from the patch.
    expect((call[2] as unknown[])[0]).not.toHaveProperty('source');
  });

  it('write handler degrades on repo failure (never throws, surfaces error)', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    insertWorldSlice.mockImplementation(() => {
      throw new Error('db locked');
    });

    const res = await writeWorldEventsHandler(
      ctx({ slice: { id: 's', storyTime: 1, title: 't' }, patches: [] }),
    );

    expect(res.metadata).toMatchObject({ ok: false, reason: 'write_failed', error: 'db locked' });
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Story 6.1 CognitionGraph query handlers（query_cognition / query_cognition_graph）
// 消费认知轴 patches → getCognitionAtTime / compileCognitionForScene 真实 reduce 投影。
// ════════════════════════════════════════════════════════════════════════════

// 合成认知轴 patches fixture（erina + kael 两角色，含分层 value + 跨 storyTime 演化 + 非 cognitive 混入）。
function makeCognitivePatches(): WorldPatch[] {
  return [
    {
      id: 'p1',
      sliceId: 's1',
      subjectId: 'erina',
      path: '/believes/king',
      op: 'replace',
      value: { objective: '怀疑国王', reader_perceived: '效忠国王' },
      axis: 'cognitive',
      source: 'derived',
      storyTime: 10,
      summary: '表面效忠实则怀疑',
    },
    {
      id: 'p2',
      sliceId: 's1',
      subjectId: 'erina',
      path: '/knows/secret',
      op: 'replace',
      value: '叛乱密谋',
      axis: 'cognitive',
      source: 'derived',
      storyTime: 10,
    },
    {
      id: 'p3',
      sliceId: 's2',
      subjectId: 'erina',
      path: '/believes/king',
      op: 'replace',
      value: '确认叛乱',
      axis: 'cognitive',
      source: 'derived',
      storyTime: 20,
    },
    {
      id: 'p4',
      sliceId: 's1',
      subjectId: 'kael',
      path: '/suspects/erina',
      op: 'replace',
      value: '间谍',
      axis: 'cognitive',
      source: 'derived',
      storyTime: 10,
    },
    // 非 cognitive patch（应被 getCognitionAtTime 预过滤排除）
    {
      id: 'p5',
      sliceId: 's1',
      subjectId: 'erina',
      path: '/hp',
      op: 'replace',
      value: 70,
      axis: 'physical',
      source: 'derived',
      storyTime: 10,
    },
  ];
}

describe('queryCognitionHandler + queryCognitionGraphHandler (Story 6.1)', () => {
  // 这个 describe 是 6.6 describe 的 sibling——上面那个 beforeEach 只作用于 6.6 describe，
  // 故此处单独 reset（mirror 6.6 describe 的 beforeEach，避免 mock 跨测试累积）。
  beforeEach(() => {
    getProject.mockReset();
    listWorldPatches.mockReset();
    warn.mockReset();
  });

  it('query_cognition：erina @ storyTime 10 → 认知字典含分层 value（objective/reader_perceived 保留）', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setQualifiedPatches(
      makeCognitivePatches().filter((p) => p.subjectId === 'erina' && p.storyTime <= 10),
    );

    const res = await queryCognitionHandler(ctx({ characterSubjectId: 'erina', at: 10 }));

    expect(readQualifiedWorld).toHaveBeenCalledWith('00001', expect.any(Object), {
      at: 10,
      subjectIds: ['erina'],
      axis: 'cognitive',
      scope: expect.objectContaining({ context: qualifiedContext() }),
    });
    expect(res.metadata).toMatchObject({ ok: true, characterSubjectId: 'erina', at: 10 });
    const cognition = (res.metadata as any).cognition;
    // 分层 value 原样保留（reduce 不消解 objective/reader_perceived）
    expect(cognition.believes.king).toEqual({
      objective: '怀疑国王',
      reader_perceived: '效忠国王',
    });
    expect(cognition.knows.secret).toBe('叛乱密谋');
    // 非 cognitive patch（hp）被预过滤排除
    expect(cognition.hp).toBeUndefined();
  });

  it('query_cognition：erina @ storyTime 20 → 后写覆盖（believes/king 替换为单值「确认叛乱」）', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setQualifiedPatches(
      makeCognitivePatches().filter((p) => p.subjectId === 'erina' && p.storyTime <= 20),
    );

    const res = await queryCognitionHandler(ctx({ characterSubjectId: 'erina', at: 20 }));

    const cognition = (res.metadata as any).cognition;
    // storyTime 20 的 replace 覆盖 storyTime 10 的分层 value
    expect(cognition.believes.king).toBe('确认叛乱');
  });

  it('query_cognition：characterSubjectId 缺失 → invalid_params（never throws）', async () => {
    const res = await queryCognitionHandler(ctx({ at: 10 }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'invalid_params' });
    expect(listWorldPatches).not.toHaveBeenCalled();
  });

  it('query_cognition：at 非整数 → invalid_params', async () => {
    const res = await queryCognitionHandler(ctx({ characterSubjectId: 'erina', at: 1.5 }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'invalid_params' });
  });

  it('query_cognition：项目未注册 → notRegistered（never throws）', async () => {
    getProject.mockReturnValue(undefined);
    const res = await queryCognitionHandler(ctx({ characterSubjectId: 'erina' }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'project_not_registered' });
  });

  it('query_cognition_graph：storyTime 10 → 全角色认知图（erina + kael，physical 排除）', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setQualifiedPatches(makeCognitivePatches().filter((p) => p.storyTime <= 10));

    const res = await queryCognitionGraphHandler(ctx({ at: 10 }));

    expect(readQualifiedWorld).toHaveBeenCalledWith('00001', expect.any(Object), {
      at: 10,
      axis: 'cognitive',
      scope: expect.objectContaining({ context: qualifiedContext() }),
    });
    expect(res.metadata).toMatchObject({ ok: true, at: 10, characterCount: 2 });
    const cognition = (res.metadata as any).cognition;
    expect(cognition.erina).toBeDefined();
    expect(cognition.kael.suspects.erina).toBe('间谍');
    // physical patch 不进认知图
    expect(cognition.erina.hp).toBeUndefined();
  });

  it('query_cognition_graph：at 缺省 → 使用合格 host T 上界', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    // No caller at: the qualified host ceiling remains authoritative.
    setQualifiedPatches(makeCognitivePatches());

    const res = await queryCognitionGraphHandler(ctx({}));

    // The host bound is 500 even though the latest fixture patch happens at 20.
    expect(res.metadata).toMatchObject({ ok: true, at: 500 });
    const cognition = (res.metadata as any).cognition;
    // storyTime 20：erina believes/king = 确认叛乱（20 的 replace 覆盖 10 的分层）
    expect(cognition.erina.believes.king).toBe('确认叛乱');
  });

  it('query_cognition_graph：无 patches → 友好空（never throws）', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setQualifiedPatches([]);
    const res = await queryCognitionGraphHandler(ctx({}));
    expect(res.metadata).toMatchObject({ ok: true, at: 500, characterCount: 0, cognition: {} });
  });

  it('query_cognition_graph：项目未注册 → notRegistered', async () => {
    getProject.mockReturnValue(undefined);
    const res = await queryCognitionGraphHandler(ctx({ at: 10 }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'project_not_registered' });
  });
});

// ════════════════════════════════════════════════════════════════════════════
// Story 8.1 Step 3 handlers（build_world_snapshot / query_chapter_summary /
// materialize_chapter_summary）。repo 全 mock；shared-contracts 纯函数
// （assembleChapterStateSummary / buildCognitionSnapshot / buildPresenceSignal）
// 真跑——组装/投影逻辑被真实 exercised（mirror 6.1 describe 哲学）。
// ════════════════════════════════════════════════════════════════════════════

describe('buildWorldSnapshotHandler (Story 8.1)', () => {
  beforeEach(() => {
    getProject.mockReset();
    buildWorldSnapshotCheckpointed.mockReset();
    listWorldPatches.mockReset();
    warn.mockReset();
  });

  it('state 投影（at 单点）：合格 patches 真 fold + snapshots', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setQualifiedPatches([
      {
        id: 'hp',
        sliceId: 's1',
        subjectId: 'erina',
        path: '/hp',
        op: 'replace',
        value: 70,
        axis: 'physical',
        source: 'derived',
        storyTime: 100,
      },
    ]);

    const res = await buildWorldSnapshotHandler(ctx({ at: 100, subjectCap: 5 }));

    expect(readQualifiedWorld).toHaveBeenCalledWith('00001', expect.any(Object), {
      at: 100,
      attrs: undefined,
      maxPatches: 8192,
      allowPartial: true,
      captureProjection: true,
      scope: expect.objectContaining({ context: qualifiedContext() }),
    });
    expect(res.metadata?.snapshots).toEqual([
      { at: 100, subjects: [{ subjectId: 'erina', state: { hp: 70 }, issueCount: 0 }] },
    ]);
    expect(buildWorldSnapshotCheckpointed).not.toHaveBeenCalled();
    expect(res.metadata).toMatchObject({ ok: true, projection: 'state', count: 1 });
    const snapshots = (res.metadata as { snapshots: unknown[] }).snapshots;
    expect(snapshots).toHaveLength(1);
    expect(res.output).toContain('erina');
  });

  it('state 投影（ats 批量）：一次合格读取后按各个 T fold', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setQualifiedPatches(
      [100, 200, 300].map((storyTime) => ({
        id: `hp-${storyTime}`,
        sliceId: 's1',
        subjectId: 'erina',
        path: '/hp',
        op: 'replace',
        value: storyTime,
        axis: 'physical',
        source: 'derived',
        storyTime,
      })),
    );

    const res = await buildWorldSnapshotHandler(ctx({ ats: [100, 200, 300] }));

    expect(readQualifiedWorld).toHaveBeenCalledOnce();
    expect(res.metadata?.snapshots).toEqual(
      [100, 200, 300].map((at) => ({
        at,
        subjects: [{ subjectId: 'erina', state: { hp: at }, issueCount: 0 }],
      })),
    );
    expect(res.metadata).toMatchObject({ ok: true, count: 3 });
  });

  it('state 投影（缺省 at）：单 snapshot 使用 host T', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setQualifiedPatches([]);

    const res = await buildWorldSnapshotHandler(ctx({}));

    expect(readQualifiedWorld).toHaveBeenCalledWith('00001', expect.any(Object), {
      at: undefined,
      attrs: undefined,
      maxPatches: 8192,
      allowPartial: true,
      captureProjection: true,
      scope: expect.objectContaining({ context: qualifiedContext() }),
    });
    expect(res.metadata?.snapshots).toEqual([{ at: 500, subjects: [] }]);
    expect(res.metadata).toMatchObject({ ok: true, count: 1 });
  });

  it('cognition 投影：合格 patches + 真实 buildCognitionSnapshot 投影', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setQualifiedPatches(makeCognitivePatches().filter((p) => p.storyTime <= 10));

    const res = await buildWorldSnapshotHandler(ctx({ projection: 'cognition', at: 10 }));

    // Qualified source closure is applied before the real cognition projection.
    expect(readQualifiedWorld).toHaveBeenCalledWith('00001', expect.any(Object), {
      at: 10,
      attrs: undefined,
      maxPatches: 8192,
      allowPartial: true,
      captureProjection: true,
      scope: expect.objectContaining({ context: qualifiedContext() }),
    });
    expect(res.metadata).toMatchObject({
      ok: true,
      projection: 'cognition',
      at: 10,
      characterCount: 2,
    });
    expect(res.output).toContain('角色认知快照');
  });

  it('cognition 投影：无 cognitive patches → 友好空（never throws）', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setQualifiedPatches([]);

    const res = await buildWorldSnapshotHandler(ctx({ projection: 'cognition' }));

    expect(readQualifiedWorld).toHaveBeenCalledWith('00001', expect.any(Object), {
      at: undefined,
      attrs: undefined,
      maxPatches: 8192,
      allowPartial: true,
      captureProjection: true,
      scope: expect.objectContaining({ context: qualifiedContext() }),
    });
    expect(res.metadata).toMatchObject({
      ok: true,
      projection: 'cognition',
      characterCount: 0,
      snapshot: null,
    });
  });

  it('presence 投影：合格双轴 evidenceSceneId × physical presence 对拍', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    const patches: WorldPatch[] = [
      {
        id: 'p1',
        sliceId: 's1',
        subjectId: 'erina',
        path: '/knows/秘密',
        op: 'replace',
        value: true,
        axis: 'cognitive',
        source: 'derived',
        storyTime: 10,
        evidenceSceneId: 'scene-reveal',
      },
      {
        id: 'p2',
        sliceId: 's1',
        subjectId: 'erina',
        path: '/presence_scene',
        op: 'replace',
        value: 'scene-other',
        axis: 'physical',
        source: 'derived',
        storyTime: 5,
      },
    ];
    setQualifiedPatches(patches);

    const res = await buildWorldSnapshotHandler(ctx({ projection: 'presence' }));

    // Both qualified cognitive and physical patches reach the presence projection.
    expect(readQualifiedWorld).toHaveBeenCalledWith('00001', expect.any(Object), {
      at: undefined,
      attrs: undefined,
      maxPatches: 8192,
      allowPartial: true,
      captureProjection: true,
      scope: expect.objectContaining({ context: qualifiedContext() }),
    });
    expect(res.metadata).toMatchObject({ ok: true, projection: 'presence', count: 1 });
    const signals = (res.metadata as { signals: Array<{ presenceSceneId: string }> }).signals;
    expect(signals[0].presenceSceneId).toBe('scene-other');
  });

  it('坏参（ats 超 32）→ invalid_params（zod .max 拒）', async () => {
    const res = await buildWorldSnapshotHandler(
      ctx({ ats: Array.from({ length: 33 }, (_, i) => i) }),
    );
    expect(res.metadata).toMatchObject({ ok: false, reason: 'invalid_params' });
  });

  it('CR-2 ats 与 at 同传 → invalid_params（schema 互斥 refine——原同传静默取 at 吞批量请求）', async () => {
    const res = await buildWorldSnapshotHandler(ctx({ ats: [100, 200], at: 100 }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'invalid_params' });
    expect(buildWorldSnapshotCheckpointed).not.toHaveBeenCalled();
  });

  it('项目未注册 → notRegistered（never throws）', async () => {
    getProject.mockReturnValue(undefined);
    const res = await buildWorldSnapshotHandler(ctx({ at: 100 }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'project_not_registered' });
  });

  it('repo 抛 → friendly error metadata（never throws）', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    readQualifiedWorld.mockRejectedValue(new Error('db locked'));
    const res = await buildWorldSnapshotHandler(ctx({ at: 100 }));
    expect(res.metadata).toMatchObject({
      ok: false,
      reason: 'snapshot_failed',
      error: 'db locked',
    });
  });
});

describe('queryChapterSummaryHandler (Story 8.1)', () => {
  beforeEach(() => {
    getProject.mockReset();
    listChapterSummaries.mockReset();
    warn.mockReset();
  });

  it('episodeIds 收窄：listChapterSummaries 透传 + markdown lines 输出 + summaries 透传', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    listChapterSummaries.mockReturnValue([
      {
        episodeId: 'ep-004',
        episodeIndex: 3,
        storyTimeEnd: 400,
        summary: {
          episodeId: 'ep-004',
          episodeIndex: 3,
          storyTimeStart: 400,
          storyTimeEnd: 400,
          characterEndStates: [{ subjectId: 'erina', type: 'character', state: { hp: 55 } }],
          oracleDormant: [],
          relationshipChanges: [],
          foreshadowChanges: [],
          newEntities: [],
          openPromises: [],
          nextChapterPayoffs: [],
          truncated: false,
        },
        tokenEstimate: 120,
        truncated: false,
        patchRowidHigh: 9,
        updatedAt: '2026-08-17',
      },
    ]);

    const res = await queryChapterSummaryHandler(ctx({ episodeIds: ['ep-004'] }));

    expect(listChapterSummaries).toHaveBeenCalledWith('00001', {
      episodeIds: ['ep-004'],
      fromIndex: undefined,
      toIndex: undefined,
    });
    expect(res.metadata).toMatchObject({ ok: true, count: 1 });
    expect(res.output).toContain('ep-004');
    expect(res.output).toContain('终态 1');
    expect(qualifySummary).toHaveBeenCalledWith('ep-004');
  });

  it('无收窄参数 → invalid_params（防倾倒，至少其一）', async () => {
    const res = await queryChapterSummaryHandler(ctx({}));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'invalid_params' });
    expect(listChapterSummaries).not.toHaveBeenCalled();
  });

  it('CR-1 episodeIds 空数组 → invalid_params（schema .min(1) 拒——曾绕过收窄全表倾倒）', async () => {
    const res = await queryChapterSummaryHandler(ctx({ episodeIds: [] }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'invalid_params' });
    expect(listChapterSummaries).not.toHaveBeenCalled();
  });

  it('fromIndex 单给（不成对）→ invalid_params', async () => {
    const res = await queryChapterSummaryHandler(ctx({ fromIndex: 0 }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'invalid_params' });
  });

  it('范围超 cap 50 → invalid_params（handler 收窄）', async () => {
    const res = await queryChapterSummaryHandler(ctx({ fromIndex: 0, toIndex: 50 }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'invalid_params' });
  });

  it('fromIndex > toIndex → invalid_params', async () => {
    const res = await queryChapterSummaryHandler(ctx({ fromIndex: 5, toIndex: 3 }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'invalid_params' });
  });

  it('项目未注册 → notRegistered', async () => {
    getProject.mockReturnValue(undefined);
    const res = await queryChapterSummaryHandler(ctx({ episodeIds: ['ep-004'] }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'project_not_registered' });
  });

  it('repo 抛 → friendly error metadata（never throws）', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    listChapterSummaries.mockImplementation(() => {
      throw new Error('db locked');
    });
    const res = await queryChapterSummaryHandler(ctx({ episodeIds: ['ep-004'] }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'list_failed', error: 'db locked' });
  });
});

describe('qualified world handler boundary', () => {
  it.each([queryWorldStateHandler, queryWorldSliceHandler, buildWorldSnapshotHandler])(
    'refuses serialized context without host qualification',
    async (handler) => {
      getProject.mockReturnValue({ projectId: '00001' });
      const host = ctx({ subjectId: 'erina' });
      delete host.validateReadContext;
      const result = await handler(host);
      expect(result.metadata).toMatchObject({ ok: false, error: 'read-context-unavailable' });
    },
  );
  it('refuses late native revocation before delivery', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    const host = ctx({ subjectId: 'erina' });
    host.validateReadContext = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new Error('answer-revoked'));
    const result = await queryWorldStateHandler(host);
    expect(result.metadata).toMatchObject({ ok: false, error: 'answer-revoked' });
  });
});

// ── materialize fixture（4 章 patches + 2 promises + 3 beats，六字段全字段有数据）──

/** 合成 slice+patches fixture（ep-001..ep-004；ep-004 为物化目标章）。 */
function makeMaterializeSlices(): SliceWithPatches[] {
  return [
    {
      id: 'ep-001:100',
      projectId: '00001',
      storyTime: 100,
      title: '序章',
      episodeId: 'ep-001',
      patches: [
        {
          id: 'p1',
          sliceId: 'ep-001:100',
          subjectId: 'erina',
          path: '/hp',
          op: 'replace',
          value: 100,
          axis: 'physical',
          source: 'derived',
          storyTime: 100,
        },
        {
          id: 'p2',
          sliceId: 'ep-001:100',
          subjectId: 'old-mentor',
          path: '/location',
          op: 'replace',
          value: '塔顶',
          axis: 'physical',
          source: 'derived',
          storyTime: 100,
        },
      ],
    },
    {
      id: 'ep-002:200',
      projectId: '00001',
      storyTime: 200,
      title: '相遇',
      episodeId: 'ep-002',
      patches: [
        {
          id: 'p3',
          sliceId: 'ep-002:200',
          subjectId: 'erina',
          path: '/hp',
          op: 'increment',
          value: -30,
          axis: 'physical',
          source: 'derived',
          storyTime: 200,
        },
        {
          id: 'p4',
          sliceId: 'ep-002:200',
          subjectId: 'erina',
          path: '/relations/kael',
          op: 'replace',
          value: '盟友',
          axis: 'relational',
          source: 'derived',
          storyTime: 200,
          summary: '并肩作战后信任加深',
        },
        {
          id: 'p5',
          sliceId: 'ep-002:200',
          subjectId: 'kael',
          path: '/knows/秘密',
          op: 'replace',
          value: true,
          axis: 'cognitive',
          source: 'derived',
          storyTime: 200,
        },
      ],
    },
    {
      id: 'ep-003:300',
      projectId: '00001',
      storyTime: 300,
      title: '密谋',
      episodeId: 'ep-003',
      patches: [
        {
          id: 'p6',
          sliceId: 'ep-003:300',
          subjectId: 'kael',
          path: '/suspects/erina',
          op: 'replace',
          value: '间谍',
          axis: 'cognitive',
          source: 'derived',
          storyTime: 300,
        },
      ],
    },
    {
      id: 'ep-004:400',
      projectId: '00001',
      storyTime: 400,
      title: '摊牌',
      episodeId: 'ep-004',
      patches: [
        {
          id: 'p7',
          sliceId: 'ep-004:400',
          subjectId: 'erina',
          path: '/hp',
          op: 'replace',
          value: 55,
          axis: 'physical',
          source: 'derived',
          storyTime: 400,
        },
        {
          id: 'p8',
          sliceId: 'ep-004:400',
          subjectId: 'erina',
          path: '/relations/kael',
          op: 'replace',
          value: '决裂',
          axis: 'relational',
          source: 'derived',
          storyTime: 400,
          summary: '摊牌后决裂',
        },
        {
          id: 'p9',
          sliceId: 'ep-004:400',
          subjectId: 'raven',
          path: '/hp',
          op: 'replace',
          value: 80,
          axis: 'physical',
          source: 'derived',
          storyTime: 400,
        },
      ],
    },
  ];
}

/** 最小合法 SceneNode（beat 场归属解析用；episodeId 直挂单章场）。 */
function makeSceneNode(id: string, episodeId: string, storyTime: number) {
  return {
    id,
    episodeId,
    storyTime,
    presentationOrder: { chapter: 0, pos: 0 },
    role: 'normal',
    lineTags: [],
  };
}

/** materialize fixture 的 loadProject 返回 doc（outlines + promise_registry + scene_graph）。 */
function makeMaterializeDoc(): Record<string, unknown> {
  return {
    episode_outlines: [
      { id: 'ep-001', index: 0, title: '序章' },
      { id: 'ep-002', index: 1, title: '相遇' },
      { id: 'ep-003', index: 2, title: '密谋' },
      { id: 'ep-004', index: 3, title: '摊牌' },
      { id: 'ep-005', index: 4, title: '决战' },
    ],
    promise_registry: {
      promises: [
        {
          id: 'pm-1',
          title: '身世之谜',
          summary: '主角身世待揭',
          status: 'open',
          deadlineEpisodeId: 'ep-005',
        },
        { id: 'pm-2', title: '旧剑来历', summary: '旧剑的来历', status: 'open' },
      ],
      beats: [
        // 无显式 episodeId——场归属解析（sc-1 挂 ep-001）→ min-index 0（before + through）。
        { id: 'b-1', promiseId: 'pm-2', sceneRef: 'sc-1', kind: 'plant' },
        // 本章 beat（sc-4 挂 ep-004，场归属路径）。
        { id: 'b-2', promiseId: 'pm-1', sceneRef: 'sc-4', kind: 'advance' },
        // 下一章 beat（显式 episodeId 路径）。
        { id: 'b-3', promiseId: 'pm-2', sceneRef: 'sc-5', episodeId: 'ep-005', kind: 'payoff' },
      ],
    },
    scene_graph: {
      nodes: [
        makeSceneNode('sc-1', 'ep-001', 100),
        makeSceneNode('sc-2', 'ep-002', 200),
        makeSceneNode('sc-3', 'ep-003', 300),
        makeSceneNode('sc-4', 'ep-004', 400),
        makeSceneNode('sc-5', 'ep-005', 500),
      ],
    },
  };
}

/** materialize fixture 的 subjects / folds / checkpoint mocks 一并设置。 */
function setupMaterializeMocks(doc: Record<string, unknown> | null) {
  // The production source reader is real: JSON is valid YAML and is captured with its same-FD source identity.
  materializeProjectDir = mkdtempSync(path.join(tmpdir(), 'world-materialize-alpha-'));
  if (doc !== null)
    writeFileSync(path.join(materializeProjectDir, 'project.yaml'), JSON.stringify(doc), 'utf8');
  loadProject.mockReturnValue(doc);
  listWorldSlices.mockReturnValue(makeMaterializeSlices());
  listWorldSubjects.mockReturnValue([
    { id: 'erina', type: 'character', name: '艾莉娜', firstSeenStoryTime: 100 },
    { id: 'old-mentor', type: 'character', name: '导师', firstSeenStoryTime: 100 },
    { id: 'kael', type: 'character', name: '凯尔', firstSeenStoryTime: 200 },
    { id: 'raven', type: 'character', name: '渡鸦', firstSeenStoryTime: 400 },
  ]);
  reduceWorldSubjectCheckpointed.mockImplementation((_p: string, subjectId: string) => {
    if (subjectId === 'erina') {
      // hit + 折叠增量 30 ≥ 25 → 阈值推进路径（CR-10：命中点累计基数 4 → 推进行 patchCountFolded=34）。
      return {
        state: { hp: 55, relations: { kael: '决裂' } },
        issues: [],
        issueCount: 0,
        patchesFolded: 30,
        checkpointHit: true,
        hitAtStoryTime: 200,
        hitPatchCountFolded: 4,
      };
    }
    if (subjectId === 'kael') {
      return {
        state: { knows: { 秘密: true }, suspects: { erina: '间谍' } },
        issues: [],
        issueCount: 0,
        patchesFolded: 2,
        checkpointHit: false,
      };
    }
    return { state: { hp: 80 }, issues: [], issueCount: 0, patchesFolded: 1, checkpointHit: false };
  });
  getWorldPatchRowidHigh.mockReturnValue(99);
  upsertChapterSummaryWithCheckpoints.mockReset();
}

describe('materializeChapterSummaryHandler (Story 8.1)', () => {
  beforeEach(() => {
    getProject.mockReset();
    loadProject.mockReset();
    listWorldSlices.mockReset();
    listWorldSubjects.mockReset();
    reduceWorldSubjectCheckpointed.mockReset();
    getLatestWorldCheckpoint.mockReset();
    getWorldPatchRowidHigh.mockReset();
    upsertChapterSummaryWithCheckpoints.mockReset();
    warn.mockReset();
  });

  it('全六字段内容断言（①cast+①b dormant+②关系+③伏笔+④新实体+⑤未决+⑥下章回收）+ 机会式 checkpoint', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setupMaterializeMocks(makeMaterializeDoc());

    const res = await materializeChapterSummaryHandler(materializeContext({ episodeId: 'ep-004' }));

    expect(res.metadata).toMatchObject({ ok: true, episodeId: 'ep-004', truncated: false });
    const summary = (res.metadata as { summary: Record<string, unknown> }).summary;

    // 窗 + index。
    expect(summary.episodeIndex).toBe(3);
    expect(summary.storyTimeStart).toBe(400);
    expect(summary.storyTimeEnd).toBe(400);

    // ① 角色终态：活跃 cast = erina(3)/raven(3)/kael(2)（old-mentor idx 0 < n-2=1 不进）。
    const cast = summary.characterEndStates as Array<{
      subjectId: string;
      state: Record<string, unknown>;
    }>;
    expect(cast.map((c) => c.subjectId).sort()).toEqual(['erina', 'kael', 'raven']);
    const erinaEnd = cast.find((c) => c.subjectId === 'erina');
    expect(erinaEnd?.state.hp).toBe(55);

    // ①b dormant：old-mentor 连续 3 章无 patch → 标记 + 回溯锚。
    const dormant = summary.oracleDormant as Array<{
      subjectId: string;
      lastChangedEpisodeId?: string;
    }>;
    expect(dormant).toHaveLength(1);
    expect(dormant[0]).toMatchObject({ subjectId: 'old-mentor', lastChangedEpisodeId: 'ep-001' });

    // ② 关系温度变化：本章 relational patch（ep-004 决裂）。
    const rel = summary.relationshipChanges as Array<{ summary?: string; storyTime: number }>;
    expect(rel).toHaveLength(1);
    expect(rel[0].summary).toBe('摊牌后决裂');
    expect(rel[0].storyTime).toBe(400);

    // ③ 伏笔状态变更：本章 beat b-2（pm-1 advance）from=unplanted → to=echoed。
    const fore = summary.foreshadowChanges as Array<{
      promiseId: string;
      beatKind: string;
      sceneRef: string;
      stageChange: { from: string; to: string };
    }>;
    expect(fore).toHaveLength(1);
    expect(fore[0]).toMatchObject({
      promiseId: 'pm-1',
      beatKind: 'advance',
      sceneRef: 'sc-4',
      stageChange: { from: 'unplanted', to: 'echoed' },
    });

    // ④ 新引入实体：raven firstSeen 400 ∈ 本章窗。
    const news = summary.newEntities as Array<{ subjectId: string }>;
    expect(news.map((n) => n.subjectId)).toEqual(['raven']);

    // ⑤ 未决承诺：pm-1(echoed, deadline) + pm-2(planted)。
    const open = summary.openPromises as Array<{ promiseId: string; stage: string }>;
    expect(open).toHaveLength(2);
    const pm1 = open.find((o) => o.promiseId === 'pm-1');
    expect(pm1).toMatchObject({ stage: 'echoed' });
    expect((pm1 as { deadlineEpisodeId?: string }).deadlineEpisodeId).toBe('ep-005');

    // ⑥ 下章回收：b-3 落 ep-005（pm-2）+ pm-1 deadline 到期。
    const next = summary.nextChapterPayoffs as Array<{ promiseId: string; note?: string }>;
    expect(next).toHaveLength(2);
    expect(next[0]).toMatchObject({ promiseId: 'pm-2' });
    expect(next[1]).toMatchObject({ promiseId: 'pm-1', note: 'deadline 到期' });

    // 落盘：单 WAL 事务 upsert（summary + 机会式 checkpoint 批）。
    expect(upsertChapterSummaryWithCheckpoints).toHaveBeenCalledTimes(1);
    const [pid, row, checkpoints] = upsertChapterSummaryWithCheckpoints.mock.calls[0];
    expect(pid).toBe('00001');
    expect(row.episodeId).toBe('ep-004');
    expect(row.episodeIndex).toBe(3);
    expect(row.truncated).toBe(false);
    expect(row.patchRowidHigh).toBe(99);
    // 机会式 checkpoint：erina hit + 增量 30 ≥ 25 → 推进至本章末（唯一 advance 行）。CR-10：
    // patchCountFolded = 命中点基数（hitPatchCountFolded 4）+ 本窗 30 = 34（自命中点累计，非 latest 重查）。
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({
      subjectId: 'erina',
      atStoryTime: 400,
      patchRowidHigh: 99,
      patchCountFolded: 34,
    });
    // checkpointCount = 1 推进 + 2 lazy 首建（kael/raven miss 路径）。
    expect(res.metadata).toMatchObject({ checkpointCount: 3 });
    expect(res.output).toContain('ep-004');
  });

  it('CR-4 as-of-N 截断：物化 ep-001 时 ep-002+ 的未来章 slices 不进本章活动归类（backfill/非线性写作序）', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setupMaterializeMocks(makeMaterializeDoc());

    const res = await materializeChapterSummaryHandler(materializeContext({ episodeId: 'ep-001' }));

    expect(res.metadata).toMatchObject({ ok: true, episodeId: 'ep-001' });
    const summary = (res.metadata as { summary: Record<string, unknown> }).summary;

    // n=0：cast 只含 ep-001 内有 patch 的 subjects（erina/old-mentor）——kael（ep-002/3 活跃）与
    // raven（ep-004 登场）是「未来章」数据，不得进本章视角的活动/dormancy 判定。
    expect(summary.episodeIndex).toBe(0);
    expect(summary.storyTimeStart).toBe(100);
    expect(summary.storyTimeEnd).toBe(100);
    const cast = summary.characterEndStates as Array<{ subjectId: string }>;
    expect(cast.map((c) => c.subjectId).sort()).toEqual(['erina', 'old-mentor']);
    expect(summary.oracleDormant).toEqual([]); // 无「曾出场且 3 章未动」的过去史
    // ④ 新实体：firstSeen ∈ [100,100]——erina/old-mentor；raven（400）是未来登场不进。
    const news = summary.newEntities as Array<{ subjectId: string }>;
    expect(news.map((s) => s.subjectId).sort()).toEqual(['erina', 'old-mentor']);
    // ② ep-001 无 relational patch → 空。
    expect(summary.relationshipChanges).toEqual([]);
  });

  it('幂等：同 episodeId 二次调用 upsert 覆盖（不累积）', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setupMaterializeMocks(makeMaterializeDoc());

    await materializeChapterSummaryHandler(materializeContext({ episodeId: 'ep-004' }));
    await materializeChapterSummaryHandler(materializeContext({ episodeId: 'ep-004' }));

    expect(upsertChapterSummaryWithCheckpoints).toHaveBeenCalledTimes(2);
    const first = upsertChapterSummaryWithCheckpoints.mock.calls[0][1];
    const second = upsertChapterSummaryWithCheckpoints.mock.calls[1][1];
    expect(second.episodeId).toBe('ep-004');
    // 同 episode 重物化 = last-wins 覆盖（row 形态不变，无第二行）。
    expect(second.episodeIndex).toBe(first.episodeIndex);
  });

  it('缺 promise_registry → degradedNote + ③⑤⑥ 空（design §5 缺源 graceful）', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    const doc = makeMaterializeDoc();
    delete doc.promise_registry;
    setupMaterializeMocks(doc);

    const res = await materializeChapterSummaryHandler(materializeContext({ episodeId: 'ep-004' }));

    expect(res.metadata).toMatchObject({ ok: true });
    const summary = (res.metadata as { summary: Record<string, unknown> }).summary;
    expect(summary.degradedNote).toContain('promise_registry');
    expect(summary.foreshadowChanges).toEqual([]);
    expect(summary.openPromises).toEqual([]);
    expect(summary.nextChapterPayoffs).toEqual([]);
    // db 侧字段照常（①②④ 不受 yaml 缺源影响）。
    expect((summary.characterEndStates as unknown[]).length).toBe(3);
    expect((summary.relationshipChanges as unknown[]).length).toBe(1);
  });

  it('episode_outlines 缺 → episodeIndex null 降级（cast 判定降级，本章触及者仍携终态）', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    const doc = makeMaterializeDoc();
    delete doc.episode_outlines;
    setupMaterializeMocks(doc);

    const res = await materializeChapterSummaryHandler(materializeContext({ episodeId: 'ep-004' }));

    expect(res.metadata).toMatchObject({ ok: true });
    const summary = (res.metadata as { summary: Record<string, unknown> }).summary;
    expect(summary.episodeIndex).toBeNull();
    // n null：cast 降级 = 仅本章触及者（erina/raven）携终态，不标 dormant。
    const cast = summary.characterEndStates as Array<{ subjectId: string }>;
    expect(cast.map((c) => c.subjectId).sort()).toEqual(['erina', 'raven']);
    expect(summary.oracleDormant).toEqual([]);
    // ⑤ 派生态 stage 窗不可判 → pm 未兑现照列（stage unplanted，不假 paid_off）。
    const open = summary.openPromises as Array<{ promiseId: string }>;
    expect(open.map((o) => o.promiseId).sort()).toEqual(['pm-1', 'pm-2']);
  });

  it('坏参（缺 episodeId）→ invalid_params', async () => {
    const res = await materializeChapterSummaryHandler(materializeContext({}));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'invalid_params' });
  });

  it('项目未注册 → notRegistered（never throws）', async () => {
    getProject.mockReturnValue(undefined);
    const res = await materializeChapterSummaryHandler(materializeContext({ episodeId: 'ep-004' }));
    expect(res.metadata).toMatchObject({ ok: false, reason: 'project_not_registered' });
    expect(upsertChapterSummaryWithCheckpoints).not.toHaveBeenCalled();
  });

  it('repo 抛 → friendly error metadata（never throws，不落盘）', async () => {
    getProject.mockReturnValue({ projectId: '00001' });
    setupMaterializeMocks(makeMaterializeDoc());
    listWorldSlices.mockImplementation(() => {
      throw new Error('db locked');
    });

    const res = await materializeChapterSummaryHandler(materializeContext({ episodeId: 'ep-004' }));

    expect(res.metadata).toMatchObject({
      ok: false,
      reason: 'materialize_failed',
      error: 'db locked',
    });
    expect(upsertChapterSummaryWithCheckpoints).not.toHaveBeenCalled();
  });
});

// ── S4 整章生成发布路径（envelope dispatch + 三道门接线；repo 事务行为在
// worldGenerationPublication.test.ts 对真 db 测试，此处 mocked-env 只验证 handler 面）──

/** 5 轴全 succeeded 的标准轴结局表。 */
function succeededAxes() {
  return Object.fromEntries(
    (['physical', 'cognitive', 'emotional', 'relational', 'factional'] as const).map((axis) => [
      axis,
      { outcome: 'succeeded' as const, patchCount: 2, subjectCount: 1 },
    ]),
  );
}

/** 门 2.5 证明链的默认章文本 + 其 whole-text sha（无 frontmatter → 两钟正文同一文本）。 */
const PROOF_CHAPTER_TEXT = '# ten\n';
const PROOF_DRAFT_SHA = createHash('sha256').update(PROOF_CHAPTER_TEXT, 'utf8').digest('hex');

/** 合法 envelope write（slice + 2 patches + 1 subject）。 */
function makeEnvelopeWrite(episodeId: string, storyTime: number) {
  return {
    slice: { id: `${episodeId}:${storyTime}`, storyTime, title: `t${storyTime}`, episodeId },
    patches: [
      {
        subjectId: 'character:shen-yan',
        path: '/hp',
        op: 'replace',
        value: 70,
        axis: 'physical' as const,
      },
      {
        subjectId: 'character:shen-yan',
        path: '/mood',
        op: 'replace',
        value: 'resolved',
        axis: 'emotional' as const,
      },
    ],
    subjects: [
      { id: 'character:shen-yan', type: 'character', name: '沈砚', firstSeenStoryTime: storyTime },
    ],
  };
}

describe('write_world_events S4 envelope publication path', () => {
  beforeEach(() => {
    // harness 镜像 shell vitest.config.ts 的 clearMocks:false——sibling describe 必须自清理，
    // 否则主 describe/本组前序用例的调用历史跨 describe 累积（s4-publication-1 红的根因）。
    getProject.mockReset().mockReturnValue({ projectId: '00001' });
    insertWorldSlice
      .mockReset()
      .mockImplementation(
        (_projectId: string, slice: unknown, patches: unknown[], subjects: unknown[]) => ({
          before: { subjects: [], slices: [], patches: [] },
          after: { subjects, slices: [slice], patches },
        }),
      );
    warn.mockReset();
    // 身份解析默认直通（同主 describe）；remap 用例自行覆写实现。
    resolveWorldSubjectIdentity
      .mockReset()
      .mockImplementation((_pid: string, subjects: unknown, patches: unknown) => ({
        subjects,
        patches,
        remaps: [],
        reusedCount: 0,
      }));
    publishWorldGeneration
      .mockReset()
      .mockImplementation((_projectId: string, _episodeId: string, writes: unknown[]) => ({
        generation: 3,
        status: 'published',
        zeroEvent: writes.length === 0,
        withdrawnSliceCount: 2,
        amendmentsPreserved: 1,
        axisOutcomes: {},
        createdAtMs: 0,
        transition: {
          before: { subjects: [], slices: [], patches: [] },
          after: { subjects: [], slices: [], patches: [] },
        },
      }));
    recordWorldGenerationAttempt
      .mockReset()
      .mockImplementation((_projectId: string, _episodeId: string, status: string) => ({
        generation: 9,
        status,
        zeroEvent: false,
        axisOutcomes: {},
        createdAtMs: 0,
      }));
    // 门 2.5 默认（producer-proof 轮）：证明链全通——映射命中 010、单读章文件（归一正文 +
    // observeRaw 原始字节同源）、project.yaml 锚带 work 身份；无 basis 的 envelope 用
    // PROOF_DRAFT_SHA 过证明门。各拒绝用例自行覆写映射/读/basis 形态。
    resolveChapterIdForEpisodeInProject.mockReset().mockResolvedValue('010');
    readChapterSource
      .mockReset()
      .mockImplementation(
        (_projectDir: string, _chapterId: string, observeRaw?: (bytes: Buffer) => void) => {
          observeRaw?.(Buffer.from(PROOF_CHAPTER_TEXT, 'utf-8'));
          return PROOF_CHAPTER_TEXT;
        },
      );
    observeDependencyRefs.mockReset().mockReturnValue([
      {
        work: { namespace: 'project', workId: 'w1', registryId: '00001' },
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: '7',
      },
    ]);
  });

  it('envelope（含 generation 键）→ 整章发布路径：批内身份解析后发布，不走 per-slice insertWorldSlice', async () => {
    const writes = [makeEnvelopeWrite('ep-1', 20), makeEnvelopeWrite('ep-1', 21)];
    const res = await writeWorldEventsHandler(
      ctx({
        generation: {
          episodeId: 'ep-1',
          axisOutcomes: succeededAxes(),
          basis: { draftSha256: PROOF_DRAFT_SHA },
        },
        writes,
      }),
    );

    // dispatch：envelope → publishWorldGeneration（一次）；legacy insertWorldSlice 不走。
    // （writes 经身份闸重组——subjects 换成解析后全量集、patches 重切——结构断言见下方 resolved 检查。）
    expect(publishWorldGeneration).toHaveBeenCalledTimes(1);
    const [pubPid, pubEp, resolvedWrites, pubAxes, pubOpts] = publishWorldGeneration.mock
      .calls[0] as unknown as [
      string,
      string,
      Array<{ patches: unknown[]; subjects: unknown[] }>,
      unknown,
      { captureSource?: boolean },
    ];
    expect(pubPid).toBe('00001');
    expect(pubEp).toBe('ep-1');
    expect(pubAxes).toEqual(succeededAxes());
    expect(pubOpts).toMatchObject({ captureSource: true });
    expect(resolvedWrites.map((w) => w.patches.length)).toEqual([2, 2]);
    expect(insertWorldSlice).not.toHaveBeenCalled();
    // 身份闸：整批 subjects/patches 先经 resolveWorldSubjectIdentity（直通桩 = 原样转发）。
    expect(resolveWorldSubjectIdentity).toHaveBeenCalledWith(
      '00001',
      writes.flatMap((w) => w.subjects),
      writes.flatMap((w) => w.patches),
    );
    expect(res.metadata).toMatchObject({
      ok: true,
      published: true,
      generationStatus: 'published',
      generation: 3,
      episodeId: 'ep-1',
      writeCount: 2,
      patchCount: 4,
      subjectCount: 2,
      subjectRemapCount: 0,
    });
  });

  it('身份解析 remap → 解析后 canonical 主体 + 改写 patches 按各 write 原数量切分下发', async () => {
    // 桩：变体 id 收敛（remap 1 条），patches 改写 subjectId（顺序/数量不变）。
    resolveWorldSubjectIdentity.mockImplementation(
      (_pid: string, subjects: Array<{ id: string }>, patches: Array<{ subjectId: string }>) => ({
        subjects: [{ ...subjects[0], id: 'character:shen-yan' }],
        patches: patches.map((p) => ({ ...p, subjectId: 'character:shen-yan' })),
        remaps: [{ from: 'shen-yan', to: 'character:shen-yan' }],
        reusedCount: 1,
      }),
    );
    const w1 = makeEnvelopeWrite('ep-1', 20);
    const w2 = makeEnvelopeWrite('ep-1', 21);
    w1.patches[0].subjectId = 'shen-yan'; // 变体 id（待收敛）

    const res = await writeWorldEventsHandler(
      ctx({
        generation: {
          episodeId: 'ep-1',
          axisOutcomes: succeededAxes(),
          basis: { draftSha256: PROOF_DRAFT_SHA },
        },
        writes: [w1, w2],
      }),
    );

    expect(publishWorldGeneration).toHaveBeenCalledTimes(1);
    const [, , resolvedWrites] = publishWorldGeneration.mock.calls[0] as unknown as [
      string,
      string,
      Array<{ patches: Array<{ subjectId: string }>; subjects: Array<{ id: string }> }>,
      unknown,
    ];
    // patches 数量不变、按 write 边界切分；subjectId 全部收敛 canonical。
    expect(resolvedWrites.map((w) => w.patches.length)).toEqual([2, 2]);
    expect(resolvedWrites.flatMap((w) => w.patches.map((p) => p.subjectId))).toEqual(
      Array.from({ length: 4 }, () => 'character:shen-yan'),
    );
    // subjects 传解析后 canonical 集。
    expect(resolvedWrites[0].subjects.map((s) => s.id)).toEqual(['character:shen-yan']);
    expect(res.metadata).toMatchObject({ published: true, subjectRemapCount: 1 });
  });

  it('门 2.5 依赖闭包补全：单读证明 → 锁时锚先行并入 basis（canonical 键去重；agent ref 不顶掉锁时锚）', async () => {
    const work = { namespace: 'project' as const, workId: 'w1', registryId: '00001' };
    const docRef = {
      work,
      domain: 'project-document',
      sourceId: 'project.yaml',
      clock: 'project-document-version',
      revision: '7',
    };
    observeDependencyRefs.mockReturnValue([docRef]);
    // agent 自报章锚 revision 与锁时不一致（提取后外改形态）——canonical 键只并全等 ref；
    // 漂移 ref 追加保留（锁时锚不被顶掉，漂移可见可查——root 2026-10-21 post-review）。
    const agentRef = {
      work,
      domain: 'chapter-file',
      sourceId: '010',
      clock: 'chapter-file-sha',
      revision: 'b'.repeat(64),
    };

    const res = await writeWorldEventsHandler(
      ctx({
        generation: {
          episodeId: 'ep-4',
          axisOutcomes: succeededAxes(),
          basis: { sourceRefs: [agentRef], draftSha256: PROOF_DRAFT_SHA },
        },
        writes: [makeEnvelopeWrite('ep-4', 20)],
      }),
    );

    expect(resolveChapterIdForEpisodeInProject).toHaveBeenCalledWith('/proj/alpha', 'ep-4');
    // 证明读单源取数（归一正文 + observeRaw 原始字节）；章锚由证明读自建，observer 只供
    // project.yaml 锚 + work 身份（chapterIds 空——无二次章读漂移窗口）。
    expect(readChapterSource).toHaveBeenCalledWith('/proj/alpha', '010', expect.any(Function));
    expect(observeDependencyRefs).toHaveBeenCalledWith('/proj/alpha', {
      chapterIds: [],
      projectDocument: true,
    });
    const opts = (
      publishWorldGeneration.mock.calls[0] as unknown as [
        string,
        string,
        unknown[],
        unknown,
        { basis?: { sourceRefs?: unknown[]; draftSha256?: string } },
      ]
    )[4];
    // 锁时锚（project.yaml + 证明读章锚）**先行占位**；agent ref canonical 不等 → 追加保留。
    // 章锚 revision = 证明读原始字节 sha（'# ten\n' 无 frontmatter → 与 PROOF_DRAFT_SHA 同 hex）。
    expect(opts.basis?.sourceRefs).toEqual([
      docRef,
      {
        work,
        domain: 'chapter-file',
        sourceId: '010',
        clock: 'chapter-file-sha',
        revision: PROOF_DRAFT_SHA,
        locator: { kind: 'chapter-file', key: 'chapters/010.md' },
      },
      agentRef,
    ]);
    expect(opts.basis?.draftSha256).toBe(PROOF_DRAFT_SHA);
    expect(res.metadata).toMatchObject({ ok: true, published: true, dependencyRefCount: 3 });
  });

  // ── 门 2.5 producer-proof（root 2026-10-21 Outcome 2）：证明拒绝接线（durable rejected）──

  it('门 2.5：映射缺失 → durable rejected（basis-unprovable），不发布', async () => {
    resolveChapterIdForEpisodeInProject.mockResolvedValue(undefined);
    const res = await writeWorldEventsHandler(
      ctx({
        generation: {
          episodeId: 'ep-5',
          axisOutcomes: succeededAxes(),
          basis: { draftSha256: PROOF_DRAFT_SHA },
        },
        writes: [makeEnvelopeWrite('ep-5', 20)],
      }),
    );
    expect(res.metadata).toMatchObject({
      ok: true,
      published: false,
      generationStatus: 'rejected',
      episodeId: 'ep-5',
    });
    expect((res.metadata as { basisUnprovable: string }).basisUnprovable).toContain(
      'chapter-mapping-missing',
    );
    expect(recordWorldGenerationAttempt).toHaveBeenCalledWith(
      '00001',
      'ep-5',
      succeededAxes(),
      'rejected',
      expect.objectContaining({ detail: expect.stringContaining('basis-unprovable') }),
    );
    expect(publishWorldGeneration).not.toHaveBeenCalled();
  });

  it('门 2.5：basis 缺 draftSha256 → durable rejected（draft-proof-absent），不发布', async () => {
    const res = await writeWorldEventsHandler(
      ctx({
        generation: { episodeId: 'ep-6', axisOutcomes: succeededAxes() },
        writes: [makeEnvelopeWrite('ep-6', 20)],
      }),
    );
    expect(res.metadata).toMatchObject({
      ok: true,
      published: false,
      generationStatus: 'rejected',
      episodeId: 'ep-6',
    });
    expect((res.metadata as { basisUnprovable: string }).basisUnprovable).toContain(
      'draft-proof-absent',
    );
    expect(publishWorldGeneration).not.toHaveBeenCalled();
  });

  it('门 2.5：draftSha256 与章文件两钟正文均不匹配（提取后来源已变更）→ durable rejected，不发布', async () => {
    const res = await writeWorldEventsHandler(
      ctx({
        generation: {
          episodeId: 'ep-7',
          axisOutcomes: succeededAxes(),
          basis: { draftSha256: 'c'.repeat(64) },
        },
        writes: [makeEnvelopeWrite('ep-7', 20)],
      }),
    );
    expect(res.metadata).toMatchObject({
      ok: true,
      published: false,
      generationStatus: 'rejected',
      episodeId: 'ep-7',
    });
    expect((res.metadata as { basisUnprovable: string }).basisUnprovable).toContain(
      'draft-proof-mismatch',
    );
    expect(publishWorldGeneration).not.toHaveBeenCalled();
  });

  it('门 2.5：所属章文件不可读 → durable rejected（chapter-file-unreadable），不发布', async () => {
    readChapterSource.mockReturnValue(undefined);
    const res = await writeWorldEventsHandler(
      ctx({
        generation: {
          episodeId: 'ep-8',
          axisOutcomes: succeededAxes(),
          basis: { draftSha256: PROOF_DRAFT_SHA },
        },
        writes: [makeEnvelopeWrite('ep-8', 20)],
      }),
    );
    expect(res.metadata).toMatchObject({
      ok: true,
      published: false,
      generationStatus: 'rejected',
      episodeId: 'ep-8',
    });
    expect((res.metadata as { basisUnprovable: string }).basisUnprovable).toContain(
      'chapter-file-unreadable',
    );
    expect(publishWorldGeneration).not.toHaveBeenCalled();
  });

  it('门 2.5：原始字节观察回调未产出（空正文也拦）→ durable rejected（chapter-bytes-unobserved），不铸空字节锚', async () => {
    // root 2026-10-21 post-review：原守卫只拦「空字节 + 非空正文」——reader 返回空正文且
    // 不调用 observeRaw 时会滑过，把 sha256(空) 铸成章文件锁时锚。显式旗标后一律拒绝。
    readChapterSource.mockImplementation(() => '');
    const res = await writeWorldEventsHandler(
      ctx({
        generation: {
          episodeId: 'ep-9',
          axisOutcomes: succeededAxes(),
          basis: { draftSha256: createHash('sha256').update('', 'utf8').digest('hex') },
        },
        writes: [makeEnvelopeWrite('ep-9', 20)],
      }),
    );
    expect(res.metadata).toMatchObject({
      ok: true,
      published: false,
      generationStatus: 'rejected',
      episodeId: 'ep-9',
    });
    expect((res.metadata as { basisUnprovable: string }).basisUnprovable).toContain(
      'chapter-bytes-unobserved: raw-byte observation callback never produced bytes',
    );
    expect(publishWorldGeneration).not.toHaveBeenCalled();
  });

  it('门 2.5：锁时锚 + canonical 相异提取 refs 超契约上限 64 → durable rejected（closure-cap-exceeded），不截断闭包', async () => {
    // root 2026-10-21 post-review：静默丢弃尾部提取 ref = 该来源后来变更时已发布代被误判
    // current（假 current）。完整冻结闭包超限 → truthful rejected，既有 published membership 不动。
    const work = { namespace: 'project' as const, workId: 'w1', registryId: '00001' };
    const manyRefs = Array.from({ length: 63 }, (_, i) => ({
      work,
      domain: 'material' as const,
      sourceId: `mat-${i}`,
      clock: 'material-content-hash',
      revision: `${String(i).padStart(64, '0')}`,
    }));
    const res = await writeWorldEventsHandler(
      ctx({
        generation: {
          episodeId: 'ep-10',
          axisOutcomes: succeededAxes(),
          basis: { sourceRefs: manyRefs, draftSha256: PROOF_DRAFT_SHA },
        },
        writes: [makeEnvelopeWrite('ep-10', 20)],
      }),
    );
    // 2 锁时锚（project.yaml + 章文件）+ 63 canonical 相异提取 refs = 65 > 64 → 拒绝。
    expect(res.metadata).toMatchObject({
      ok: true,
      published: false,
      generationStatus: 'rejected',
      episodeId: 'ep-10',
    });
    expect((res.metadata as { basisUnprovable: string }).basisUnprovable).toContain(
      'closure-cap-exceeded',
    );
    expect(recordWorldGenerationAttempt).toHaveBeenCalledWith(
      '00001',
      'ep-10',
      succeededAxes(),
      'rejected',
      expect.objectContaining({ detail: expect.stringContaining('closure-cap-exceeded') }),
    );
    expect(publishWorldGeneration).not.toHaveBeenCalled();
  });

  it('门 2.5：闭包恰达上限 64（2 锁时锚 + 62 提取 refs）→ 发布且完整闭包保留（不截断）', async () => {
    const work = { namespace: 'project' as const, workId: 'w1', registryId: '00001' };
    const edgeRefs = Array.from({ length: 62 }, (_, i) => ({
      work,
      domain: 'material' as const,
      sourceId: `mat-${i}`,
      clock: 'material-content-hash',
      revision: `${String(i).padStart(64, '1')}`,
    }));
    const res = await writeWorldEventsHandler(
      ctx({
        generation: {
          episodeId: 'ep-11',
          axisOutcomes: succeededAxes(),
          basis: { sourceRefs: edgeRefs, draftSha256: PROOF_DRAFT_SHA },
        },
        writes: [makeEnvelopeWrite('ep-11', 20)],
      }),
    );
    expect(res.metadata).toMatchObject({ ok: true, published: true, dependencyRefCount: 64 });
    const opts = (
      publishWorldGeneration.mock.calls[0] as unknown as [
        string,
        string,
        unknown[],
        unknown,
        { basis?: { sourceRefs?: unknown[] } },
      ]
    )[4];
    expect(opts.basis?.sourceRefs).toHaveLength(64);
  });

  it('门 1 轴结局非 succeeded（extraction-failed + not-run）→ durable failed 行，不发布，membership 未变', async () => {
    // 5 键齐全、显式非 succeeded 结局——门 1 的判定域（F3：失败轴不得伪装成功零事件）。
    // 缺键形态在 schema 层被拒（zod v4 exhaustive record，见下一条用例），到不了门 1。
    const axes = {
      ...succeededAxes(),
      cognitive: { outcome: 'extraction-failed' as const, error: 'llm retries exhausted' },
      factional: { outcome: 'not-run' as const },
    };

    const res = await writeWorldEventsHandler(
      ctx({
        generation: { episodeId: 'ep-2', axisOutcomes: axes },
        writes: [makeEnvelopeWrite('ep-2', 20)],
      }),
    );

    expect(recordWorldGenerationAttempt).toHaveBeenCalledWith(
      '00001',
      'ep-2',
      axes,
      'failed',
      expect.objectContaining({ detail: expect.stringContaining('axis-outcomes-incomplete') }),
    );
    expect(publishWorldGeneration).not.toHaveBeenCalled();
    expect(res.metadata).toMatchObject({
      ok: true,
      published: false,
      generationStatus: 'failed',
      episodeId: 'ep-2',
      incompleteAxes: ['cognitive', 'factional'],
    });
  });

  it('缺轴（axisOutcomes 缺键）→ invalid_params（zod v4 exhaustive record），不落 durable 行', async () => {
    const axes = succeededAxes();
    delete (axes as Record<string, unknown>).factional; // 缺键 = 畸形请求，非提取尝试

    const res = await writeWorldEventsHandler(
      ctx({
        generation: { episodeId: 'ep-2b', axisOutcomes: axes },
        writes: [makeEnvelopeWrite('ep-2b', 20)],
      }),
    );

    expect(res.metadata).toMatchObject({ ok: false, reason: 'invalid_params' });
    expect(recordWorldGenerationAttempt).not.toHaveBeenCalled();
    expect(publishWorldGeneration).not.toHaveBeenCalled();
  });

  it('零事件 envelope（writes: []）→ 合法发布路径（撤销旧 membership），非失败', async () => {
    const res = await writeWorldEventsHandler(
      ctx({
        generation: {
          episodeId: 'ep-3',
          axisOutcomes: succeededAxes(),
          basis: { draftSha256: PROOF_DRAFT_SHA },
        },
        writes: [],
      }),
    );

    expect(publishWorldGeneration).toHaveBeenCalledWith(
      '00001',
      'ep-3',
      [],
      succeededAxes(),
      expect.objectContaining({ captureSource: true }),
    );
    expect(recordWorldGenerationAttempt).not.toHaveBeenCalled();
    expect(res.metadata).toMatchObject({
      ok: true,
      published: true,
      generationStatus: 'published',
      zeroEvent: true,
    });
  });

  it('legacy 形态（无 generation 键）→ 原 per-slice 路径，不走整章发布', async () => {
    await writeWorldEventsHandler(
      ctx({ slice: { id: 'ep-1:20', storyTime: 20, title: 't20' }, patches: [], subjects: [] }),
    );
    expect(publishWorldGeneration).not.toHaveBeenCalled();
    expect(recordWorldGenerationAttempt).not.toHaveBeenCalled();
    expect(insertWorldSlice).toHaveBeenCalled();
  });
});
