import { describe, expect, it } from 'vitest';
import {
  applyCustomTableMutation,
  customTableDeltaRecordSchema,
  customTableOpSchema,
  customWorldTableDefSchema,
  evaluateSafeAssertion,
  evaluateSafeFormula,
  extractFormulaDependencies,
  recommendCustomTableRenderMode,
  renderCustomTableInline,
  type CustomTableRow,
  type CustomWorldTableDefInput,
} from '../src';

function makeAttributeSystemTable(): CustomWorldTableDefInput {
  return {
    tableId: 'tbl-player-hud',
    schemaVersion: 1,
    name: '修仙宿主面板',
    category: 'system_panel',
    mode: 'singleton_kv',
    ownerSubjectId: 'char-lin',
    columns: [
      { key: 'level', label: '境界等级', type: 'number', min: 1, defaultValue: 1 },
      {
        key: 'exp',
        label: '修为进度',
        type: 'level_progress',
        levelColRef: 'level',
        levelThresholds: [100, 200, 500],
        maxLevel: 4,
        overflowCarry: true,
        defaultValue: 0,
      },
      {
        key: 'spirit_stones',
        label: '灵石',
        type: 'currency',
        unit: '枚',
        min: 0,
        defaultValue: 50,
      },
      {
        key: 'hp',
        label: '气血',
        type: 'bounded_meter',
        min: 0,
        maxColRef: 'max_hp',
        defaultValue: 100,
      },
      {
        key: 'max_hp',
        label: '气血上限',
        type: 'computed_formula',
        formula: '100 + (level - 1) * 50',
      },
      {
        key: 'combat_power',
        label: '综合战力',
        type: 'computed_formula',
        formula: 'floor(max_hp * 1.5) + level * 20',
      },
      {
        key: 'escape_cd',
        label: '遁符冷却',
        type: 'cooldown_timer',
        min: 0,
        cooldownUnit: '章',
        defaultValue: 0,
      },
      {
        key: 'secret_realm_unlocked',
        label: '秘境权限',
        type: 'enum',
        enumValues: ['locked', 'unlocked'],
        defaultValue: 'locked',
      },
      { key: 'secret_entry_count', label: '秘境进入次数', type: 'number', min: 0, defaultValue: 0 },
    ],
    invariants: [
      { kind: 'min', column: 'spirit_stones', min: 0 },
      { kind: 'cooldown_ready', column: 'escape_cd', watchedColumns: ['hp'] },
      {
        kind: 'requireUnlockedCol',
        column: 'secret_entry_count',
        unlockedCol: 'secret_realm_unlocked',
        expectedValue: 'unlocked',
      },
    ],
    inlineRender: {
      fullTemplate: '【{{tableName}}】\n{{rows}}',
      compactDeltaTemplate: '【系统提示】{{delta}}',
      omitZeroOrEmpty: true,
    },
  };
}

describe('M6 evaluateSafeFormula / evaluateSafeAssertion 安全 AST 求值', () => {
  it('支持四则运算、括号、负数、min/max/floor/ceil/round 与列引用', () => {
    expect(evaluateSafeFormula('100 + (level - 1) * 50', { level: 3 })).toBe(200);
    expect(evaluateSafeFormula('floor(max(hp, 10) / 3) + ceil(1.2) + round(2.6)', { hp: 25 })).toBe(
      8 + 2 + 3,
    );
    expect(evaluateSafeFormula('-base + min(a, b, c)', { base: 5, a: 9, b: 4, c: 7 })).toBe(-1);
    expect(extractFormulaDependencies('floor(max_hp * 1.5) + level * 20 + level')).toEqual([
      'max_hp',
      'level',
    ]);
  });

  it('严禁代码注入并拒绝非法 token / 除零 / 未知函数 / 错误参数数', () => {
    expect(() => evaluateSafeFormula('process.exit(1)', {})).toThrow();
    expect(() => evaluateSafeFormula('eval("1+1")', {})).toThrow();
    expect(() => evaluateSafeFormula('constructor.constructor("return 1")()', {})).toThrow();
    expect(() => evaluateSafeFormula('10 / zero', { zero: 0 })).toThrow(/除零/);
    expect(() => evaluateSafeFormula('pow(2, 3)', {})).toThrow();
    expect(() => evaluateSafeFormula('floor(1, 2)', {})).toThrow();
  });

  it('支持安全表级断言表达式比较与逻辑组合', () => {
    expect(
      evaluateSafeAssertion('hp <= max_hp && spirit_stones >= 0', {
        hp: 80,
        max_hp: 100,
        spirit_stones: 0,
      }),
    ).toBe(true);
    expect(evaluateSafeAssertion('!(hp > max_hp)', { hp: 120, max_hp: 100 })).toBe(false);
    expect(() => evaluateSafeAssertion('globalThis', {})).toThrow();
  });
});

