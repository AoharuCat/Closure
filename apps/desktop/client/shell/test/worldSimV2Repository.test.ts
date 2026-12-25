import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import {
  WORLD_SIM_V2_IPC_CHANNELS,
  buildNativeReadContext,
  projectDocumentSchema,
  type ActorAgendaClock,
  type CharacterAssetCard,
  type CustomWorldTableDefInput,
  type FactionWorldClock,
  type WorldPatchInput,
  type WorldSimV2GetChapterSubtextPacketResult,
  type WorldSimV2GetDashboardStateResult,
  type WorldSimV2OverrideItemResult,
  type WorldSimV2PromoteCharacterResult,
  type WorldSimV2RollbackLastTickResult,
  type WorldSimV2RunManualTickResult,
  type WorldSimV2SetAutonomyModeResult,
  type WorldOverview,
  type WorldSliceDetail,
  type WorldSubjectDetail,
} from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({
  home: '',
  ipcHandlers: new Map<string, (_e: unknown, input: unknown) => Promise<unknown>>(),
  sentEvents: [] as Array<{ channel: string; payload: unknown }>,
}));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

vi.mock('electron', () => ({
  app: { getPath: () => fixture.home, isPackaged: false },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (_e: unknown, input: unknown) => Promise<unknown>) => {
      fixture.ipcHandlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      fixture.ipcHandlers.delete(channel);
    }),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [
      {
        webContents: {
          send: vi.fn((channel: string, payload: unknown) => {
            fixture.sentEvents.push({ channel, payload });
          }),
        },
      },
    ]),
  },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));

import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import {
  readQualifiedEffectiveWorldView,
  readQualifiedWorld,
  readQualifiedWorldUndercurrentOverlay,
} from '../main/db/qualifiedWorldRead';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  getCustomWorldTable,
  mutateCustomWorldTable,
  upsertCustomWorldTable,
} from '@closure/storage-engine/db/worldCustomTablesRepository';
import {
  WORLD_SIM_V2_TABLES,
  commitSimTick,
  commitSimTickWithSafetyAnchor,
  deleteWorldSimV2ByProjectId,
  getLatestCommittedSimTick,
  listActorAgendaClocks,
  listCausalRipples,
  listFactionWorldClocks,
  listWorldSimAtlasOverlays,
  listWorldSimAuditLogs,
  listWorldSimEdges,
  listWorldSimPatches,
  reconcileUndercurrentManifestation,
  rollbackSimTick,
} from '../main/db/worldSimV2Repository';
import {
  insertWorldSlice,
  listWorldPatches,
  publishWorldGeneration,
  upsertWorldSubject,
} from '../main/db/worldStateRepository';
import { observeSourceLive } from '../main/fs/sourceObserver';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { registerWorldIpc } from '../main/ipc/worldIpc';
import { registerWorldSimV2Ipc } from '../main/ipc/worldSimV2Ipc';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const SIEGE_TABLE_DEF: CustomWorldTableDefInput = {
  tableId: 'north_siege_logistics',
  name: '北境守城军粮',
  category: 'faction_economy',
  mode: 'multi_row',
  columns: [
    { key: 'grain', label: '军粮', type: 'currency', min: 0, defaultValue: 500 },
    { key: 'morale', label: '士气', type: 'number', min: 0, max: 100, defaultValue: 80 },
  ],
};

function makeHost(
  projectDir: string,
  readContext?: ToolHandlerContext['readContext'],
): ToolHandlerContext {
  return {
    projectDir,
    sessionId: 'w9a-test-session',
    params: {},
    abort: new AbortController().signal,
    ...(readContext ? { readContext, validateReadContext: vi.fn(async () => undefined) } : {}),
  };
}

function makeActorClock(
  projectId: string,
  overrides?: Partial<ActorAgendaClock>,
): ActorAgendaClock {
  return {
    clockId: 'clock-actor-villain',
    projectId,
    actorId: 'char-villain',
    actorName: '严嵩',
    tier: 'S',
    agendaTitle: '私囤北境军粮',
    publicStance: '誓守边关',
    privateScheme: '暗中勾结胡商抬高粮价',
    activeSuperiorityChips: ['掌握户部印信'],
    flipThreshold: {
      ruleSummary: '若被查出贪墨账册即反咬主帅',
      currentPressure: 40,
      triggered: false,
    },
    steps: [
      {
        stepId: 'step-1',
        order: 1,
        title: '封锁官仓',
        defaultUnmannedAction: '以盘点为由拖延三日发粮',
        triggerCondition: { targetEpisodeId: 'ep-b' },
        status: 'in_progress',
      },
    ],
    unmannedOutcome: '北境缺粮哗变',
    nextCollisionEpisodeId: 'ep-b',
    authorOverride: 'none',
    origin: 'auto_sim_tick',
    updatedAt: '2026-11-20T09:00:00.000Z',
    ...overrides,
  };
}

function makeFactionClock(
  projectId: string,
  overrides?: Partial<FactionWorldClock>,
): FactionWorldClock {
  return {
    clockId: 'clock-faction-siege',
    projectId,
    category: 'siege_attrition',
    title: '雁门关围城断粮倒计时',
    ownerFactionId: 'faction-north',
    segmentsTotal: 6,
    segmentsFilled: 2,
    stageLabel: '外援受阻',
    customTableBindings: [
      {
        tableId: 'north_siege_logistics',
        rowKey: 'yanmen',
        columnKey: 'grain',
        tickFormulaExpr: 'grain - 15 * dt',
        triggerAssertionExpr: 'grain <= 460',
      },
    ],
    nextStageEffectSummary: '城中粮价暴涨三倍',
    estimatedImpactEpisodeId: 'ep-b',
    authorOverride: 'none',
    status: 'active',
    updatedAt: '2026-11-20T09:00:00.000Z',
    ...overrides,
  };
}

