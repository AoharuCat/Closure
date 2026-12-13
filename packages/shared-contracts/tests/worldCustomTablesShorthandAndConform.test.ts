import { describe, expect, it } from 'vitest';
import {
  applyCustomTableMutation,
  BUILTIN_CUSTOM_TABLE_PRESETS,
  conformTableRowsToDef,
  customWorldTableDefSchema,
  parseTableColumnsShorthand,
  projectTableSchemaShorthand,
  type CustomTableRow,
  type CustomWorldTableDef,
} from '../src/index';

describe('P1-7 紧凑 6 类型 Schema 速写（parseTableColumnsShorthand / projectTableSchemaShorthand）', () => {
  it('支持 6 大紧凑原语并准确编译为 Closure 9 类强类型列', () => {
    const shorthand = [
      'cultivator:str=林舟 修士名!locked',
      'realm:enum(炼气|筑基|金丹)=炼气 大境界',
      'is_awakened:bool=false 是否觉醒',
      'level:num>=1<=99=1 等级',
      'exp:prog(lv->level;=level*100) 经验槽',
      'max_hp:calc(=100+level*50) 生命上限',
      'hp:num(0..@max_hp)=150 当前生命',
      'morale:num(0..100)[%]=80 士气',
      'spirit_stones:num>=0[灵石]=100 灵石余额',
      'debt_cash:currency(debt)[万元]=50 现金流',
      'skill_cd:num:cd[回合]=0 技能冷却',
      'tags:list=初入宗门,剑修 状态标签',
    ].join(' | ');

    const parsed = parseTableColumnsShorthand(shorthand);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const byKey = new Map(parsed.columns.map((c) => [c.key, c]));
    expect(byKey.get('cultivator')).toMatchObject({
      type: 'text',
      label: '修士名',
      defaultValue: '林舟',
      locked: true,
    });
    expect(byKey.get('realm')).toMatchObject({
      type: 'enum',
      enumValues: ['炼气', '筑基', '金丹'],
      defaultValue: '炼气',
    });
    expect(byKey.get('is_awakened')).toMatchObject({
      type: 'enum',
      enumValues: ['true', 'false'],
      defaultValue: 'false',
    });
    expect(byKey.get('level')).toMatchObject({ type: 'number', min: 1, max: 99, defaultValue: 1 });
    expect(byKey.get('exp')).toMatchObject({
      type: 'level_progress',
      levelColRef: 'level',
      expPerLevelFormula: 'level*100',
    });
    expect(byKey.get('max_hp')).toMatchObject({
      type: 'computed_formula',
      formula: '100+level*50',
    });
    expect(byKey.get('hp')).toMatchObject({
      type: 'bounded_meter',
      min: 0,
      maxColRef: 'max_hp',
      defaultValue: 150,
    });
    expect(byKey.get('morale')).toMatchObject({
      type: 'bounded_meter',
      min: 0,
      max: 100,
      unit: '%',
      defaultValue: 80,
    });
    expect(byKey.get('spirit_stones')).toMatchObject({
      type: 'currency',
      min: 0,
      unit: '灵石',
      defaultValue: 100,
    });
    expect(byKey.get('debt_cash')).toMatchObject({
      type: 'currency',
      allowDebt: true,
      unit: '万元',
      defaultValue: 50,
    });
    expect(byKey.get('skill_cd')).toMatchObject({
      type: 'cooldown_timer',
      min: 0,
      cooldownUnit: '回合',
      defaultValue: 0,
    });
    expect(byKey.get('tags')).toMatchObject({
      type: 'tag_list',
      defaultValue: ['初入宗门', '剑修'],
    });
  });

  it('支持 Record 映射与 prog 固定阈值数组，并全部通过 6 套内置预设的无损投影往返', () => {
    const mapParsed = parseTableColumnsShorthand({
      name: 'str 名称',
      progress: 'prog(100,200,500) 经验',
      gold: 'currency[金币]=50 金币',
    });
    expect(mapParsed.ok).toBe(true);
    if (mapParsed.ok) {
      expect(mapParsed.columns[1]).toMatchObject({
        type: 'level_progress',
        levelThresholds: [100, 200, 500],
      });
    }

    for (const preset of BUILTIN_CUSTOM_TABLE_PRESETS) {
      const line = projectTableSchemaShorthand(preset.tableDef);
      expect(line.length).toBeGreaterThan(10);
      const reparsed = parseTableColumnsShorthand(line);
      expect(reparsed.ok).toBe(true);
      if (!reparsed.ok) continue;
      expect(reparsed.columns.map((c) => c.key)).toEqual(preset.tableDef.columns.map((c) => c.key));
      expect(reparsed.columns.map((c) => c.type)).toEqual(
        preset.tableDef.columns.map((c) => c.type),
      );
    }
  });

  it('严守 COLUMN_KEY_RE 与防原型污染，拒绝非法键名/重复键/无效默认值与反向范围', () => {
    const badProto = parseTableColumnsShorthand('__proto__:str 攻击 | constructor:num 攻击');
    expect(badProto.ok).toBe(false);

    const badDup = parseTableColumnsShorthand('hp:num(0..100) | hp:num(0..50)');
    expect(badDup.ok).toBe(false);

    const badBounds = parseTableColumnsShorthand('hp:num(100..10) | rank:enum(A|B)=C');
    expect(badBounds.ok).toBe(false);
    if (!badBounds.ok) {
      expect(badBounds.errors.length).toBeGreaterThanOrEqual(2);
    }
  });
});

