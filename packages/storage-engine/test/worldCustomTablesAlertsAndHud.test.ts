import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isAscendingRiskColumn,
  renderCustomTableInline,
  resolveCustomTableRowDisplayLabel,
  type CustomTableRow,
  type CustomWorldTableDef,
  type CustomWorldTableDefInput,
} from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({ home: '' }));

vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const homedir = () => fixture.home || actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

import { closeDb } from '../src/db';
import { ensureProject } from '../src/db/projectRepository';
import { resetSqliteVecState } from '../src/db/sqliteVecLoader';
import {
  summarizeCustomWorldTablesForRadar,
  upsertCustomWorldTable,
} from '../src/db/worldCustomTablesRepository';

const ASH_LEDGER_DEF: CustomWorldTableDefInput = {
  tableId: 'ash_ledger',
  schemaVersion: 1,
  name: '魔导兵灰化与前线损耗账本',
  category: 'attribute_sheet',
  mode: 'multi_row',
  columns: [
    { key: 'entity_name', label: '姓名或项目', type: 'text' },
    {
      key: 'true_ash',
      label: '真实灰化刻度',
      type: 'bounded_meter',
      min: 0,
      max: 100,
      unit: '%',
    },
    {
      key: 'reported_ash',
      label: '体检单申报刻度',
      type: 'bounded_meter',
      min: 0,
      max: 100,
      unit: '%',
    },
    {
      key: 'reserve_rations',
      label: '前线口粮',
      type: 'bounded_meter',
      min: 0,
      max: 100,
      unit: '份',
    },
    {
      key: 'med_kits',
      label: '急救包',
      type: 'currency',
      min: 0,
      max: 20,
      unit: '套',
    },
  ],
  inlineRender: {
    fullTemplate: '【{{tableName}}】\n{{rows}}',
    compactDeltaTemplate: '[灰化账] {{delta}}',
    omitZeroOrEmpty: true,
  },
};

const ASH_LEDGER_ROWS: CustomTableRow[] = [
  {
    rowKey: 'irina',
    values: {
      entity_name: '伊琳娜·扎列夫斯卡（长机）',
      true_ash: 89.4,
      reported_ash: 62,
      reserve_rations: 50,
      med_kits: 8,
    },
  },
  {
    rowKey: 'mira',
    values: {
      entity_name: '米拉·科瓦尔（候补/机械）',
      true_ash: 12,
      reported_ash: 12,
      reserve_rations: 15,
    },
  },
  {
    rowKey: 'squad47_supply',
    values: {
      entity_name: '第47残煤中队前线总库',
      true_ash: 0,
      reported_ash: 0,
      reserve_rations: 0,
    },
  },
  {
    rowKey: 'overloaded_unit',
    values: {
      entity_name: '报废试验机',
      true_ash: 100,
      reported_ash: 100,
      reserve_rations: 80,
    },
  },
];

