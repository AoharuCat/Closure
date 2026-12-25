import path from 'node:path';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';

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

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
}));

import { allowPath } from '../main/core/pathGuard';
import { closeDb, getDb } from '../main/db/index';
import { ensureProject, getProject } from '../main/db/projectRepository';
import { resetSqliteVecState } from '../main/db/sqliteVecLoader';
import {
  getCustomWorldTable,
  projectCustomWorldTableAtStoryTime,
  upsertCustomWorldTable,
} from '../main/db/worldCustomTablesRepository';
import { registerWorldIpc } from '../main/ipc/worldIpc';
import {
  worldTableDefineHandler,
  worldTableMutateHandler,
  worldTableQueryHandler,
} from '../main/ipc/toolHandlers/worldStateHandlers';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';

const SHORTHAND = [
  'cultivator:str=林舟 修士名',
  'level:num>=1=1 等级',
  'exp:prog(lv->level;=level*100) 经验槽',
  'max_hp:calc(=100+level*50) 生命上限',
  'hp:num(0..@max_hp)=150 当前生命',
  'spirit_stones:num>=0[灵石]=100 灵石余额',
  'realm:enum(炼气|筑基|金丹)=炼气 境界',
  'is_core:bool=false 核心弟子',
].join(' | ');

describe('P1-7 端到端反空转验证（速写建表 + 紧凑查询 + tolerant_clamp + conformData + 双轨/沙盒）', () => {
  let root: string;
  let projectDir: string;
  let projectId: string;

  const makeCtx = (params: Record<string, unknown>, dir = projectDir): ToolHandlerContext => ({
    params,
    projectDir: dir,
    sessionId: 'test-p1-7',
    abort: new AbortController().signal,
  });

  beforeEach(() => {
    fixture.ipcHandlers.clear();
    fixture.sentEvents.length = 0;
    root = mkdtempSync(path.join(tmpdir(), 'closure-p1-7-'));
    fixture.home = root;
    mkdirSync(path.join(root, '.closure', 'data'), { recursive: true });
    projectDir = path.join(root, 'projects', 'p1-7-cultivation');
    mkdirSync(projectDir, { recursive: true });
    allowPath(projectDir);
    const doc = createEmptyProjectDocument('修仙P1-7测试', 'novel');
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
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('穿透 worldTableDefineHandler(columnsShorthand) → worldTableQueryHandler([schema]) → worldTableMutateHandler(tolerant_clamp + 回放一致)', async () => {
    const defRes = await worldTableDefineHandler(
      makeCtx({
        tableId: 'cultivation_panel',
        name: '修仙面板',
        category: 'system_panel',
        mode: 'singleton_kv',
        columnsShorthand: SHORTHAND,
        rows: [
          {
            rowKey: 'hero',
            values: {
              cultivator: '林舟',
              level: 1,
              exp: 0,
              hp: 100,
              spirit_stones: 100,
              realm: '炼气',
              is_core: 'false',
            },
          },
        ],
      }),
    );
    expect(defRes.metadata?.ok).toBe(true);

    // 1. worldTableQueryHandler 输出包含 [schema] 紧凑速写行
    const querySingle = await worldTableQueryHandler(makeCtx({ tableId: 'cultivation_panel' }));
    expect(querySingle.metadata?.ok).toBe(true);
    expect(querySingle.output).toContain('[schema]');
    expect(querySingle.output).toContain('hp:num(0..@max_hp)');
    expect(querySingle.output).toContain('spirit_stones:currency[灵石]');
    expect(querySingle.output).toContain('is_core:bool');

    const queryAll = await worldTableQueryHandler(makeCtx({}));
    expect(queryAll.output).toContain('[schema]');

    // 2. worldTableMutateHandler 单批混合：越界 Clamp + 货币透支硬拒 + 经验升级
    const mutRes = await worldTableMutateHandler(
      makeCtx({
        tableId: 'cultivation_panel',
        storyTime: 10,
        ops: [
          { op: 'add', column: 'hp', amount: 999 },
          { op: 'subtract', column: 'spirit_stones', amount: 9999 },
          { op: 'advance_exp', expColumn: 'exp', expDelta: 150 },
        ],
      }),
    );
    expect(mutRes.metadata?.ok).toBe(true);
    expect(mutRes.metadata?.committed).toBe(true);
    expect(mutRes.metadata?.partial).toBe(true);
    expect((mutRes.metadata?.clampedCells as unknown[])?.length).toBeGreaterThanOrEqual(1);
    expect((mutRes.metadata?.rejectedOps as Array<{ opIndex: number }>)?.[0]?.opIndex).toBe(1);

    const live = getCustomWorldTable(projectId, 'cultivation_panel')!;
    expect(live.rows[0]!.values.hp).toBe(150);
    expect(live.rows[0]!.values.spirit_stones).toBe(100);
    expect(live.rows[0]!.values.level).toBe(2);
    expect(live.rows[0]!.values.exp).toBe(50);
    expect(live.rows[0]!.values.max_hp).toBe(200);

    // 3. 验证 closure_world_custom_delta.op_json 仅落盘 2 条 appliedOps，且时点投影与实时行完全一致
    const deltaRow = getDb()
      .prepare(
        'SELECT op_json FROM closure_world_custom_delta WHERE project_id = ? AND table_id = ? ORDER BY rowid DESC LIMIT 1',
      )
      .get(projectId, 'cultivation_panel') as { op_json: string };
    const envelope = JSON.parse(deltaRow.op_json) as { ops: Array<{ op: string }> };
    expect(envelope.ops).toHaveLength(2);
    expect(envelope.ops.map((o) => o.op)).toEqual(['add', 'advance_exp']);

    const asOf = projectCustomWorldTableAtStoryTime(projectId, 'cultivation_panel', 10)!;
    expect(asOf.rows).toEqual(live.rows);

    // 4. strict: true 显式切回整批严拒
    const strictRes = await worldTableMutateHandler(
      makeCtx({
        tableId: 'cultivation_panel',
        storyTime: 11,
        strict: true,
        ops: [
          { op: 'add', column: 'hp', amount: 999 },
          { op: 'advance_exp', expColumn: 'exp', expDelta: 10 },
        ],
      }),
    );
    expect(strictRes.metadata?.ok).toBe(false);
    expect(strictRes.metadata?.committed).toBe(false);
  });

  it('upsertCustomWorldTable 改表结构自动跑 conformTableRowsToDef 并落可回滚 source=schema_conform delta', async () => {
    await worldTableDefineHandler(
      makeCtx({
        tableId: 'cultivation_panel',
        name: '修仙面板',
        category: 'system_panel',
        mode: 'singleton_kv',
        columnsShorthand: SHORTHAND,
        rows: [
          {
            rowKey: 'hero',
            values: {
              cultivator: '林舟',
              level: 2,
              exp: 50,
              hp: 200,
              spirit_stones: 100,
              realm: '炼气',
              is_core: 'true',
            },
          },
        ],
      }),
    );

    // 缩紧 max_hp 公式、新增 aura 列、删除枚举项 '炼气'、删除 is_core 列
    const updated = upsertCustomWorldTable(projectId, {
      tableId: 'cultivation_panel',
      schemaVersion: 2,
      name: '修仙面板',
      category: 'system_panel',
      mode: 'singleton_kv',
      columns: [
        { key: 'cultivator', label: '修士名', type: 'text', defaultValue: '林舟' },
        { key: 'level', label: '等级', type: 'number', min: 1, defaultValue: 1 },
        {
          key: 'exp',
          label: '经验槽',
          type: 'level_progress',
          levelColRef: 'level',
          expPerLevelFormula: 'level * 100',
        },
        { key: 'max_hp', label: '生命上限', type: 'computed_formula', formula: '80 + level * 10' },
        { key: 'hp', label: '当前生命', type: 'bounded_meter', min: 0, maxColRef: 'max_hp' },
        { key: 'spirit_stones', label: '灵石余额', type: 'currency', min: 0, unit: '灵石' },
        {
          key: 'realm',
          label: '境界',
          type: 'enum',
          enumValues: ['筑基', '金丹'],
          defaultValue: '筑基',
        },
        { key: 'aura', label: '灵气', type: 'number', min: 0, defaultValue: 10 },
      ],
    });

    const v = updated.rows[0]!.values;
    expect(v.max_hp).toBe(100);
    expect(v.hp).toBe(100);
    expect(v.realm).toBe('筑基');
    expect(v.aura).toBe(10);
    expect('is_core' in v).toBe(false);

    const conformDelta = updated.recentDeltas.find((d) => d.source === 'schema_conform');
    expect(conformDelta).toBeDefined();
    expect(conformDelta?.deltaRecord.beforeRows[0]?.values.hp).toBe(200);
    expect(conformDelta?.deltaRecord.beforeRows[0]?.values.realm).toBe('炼气');
    expect(conformDelta?.deltaRecord.afterRows[0]?.values.hp).toBe(100);
  });

  it('00000 沙盒与全龄轨成人表仍被 Fail-Closed 拦截，且 IPC 透传 columnsShorthand 与 strict', async () => {
    registerWorldIpc();
    const upsertIpc = fixture.ipcHandlers.get('world:custom-table-upsert')!;
    const mutateIpc = fixture.ipcHandlers.get('world:custom-table-mutate')!;

    const mainFrame = { isDestroyed: () => false };
    const mainEvent = {
      sender: { id: 1, mainFrame, isDestroyed: () => false },
      senderFrame: mainFrame,
    };

    // 1. IPC 透传 columnsShorthand & strict
    const created = (await upsertIpc(mainEvent, {
      projectId,
      schema: {
        tableId: 'ipc_shorthand_tbl',
        name: 'IPC速写表',
        category: 'system_panel',
        mode: 'singleton_kv',
      },
      columnsShorthand: 'hp:num(0..50)=30 生命 | gold:currency[金币]=20 金币',
      rows: [{ rowKey: 'main', values: { hp: 30, gold: 20 } }],
    })) as { tableId: string; def: { columns: unknown[] } };
    expect(created.tableId).toBe('ipc_shorthand_tbl');
    expect(created.def.columns).toHaveLength(2);

    const strictMut = (await mutateIpc(mainEvent, {
      projectId,
      tableId: 'ipc_shorthand_tbl',
      strict: true,
      op: { op: 'add', column: 'hp', amount: 100 },
    })) as { ok: boolean };
    expect(strictMut.ok).toBe(false);

    // 2. 00000 沙盒拒绝写入
    const sandboxDir = path.join(root, 'showcase-sandbox', 'magical-girl-rice-shower');
    mkdirSync(sandboxDir, { recursive: true });
    allowPath(sandboxDir);
    const sbDoc = createEmptyProjectDocument('示范书', 'novel');
    saveProject(sandboxDir, sbDoc);
    ensureProject({
      name: sbDoc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(sandboxDir),
      path: path.resolve(sandboxDir),
    });
    const sbRes = await worldTableDefineHandler(
      makeCtx(
        {
          tableId: 'sb_tbl',
          name: '沙盒表',
          category: 'system_panel',
          mode: 'singleton_kv',
          columnsShorthand: 'hp:num(0..100)=50 生命',
        },
        sandboxDir,
      ),
    );
    expect(sbRes.metadata?.ok).toBe(false);

    // 3. 全龄轨（默认 allowAdult=false）拒绝定义 R18/成人表及顶层 columnsShorthand 注入成人列
    const adultRes = await worldTableDefineHandler(
      makeCtx({
        tableId: 'r18_adult_table',
        name: 'R18 成人表',
        category: 'system_panel',
        mode: 'singleton_kv',
        columnsShorthand: 'hp:num(0..100)=50 生命',
      }),
    );
    expect(adultRes.metadata?.ok).toBe(false);
    expect(adultRes.metadata?.reason).toBe('dual-track-isolated');

    await expect(
      upsertIpc(mainEvent, {
        projectId,
        schema: {
          tableId: 'clean_name_tbl',
          name: '常规面板',
          category: 'system_panel',
          mode: 'singleton_kv',
        },
        columnsShorthand: 'hp:num(0..100)=50 生命 | r18_meter:num(0..100)=0 R18 受限指标',
      }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);

    await expect(
      upsertIpc(mainEvent, {
        projectId,
        schema: {
          tableId: 'clean_name_tbl_2',
          name: '常规面板2',
          category: 'system_panel',
          mode: 'singleton_kv',
          columns: [
            {
              key: 'mood',
              label: '状态',
              type: 'enum',
              enumValues: ['正常', 'R18限制'],
            },
          ],
        },
      }),
    ).rejects.toThrow(/dual-track-adult-table-denied/);
  });
});