describe('P1-7 tolerant_clamp 逐条容错 + 越界钳位 + 硬红线守恒', () => {
  const PANEL_DEF: CustomWorldTableDef = customWorldTableDefSchema.parse({
    tableId: 'cultivation_panel',
    name: '修仙面板',
    category: 'system_panel',
    mode: 'singleton_kv',
    columns: [
      { key: 'level', label: '等级', type: 'number', min: 1, max: 99, defaultValue: 1 },
      {
        key: 'exp',
        label: '经验',
        type: 'level_progress',
        levelColRef: 'level',
        expPerLevelFormula: 'level * 100',
      },
      { key: 'max_hp', label: '生命上限', type: 'computed_formula', formula: '100 + level * 50' },
      { key: 'hp', label: '生命', type: 'bounded_meter', min: 0, maxColRef: 'max_hp' },
      { key: 'spirit_stones', label: '灵石', type: 'currency', min: 0, unit: '灵石' },
      { key: 'skill_cd', label: '冷却', type: 'cooldown_timer', min: 0 },
      { key: 'contribution', label: '贡献', type: 'number', min: 0 },
      { key: 'origin', label: '出身', type: 'text', locked: true },
    ],
    invariants: [{ kind: 'monotonic', column: 'contribution', direction: 'non_decreasing' }],
  });

  const BASE_ROWS: CustomTableRow[] = [
    {
      rowKey: 'hero',
      values: {
        level: 1,
        exp: 0,
        max_hp: 150,
        hp: 100,
        spirit_stones: 80,
        skill_cd: 0,
        contribution: 50,
        origin: '青云宗',
      },
    },
  ];

  it('单批内对 bounded_meter/cooldown_timer/有界 number 自动 Clamp，同时隔离 currency 透支/locked/monotonic 等硬红线', () => {
    const res = applyCustomTableMutation(PANEL_DEF, BASE_ROWS, [
      { op: 'add', column: 'hp', amount: 999 },
      { op: 'subtract', column: 'spirit_stones', amount: 9999 },
      { op: 'set', column: 'origin', value: '魔教' },
      { op: 'subtract', column: 'contribution', amount: 100 },
      { op: 'set', column: 'skill_cd', value: -5 },
      { op: 'advance_exp', expColumn: 'exp', expDelta: 150 },
    ]);

    expect(res.ok).toBe(true);
    expect(res.partial).toBe(true);
    // op 0 (hp clamped to 150), op 4 (skill_cd clamped to 0), op 5 (exp 150 -> lv2, exp 50, max_hp 200)
    expect(res.appliedOps).toHaveLength(3);
    expect(res.deltaRecord?.ops).toHaveLength(3);
    expect(res.rejectedOps).toHaveLength(3);
    expect(res.rejectedOps?.map((r) => r.opIndex)).toEqual([1, 2, 3]);
    expect(res.rejectedOps?.[0]?.violations.some((v) => v.code === 'INSUFFICIENT_CURRENCY')).toBe(
      true,
    );
    expect(res.rejectedOps?.[1]?.violations.some((v) => v.code === 'COLUMN_LOCKED')).toBe(true);
    expect(res.rejectedOps?.[2]?.violations.some((v) => v.code === 'INVARIANT_MONOTONIC')).toBe(
      true,
    );

    expect(res.clampedCells?.some((c) => c.column === 'hp' && c.clampedValue === 150)).toBe(true);
    expect(res.clampedCells?.some((c) => c.column === 'skill_cd' && c.clampedValue === 0)).toBe(
      true,
    );

    const row = res.rows[0]!.values;
    expect(row.hp).toBe(150);
    expect(row.spirit_stones).toBe(80);
    expect(row.origin).toBe('青云宗');
    expect(row.contribution).toBe(50);
    expect(row.skill_cd).toBe(0);
    expect(row.level).toBe(2);
    expect(row.exp).toBe(50);
    expect(row.max_hp).toBe(200);
  });

  it('显式 mutationPolicy=strict 禁用自动钳位并整批原子拒收', () => {
    const strictRes = applyCustomTableMutation(
      PANEL_DEF,
      BASE_ROWS,
      [
        { op: 'add', column: 'hp', amount: 999 },
        { op: 'advance_exp', expColumn: 'exp', expDelta: 150 },
      ],
      { mutationPolicy: 'strict' },
    );
    expect(strictRes.ok).toBe(false);
    expect(strictRes.applied).toBe(false);
    expect(strictRes.rows[0]!.values.hp).toBe(100);
    expect(strictRes.rows[0]!.values.level).toBe(1);
  });

  it('全部 op 命中硬红线时返回 ok:false 且不修改行；单条 op 失败同样附 rejectedOps', () => {
    const res = applyCustomTableMutation(PANEL_DEF, BASE_ROWS, [
      { op: 'subtract', column: 'spirit_stones', amount: 500 },
      { op: 'set', column: 'max_hp', value: 999 },
    ]);
    expect(res.ok).toBe(false);
    expect(res.applied).toBe(false);
    expect(res.rejectedOps).toHaveLength(2);
    expect(res.rows[0]!.values.spirit_stones).toBe(80);

    const singleFail = applyCustomTableMutation(PANEL_DEF, BASE_ROWS, [
      { op: 'subtract', column: 'spirit_stones', amount: 500 },
    ]);
    expect(singleFail.ok).toBe(false);
    expect(singleFail.applied).toBe(false);
    expect(singleFail.rejectedOps).toHaveLength(1);
    expect(singleFail.rejectedOps?.[0]?.opIndex).toBe(0);
    expect(
      singleFail.rejectedOps?.[0]?.violations.some((v) => v.code === 'INSUFFICIENT_CURRENCY'),
    ).toBe(true);
  });

  it('同桌修改他列时，tolerant_clamp 绝不改写 locked 有界列', () => {
    const lockedDef = customWorldTableDefSchema.parse({
      tableId: 'locked_meter_tbl',
      name: '锁定列测试',
      category: 'system_panel',
      mode: 'singleton_kv',
      columns: [
        { key: 'hp', label: '生命', type: 'bounded_meter', min: 0, max: 100 },
        { key: 'seal', label: '封印槽', type: 'bounded_meter', min: 0, max: 100, locked: true },
      ],
    });
    const rows: CustomTableRow[] = [{ rowKey: 'hero', values: { hp: 50, seal: 120 } }];
    // 修改 hp 时不应静默钳位 locked 的 seal 列（仍由不变量暴露违规或保持原值不被悄悄改写）
    const res = applyCustomTableMutation(lockedDef, rows, [
      { op: 'add', column: 'hp', amount: 10 },
    ]);
    expect(res.clampedCells ?? []).toEqual([]);
    expect(res.rows[0]!.values.seal).toBe(120);
  });
});