describe('UI-5-01 & UI-5-02: HUD inline preview numeric zero, rowId hiding & risk alert attribution', () => {
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;

  beforeEach(() => {
    fixture.home = mkdtempSync(path.join(tmpdir(), 'closure-wt-alerts-'));
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = fixture.home;
    process.env.USERPROFILE = fixture.home;
    resetSqliteVecState();
  });

  afterEach(() => {
    try {
      closeDb();
    } catch {
      // ignore if unopened
    }
    resetSqliteVecState();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (fixture.home) {
      rmSync(fixture.home, { recursive: true, force: true });
      fixture.home = '';
    }
  });

  it('preserves numeric 0 inside fullTemplate interpolation instead of emitting /14 or bare units (UI-5-01)', () => {
    const def: CustomWorldTableDefInput = {
      tableId: 'quest_progress',
      schemaVersion: 1,
      name: '巡查进度',
      category: 'quest_board',
      mode: 'singleton_kv',
      columns: [
        { key: 'title', label: '任务', type: 'text' },
        { key: 'done', label: '已完成', type: 'number', min: 0, max: 14 },
        { key: 'total', label: '总数', type: 'number', min: 1 },
        { key: 'ash', label: '灰化率', type: 'bounded_meter', min: 0, max: 100, unit: '%' },
        { key: 'rods', label: '燃料棒', type: 'currency', min: 0, unit: '根' },
        { key: 'hidden_bonus', label: '隐藏加成', type: 'number', hiddenWhenZero: true },
        { key: 'note', label: '备注', type: 'text' },
      ],
      inlineRender: {
        fullTemplate:
          '【{{tableName}}】{{title}} | 进度 {{done}}/{{total}} | 灰化 {{ash}} | 燃料 {{rods}}{{hidden_bonus}}{{note}}',
        compactDeltaTemplate: '[进度] {{delta}}',
        omitZeroOrEmpty: true,
      },
    };

    const rendered = renderCustomTableInline(
      def,
      [
        {
          rowKey: 'main',
          values: {
            title: '残煤校准',
            done: 0,
            total: 14,
            ash: 0,
            rods: 0,
            hidden_bonus: 0,
            note: '',
          },
        },
      ],
      undefined,
      'full',
    );

    expect(rendered).toContain('进度 0/14');
    expect(rendered).not.toContain('进度 /14');
    expect(rendered).toContain('灰化 0%');
    expect(rendered).toContain('燃料 0根');
    expect(rendered).not.toContain('隐藏加成');
  });

  it('omits raw ASCII rowKey prefix when a human-readable row label column is already rendered (UI-5-02A)', () => {
    const rendered = renderCustomTableInline(ASH_LEDGER_DEF, ASH_LEDGER_ROWS, undefined, 'full');
    expect(rendered).toContain('姓名或项目：伊琳娜·扎列夫斯卡（长机）');
    expect(rendered).toContain('姓名或项目：米拉·科瓦尔（候补/机械）');
    expect(rendered).toContain('姓名或项目：第47残煤中队前线总库');
    expect(rendered).not.toContain('irina —');
    expect(rendered).not.toContain('mira —');
    expect(rendered).not.toContain('squad47_supply —');

    // Numeric-only rows with no human label column still fall back cleanly to rowKey
    const unlabeledDef: CustomWorldTableDefInput = {
      tableId: 'raw_counters',
      schemaVersion: 1,
      name: '计数表',
      category: 'rule_tracker',
      mode: 'multi_row',
      columns: [{ key: 'count', label: '数值', type: 'number' }],
    };
    const unlabeledRendered = renderCustomTableInline(
      unlabeledDef,
      [{ rowKey: 'slot_a', values: { count: 7 } }],
      undefined,
      'full',
    );
    expect(unlabeledRendered).toContain('slot_a — 数值：7');

    // Display label helper prioritizes human text column over tech id slug
    const defWithTechId = {
      primaryKeyColumn: 'entity_id',
      columns: [
        { key: 'entity_id', label: 'ID', type: 'text' },
        { key: 'entity_name', label: '姓名或项目', type: 'text' },
      ],
    } as Pick<CustomWorldTableDef, 'columns' | 'primaryKeyColumn'>;
    expect(
      resolveCustomTableRowDisplayLabel(defWithTechId, {
        rowKey: 'irina',
        values: { entity_id: 'char_irina', entity_name: '伊琳娜' },
      }),
    ).toBe('伊琳娜');
  });

  it('classifies ascending-risk columns accurately without matching false substrings like cash/upload', () => {
    expect(isAscendingRiskColumn({ key: 'true_ash', label: '真实灰化刻度' })).toBe(true);
    expect(isAscendingRiskColumn({ key: 'reported_ash', label: '体检单申报刻度' })).toBe(true);
    expect(isAscendingRiskColumn({ key: 'heatLevel', label: '炉温' })).toBe(true);
    expect(isAscendingRiskColumn({ key: 'corruption', label: '污染度' })).toBe(true);
    expect(isAscendingRiskColumn({ key: 'cash', label: '现金' })).toBe(false);
    expect(isAscendingRiskColumn({ key: 'upload_quota', label: '上传配额' })).toBe(false);
    expect(isAscendingRiskColumn({ key: 'reserve_rations', label: '前线口粮' })).toBe(false);
  });

  it('attributes multi-row bottleneck alerts to the row label, handles ascending-risk gauges, and ignores empty cells (UI-5-02B)', () => {
    const projDir = path.join(fixture.home, 'proj-ash-ledger');
    const projectId = ensureProject({
      name: '灰化测试书',
      type: 'novel',
      localFingerprint: projDir,
      path: projDir,
    }).projectId;
    upsertCustomWorldTable(projectId, ASH_LEDGER_DEF, ASH_LEDGER_ROWS);

    const radar = summarizeCustomWorldTablesForRadar(projectId);
    const list = radar.resourceBottlenecks;

    // Ascending-risk high alerts: Irina 89.4% -> 接近上限, overloaded_unit 100% -> 已触及上限
    expect(list.find((b) => b.rowKey === 'irina' && b.column === 'true_ash')).toMatchObject({
      label: '伊琳娜·扎列夫斯卡（长机） · 真实灰化刻度',
      reason: '接近上限 (89.4/100)',
    });
    expect(
      list.find((b) => b.rowKey === 'overloaded_unit' && b.column === 'true_ash'),
    ).toMatchObject({
      label: '报废试验机 · 真实灰化刻度',
      reason: '已触及上限 (>= 100)',
    });

    // Ascending-risk safe low values (12% on Mira, 0% on supply warehouse) MUST NOT fire 低余量 or 已耗尽
    expect(list.some((b) => b.rowKey === 'mira' && b.column === 'true_ash')).toBe(false);
    expect(list.some((b) => b.rowKey === 'mira' && b.column === 'reported_ash')).toBe(false);
    expect(list.some((b) => b.rowKey === 'squad47_supply' && b.column === 'true_ash')).toBe(false);
    expect(list.some((b) => b.rowKey === 'squad47_supply' && b.column === 'reported_ash')).toBe(
      false,
    );

    // Normal depleting gauges keep low/depleted alerts WITH row label attribution
    expect(list.find((b) => b.rowKey === 'mira' && b.column === 'reserve_rations')).toMatchObject({
      label: '米拉·科瓦尔（候补/机械） · 前线口粮',
      reason: '低余量 (15/100)',
    });
    expect(
      list.find((b) => b.rowKey === 'squad47_supply' && b.column === 'reserve_rations'),
    ).toMatchObject({
      label: '第47残煤中队前线总库 · 前线口粮',
      reason: '已耗尽 (<= 0)',
    });

    // Missing/undefined/null currency cell (med_kits on mira & squad47_supply) MUST NOT fire 已耗尽
    expect(list.some((b) => b.column === 'med_kits')).toBe(false);

    // Prompt text reflects row attribution clearly
    expect(radar.promptText).toContain(
      '伊琳娜·扎列夫斯卡（长机） · 真实灰化刻度 接近上限 (89.4/100)',
    );
  });
});
