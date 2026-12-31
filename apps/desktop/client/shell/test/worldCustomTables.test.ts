import path from 'node:path';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  buildNativeReadContext,
  projectDocumentSchema,
  type CustomWorldTableDefInput,
  type WorldPatchInput,
} from '@closure/shared-contracts';
import { worldFieldEvidenceProjectionSchema } from '../../../../../packages/shared-contracts/src/contracts/world-field-evidence';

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

vi.mock('../main/ipc/modelGatewayIpc', async (importOriginal) => {
  const { mirrorModelMock } = await import('./piDurable/fixtures/mockModelPort');
  return mirrorModelMock(importOriginal, () => ({
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
  }));
});

import { allowPath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject, getProject } from '@closure/storage-engine/db/projectRepository';
import { resetSqliteVecState } from '@closure/storage-engine/db/sqliteVecLoader';
import {
  aggregateCustomWorldTablesByLocation,
  deleteCustomWorldTable,
  deleteCustomWorldTablesForProject,
  getCustomWorldTable,
  listCustomWorldTables,
  listSpatialBoundCustomWorldTables,
  mutateCustomWorldTable,
  projectCustomWorldTableAtStoryTime,
  summarizeCustomWorldTablesForRadar,
  upsertCustomWorldTable,
} from '@closure/storage-engine/db/worldCustomTablesRepository';
import {
  readQualifiedWorld,
  readQualifiedWorldAmendmentOverlay,
} from '../main/db/qualifiedWorldRead';
import {
  insertWorldSlice,
  publishWorldGeneration,
  summarizeWorldStateWithAmendmentsForRadar,
  upsertWorldSubject,
} from '../main/db/worldStateRepository';
import { observeSourceLive } from '../main/fs/sourceObserver';
import { registerWorldIpc } from '../main/ipc/worldIpc';
import {
  amendWorldStateHandler,
  buildWorldSnapshotHandler,
  queryWorldSliceHandler,
  queryWorldStateHandler,
  worldTableDefineHandler,
  worldTableMutateHandler,
  worldTableQueryHandler,
} from '../main/ipc/toolHandlers/worldStateHandlers';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const SYSTEM_PANEL_DEF: CustomWorldTableDefInput = {
  tableId: 'cultivation_panel',
  name: '灵境面板',
  category: 'system_panel',
  mode: 'singleton_kv',
  ownerSubjectId: 'character:hero',
  columns: [
    { key: 'gold', label: '灵石', type: 'currency', min: 0, defaultValue: 100 },
    { key: 'base_atk', label: '基础攻击', type: 'number', min: 0, defaultValue: 10 },
    { key: 'bonus_atk', label: '武器加成', type: 'number', min: 0, defaultValue: 5 },
    {
      key: 'effective_atk',
      label: '有效攻击',
      type: 'computed_formula',
      formula: 'base_atk + bonus_atk * 2',
    },
    {
      key: 'skill_cd',
      label: '大招冷却',
      type: 'cooldown_timer',
      min: 0,
      defaultValue: 0,
      cooldownUnit: '章',
    },
    {
      key: 'progress',
      label: '修为',
      type: 'level_progress',
      levelThresholds: [100, 200],
      defaultValue: { level: 1, exp: 0, nextLevelExp: 100 },
    },
    {
      key: 'unlocked',
      label: '系统解锁',
      type: 'enum',
      enumValues: ['locked', 'unlocked'],
      defaultValue: 'locked',
    },
  ],
  invariants: [
    { id: 'gold-floor', kind: 'min', column: 'gold', min: 0 },
    { id: 'cd-ready', kind: 'cooldown_ready', column: 'skill_cd', watchedColumns: ['bonus_atk'] },
  ],
};

const QUEST_BOARD_DEF: CustomWorldTableDefInput = {
  tableId: 'quest_board',
  name: '悬赏任务栏',
  category: 'quest_board',
  mode: 'multi_row',
  columns: [
    { key: 'id', label: '任务ID', type: 'text', required: true },
    { key: 'title', label: '任务名', type: 'text', required: true },
    {
      key: 'status',
      label: '状态',
      type: 'enum',
      enumValues: ['active', 'completed', 'failed'],
      defaultValue: 'active',
    },
    { key: 'reward_gold', label: '奖金', type: 'currency', min: 0, defaultValue: 50 },
  ],
};

function makeEmptyHost(
  projectDir: string,
  readContext?: ToolHandlerContext['readContext'],
): ToolHandlerContext {
  return {
    projectDir,
    sessionId: 'test-session',
    params: {},
    abort: new AbortController().signal,
    ...(readContext ? { readContext, validateReadContext: vi.fn(async () => undefined) } : {}),
  };
}

let tempRoot = '';
let projectDir = '';
let projectId = '';