describe('M6 applyCustomTableMutation（核心数值/系统引擎规则）', () => {
  it('强制 currency min:0 防透支，除非显式 allowDebt:true', () => {
    const def = makeAttributeSystemTable();
    const initial: CustomTableRow[] = [
      {
        rowKey: 'default',
        values: {
          level: 1,
          exp: 0,
          spirit_stones: 30,
          hp: 100,
          escape_cd: 0,
          secret_realm_unlocked: 'locked',
          secret_entry_count: 0,
        },
      },
    ];

    const rejected = applyCustomTableMutation(def, initial, [
      { op: 'subtract', column: 'spirit_stones', amount: 80 },
    ]);
    expect(rejected.ok).toBe(false);
    expect(rejected.applied).toBe(false);
    expect(rejected.violations.some((v) => v.column === 'spirit_stones')).toBe(true);

    const allowed = applyCustomTableMutation(
      def,
      initial,
      [{ op: 'subtract', column: 'spirit_stones', amount: 80, allowDebt: true }],
      { allowDebt: true },
    );
    expect(allowed.ok).toBe(true);
    expect(allowed.applied).toBe(true);
    expect(allowed.rows[0].values.spirit_stones).toBe(-50);
  });

  it('level_progress 自动连升多级与 overflowCarry（含 max_hp / combat_power 公式重算）', () => {
    const def = makeAttributeSystemTable();
    const initial: CustomTableRow[] = [
      {
        rowKey: 'default',
        values: { level: 1, exp: 20, spirit_stones: 50, hp: 100, escape_cd: 0 },
      },
    ];

    // 20 + 350 = 370 exp -> consumes 100 (Lv1->2, left 270) + 200 (Lv2->3, left 70 < 500)
    const leveled = applyCustomTableMutation(def, initial, [
      {
        op: 'advance_exp',
        expColumn: 'exp',
        levelColumn: 'level',
        expDelta: 350,
        overflowCarry: true,
      },
    ]);
    expect(leveled.ok).toBe(true);
    expect(leveled.rows[0].values.level).toBe(3);
    expect(leveled.rows[0].values.exp).toBe(70);
    expect(leveled.rows[0].values.max_hp).toBe(200);
    expect(leveled.rows[0].values.combat_power).toBe(360);

    // Without overflowCarry: residual exp clamped to 0 after level-up
    const noCarry = applyCustomTableMutation(def, initial, [
      {
        op: 'advance_exp',
        expColumn: 'exp',
        levelColumn: 'level',
        expDelta: 150,
        overflowCarry: false,
      },
    ]);
    expect(noCarry.ok).toBe(true);
    expect(noCarry.rows[0].values.level).toBe(2);
    expect(noCarry.rows[0].values.exp).toBe(0);
  });

  it('冷却防呆（cooldown > 0 拒绝受保护变更，tick_cooldown 归零后放行）与解锁守卫', () => {
    const def = makeAttributeSystemTable();
    const rows: CustomTableRow[] = [
      {
        rowKey: 'default',
        values: {
          level: 1,
          exp: 0,
          spirit_stones: 100,
          hp: 60,
          escape_cd: 2,
          secret_realm_unlocked: 'locked',
          secret_entry_count: 0,
        },
      },
    ];

    const blockedByCd = applyCustomTableMutation(def, rows, [
      { op: 'add', column: 'hp', amount: 20 },
    ]);
    expect(blockedByCd.ok).toBe(false);
    expect(blockedByCd.violations.some((v) => v.code === 'COOLDOWN_ACTIVE')).toBe(true);

    const ticked = applyCustomTableMutation(def, rows, [
      { op: 'tick_cooldown', column: 'escape_cd', steps: 2 },
      { op: 'add', column: 'hp', amount: 20 },
    ]);
    expect(ticked.ok).toBe(true);
    expect(ticked.rows[0].values.escape_cd).toBe(0);
    expect(ticked.rows[0].values.hp).toBe(80);

    // Lock / unlock invariant check
    const lockedEntry = applyCustomTableMutation(def, ticked.rows, [
      { op: 'add', column: 'secret_entry_count', amount: 1 },
    ]);
    expect(lockedEntry.ok).toBe(false);

    const unlockedEntry = applyCustomTableMutation(def, ticked.rows, [
      { op: 'unlock', column: 'secret_realm_unlocked', value: 'unlocked' },
      { op: 'add', column: 'secret_entry_count', amount: 1 },
    ]);
    expect(unlockedEntry.ok).toBe(true);
    expect(unlockedEntry.rows[0].values.secret_entry_count).toBe(1);
  });

  it('multi_row 任务板 complete_quest 自动发奖、monotonic 检查与 upgrade_schema 迁移', () => {
    const questDef: CustomWorldTableDefInput = {
      tableId: 'tbl-quests',
      schemaVersion: 1,
      name: '宗门悬赏',
      category: 'quest_board',
      mode: 'multi_row',
      columns: [
        { key: 'title', label: '任务名', type: 'text' },
        {
          key: 'status',
          label: '状态',
          type: 'enum',
          enumValues: ['active', 'completed', 'failed'],
          defaultValue: 'active',
        },
        { key: 'score', label: '功勋', type: 'number', min: 0, defaultValue: 0 },
      ],
      invariants: [{ kind: 'monotonic', column: 'score', direction: 'non_decreasing' }],
    };

    const initial: CustomTableRow[] = [
      { rowKey: 'q-1', values: { title: '清剿妖狼', status: 'active', score: 10 } },
    ];

    const completed = applyCustomTableMutation(
      questDef,
      initial,
      [
        {
          op: 'complete_quest',
          rowKey: 'q-1',
          rewards: [{ column: 'score', amount: 40 }],
        },
        {
          op: 'upsert_row',
          rowKey: 'q-2',
          values: { title: '护送商队', status: 'active', score: 0 },
        },
      ],
      { episodeId: 'ep-4' },
    );
    expect(completed.ok).toBe(true);
    expect(completed.rows.find((r) => r.rowKey === 'q-1')?.values.status).toBe('completed');
    expect(completed.rows.find((r) => r.rowKey === 'q-1')?.values.score).toBe(50);
    expect(completed.deltaRecord).toBeDefined();
    expect(customTableDeltaRecordSchema.parse(completed.deltaRecord).episodeId).toBe('ep-4');

    // Monotonic regression blocked
    const regressed = applyCustomTableMutation(questDef, completed.rows, [
      { op: 'subtract', rowKey: 'q-1', column: 'score', amount: 20 },
    ]);
    expect(regressed.ok).toBe(false);
    expect(regressed.violations.some((v) => v.code === 'INVARIANT_MONOTONIC')).toBe(true);

    // Schema upgrade renames column & adds new column without mutating input rows when dryRun:true
    const snapshot = JSON.stringify(completed.rows);
    const dryUpgrade = applyCustomTableMutation(
      questDef,
      completed.rows,
      [
        {
          op: 'upgrade_schema',
          nextSchemaVersion: 2,
          renameColumns: [{ from: 'score', to: 'merit' }],
          addColumns: [
            {
              key: 'tier',
              label: '评级',
              type: 'enum',
              enumValues: ['C', 'B', 'A'],
              defaultValue: 'B',
            },
          ],
          backfillValues: { tier: 'A' },
        },
      ],
      { dryRun: true },
    );
    expect(dryUpgrade.ok).toBe(true);
    expect(dryUpgrade.applied).toBe(false);
    expect(dryUpgrade.dryRun).toBe(true);
    expect(dryUpgrade.def.schemaVersion).toBe(2);
    expect(dryUpgrade.rows[0].values.merit).toBe(50);
    expect(dryUpgrade.rows[0].values.tier).toBe('A');
    expect(JSON.stringify(completed.rows)).toBe(snapshot);
  });

  it('拒绝循环计算列公式并解析自定义操作 schema', () => {
    const cyclicDef: CustomWorldTableDefInput = {
      tableId: 'tbl-cycle',
      name: '循环测试',
      category: 'attribute_sheet',
      mode: 'singleton_kv',
      columns: [
        { key: 'x', label: 'X', type: 'number', defaultValue: 1 },
        { key: 'a', label: 'A', type: 'computed_formula', formula: 'b + 1' },
        { key: 'b', label: 'B', type: 'computed_formula', formula: 'a + 1' },
      ],
    };
    const directComputed = applyCustomTableMutation(
      cyclicDef,
      [{ rowKey: 'default', values: { x: 1 } }],
      [{ op: 'set', column: 'a', value: 1 }],
    );
    expect(directComputed.ok).toBe(false);
    expect(directComputed.violations.some((v) => v.code === 'COMPUTED_COLUMN_READONLY')).toBe(true);

    const res = applyCustomTableMutation(
      cyclicDef,
      [{ rowKey: 'default', values: { x: 1 } }],
      [{ op: 'set', column: 'x', value: 2 }],
    );
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.code === 'CIRCULAR_FORMULA')).toBe(true);
    expect(customWorldTableDefSchema.parse(cyclicDef).mode).toBe('singleton_kv');
    expect(customTableOpSchema.parse({ op: 'remove_row', rowKey: 'r1' }).op).toBe('remove_row');
  });
});