describe('P1-7 conformTableRowsToDef 存量行自动对齐', () => {
  it('无损补默认列、安全转类型、缩紧公式上限钳位、回退失效枚举、移除已删列并重算公式', () => {
    const nextDef = customWorldTableDefSchema.parse({
      tableId: 'hero_panel',
      name: '主角面板',
      category: 'system_panel',
      mode: 'singleton_kv',
      columns: [
        { key: 'level', label: '等级', type: 'number', min: 1, max: 10, defaultValue: 1 },
        { key: 'max_hp', label: '生命上限', type: 'computed_formula', formula: '50 + level * 20' },
        { key: 'hp', label: '生命', type: 'bounded_meter', min: 0, maxColRef: 'max_hp' },
        {
          key: 'realm',
          label: '境界',
          type: 'enum',
          enumValues: ['筑基', '金丹'],
          defaultValue: '筑基',
        },
        { key: 'tags', label: '标签', type: 'tag_list', defaultValue: [] },
        { key: 'aura', label: '灵气', type: 'number', min: 0, defaultValue: 10 },
      ],
    });

    const legacyRows: CustomTableRow[] = [
      {
        rowKey: 'hero',
        values: {
          level: '5',
          hp: 999,
          realm: '炼气',
          tags: '剑修,外门',
          legacy_deleted: 'obsolete',
        },
      },
    ];

    const conformed = conformTableRowsToDef(nextDef, legacyRows, { pruneRemovedColumns: true });
    expect(conformed.changed).toBe(true);
    const v = conformed.rows[0]!.values;
    expect(v.level).toBe(5);
    expect(v.max_hp).toBe(150);
    expect(v.hp).toBe(150);
    expect(v.realm).toBe('筑基');
    expect(v.tags).toEqual(['剑修', '外门']);
    expect(v.aura).toBe(10);
    expect('legacy_deleted' in v).toBe(false);

    const kinds = new Set(conformed.adjustments.map((a) => a.kind));
    expect(kinds.has('pruned_removed')).toBe(true);
    expect(kinds.has('filled_default')).toBe(true);
    expect(kinds.has('coerced_type')).toBe(true);
    expect(kinds.has('fallback_enum')).toBe(true);
    expect(kinds.has('clamped_bound')).toBe(true);
  });
});