describe('Batch 2B: World Custom System Tables & M6 Amendment Overlay', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'closure-wct-'));
    fixture.home = tempRoot;
    fixture.ipcHandlers.clear();
    fixture.sentEvents.length = 0;
    mkdirSync(path.join(tempRoot, '.closure', 'data'), { recursive: true });
    projectDir = path.join(tempRoot, 'novel-proj');
    mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
    const doc = createEmptyProjectDocument('CustomTablesFixture', 'novel');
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
      // Windows temp cleanup best-effort
    }
  });
  afterAll(() => {
    fixture.home = '';
  });

  it('创建 3 张 SQLite 表与索引，支持跨项目复合主键隔离及级联清理', () => {
    const db = getDb();
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'closure_world_custom_%' ORDER BY name`,
      )
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual([
      'closure_world_custom_delta',
      'closure_world_custom_row',
      'closure_world_custom_table',
    ]);

    upsertCustomWorldTable(projectId, SYSTEM_PANEL_DEF, [
      {
        rowKey: 'default',
        values: { gold: 120, base_atk: 15, bonus_atk: 5, skill_cd: 0, unlocked: 'locked' },
      },
    ]);
    upsertCustomWorldTable('proj-other', SYSTEM_PANEL_DEF, [
      {
        rowKey: 'default',
        values: { gold: 999, base_atk: 50, bonus_atk: 10, skill_cd: 0, unlocked: 'locked' },
      },
    ]);

    const a = getCustomWorldTable(projectId, 'cultivation_panel')!;
    const b = getCustomWorldTable('proj-other', 'cultivation_panel')!;
    expect(a.rows[0]!.values.gold).toBe(120);
    expect(a.rows[0]!.values.effective_atk).toBe(25);
    expect(b.rows[0]!.values.gold).toBe(999);
    expect(listCustomWorldTables(projectId)).toHaveLength(1);

    expect(deleteCustomWorldTable(projectId, 'cultivation_panel')).toBe(true);
    expect(getCustomWorldTable(projectId, 'cultivation_panel')).toBeNull();
    expect(getCustomWorldTable('proj-other', 'cultivation_panel')).not.toBeNull();

    const purged = deleteCustomWorldTablesForProject('proj-other');
    expect(purged.deletedTables).toBe(1);
    expect(purged.deletedRows).toBe(1);
    expect(listCustomWorldTables('proj-other')).toHaveLength(0);
  });

  it('确定性变更引擎：computed_formula / 货币下限回滚与 allowDebt / 冷却 / 升级 / 完成任务 / upgrade_schema / dryRun', () => {
    upsertCustomWorldTable(projectId, SYSTEM_PANEL_DEF, [
      {
        rowKey: 'default',
        values: {
          gold: 50,
          base_atk: 10,
          bonus_atk: 5,
          skill_cd: 2,
          progress: { level: 1, exp: 40, nextLevelExp: 100 },
          unlocked: 'locked',
        },
      },
    ]);

    // 1. 冷却期内改受 watch 的 bonus_atk → 拒绝并零落盘
    const cdFail = mutateCustomWorldTable({
      projectId,
      tableId: 'cultivation_panel',
      op: { op: 'add', rowKey: 'default', column: 'bonus_atk', amount: 10 },
      storyTime: 1,
      source: 'tool',
    });
    expect(cdFail.ok).toBe(false);
    expect(cdFail.committed).toBe(false);
    expect(cdFail.violations.some((v) => v.code === 'COOLDOWN_ACTIVE')).toBe(true);
    expect(getCustomWorldTable(projectId, 'cultivation_panel')!.rows[0]!.values.bonus_atk).toBe(5);
    expect(getCustomWorldTable(projectId, 'cultivation_panel')!.recentDeltas).toHaveLength(0);

    // 2. tick_cooldown 两次归零后解锁并提升 bonus_atk → computed_formula 自动重算
    const tick = mutateCustomWorldTable({
      projectId,
      tableId: 'cultivation_panel',
      op: { op: 'tick_cooldown', rowKey: 'default', column: 'skill_cd', steps: 2 },
      storyTime: 2,
      source: 'tool',
    });
    expect(tick.ok).toBe(true);
    expect(tick.committed).toBe(true);
    expect(tick.rows[0]!.values.skill_cd).toBe(0);

    const dryPreview = mutateCustomWorldTable({
      projectId,
      tableId: 'cultivation_panel',
      op: { op: 'add', rowKey: 'default', column: 'bonus_atk', amount: 10 },
      storyTime: 3,
      source: 'tool',
      dryRun: true,
    });
    expect(dryPreview.ok).toBe(true);
    expect(dryPreview.committed).toBe(false);
    expect(dryPreview.dryRun).toBe(true);
    expect(dryPreview.rows[0]!.values.effective_atk).toBe(40);
    // DB 未改
    expect(getCustomWorldTable(projectId, 'cultivation_panel')!.rows[0]!.values.effective_atk).toBe(
      20,
    );

    const atkCommitted = mutateCustomWorldTable({
      projectId,
      tableId: 'cultivation_panel',
      op: { op: 'add', rowKey: 'default', column: 'bonus_atk', amount: 10 },
      storyTime: 3,
      source: 'tool',
    });
    expect(atkCommitted.committed).toBe(true);
    expect(atkCommitted.rows[0]!.values.effective_atk).toBe(40);

    // 3. 货币减为负数默认拒绝，allowDebt=true 允许赊账
    const debtReject = mutateCustomWorldTable({
      projectId,
      tableId: 'cultivation_panel',
      op: { op: 'subtract', rowKey: 'default', column: 'gold', amount: 80 },
      storyTime: 4,
      source: 'tool',
    });
    expect(debtReject.ok).toBe(false);
    expect(debtReject.committed).toBe(false);
    expect(getCustomWorldTable(projectId, 'cultivation_panel')!.rows[0]!.values.gold).toBe(50);

    const debtAllow = mutateCustomWorldTable({
      projectId,
      tableId: 'cultivation_panel',
      op: { op: 'subtract', rowKey: 'default', column: 'gold', amount: 80, allowDebt: true },
      storyTime: 4,
      allowDebt: true,
      source: 'tool',
    });
    expect(debtAllow.ok).toBe(true);
    expect(debtAllow.committed).toBe(true);
    expect(debtAllow.rows[0]!.values.gold).toBe(-30);

    // 4. 补足灵石后 advance_exp 跨级溢出 + unlock + upgrade_schema
    const expRes = mutateCustomWorldTable({
      projectId,
      tableId: 'cultivation_panel',
      ops: [
        { op: 'set', rowKey: 'default', column: 'gold', value: 100 },
        { op: 'advance_exp', rowKey: 'default', expColumn: 'progress', expDelta: 270 },
        { op: 'unlock', rowKey: 'default', column: 'unlocked', value: 'unlocked' },
      ],
      storyTime: 5,
      source: 'tool',
    });
    expect(expRes.committed).toBe(true);
    expect(expRes.rows[0]!.values.progress).toEqual({ level: 3, exp: 10 });
    expect(expRes.rows[0]!.values.unlocked).toBe('unlocked');
    expect(expRes.renderRecommendation).toBe('full');

    const upgradeRes = mutateCustomWorldTable({
      projectId,
      tableId: 'cultivation_panel',
      op: {
        op: 'upgrade_schema',
        nextSchemaVersion: 2,
        addColumns: [{ key: 'karma', label: '功德', type: 'number', defaultValue: 0 }],
        backfillValues: { karma: 15 },
      },
      storyTime: 10,
      source: 'tool',
    });
    expect(upgradeRes.committed).toBe(true);
    expect(upgradeRes.def.schemaVersion).toBe(2);
    expect(upgradeRes.rows[0]!.values.karma).toBe(15);
    expect(upgradeRes.renderRecommendation).toBe('full');

    // 5. complete_quest 事务完成任务并发奖励
    upsertCustomWorldTable(projectId, QUEST_BOARD_DEF, [
      { rowKey: 'q1', values: { id: 'q1', title: '斩妖除魔', status: 'active', reward_gold: 50 } },
    ]);
    const qRes = mutateCustomWorldTable({
      projectId,
      tableId: 'quest_board',
      op: {
        op: 'complete_quest',
        rowKey: 'q1',
        rewards: [{ column: 'reward_gold', amount: 100 }],
      },
      storyTime: 6,
      source: 'tool',
    });
    expect(qRes.committed).toBe(true);
    expect(qRes.rows[0]!.values.status).toBe('completed');
    expect(qRes.rows[0]!.values.reward_gold).toBe(150);
  });

  it('projectCustomWorldTableAtStoryTime 零未来剧透与 summarizeCustomWorldTablesForRadar', () => {
    upsertCustomWorldTable(projectId, SYSTEM_PANEL_DEF, [
      {
        rowKey: 'default',
        values: { gold: 100, base_atk: 10, bonus_atk: 0, skill_cd: 3, unlocked: 'locked' },
      },
    ]);
    mutateCustomWorldTable({
      projectId,
      tableId: 'cultivation_panel',
      op: { op: 'subtract', rowKey: 'default', column: 'gold', amount: 100 },
      storyTime: 5,
      source: 'tool',
    });
    mutateCustomWorldTable({
      projectId,
      tableId: 'cultivation_panel',
      op: {
        op: 'upgrade_schema',
        nextSchemaVersion: 2,
        addColumns: [{ key: 'divinity', label: '神格', type: 'number', defaultValue: 1 }],
        backfillValues: { divinity: 1 },
      },
      storyTime: 20,
      source: 'tool',
    });

    // 早于首条流水 t=5：退回初始态
    const beforeAny = projectCustomWorldTableAtStoryTime(projectId, 'cultivation_panel', 3)!;
    expect(beforeAny.rows[0]!.values.gold).toBe(100);
    expect(beforeAny.def.schemaVersion).toBe(1);
    expect(beforeAny.futureDeltaCount).toBe(2);

    // as-of t=10：停留在 t=5 快照且不含 t=20 v2 字段
    const asOf10 = projectCustomWorldTableAtStoryTime(projectId, 'cultivation_panel', 10)!;
    expect(asOf10.rows[0]!.values.gold).toBe(0);
    expect(asOf10.def.schemaVersion).toBe(1);
    expect(asOf10.rows[0]!.values.divinity).toBeUndefined();
    expect(asOf10.futureDeltaCount).toBe(1);

    // as-of t=20：包含 v2 schema
    const asOf20 = projectCustomWorldTableAtStoryTime(projectId, 'cultivation_panel', 20)!;
    expect(asOf20.def.schemaVersion).toBe(2);
    expect(asOf20.rows[0]!.values.divinity).toBe(1);

    // 任务表（active）+ 耗尽灵石 + 冷却告警 → radar 汇总
    upsertCustomWorldTable(projectId, QUEST_BOARD_DEF, [
      {
        rowKey: 'q-main',
        values: { id: 'q-main', title: '护送商队', status: 'active', reward_gold: 200 },
      },
    ]);
    const radar = summarizeCustomWorldTablesForRadar(projectId);
    expect(radar.tableCount).toBe(2);
    expect(radar.activeQuests).toHaveLength(1);
    expect(radar.activeQuests[0]!.label).toBe('护送商队');
    expect(
      radar.resourceBottlenecks.some((b) => b.column === 'gold' && b.reason.includes('耗尽')),
    ).toBe(true);
    expect(radar.alerts.some((a) => a.message.includes('冷却中'))).toBe(true);
    expect(radar.overallRenderRecommendation).toBe('full');
    expect(radar.promptText).toContain('灵境面板');
  });

  it('summarizeCustomWorldTablesForRadar 仅对 bounded_meter / currency 报低余量与耗尽，不对普通 number / computed_formula 误报', () => {
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'cultivation_stats',
        name: '境界属性',
        category: 'attribute_sheet',
        mode: 'singleton_kv',
        columns: [
          { key: 'realm_layer', label: '层数', type: 'number', min: 1, max: 99, defaultValue: 9 },
          {
            key: 'max_hp',
            label: '气血上限',
            type: 'number',
            min: 1,
            max: 99999,
            defaultValue: 150,
          },
          {
            key: 'danger_idx',
            label: '危险系数',
            type: 'number',
            min: 0,
            max: 10,
            defaultValue: 1.5,
          },
          { key: 'temp_mod', label: '温度修正', type: 'number', defaultValue: -5 },
          {
            key: 'power_score',
            label: '战力评估',
            type: 'computed_formula',
            formula: 'realm_layer * 10',
            max: 10000,
          },
          {
            key: 'hp',
            label: '气血',
            type: 'bounded_meter',
            min: 0,
            maxColRef: 'max_hp',
            defaultValue: 20,
          },
          {
            key: 'spirit_stone',
            label: '灵石',
            type: 'currency',
            min: 0,
            max: 100,
            defaultValue: 15,
          },
        ],
      },
      [
        {
          rowKey: 'default',
          values: {
            realm_layer: 9,
            max_hp: 150,
            danger_idx: 1.5,
            temp_mod: -5,
            hp: 20,
            spirit_stone: 15,
          },
        },
      ],
    );

    const radar = summarizeCustomWorldTablesForRadar(projectId);
    const cols = radar.resourceBottlenecks.map((b) => b.column).sort();
    expect(cols).toEqual(['hp', 'spirit_stone']);
    expect(radar.resourceBottlenecks.find((b) => b.column === 'hp')?.reason).toBe(
      '低余量 (20/150)',
    );
    expect(radar.resourceBottlenecks.find((b) => b.column === 'spirit_stone')?.reason).toBe(
      '低余量 (15/100)',
    );
    expect(
      radar.resourceBottlenecks.some((b) =>
        ['realm_layer', 'max_hp', 'danger_idx', 'temp_mod', 'power_score'].includes(b.column),
      ),
    ).toBe(false);
  });

  it('summarizeCustomWorldTablesForRadar 允许负数下限的 bounded_meter / currency 在 val=0 时不误报已耗尽，并按相对区间判定低余量与低于下限', () => {
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'affinity_and_karma',
        name: '功德与好感',
        category: 'attribute_sheet',
        mode: 'singleton_kv',
        columns: [
          {
            key: 'karma_neutral',
            label: '功德',
            type: 'bounded_meter',
            min: -100,
            max: 100,
            defaultValue: 0,
          },
          {
            key: 'affinity_low',
            label: '好感度',
            type: 'bounded_meter',
            min: -100,
            max: 100,
            defaultValue: -70,
          },
          {
            key: 'credit_line',
            label: '信用额度',
            type: 'currency',
            min: -50,
            max: 100,
            defaultValue: 0,
          },
          {
            key: 'credit_overdrawn',
            label: '透支额度',
            type: 'currency',
            min: -50,
            max: 100,
            defaultValue: 0,
          },
          { key: 'mp_empty', label: '灵力', type: 'bounded_meter', max: 100, defaultValue: 0 },
        ],
      },
      [
        {
          rowKey: 'default',
          values: {
            karma_neutral: 0,
            affinity_low: -70,
            credit_line: 0,
            credit_overdrawn: 0,
            mp_empty: 0,
          },
        },
      ],
    );

    const overdraw = mutateCustomWorldTable({
      projectId,
      tableId: 'affinity_and_karma',
      op: {
        op: 'subtract',
        rowKey: 'default',
        column: 'credit_overdrawn',
        amount: 60,
        allowDebt: true,
      },
      storyTime: 1,
      allowDebt: true,
      source: 'tool',
    });
    expect(overdraw.committed).toBe(true);
    expect(overdraw.rows[0]!.values.credit_overdrawn).toBe(-60);

    const radar = summarizeCustomWorldTablesForRadar(projectId);
    const byCol = new Map(radar.resourceBottlenecks.map((b) => [b.column, b]));

    expect(byCol.has('karma_neutral')).toBe(false);
    expect(byCol.has('credit_line')).toBe(false);
    expect(byCol.get('affinity_low')?.reason).toBe('低余量 (-70, -100..100)');
    expect(byCol.get('credit_overdrawn')?.reason).toBe('低于下限 (-60 < -50)');
    expect(byCol.get('mp_empty')?.reason).toBe('已耗尽 (<= 0)');
  });

  it('世界工具处理器 (define / mutate dryRun+commit / query + readContext ceiling) 与 5 个 IPC 通道全栈联通', async () => {
    registerWorldIpc();

    // 1. world_table_define
    const defRes = await worldTableDefineHandler({
      ...makeEmptyHost(projectDir),
      params: {
        schema: SYSTEM_PANEL_DEF,
        rows: [
          { rowKey: 'default', values: { gold: 80, base_atk: 10, bonus_atk: 0, skill_cd: 0 } },
        ],
      },
    });
    expect(defRes.metadata).toMatchObject({ ok: true, tableId: 'cultivation_panel' });
    expect(fixture.sentEvents).toHaveLength(1);
    expect(fixture.sentEvents[0]).toMatchObject({
      channel: 'world:changed',
      payload: { projectId, kind: 'backfill', subjectIds: ['character:hero'] },
    });

    // 2. world_table_mutate dryRun 不落盘不发通知
    fixture.sentEvents.length = 0;
    const dryToolRes = await worldTableMutateHandler({
      ...makeEmptyHost(projectDir),
      params: {
        tableId: 'cultivation_panel',
        op: { op: 'add', rowKey: 'default', column: 'gold', amount: 50 },
        storyTime: 10,
        dryRun: true,
      },
    });
    expect(dryToolRes.metadata).toMatchObject({ ok: true, committed: false, dryRun: true });
    expect(fixture.sentEvents).toHaveLength(0);

    // 3. world_table_mutate t=5 与 t=20 提交落盘
    const m5 = await worldTableMutateHandler({
      ...makeEmptyHost(projectDir),
      params: {
        tableId: 'cultivation_panel',
        op: { op: 'add', rowKey: 'default', column: 'gold', amount: 20 },
        storyTime: 5,
      },
    });
    expect(m5.metadata).toMatchObject({ ok: true, committed: true });
    expect(fixture.sentEvents).toHaveLength(1);

    await worldTableMutateHandler({
      ...makeEmptyHost(projectDir),
      params: {
        tableId: 'cultivation_panel',
        op: { op: 'add', rowKey: 'default', column: 'gold', amount: 500 },
        storyTime: 20,
      },
    });

    // 4. query_world_tables 无 readContext 返回实时值 600
    const liveQuery = await worldTableQueryHandler({
      ...makeEmptyHost(projectDir),
      params: { tableId: 'cultivation_panel' },
    });
    expect(liveQuery.metadata).toMatchObject({ ok: true, count: 1 });
    expect(
      (liveQuery.metadata as { table: { rows: Array<{ values: Record<string, unknown> }> } }).table
        .rows[0]!.values.gold,
    ).toBe(600);
    expect(liveQuery.output).toContain('600');

    // 5. query_world_tables 带 ordinal-bound readContext(ceiling=10) 即使传入 atStoryTime=99 也钳制到 10，返回 100
    const doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('CTHost', 'novel'),
      novel: {
        chapters: [
          {
            id: 'ch-1',
            title: 'ch-1',
            sort_order: 0,
            sections: [{ id: 's-1', sort_order: 0, content_file: 'chapters/ch-1.md' }],
          },
        ],
      },
      episode_outlines: [{ id: 'ep-1', index: 1, title: 'ep-1' }],
    });
    writeFileSync(path.join(projectDir, 'chapters', 'ch-1.md'), 'ch1');
    saveProject(projectDir, doc);

    const rc = buildNativeReadContext({
      selection: { version: 1, hBoundary: 'target-chapter', pov: 'author', storyTime: 10 },
      projectPath: projectDir,
      workId: doc.meta.id,
      sessionId: 's',
      originalRequestId: 'r',
      targetEpisodeId: 'ep-1',
      episodeOutlines: doc.episode_outlines,
      novelChapters: doc.novel!.chapters,
      characterCardIds: [],
      characterSubjects: [],
      storyTimeEndByEpisode: [],
      provenance: { source: 'manual-chapter', manualActionId: 'm1' },
      hash,
    });
    if (!rc.ok) throw new Error(rc.reason);

    const boundedQuery = await worldTableQueryHandler({
      ...makeEmptyHost(projectDir, rc.context),
      params: { tableId: 'cultivation_panel', atStoryTime: 99 },
    });
    expect(boundedQuery.metadata).toMatchObject({ ok: true, atStoryTime: 10 });
    expect(
      (boundedQuery.metadata as { table: { rows: Array<{ values: Record<string, unknown> }> } })
        .table.rows[0]!.values.gold,
    ).toBe(100);

    // 6. 实机 IPC 通道 round-trip
    const mainFrame = { isDestroyed: () => false };
    const subFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    };
    const subframeEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: subFrame,
    };
    const listIpc = fixture.ipcHandlers.get('world:custom-tables-list')!;
    const detailIpc = fixture.ipcHandlers.get('world:custom-table-detail')!;
    const deleteIpc = fixture.ipcHandlers.get('world:custom-table-delete')!;
    await expect(
      deleteIpc(subframeEvent, { projectId, tableId: 'cultivation_panel' }),
    ).rejects.toThrow('native IPC: untrusted-frame');
    const listed = (await listIpc(mainEvent, { projectId })) as {
      tables: Array<{ tableId: string }>;
    };
    expect(listed.tables.map((t) => t.tableId)).toEqual(['cultivation_panel']);
    const detailAsOf = (await detailIpc(mainEvent, {
      projectId,
      tableId: 'cultivation_panel',
      atStoryTime: 10,
    })) as { rows: Array<{ values: Record<string, unknown> }>; recentDeltas: unknown[] };
    expect(detailAsOf.rows[0]!.values.gold).toBe(100);
    expect(detailAsOf.recentDeltas).toHaveLength(1);
    await expect(
      deleteIpc(mainEvent, { projectId, tableId: 'cultivation_panel' }),
    ).resolves.toEqual({
      deleted: true,
      projectId,
      tableId: 'cultivation_panel',
    });
  });

  it('M6 作用域修订覆盖层：保留 CR49 derived 证据纯度，同时在 snapshot / slice / radar 安全兑现合格 amendment 并隔离未来与越权 POV', async () => {
    const chapterIds = ['ch-a', 'ch-b', 'ch-c'];
    const episodes = [
      { id: 'ep-a', index: 7, title: 'earlier' },
      { id: 'ep-b', index: 20, title: 'target' },
      { id: 'ep-c', index: 80, title: 'later' },
    ];
    for (const ch of chapterIds) {
      writeFileSync(
        path.join(projectDir, 'chapters', `${ch}.md`),
        `Chapter ${ch} qualified prose.`,
      );
    }
    const doc = projectDocumentSchema.parse({
      ...createEmptyProjectDocument('AmendmentOverlayProj', 'novel'),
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
      name: '反派',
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
    publishWorldGeneration(
      projectId,
      'ep-a',
      [
        {
          slice: { id: 'ep-a:1', episodeId: 'ep-a', storyTime: 1, title: 't1' },
          patches: [
            { subjectId: 'character:a', path: '/hp', op: 'replace', value: 100, axis: 'physical' },
            {
              subjectId: 'character:a',
              path: '/mood',
              op: 'replace',
              value: 'calm',
              axis: 'cognitive',
            },
          ] as WorldPatchInput[],
          subjects: [],
        },
      ],
      outcomes,
      { basis: { sourceRefs: [srcA.observation.ref] } },
    );

    const srcC = observeSourceLive(projectDir, {
      work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
      domain: 'chapter-file',
      sourceId: 'ch-c',
    });
    if (!srcC.ok) throw new Error(srcC.message);
    publishWorldGeneration(
      projectId,
      'ep-c',
      [
        {
          slice: { id: 'ep-c:20', episodeId: 'ep-c', storyTime: 20, title: 't20' },
          patches: [
            { subjectId: 'character:a', path: '/hp', op: 'replace', value: 5, axis: 'physical' },
          ] as WorldPatchInput[],
          subjects: [],
        },
      ],
      outcomes,
      { basis: { sourceRefs: [srcC.observation.ref] } },
    );

    // 1. ep-a (in H, t=1) 经 amend_world_state 写入物理 + 认知 + 他人修订
    const amendRes = await amendWorldStateHandler({
      ...makeEmptyHost(projectDir),
      params: {
        slice: { id: 'ep-a:1:amend', episodeId: 'ep-a', storyTime: 1, title: 'amend t1' },
        patches: [
          { subjectId: 'character:a', path: '/hp', op: 'replace', value: 75, axis: 'physical' },
          {
            subjectId: 'character:a',
            path: '/mood',
            op: 'replace',
            value: 'guarded',
            axis: 'cognitive',
          },
          {
            subjectId: 'character:b',
            path: '/secret',
            op: 'replace',
            value: 'traitor',
            axis: 'physical',
          },
        ],
      },
    });
    expect(amendRes.metadata).toMatchObject({ ok: true });

    // 2. episodeId=null 人工修订（t=2 合格 + t=50 未来截断外）
    insertWorldSlice(
      projectId,
      { id: 'manual:2', storyTime: 2, title: 'manual t2' },
      [{ subjectId: 'character:a', path: '/mana', op: 'replace', value: 40, axis: 'physical' }],
      [],
      'amendment',
    );
    insertWorldSlice(
      projectId,
      { id: 'manual:50', storyTime: 50, title: 'manual future' },
      [{ subjectId: 'character:a', path: '/hp', op: 'replace', value: 999, axis: 'physical' }],
      [],
      'amendment',
    );
    // 3. ep-c (H 外 + t=20 未来) amendment 绝不能泄露进 target=ep-b, T=10 查询
    insertWorldSlice(
      projectId,
      { id: 'ep-c:20:amend', episodeId: 'ep-c', storyTime: 20, title: 'amend outside H' },
      [{ subjectId: 'character:a', path: '/hp', op: 'replace', value: 1, axis: 'physical' }],
      [],
      'amendment',
    );

    const projectDocObs = observeSourceLive(projectDir, {
      work: { namespace: 'project', registryId: projectId, workId: doc.meta.id },
      domain: 'project-document',
      sourceId: 'project.yaml',
    });
    if (!projectDocObs.ok) throw new Error(projectDocObs.message);
    const ordinalRef = {
      workId: doc.meta.id,
      domainId: 'actual-ordinal',
      revision: 'r1',
      registrationSource: projectDocObs.observation.ref,
    };

    const buildHost = (
      pov: 'author' | 'reader' | 'character',
      at?: number,
      actualOrdinal?: boolean,
    ): ToolHandlerContext => {
      const built = buildNativeReadContext({
        selection: {
          version: 1,
          hBoundary: 'target-chapter',
          pov,
          ...(pov === 'character' ? { characterSubjectId: 'card-a' } : {}),
          ...(actualOrdinal
            ? {
                ordinalDomainRef: ordinalRef,
                ordinalPoint: '10',
              }
            : { storyTime: at ?? 10 }),
        },
        projectPath: projectDir,
        workId: doc.meta.id,
        sessionId: 'native-amend',
        originalRequestId: 'req-amend',
        targetEpisodeId: 'ep-b',
        episodeOutlines: episodes,
        novelChapters: doc.novel!.chapters,
        characterCardIds: ['card-a'],
        characterSubjects: [{ cardId: 'card-a', subjectId: 'character:a' }],
        ordinalDomainRegistrations: actualOrdinal ? [ordinalRef] : [],
        storyTimeEndByEpisode: [],
        provenance: { source: 'manual-chapter', manualActionId: 'fixture-amend' },
        hash,
      });
      if (!built.ok) throw new Error(built.reason);
      return makeEmptyHost(projectDir, built.context);
    };

    // CR49 不变量：queryWorldStateHandler 保持纯 derived（hp=100）且通过 fieldEvidence schema 校验
    const cr49 = await queryWorldStateHandler({
      ...buildHost('reader', 10),
      params: { subjectId: 'character:a', attrs: ['hp'] },
    });
    expect(cr49.metadata).toMatchObject({ ok: true, state: { hp: 100 } });
    expect(() =>
      worldFieldEvidenceProjectionSchema.parse(cr49.metadata!.fieldEvidence),
    ).not.toThrow();

    // readQualifiedWorldAmendmentOverlay (author, T=10)：仅包含 T<=10 且在 H 内/episodeId=null 的 amendment
    const authorOverlay = await readQualifiedWorldAmendmentOverlay(
      projectId,
      buildHost('author', 10),
    );
    expect(
      authorOverlay.amendmentOverlay.map((p) => `${p.subjectId}${p.path}@${p.storyTime}`),
    ).toEqual([
      'character:a/hp@1',
      'character:a/mood@1',
      'character:b/secret@1',
      'character:a/mana@2',
    ]);

    // readQualifiedWorld(includeAmendmentOverlay: true)：patches 仍仅 derived，amendmentOverlay 分离返回
    const combinedRead = await readQualifiedWorld(projectId, buildHost('author', 10), {
      includeAmendmentOverlay: true,
      allowPartial: true,
    });
    expect(combinedRead.patches.every((p) => p.source === 'derived')).toBe(true);
    expect(combinedRead.amendmentOverlay).toHaveLength(4);

    // 角色 POV 隔离：只返 character:a 的 cognitive 轴 amendment，绝不泄露 physical / character:b
    const charOverlay = await readQualifiedWorldAmendmentOverlay(
      projectId,
      buildHost('character', 10),
    );
    expect(charOverlay.amendmentOverlay).toHaveLength(1);
    expect(charOverlay.amendmentOverlay[0]).toMatchObject({
      subjectId: 'character:a',
      axis: 'cognitive',
      path: '/mood',
      value: 'guarded',
    });

    // actual-ordinal-bound 模式固定返回 []
    const actualOverlay = await readQualifiedWorldAmendmentOverlay(
      projectId,
      buildHost('author', undefined, true),
    );
    expect(actualOverlay.amendmentOverlay).toEqual([]);

    // buildWorldSnapshotHandler & queryWorldSliceHandler 露出 amendmentOverlay + effectiveStateWithAmendments
    const snapRes = await buildWorldSnapshotHandler({
      ...buildHost('author', 10),
      params: {},
    });
    expect(snapRes.metadata).toMatchObject({ ok: true });
    const snapMeta = snapRes.metadata as {
      amendmentOverlay: unknown[];
      effectiveStateWithAmendments: {
        subjects: Array<{ subjectId: string; state: Record<string, unknown> }>;
      };
    };
    expect(snapMeta.amendmentOverlay).toHaveLength(4);
    const charASnap = snapMeta.effectiveStateWithAmendments.subjects.find(
      (s) => s.subjectId === 'character:a',
    )!;
    expect(charASnap.state).toMatchObject({ hp: 75, mood: 'guarded', mana: 40 });

    const sliceRes = await queryWorldSliceHandler({
      ...buildHost('reader', 10),
      params: { includeAmendments: true },
    });
    expect(sliceRes.metadata).toMatchObject({ ok: true });
    const sliceMeta = sliceRes.metadata as {
      amendmentOverlay: unknown[];
      effectiveStateWithAmendments: {
        subjects: Array<{ subjectId: string; state: Record<string, unknown> }>;
      };
    };
    expect(sliceMeta.amendmentOverlay).toHaveLength(4);
    expect(
      sliceMeta.effectiveStateWithAmendments.subjects.find((s) => s.subjectId === 'character:a')!
        .state.hp,
    ).toBe(75);

    // summarizeWorldStateWithAmendmentsForRadar 汇总实时 effective state + amendments
    const radar = summarizeWorldStateWithAmendmentsForRadar(projectId, { at: 10 });
    expect(radar.amendmentPatchCount).toBe(4);
    expect(
      radar.effectiveStateWithAmendments.subjects.find((s) => s.subjectId === 'character:a')!.state
        .hp,
    ).toBe(75);
    expect(radar.promptText).toContain('修订覆盖');
  });

  it('Wave 8B: listSpatialBoundCustomWorldTables & aggregateCustomWorldTablesByLocation honor spatialBinding and causal as-of-T', () => {
    // Non-spatial table should be ignored
    upsertCustomWorldTable(projectId, SYSTEM_PANEL_DEF, [
      { rowKey: 'default', values: { id: 'default', gold: 100, base_atk: 10, bonus_atk: 5 } },
    ]);

    // Spatial-bound regional table
    upsertCustomWorldTable(
      projectId,
      {
        tableId: 'region_economy',
        name: '各地驻军与灵脉',
        category: 'faction_economy',
        mode: 'multi_row',
        columns: [
          { key: 'id', label: '编号', type: 'text' },
          { key: 'loc_ref', label: '关联地点', type: 'text' },
          { key: 'garrison', label: '驻军', type: 'number', unit: '人', min: 0 },
          { key: 'aura', label: '灵气浓度', type: 'number', unit: '级', min: 0 },
        ],
        spatialBinding: {
          enabled: true,
          locationColumnKey: 'loc_ref',
          overlayColumnKeys: ['garrison', 'aura'],
          primaryMetricKey: 'garrison',
        },
      },
      [
        {
          rowKey: 'r-city',
          values: { id: 'r-city', loc_ref: 'loc-frost', garrison: 2000, aura: 4 },
        },
        { rowKey: 'r-pass', values: { id: 'r-pass', loc_ref: 'loc-pass', garrison: 800, aura: 2 } },
      ],
    );

    // Mutate at t=5 and t=15 to verify causal as-of-T cutoff
    mutateCustomWorldTable({
      projectId,
      tableId: 'region_economy',
      storyTime: 5,
      op: { op: 'add', rowKey: 'r-city', column: 'garrison', amount: 500 },
    });
    mutateCustomWorldTable({
      projectId,
      tableId: 'region_economy',
      storyTime: 15,
      op: { op: 'add', rowKey: 'r-city', column: 'garrison', amount: 1500 },
    });

    const spatialTables = listSpatialBoundCustomWorldTables(projectId);
    expect(spatialTables.map((t) => t.tableId)).toEqual(['region_economy']);

    // Current aggregation reflects t=15 (2000 + 500 + 1500 = 4000)
    const currentAgg = aggregateCustomWorldTablesByLocation(projectId, {
      locationCards: [
        { id: 'loc-frost', name: '寒霜城' },
        { id: 'loc-pass', name: '霜风关' },
      ],
    });
    expect(currentAgg.metrics).toHaveLength(2);
    expect(currentAgg.byLocation['loc-frost']?.[0]).toMatchObject({
      locationId: 'loc-frost',
      locationTitle: '寒霜城',
      primaryMetricKey: 'garrison',
      primaryMetricValue: 4000,
    });

    // Causal as-of t=10 must NOT leak t=15 mutation (2000 + 500 = 2500)
    const asOfAgg = aggregateCustomWorldTablesByLocation(projectId, {
      atStoryTime: 10,
      locationCards: [
        { id: 'loc-frost', name: '寒霜城' },
        { id: 'loc-pass', name: '霜风关' },
      ],
    });
    expect(asOfAgg.byLocation['loc-frost']?.[0]?.primaryMetricValue).toBe(2500);
  });
});