describe('M6 renderCustomTableInline & 结构化触发判断', () => {
  it('按叙事结构触发点区分 full vs compact 展示（日常一律仅吐 1-2 行提示）', () => {
    expect(recommendCustomTableRenderMode('first_awakening_or_unlock')).toBe('full');
    expect(recommendCustomTableRenderMode('major_breakthrough_or_upgrade')).toBe('full');
    expect(recommendCustomTableRenderMode('structural_arc_boundary')).toBe('full');
    expect(recommendCustomTableRenderMode('routine_delta')).toBe('compact');

    const def = makeAttributeSystemTable();
    const before: CustomTableRow[] = [
      {
        rowKey: 'default',
        values: {
          level: 1,
          exp: 20,
          spirit_stones: 50,
          hp: 100,
          max_hp: 100,
          combat_power: 170,
          escape_cd: 0,
          secret_realm_unlocked: 'locked',
          secret_entry_count: 0,
        },
      },
    ];
    const mutated = applyCustomTableMutation(def, before, [
      { op: 'add', column: 'spirit_stones', amount: 30 },
    ]);

    const compactText = renderCustomTableInline(def, mutated.rows, before, 'compact');
    expect(compactText).toContain('【系统提示】');
    expect(compactText).toContain('灵石+30枚');
    expect(compactText).not.toContain('境界等级');

    // Unchanged rows render empty string in compact mode
    expect(renderCustomTableInline(def, before, before, 'compact')).toBe('');

    const fullText = renderCustomTableInline(def, mutated.rows, before, 'full');
    expect(fullText).toContain('【修仙宿主面板】');
    expect(fullText).toContain('灵石');
    expect(fullText).not.toContain('遁符冷却：0');
  });
});