let tempRoot = '';
let projectDir = '';
let projectId = '';

describe('Wave 9A Batch 9A.2: SQLite 独立暗流表 × 三轨并读 × 双层安全锚点原子回滚 × WorldSimV2 IPC', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'closure-w9a-sim-'));
    fixture.home = tempRoot;
    fixture.ipcHandlers.clear();
    fixture.sentEvents.length = 0;

    mkdirSync(path.join(tempRoot, '.closure', 'data'), { recursive: true });
    projectDir = path.join(tempRoot, 'novel-w9a');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });

    const doc = createEmptyProjectDocument('WorldSimV2TestProj', 'novel');
    allowPath(projectDir);
    saveProject(projectDir, doc);
    ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(projectDir),
      path: path.resolve(projectDir),
    });
    projectId = getProject(path.resolve(projectDir))!.projectId;
    getDb();
  });

  afterEach(() => {
    closeDb();
    resetSqliteVecState();
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup on Windows
    }
  });

  afterAll(() => {
    fixture.home = '';
  });

  it('创建 7 张独立 closure_world_sim_* 表与索引，严守 CR49 closure_world_patch 约束，并支持按项目隔离清理', () => {
    const db = getDb();
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'closure_world_sim_%' ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual([...WORLD_SIM_V2_TABLES].sort());

    // 铁律：原 closure_world_patch DDL 的 CHECK(source IN ('derived','amendment')) 必须 100% 不动
    db.prepare(
      `INSERT INTO closure_world_slice (id, project_id, story_time, title, episode_id)
       VALUES ('ep-1:1', ?, 1, 't1', 'ep-1')`,
    ).run(projectId);
    expect(() =>
      db
        .prepare(
          `INSERT INTO closure_world_patch (id, slice_id, project_id, subject_id, path, op, value, axis, source)
           VALUES ('bad-src', 'ep-1:1', ?, 'character:a', '/hp', 'replace', '99', 'physical', 'undercurrent')`,
        )
        .run(projectId),
    ).toThrow(/CHECK constraint failed/i);

    // 跨项目隔离写入与按 projectId 清理
    commitSimTick({
      projectId,
      tickId: 'tick-a',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      storyTimeDeltaDays: 3,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      actorClocks: [makeActorClock(projectId)],
      patches: [
        {
          simPatchId: 'sp-a1',
          projectId,
          simTickId: 'tick-a',
          subjectId: 'character:a',
          axis: 'physical',
          fieldKey: '/location',
          value: '雁门关',
          storyTime: 1,
          status: 'active',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
      ],
    });
    commitSimTick({
      projectId: 'proj-other',
      tickId: 'tick-b',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      storyTimeDeltaDays: 3,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      actorClocks: [makeActorClock('proj-other', { clockId: 'clock-other' })],
    });

    const delRes = deleteWorldSimV2ByProjectId(projectId);
    expect(delRes.totalDeletedRows).toBeGreaterThanOrEqual(3);
    expect(listActorAgendaClocks(projectId)).toHaveLength(0);
    expect(listWorldSimPatches(projectId)).toHaveLength(0);
    expect(listActorAgendaClocks('proj-other')).toHaveLength(1);
  });

  it('三轨并读与防重：strict active/POV/H/T 门控、derived < undercurrent < amendment 自动标 superseded_by_amendment 与 manifested_in_prose 去重', async () => {
    const chapterIds = ['ch-a', 'ch-b', 'ch-c'];
    const episodes = [
      { id: 'ep-a', index: 1, title: '第一章' },
      { id: 'ep-b', index: 2, title: '第二章' },
      { id: 'ep-c', index: 3, title: '第三章' },
    ];
    for (const ch of chapterIds) {
      writeFileSync(path.join(projectDir, 'chapters', `${ch}.md`), `Chapter ${ch} prose.`);
    }
    const doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('ThreeTrackProj', 'novel'),
      episode_outlines: episodes,
      novel: {
        chapters: chapterIds.map((id, i) => ({
          id,
          title: id,
          sort_order: i,
          sections: [{ id: `s-${i}`, sort_order: 0, content_file: `chapters/${id}.md` }],
        })),
      },
    });
    saveProject(projectDir, doc);

    upsertWorldSubject(projectId, {
      id: 'character:a',
      type: 'character',
      name: '沈砚',
      sourceCardId: 'card-a',
      firstSeenStoryTime: 1,
    });
    upsertWorldSubject(projectId, {
      id: 'character:b',
      type: 'character',
      name: '严嵩',
      sourceCardId: 'card-b',
      firstSeenStoryTime: 1,
    });

    const outcomes = {
      physical: { outcome: 'succeeded' },
      cognitive: { outcome: 'succeeded' },
      emotional: { outcome: 'succeeded' },
      relational: { outcome: 'succeeded' },
      factional: { outcome: 'succeeded' },
    } as const;
    const srcA = observeSourceLive(projectDir, {
      work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
      domain: 'chapter-file',
      sourceId: 'ch-a',
    });
    if (!srcA.ok) throw new Error(srcA.message);

    // 轨道 1：derived（正文实写）
    publishWorldGeneration(
      projectId,
      'ep-a',
      [
        {
          slice: { id: 'ep-a:1', episodeId: 'ep-a', storyTime: 1, title: 't1' },
          patches: [
            {
              subjectId: 'character:a',
              path: '/location',
              op: 'replace',
              value: '青州',
              axis: 'physical',
            },
            {
              subjectId: 'character:a',
              path: '/trust_b',
              op: 'replace',
              value: '警惕',
              axis: 'cognitive',
            },
            {
              subjectId: 'character:a',
              path: '/status',
              op: 'replace',
              value: '完好',
              axis: 'physical',
            },
          ] as WorldPatchInput[],
          subjects: [],
        },
      ],
      outcomes,
      { basis: { sourceRefs: [srcA.observation.ref] } },
    );

    // 轨道 3：undercurrent（含 active / future H / future T / rolled_back / 他人机密 / 自身认知）
    commitSimTick({
      projectId,
      tickId: 'tick-three-track',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep-a',
      storyTimeDeltaDays: 3,
      auditSummary: { passedCount: 5, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      patches: [
        {
          simPatchId: 'sp-loc',
          projectId,
          simTickId: 'tick-three-track',
          subjectId: 'character:a',
          axis: 'physical',
          fieldKey: '/location',
          value: '暗流转移至黑风口',
          storyTime: 1,
          asOfEpisodeId: 'ep-a',
          status: 'active',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
        {
          simPatchId: 'sp-status',
          projectId,
          simTickId: 'tick-three-track',
          subjectId: 'character:a',
          axis: 'physical',
          fieldKey: '/status',
          value: '暗流重伤',
          storyTime: 1,
          asOfEpisodeId: 'ep-a',
          status: 'active',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
        {
          simPatchId: 'sp-cog-a',
          projectId,
          simTickId: 'tick-three-track',
          subjectId: 'character:a',
          axis: 'cognitive',
          fieldKey: '/trust_b',
          value: '误信严嵩忠心',
          storyTime: 1,
          asOfEpisodeId: 'ep-a',
          status: 'active',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
        {
          simPatchId: 'sp-secret-b',
          projectId,
          simTickId: 'tick-three-track',
          subjectId: 'character:b',
          axis: 'physical',
          fieldKey: '/secret_plot',
          value: '勾结北狄',
          storyTime: 1,
          asOfEpisodeId: 'ep-a',
          status: 'active',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
        {
          simPatchId: 'sp-future-h',
          projectId,
          simTickId: 'tick-three-track',
          subjectId: 'character:a',
          axis: 'physical',
          fieldKey: '/future_ep_spoiler',
          value: '第三章才发生',
          storyTime: 1,
          asOfEpisodeId: 'ep-c',
          status: 'active',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
        {
          simPatchId: 'sp-future-t',
          projectId,
          simTickId: 'tick-three-track',
          subjectId: 'character:a',
          axis: 'physical',
          fieldKey: '/future_t_spoiler',
          value: '未来时点',
          storyTime: 99,
          asOfEpisodeId: 'ep-a',
          status: 'active',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
        {
          simPatchId: 'sp-inactive',
          projectId,
          simTickId: 'tick-three-track',
          subjectId: 'character:a',
          axis: 'physical',
          fieldKey: '/rolled_back_field',
          value: '不应出现',
          storyTime: 1,
          asOfEpisodeId: 'ep-a',
          status: 'rolled_back',
          createdAt: '2026-11-20T09:00:00.000Z',
        },
      ],
    });

    // 轨道 2：amendment 覆写 (character:a, physical, /status)
    insertWorldSlice(
      projectId,
      { id: 'ep-a:1', episodeId: 'ep-a', storyTime: 1, title: 't1' },
      [
        {
          subjectId: 'character:a',
          path: '/status',
          op: 'replace',
          value: '作者修订为轻伤',
          axis: 'physical',
        },
      ],
      [],
      'amendment',
    );

    // 1. Author POV (H=ep-b, T=10)
    const authorRc = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'target-chapter', pov: 'author', storyTime: 10 },
      projectPath: projectDir,
      workId: doc.meta.id,
      sessionId: 's',
      originalRequestId: 'r-author',
      targetEpisodeId: 'ep-b',
      episodeOutlines: doc.episode_outlines,
      novelChapters: doc.novel!.chapters,
      characterCardIds: ['card-a', 'card-b'],
      characterSubjects: [
        { cardId: 'card-a', subjectId: 'character:a' },
        { cardId: 'card-b', subjectId: 'character:b' },
      ],
      storyTimeEndByEpisode: [],
      provenance: { source: 'manual-chapter', manualActionId: 'm1' },
      hash,
    });
    if (!authorRc.ok) throw new Error(authorRc.reason);

    // CR49 readQualifiedWorld 仍保持 100% derived 纯度（includeAmendmentOverlay 下 patches 仍仅含 derived）
    const pureDerived = await readQualifiedWorld(
      projectId,
      makeHost(projectDir, authorRc.context),
      {
        includeAmendmentOverlay: true,
      },
    );
    expect(pureDerived.patches.every((p) => p.source === 'derived')).toBe(true);
    expect(pureDerived.amendmentOverlay?.every((p) => p.source === 'amendment')).toBe(true);

    // readQualifiedWorldUndercurrentOverlay 严格过滤 active / H / T
    const ucAuthor = await readQualifiedWorldUndercurrentOverlay(
      projectId,
      makeHost(projectDir, authorRc.context),
    );
    const ucIds = ucAuthor.undercurrentOverlay.map((p) => p.simPatchId);
    expect(ucIds).toContain('sp-loc');
    expect(ucIds).toContain('sp-status');
    expect(ucIds).toContain('sp-cog-a');
    expect(ucIds).toContain('sp-secret-b');
    expect(ucIds).not.toContain('sp-future-h'); // H 未来章隔离
    expect(ucIds).not.toContain('sp-future-t'); // T 未来时点隔离
    expect(ucIds).not.toContain('sp-inactive'); // 非 active 排除

    // Character POV (card-a) 严格物理隔离：仅可见 character:a 的 cognitive 轴，零泄露 character:b 或 physical 暗流
    const charRc = buildNativeReadContext({
      selection: {
        version: 1,
        hBoundary: 'target-chapter',
        pov: 'character',
        characterSubjectId: 'card-a',
        storyTime: 10,
      },
      projectPath: projectDir,
      workId: doc.meta.id,
      sessionId: 's',
      originalRequestId: 'r-char',
      targetEpisodeId: 'ep-b',
      episodeOutlines: doc.episode_outlines,
      novelChapters: doc.novel!.chapters,
      characterCardIds: ['card-a', 'card-b'],
      characterSubjects: [
        { cardId: 'card-a', subjectId: 'character:a' },
        { cardId: 'card-b', subjectId: 'character:b' },
      ],
      storyTimeEndByEpisode: [],
      provenance: { source: 'manual-chapter', manualActionId: 'm2' },
      hash,
    });
    if (!charRc.ok) throw new Error(charRc.reason);
    const ucChar = await readQualifiedWorldUndercurrentOverlay(
      projectId,
      makeHost(projectDir, charRc.context),
    );
    expect(ucChar.undercurrentOverlay.map((p) => p.simPatchId)).toEqual(['sp-cog-a']);

    // readQualifiedEffectiveWorldView：derived(0) < undercurrent(1, active) < amendment(2) + 自动标记 superseded_by_amendment
    const effectiveRes = await readQualifiedEffectiveWorldView(
      projectId,
      makeHost(projectDir, authorRc.context),
    );
    expect(effectiveRes.effectiveView.fieldEvidenceSourceInvariant).toBe('derived_only');
    expect(effectiveRes.supersededUndercurrentIds).toEqual(['sp-status']);

    const locEntry = effectiveRes.effectiveView.entries.find(
      (e) => e.subjectId === 'character:a' && e.fieldKey === '/location',
    );
    expect(locEntry?.displayOrigin).toBe('undercurrent');
    expect(locEntry?.value).toBe('暗流转移至黑风口');

    const statusEntry = effectiveRes.effectiveView.entries.find(
      (e) => e.subjectId === 'character:a' && e.fieldKey === '/status',
    );
    expect(statusEntry?.displayOrigin).toBe('amendment');
    expect(statusEntry?.value).toBe('作者修订为轻伤');

    // SQLite 中 sp-status 已被自动持久化为 superseded_by_amendment
    const persistedSuperseded = listWorldSimPatches(projectId, {
      status: 'superseded_by_amendment',
    });
    expect(persistedSuperseded.map((p) => p.simPatchId)).toEqual(['sp-status']);
    expect(persistedSuperseded[0]?.supersededByPatchId).toBeTruthy();

    // reconcileUndercurrentManifestation：正文显化后标 manifested_in_prose 防双重叠加
    const reconRes = reconcileUndercurrentManifestation(projectId, [
      {
        id: 'derived-patch-loc-ep-b',
        subjectId: 'character:a',
        axis: 'physical',
        path: '/location',
        episodeId: 'ep-b',
      },
    ]);
    expect(reconRes.manifestedSimPatchIds).toEqual(['sp-loc']);

    const manifested = listWorldSimPatches(projectId, { status: 'manifested_in_prose' });
    expect(manifested.map((p) => p.simPatchId)).toEqual(['sp-loc']);
    expect(manifested[0]?.manifestedPatchId).toBe('derived-patch-loc-ep-b');

    // 再次读取有效视图时 sp-loc 不再作为 active 暗流叠加，回落 derived
    const afterManifest = await readQualifiedEffectiveWorldView(
      projectId,
      makeHost(projectDir, authorRc.context),
    );
    const locAfter = afterManifest.effectiveView.entries.find(
      (e) => e.subjectId === 'character:a' && e.fieldKey === '/location',
    );
    expect(locAfter?.displayOrigin).toBe('derived');
    expect(locAfter?.value).toBe('青州');
  });

  it('双层安全锚点 + 一键原子回滚：撤回 6+1 暗流表与精确匹配的 world_sim_v2 系统表增量，零触碰正文、derived/amendment 与手动系统表增量', async () => {
    const proseFile = path.join(projectDir, 'chapters', 'ch-1.md');
    writeFileSync(proseFile, '沈砚独守雁门关，风雪漫天。', 'utf-8');

    // 预置 CR49 derived + amendment
    insertWorldSlice(
      projectId,
      { id: 'ep-1:1', episodeId: 'ep-1', storyTime: 1, title: 't1' },
      [{ subjectId: 'character:a', path: '/hp', op: 'replace', value: 100, axis: 'physical' }],
      [{ id: 'character:a', type: 'character', name: '沈砚', firstSeenStoryTime: 1 }],
      'derived',
    );
    insertWorldSlice(
      projectId,
      { id: 'ep-1:1', episodeId: 'ep-1', storyTime: 1, title: 't1' },
      [{ subjectId: 'character:a', path: '/hp', op: 'replace', value: 95, axis: 'physical' }],
      [],
      'amendment',
    );

    // 预置自定义系统表 + 一笔手动增量（source='manual'）
    upsertCustomWorldTable(projectId, SIEGE_TABLE_DEF, [
      { rowKey: 'yanmen', values: { grain: 500, morale: 80 } },
    ]);
    const manualMut = mutateCustomWorldTable({
      projectId,
      tableId: 'north_siege_logistics',
      op: { op: 'subtract', rowKey: 'yanmen', column: 'grain', amount: 20 },
      storyTime: 1,
      source: 'manual',
    });
    expect(manualMut.committed).toBe(true);
    expect(getCustomWorldTable(projectId, 'north_siege_logistics')?.rows[0]?.values.grain).toBe(
      480,
    );

    // 先落一笔前序基础时钟（Tick 1），验证回滚 Tick 2 时还原前像时钟而非清空
    const preClock = makeActorClock(projectId, {
      clockId: 'clock-pre',
      flipThreshold: { ruleSummary: '底线', currentPressure: 30, triggered: false },
    });
    const preFaction = makeFactionClock(projectId, {
      clockId: 'fclock-pre',
      segmentsFilled: 1,
    });
    commitSimTick({
      projectId,
      tickId: 'tick-base',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      storyTimeDeltaDays: 1,
      auditSummary: { passedCount: 2, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      actorClocks: [preClock],
      factionClocks: [preFaction],
      ripples: [
        {
          rippleId: 'rip-base',
          projectId,
          simTickId: 'tick-base',
          originEventSummary: '前序军情发出',
          channelKind: 'express_courier',
          departStoryTimeDays: 1,
          etaStoryTimeDays: 4,
          expectedConsequenceKind: 'delayed_reinforcement',
          status: 'in_transit',
          createdAt: '2026-11-20T08:00:00.000Z',
        },
      ],
    });

    // Tick 2：经双层安全锚点提交，含 6+1 全部暗流表 + world_sim_v2 系统表扣减
    const checkpointSpy = vi.fn(async (input) => ({
      committed: true,
      skipped: false,
      oid: 'deadbeef00001111222233334444555566667777',
      headOid: 'deadbeef00001111222233334444555566667777',
      message: `[安全锚点] ${input.label}`,
    }));

    const commitRes = await commitSimTickWithSafetyAnchor({
      projectId,
      projectPath: projectDir,
      tickId: 'tick-2',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      asOfEpisodeId: 'ep-1',
      storyTimeDeltaDays: 3,
      auditSummary: { passedCount: 6, blockedCount: 1, warningCount: 0, safetyAnchorSaved: true },
      actorClocks: [
        {
          ...preClock,
          flipThreshold: { ...preClock.flipThreshold, currentPressure: 85 },
          updatedAt: '2026-11-20T10:00:00.000Z',
        },
      ],
      factionClocks: [
        {
          ...preFaction,
          segmentsFilled: 3,
          stageLabel: '粮尽危局',
          updatedAt: '2026-11-20T10:00:00.000Z',
        },
      ],
      patches: [
        {
          simPatchId: 'sp-t2',
          projectId,
          simTickId: 'tick-2',
          subjectId: 'character:a',
          axis: 'factional',
          fieldKey: '/grain_crisis',
          value: true,
          storyTime: 2,
          status: 'active',
          createdAt: '2026-11-20T10:00:00.000Z',
        },
      ],
      ripples: [
        // 既有涟漪被推演为 arrived
        {
          rippleId: 'rip-base',
          projectId,
          simTickId: 'tick-base',
          originEventSummary: '前序军情发出',
          channelKind: 'express_courier',
          departStoryTimeDays: 1,
          etaStoryTimeDays: 4,
          expectedConsequenceKind: 'delayed_reinforcement',
          status: 'arrived',
          createdAt: '2026-11-20T08:00:00.000Z',
        },
        // 本轮新增涟漪
        {
          rippleId: 'rip-t2',
          projectId,
          simTickId: 'tick-2',
          originEventSummary: '粮价异动',
          channelKind: 'merchant_rumor',
          departStoryTimeDays: 4,
          etaStoryTimeDays: 8,
          expectedConsequenceKind: 'price_spike',
          status: 'in_transit',
          createdAt: '2026-11-20T10:00:00.000Z',
        },
      ],
      edges: [
        {
          simEdgeId: 'edge-t2',
          projectId,
          simTickId: 'tick-2',
          track: 'history',
          fromActorId: 'char-villain',
          toActorId: 'char-merchant',
          relationType: 'secret_pact',
          sentiment: 'secret_pact',
          summary: '私订囤粮密约',
          status: 'active',
          createdAt: '2026-11-20T10:00:00.000Z',
        },
      ],
      atlasOverlays: [
        {
          overlayId: 'ov-t2',
          projectId,
          simTickId: 'tick-2',
          kind: 'route_blockade',
          atlasConnectionId: 'conn-1',
          routeCondition: 'besieged_closed',
          durationMultiplier: 2.5,
          status: 'active',
          updatedAt: '2026-11-20T10:00:00.000Z',
        },
      ],
      auditLogs: [
        {
          auditLogId: 'aud-t2',
          projectId,
          simTickId: 'tick-2',
          itemKind: 'actor_agenda',
          itemRefId: 'clock-pre',
          verdict: 'passed',
          ruleCode: 'CLEAN',
          message: '审核通过',
          createdAt: '2026-11-20T10:00:00.000Z',
        },
      ],
      customTableMutations: [
        {
          tableId: 'north_siege_logistics',
          ops: [{ op: 'subtract', rowKey: 'yanmen', column: 'grain', amount: 45 }],
          storyTime: 2,
        },
      ],
      createCheckpoint: checkpointSpy,
    });

    expect(checkpointSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        category: 'safety-anchor',
        label: 'world-sim-v2:tick-tick-2',
      }),
    );
    expect(commitRes.tick.gitAnchorSha).toBe('deadbeef00001111222233334444555566667777');
    expect(commitRes.customDeltaIds).toHaveLength(1);
    expect(getCustomWorldTable(projectId, 'north_siege_logistics')?.rows[0]?.values.grain).toBe(
      435,
    );

    // 一键原子回滚 Tick 2
    const rb = rollbackSimTick(projectId, 'tick-2');
    expect(rb.rolledBack).toBe(true);
    expect(rb.tickId).toBe('tick-2');
    expect(rb.restoredCustomDeltaCount).toBe(1);
    expect(rb.rolledBackPatchCount).toBe(1);
    expect(rb.rolledBackRippleCount).toBe(1);
    expect(rb.rolledBackEdgeCount).toBe(1);
    expect(rb.rolledBackOverlayCount).toBe(1);
    expect(rb.deletedAuditLogCount).toBe(1);

    // 验证前像时钟与早期涟漪全部精准还原
    expect(getLatestCommittedSimTick(projectId)?.tickId).toBe('tick-base');
    expect(listActorAgendaClocks(projectId)[0]?.flipThreshold.currentPressure).toBe(30);
    expect(listFactionWorldClocks(projectId)[0]?.segmentsFilled).toBe(1);
    expect(listCausalRipples(projectId, { status: 'in_transit' }).map((r) => r.rippleId)).toEqual([
      'rip-base',
    ]);
    expect(listWorldSimPatches(projectId, { status: 'active' })).toHaveLength(0);
    expect(listWorldSimEdges(projectId, { status: 'active' })).toHaveLength(0);
    expect(listWorldSimAtlasOverlays(projectId, { status: 'active' })).toHaveLength(0);
    expect(listWorldSimAuditLogs(projectId, { simTickId: 'tick-2' })).toHaveLength(0);

    // 验证自定义系统表回退到 480，且 source='manual' 增量 100% 保留
    const tableAfter = getCustomWorldTable(projectId, 'north_siege_logistics');
    expect(tableAfter?.rows[0]?.values.grain).toBe(480);
    expect(tableAfter?.recentDeltas).toHaveLength(1);
    expect(tableAfter?.recentDeltas[0]?.source).toBe('manual');

    // 验证正文与 CR49 derived / amendment 零触碰
    expect(readFileSync(proseFile, 'utf-8')).toBe('沈砚独守雁门关，风雪漫天。');
    const cr49Patches = listWorldPatches(projectId, 'character:a');
    expect(cr49Patches.map((p) => `${p.source}:${p.value}`)).toEqual([
      'derived:100',
      'amendment:95',
    ]);
  });

  it('全部 7 条 worldSimV2:* IPC + WorldClockEngine 端到端闭环 + AuthorLock 拦截晋升 + worldIpc 有效叠层兼容', async () => {
    const unlockedBCard: CharacterAssetCard = {
      id: 'char-b-unlocked',
      type: 'character',
      name: '陆小乙',
      characterTier: 'B',
      basics: { occupation: '驿站伙计' },
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
    };
    const lockedBCard: CharacterAssetCard = {
      id: 'char-b-locked',
      type: 'character',
      name: '神秘老者',
      characterTier: 'B',
      locked: true,
      lockScope: 'full_card',
      basics: { occupation: '不可改动守墓人' },
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'locked',
    };
    const sActorCard: CharacterAssetCard = {
      id: 'char-s-villain',
      type: 'character',
      name: '严嵩',
      characterTier: 'S',
      basics: { occupation: '权臣' },
      tags: [],
      relationships: [],
      sourceRefs: [],
      status: 'active',
      npcAutonomy: {
        independentAgenda: '暗中控制北境军粮通道',
        localSuperiority: '手握户部调拨大权',
        resourceCeiling: '仅限北境三州调拨',
        flipPrerequisites: '账册曝光或被剥夺兵权',
      },
      dramaticMisalignment: {
        kind: 'identity_value_mismatch',
        innerTraitOrSkill: '精于算计的冷酷权谋',
        outerRoleOrContext: '慈眉善目的救灾老臣',
        triggerSceneCues: ['赈灾粥棚', '御前议事'],
        expectedIronyPayoff: '边施粥边默算军粮差价的反差寒意',
      },
    };

    const doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('WorldSimIpcProj', 'novel'),
      asset_cards: [sActorCard, unlockedBCard, lockedBCard],
      episode_outlines: [
        { id: 'ep-1', index: 1, title: '风起' },
        { id: 'ep-2', index: 2, title: '施粥' },
      ],
      world_sim_v2: {
        autonomyMode: 'undercurrent_auto',
        enabled: true,
      },
    });
    saveProject(projectDir, doc);

    upsertCustomWorldTable(projectId, SIEGE_TABLE_DEF, [
      { rowKey: 'yanmen', values: { grain: 500, morale: 80 } },
    ]);
    commitSimTick({
      projectId,
      tickId: 'seed-faction',
      triggerKind: 'manual',
      autonomyMode: 'undercurrent_auto',
      storyTimeDeltaDays: 0,
      auditSummary: { passedCount: 1, blockedCount: 0, warningCount: 0, safetyAnchorSaved: true },
      factionClocks: [makeFactionClock(projectId, { clockId: 'fclock-ipc', segmentsFilled: 1 })],
    });

    const checkpointMock = vi.fn(async (input) => ({
      committed: true,
      skipped: false,
      oid: 'abc1234567890',
      headOid: 'abc1234567890',
      message: `[安全锚点] ${input.label}`,
    }));

    const disposeV2 = registerWorldSimV2Ipc({ createCheckpoint: checkpointMock });
    registerWorldIpc();

    try {
      const getDashboard = fixture.ipcHandlers.get(WORLD_SIM_V2_IPC_CHANNELS.getDashboardState)!;
      const setMode = fixture.ipcHandlers.get(WORLD_SIM_V2_IPC_CHANNELS.setAutonomyMode)!;
      const runTick = fixture.ipcHandlers.get(WORLD_SIM_V2_IPC_CHANNELS.runManualTick)!;
      const rollbackLast = fixture.ipcHandlers.get(WORLD_SIM_V2_IPC_CHANNELS.rollbackLastTick)!;
      const overrideItem = fixture.ipcHandlers.get(WORLD_SIM_V2_IPC_CHANNELS.overrideItem)!;
      const getSubtext = fixture.ipcHandlers.get(
        WORLD_SIM_V2_IPC_CHANNELS.getChapterSubtextPacket,
      )!;
      const promoteActor = fixture.ipcHandlers.get(
        WORLD_SIM_V2_IPC_CHANNELS.promoteCharacterToActiveActor,
      )!;
      const mainFrame = { isDestroyed: () => false };
      const mainEvent = {
        sender: { id: 1, mainFrame, isDestroyed: () => false },
        senderFrame: mainFrame,
      };

      // 1. getDashboardState
      const dash1 = (await getDashboard(mainEvent, {
        projectPath: projectDir,
      })) as WorldSimV2GetDashboardStateResult;
      expect(dash1.ok).toBe(true);
      expect(dash1.state?.effectiveAutonomyMode).toBe('undercurrent_auto');
      expect(dash1.state?.factionClocks).toHaveLength(1);

      // 2. setAutonomyMode
      const modeRes = (await setMode(mainEvent, {
        projectPath: projectDir,
        mode: 'sandbox_emergent',
      })) as WorldSimV2SetAutonomyModeResult;
      expect(modeRes).toEqual({
        ok: true,
        configuredMode: 'sandbox_emergent',
        effectiveMode: 'sandbox_emergent',
      });
      expect(loadProject(projectDir)?.world_sim_v2?.autonomyMode).toBe('sandbox_emergent');

      // 3. runManualTick（真实接入 WorldClockEngine）
      const tickRes = (await runTick(mainEvent, {
        projectPath: projectDir,
        asOfEpisodeId: 'ep-2',
        storyTimeDeltaDays: 3,
        reason: '单元收尾手动推演',
      })) as WorldSimV2RunManualTickResult;
      expect(tickRes.ok).toBe(true);
      expect(tickRes.tick?.tickId).toBeTruthy();
      expect(tickRes.tick?.gitAnchorSha).toBe('abc1234567890');
      expect(tickRes.dashboard?.activeActorClocks.some((c) => c.actorId === 'char-s-villain')).toBe(
        true,
      );
      // 驱动二 AST 公式 grain - 15 * dt (500 - 45 = 455) 经 source='world_sim_v2' 落表
      expect(getCustomWorldTable(projectId, 'north_siege_logistics')?.rows[0]?.values.grain).toBe(
        455,
      );

      // 4. getChapterSubtextPacket（命中戏剧错位 cue）
      const subtextRes = (await getSubtext(mainEvent, {
        projectPath: projectDir,
        episodeId: 'ep-2',
        onStageCharacterIds: ['char-s-villain', 'char-b-unlocked'],
        sceneSummary: '严嵩在城外赈灾粥棚亲自施粥安抚流民',
      })) as WorldSimV2GetChapterSubtextPacketResult;
      expect(subtextRes.ok).toBe(true);
      // 仅 S/A 级角色进入 sceneAgendaSubtexts，B 级零计算不入包
      expect(subtextRes.packet?.sceneAgendaSubtexts?.map((s) => s.actorId)).toEqual([
        'char-s-villain',
      ]);
      expect(subtextRes.packet?.sceneAgendaSubtexts?.[0]?.dramaticMisalignmentCue).toContain(
        '赈灾粥棚',
      );

      // 5. overrideItem（延后活棋手后不再作为碰撞项推送）
      const actorClockId = tickRes.dashboard!.activeActorClocks[0]!.clockId;
      const ovRes = (await overrideItem(mainEvent, {
        projectPath: projectDir,
        itemKind: 'actor_agenda',
        itemId: actorClockId,
        action: 'defer',
        deferredUntilEpisodeId: 'ep-9',
      })) as WorldSimV2OverrideItemResult;
      expect(ovRes.ok).toBe(true);
      expect(
        ovRes.dashboard?.activeActorClocks.find((c) => c.clockId === actorClockId)?.authorOverride,
      ).toBe('deferred');

      // 6. worldIpc 有效叠层投影兼容校验（不污染 CR49 patches）
      insertWorldSlice(
        projectId,
        { id: 'ep-1:0', episodeId: 'ep-1', storyTime: 0, title: 't0' },
        [
          {
            subjectId: 'char-s-villain',
            path: '/stance',
            op: 'replace',
            value: '明面忠臣',
            axis: 'factional',
          },
        ],
        [{ id: 'char-s-villain', type: 'character', name: '严嵩', firstSeenStoryTime: 0 }],
        'derived',
      );
      const worldOverview = fixture.ipcHandlers.get('world:overview')!;
      const worldSliceDetail = fixture.ipcHandlers.get('world:slice-detail')!;
      const worldSubjectDetail = fixture.ipcHandlers.get('world:subject-detail')!;

      const ovView = (await worldOverview(mainEvent, { projectId })) as WorldOverview;
      expect(ovView.latestSimTickId).toBe(tickRes.tick?.tickId);
      expect(ovView.activeUndercurrentCount).toBeGreaterThan(0);

      const subjView = (await worldSubjectDetail(mainEvent, {
        projectId,
        subjectId: 'char-s-villain',
      })) as WorldSubjectDetail;
      expect(subjView.patches.every((p) => p.source === 'derived')).toBe(true);
      if (subjView.undercurrentPatches) {
        expect(subjView.effectiveEntries?.some((e) => e.displayOrigin === 'undercurrent')).toBe(
          true,
        );
      }

      const sliceView = (await worldSliceDetail(mainEvent, {
        projectId,
        t: 0,
      })) as WorldSliceDetail;
      expect(sliceView.groups.length).toBeGreaterThanOrEqual(1);

      // 7. rollbackLastTick：一键回退最近一次手动推演，军粮复原回 500
      const rbRes = (await rollbackLast(mainEvent, {
        projectPath: projectDir,
      })) as WorldSimV2RollbackLastTickResult;
      expect(rbRes.ok).toBe(true);
      expect(rbRes.rolledBackTickId).toBe(tickRes.tick?.tickId);
      expect(rbRes.restoredCustomDeltaCount).toBe(1);
      expect(getCustomWorldTable(projectId, 'north_siege_logistics')?.rows[0]?.values.grain).toBe(
        500,
      );

      // 8. promoteCharacterToActiveActor：严格尊重 AuthorLock / full_card 与 confirmedByAuthor
      const unconfirmed = (await promoteActor(mainEvent, {
        projectPath: projectDir,
        characterId: 'char-b-unlocked',
        confirmedByAuthor: false,
      })) as WorldSimV2PromoteCharacterResult;
      expect(unconfirmed.ok).toBe(false);

      const blocked = (await promoteActor(mainEvent, {
        projectPath: projectDir,
        characterId: 'char-b-locked',
        confirmedByAuthor: true,
      })) as WorldSimV2PromoteCharacterResult;
      expect(blocked.ok).toBe(false);
      expect(blocked.blockedByLock).toBe(true);
      expect(
        (
          loadProject(projectDir)?.asset_cards?.find((c) => c.id === 'char-b-locked') as
            | CharacterAssetCard
            | undefined
        )?.characterTier,
      ).toBe('B');

      const promoted = (await promoteActor(mainEvent, {
        projectPath: projectDir,
        characterId: 'char-b-unlocked',
        confirmedByAuthor: true,
        initialAgendaTitle: '暗查驿站密信',
        initialPublicStance: '老实打杂',
        initialPrivateScheme: '抄录过境公文换取筹码',
      })) as WorldSimV2PromoteCharacterResult;
      expect(promoted.ok).toBe(true);
      expect(promoted.newTier).toBe('A');
      expect(promoted.clock?.origin).toBe('promotion_seeded');
      expect(promoted.clock?.tier).toBe('A');
      expect(
        (
          loadProject(projectDir)?.asset_cards?.find((c) => c.id === 'char-b-unlocked') as
            | CharacterAssetCard
            | undefined
        )?.characterTier,
      ).toBe('A');
    } finally {
      disposeV2();
      expect(fixture.ipcHandlers.has(WORLD_SIM_V2_IPC_CHANNELS.getDashboardState)).toBe(false);
    }
  });

  it('channelRegistry/preload 挂载 worldSimV2、characterGraph.getDualTrackSnapshot 与 deepInquiry.adoptSandboxToUndercurrent（全固定字符串通道，零动态 import）', () => {
    const registrySource = readFileSync(
      path.resolve(
        process.cwd(),
        '../../../../packages/shared-contracts/src/ipc/channelRegistry.ts',
      ),
      'utf-8',
    );
    for (const channel of Object.values(WORLD_SIM_V2_IPC_CHANNELS)) {
      expect(registrySource).toContain(channel);
    }
    expect(registrySource).toContain("topLevelKey: 'worldSimV2'");
    expect(registrySource).toContain("preloadPath: 'characterGraph.getDualTrackSnapshot'");
    expect(registrySource).toContain("preloadPath: 'deepInquiry.adoptSandboxToUndercurrent'");

    // 静态防线：worldSimV2Repository.ts 与 worldSimV2Ipc.ts 零动态 await import(...) 防 Rolldown panic
    const repoSource = readFileSync(
      path.resolve(process.cwd(), 'main', 'db', 'worldSimV2Repository.ts'),
      'utf-8',
    );
    const ipcSource = readFileSync(
      path.resolve(process.cwd(), 'main', 'ipc', 'worldSimV2Ipc.ts'),
      'utf-8',
    );
    expect(repoSource).not.toMatch(/\bawait\s+import\s*\(/);
    expect(ipcSource).not.toMatch(/\bawait\s+import\s*\(/);
  });
});