describe('Wave 8B — CustomWorldTable spatialBinding 区域空间绑定契约', () => {
  it('支持可选 spatialBinding 并保持无 spatialBinding 老表 100% 向后兼容，upgrade_schema 同步重命名引用列', () => {
    const legacyDef = customWorldTableDefSchema.parse(makeAttributeSystemTable());
    expect(legacyDef.spatialBinding).toBeUndefined();

    const spatialTableDef = customWorldTableDefSchema.parse({
      tableId: 'tbl-garrison',
      schemaVersion: 1,
      name: '北境城防驻军表',
      category: 'faction_economy',
      mode: 'multi_row',
      columns: [
        { key: 'loc_ref', label: '据点ID', type: 'text' },
        { key: 'garrison', label: '守军', type: 'number', unit: '人', min: 0 },
        { key: 'tax_rate', label: '税率', type: 'number', unit: '%', min: 0 },
      ],
      spatialBinding: {
        locationColumnKey: 'loc_ref',
        overlayColumnKeys: ['garrison', 'tax_rate'],
        primaryMetricKey: 'garrison',
      },
    });
    expect(spatialTableDef.spatialBinding?.enabled).toBe(true);
    expect(spatialTableDef.spatialBinding?.locationColumnKey).toBe('loc_ref');
    expect(spatialTableDef.spatialBinding?.overlayColumnKeys).toEqual(['garrison', 'tax_rate']);
    expect(spatialTableDef.spatialBinding?.primaryMetricKey).toBe('garrison');

    const upgraded = applyCustomTableMutation(
      spatialTableDef,
      [{ rowKey: 'r1', values: { loc_ref: 'loc-citadel', garrison: 1200, tax_rate: 12 } }],
      [
        {
          op: 'upgrade_schema',
          nextSchemaVersion: 2,
          renameColumns: [
            { from: 'loc_ref', to: 'location_id' },
            { from: 'garrison', to: 'troops' },
          ],
        },
      ],
    );
    expect(upgraded.ok).toBe(true);
    expect(upgraded.def.spatialBinding?.locationColumnKey).toBe('location_id');
    expect(upgraded.def.spatialBinding?.primaryMetricKey).toBe('troops');
    expect(upgraded.def.spatialBinding?.overlayColumnKeys).toEqual(['troops', 'tax_rate']);
  });

  it('Round 22 Micro P2-2: upgrade_schema.renameColumns 遇到恒等重命名 (from === to) 时跳过不清空列数据', () => {
    const def = customWorldTableDefSchema.parse({
      tableId: 'tbl-identity-rename',
      schemaVersion: 1,
      name: '恒等重命名回归测试',
      category: 'attribute_sheet',
      mode: 'multi_row',
      columns: [
        { key: 'loc_ref', label: '据点', type: 'text' },
        { key: 'hp', label: '生命', type: 'number', min: 0 },
        { key: 'mp', label: '灵力', type: 'number', min: 0 },
      ],
      spatialBinding: {
        locationColumnKey: 'loc_ref',
        primaryMetricKey: 'hp',
        overlayColumnKeys: ['hp', 'mp'],
      },
    });
    const rows: CustomTableRow[] = [
      { rowKey: 'hero-1', values: { loc_ref: 'loc-a', hp: 120, mp: 80 } },
      { rowKey: 'hero-2', values: { loc_ref: 'loc-b', hp: 95, mp: 45 } },
    ];

    const upgraded = applyCustomTableMutation(def, rows, [
      {
        op: 'upgrade_schema',
        nextSchemaVersion: 2,
        renameColumns: [
          { from: 'hp', to: 'hp' },
          { from: 'mp', to: 'spirit_mp' },
        ],
      },
    ]);

    expect(upgraded.ok).toBe(true);
    expect(upgraded.applied).toBe(true);
    expect(upgraded.def.schemaVersion).toBe(2);
    expect(upgraded.def.columns.map((c) => c.key)).toEqual(['loc_ref', 'hp', 'spirit_mp']);
    expect(upgraded.def.spatialBinding?.primaryMetricKey).toBe('hp');
    expect(upgraded.def.spatialBinding?.overlayColumnKeys).toEqual(['hp', 'spirit_mp']);
    expect(upgraded.rows[0].values).toEqual({ loc_ref: 'loc-a', hp: 120, spirit_mp: 80 });
    expect(upgraded.rows[1].values).toEqual({ loc_ref: 'loc-b', hp: 95, spirit_mp: 45 });
  });

  it('Round 22 P2 #7: upgrade_schema.renameColumns 支持快照交换/链式重命名并拒绝目标键冲突与重复映射', () => {
    const def = customWorldTableDefSchema.parse({
      tableId: 'tbl-swap-chain-rename',
      schemaVersion: 1,
      name: '交换与链式重命名测试',
      category: 'attribute_sheet',
      mode: 'multi_row',
      columns: [
        { key: 'a', label: 'A', type: 'number' },
        { key: 'b', label: 'B', type: 'number' },
      ],
      spatialBinding: {
        locationColumnKey: 'a',
        primaryMetricKey: 'b',
        overlayColumnKeys: ['a', 'b'],
      },
    });
    const rows: CustomTableRow[] = [
      { rowKey: 'r1', values: { a: 10, b: 20 } },
      { rowKey: 'r2', values: { a: 30, b: 40 } },
    ];

    // 1. Swap rename (a -> b, b -> a) preserves both values without clobbering
    const swapped = applyCustomTableMutation(def, rows, [
      {
        op: 'upgrade_schema',
        nextSchemaVersion: 2,
        renameColumns: [
          { from: 'a', to: 'b' },
          { from: 'b', to: 'a' },
        ],
      },
    ]);
    expect(swapped.ok).toBe(true);
    expect(swapped.def.columns.map((c) => c.key)).toEqual(['b', 'a']);
    expect(swapped.def.spatialBinding?.locationColumnKey).toBe('b');
    expect(swapped.def.spatialBinding?.primaryMetricKey).toBe('a');
    expect(swapped.def.spatialBinding?.overlayColumnKeys).toEqual(['b', 'a']);
    expect(swapped.rows[0].values).toEqual({ b: 10, a: 20 });
    expect(swapped.rows[1].values).toEqual({ b: 30, a: 40 });

    // 2. Chain rename (a -> b, b -> c) maps simultaneously from snapshot without double-renaming a -> c
    const chained = applyCustomTableMutation(def, rows, [
      {
        op: 'upgrade_schema',
        nextSchemaVersion: 2,
        renameColumns: [
          { from: 'a', to: 'b' },
          { from: 'b', to: 'c' },
        ],
      },
    ]);
    expect(chained.ok).toBe(true);
    expect(chained.def.columns.map((c) => c.key)).toEqual(['b', 'c']);
    expect(chained.def.spatialBinding?.locationColumnKey).toBe('b');
    expect(chained.def.spatialBinding?.primaryMetricKey).toBe('c');
    expect(chained.def.spatialBinding?.overlayColumnKeys).toEqual(['b', 'c']);
    expect(chained.rows[0].values).toEqual({ b: 10, c: 20 });
    expect(chained.rows[1].values).toEqual({ b: 30, c: 40 });

    // 3. Collision with existing unrenamed column (a -> b when b is not renamed away) is rejected
    const collideExisting = applyCustomTableMutation(def, rows, [
      { op: 'upgrade_schema', nextSchemaVersion: 2, renameColumns: [{ from: 'a', to: 'b' }] },
    ]);
    expect(collideExisting.ok).toBe(false);
    expect(collideExisting.applied).toBe(false);
    expect(collideExisting.violations.some((v) => v.code === 'INVALID_SCHEMA_UPGRADE')).toBe(true);
    expect(collideExisting.rows[0].values).toEqual({ a: 10, b: 20 });

    // 4. Duplicate target (a -> x, b -> x) is rejected
    const dupTarget = applyCustomTableMutation(def, rows, [
      {
        op: 'upgrade_schema',
        nextSchemaVersion: 2,
        renameColumns: [
          { from: 'a', to: 'x' },
          { from: 'b', to: 'x' },
        ],
      },
    ]);
    expect(dupTarget.ok).toBe(false);
    expect(dupTarget.violations.some((v) => v.code === 'INVALID_SCHEMA_UPGRADE')).toBe(true);

    // 5. Duplicate source (a -> x, a -> y) is rejected
    const dupSource = applyCustomTableMutation(def, rows, [
      {
        op: 'upgrade_schema',
        nextSchemaVersion: 2,
        renameColumns: [
          { from: 'a', to: 'x' },
          { from: 'a', to: 'y' },
        ],
      },
    ]);
    expect(dupSource.ok).toBe(false);
    expect(dupSource.violations.some((v) => v.code === 'INVALID_SCHEMA_UPGRADE')).toBe(true);
  });
});
