import { describe, expect, it } from 'vitest';
import {
  MAX_LEVEL_UPS_PER_OP,
  applyCustomTableMutation,
  customTableOpSchema,
  type CustomTableRow,
  type CustomWorldTableDefInput,
} from '../src';

describe('Round 24 Micro P1-4: advance_exp loop guards & formula error handling', () => {
  it('stops cleanly past levelThresholds end when maxLevel is omitted (isLevelProgressObject)', () => {
    const def: CustomWorldTableDefInput = {
      tableId: 'tbl-thresholds-no-max',
      name: '无上限阈值表',
      category: 'system_panel',
      mode: 'singleton_kv',
      columns: [
        {
          key: 'progress',
          label: '修为',
          type: 'level_progress',
          levelThresholds: [100, 200],
          overflowCarry: true,
        },
      ],
    };
    const rows: CustomTableRow[] = [
      { rowKey: 'main', values: { progress: { level: 1, exp: 0, nextLevelExp: 100 } } },
    ];

    const res = applyCustomTableMutation(def, rows, [
      { op: 'advance_exp', expColumn: 'progress', expDelta: 10_000 },
    ]);
    expect(res.ok).toBe(true);
    expect(res.rows[0].values.progress).toEqual({ level: 3, exp: 9_700 });
  });

  it('rejects IEEE-754 non-convergent float64 exp subtraction in both object and scalar branches', () => {
    const objDef: CustomWorldTableDefInput = {
      tableId: 'tbl-float64-obj',
      name: '对象大数防死循环',
      category: 'system_panel',
      mode: 'singleton_kv',
      columns: [{ key: 'progress', label: '修为', type: 'level_progress', overflowCarry: true }],
    };
    const objRes = applyCustomTableMutation(
      objDef,
      [{ rowKey: 'main', values: { progress: { level: 1, exp: 0, nextLevelExp: 100 } } }],
      [{ op: 'advance_exp', expColumn: 'progress', expDelta: 1e20 }],
    );
    expect(objRes.ok).toBe(false);
    expect(objRes.applied).toBe(false);
    expect(objRes.violations.some((v) => v.code === 'EXP_ADVANCE_NON_CONVERGENT')).toBe(true);

    const scalarDef: CustomWorldTableDefInput = {
      tableId: 'tbl-float64-scalar',
      name: '标量大数防死循环',
      category: 'system_panel',
      mode: 'singleton_kv',
      columns: [
        { key: 'level', label: '等级', type: 'number', min: 1, defaultValue: 1 },
        {
          key: 'exp',
          label: '经验',
          type: 'level_progress',
          levelColRef: 'level',
          expPerLevelFormula: '100',
          overflowCarry: true,
        },
      ],
    };
    const scalarRes = applyCustomTableMutation(
      scalarDef,
      [{ rowKey: 'main', values: { level: 1, exp: 0 } }],
      [{ op: 'advance_exp', expColumn: 'exp', expDelta: 1e20 }],
    );
    expect(scalarRes.ok).toBe(false);
    expect(scalarRes.violations.some((v) => v.code === 'EXP_ADVANCE_NON_CONVERGENT')).toBe(true);
  });

  it('rejects advance_exp exceeding MAX_LEVEL_UPS_PER_OP in both branches', () => {
    const scalarDef: CustomWorldTableDefInput = {
      tableId: 'tbl-max-iter-scalar',
      name: '迭代上限测试',
      category: 'system_panel',
      mode: 'singleton_kv',
      columns: [
        { key: 'level', label: '等级', type: 'number', min: 1, defaultValue: 1 },
        {
          key: 'exp',
          label: '经验',
          type: 'level_progress',
          levelColRef: 'level',
          expPerLevelFormula: '10',
          overflowCarry: true,
        },
      ],
    };
    const scalarRes = applyCustomTableMutation(
      scalarDef,
      [{ rowKey: 'main', values: { level: 1, exp: 0 } }],
      [{ op: 'advance_exp', expColumn: 'exp', expDelta: (MAX_LEVEL_UPS_PER_OP + 5) * 10 }],
    );
    expect(scalarRes.ok).toBe(false);
    expect(scalarRes.violations.some((v) => v.code === 'EXP_LEVEL_UP_LIMIT_EXCEEDED')).toBe(true);

    const objDef: CustomWorldTableDefInput = {
      tableId: 'tbl-max-iter-obj',
      name: '对象迭代上限测试',
      category: 'system_panel',
      mode: 'singleton_kv',
      columns: [{ key: 'progress', label: '修为', type: 'level_progress', overflowCarry: true }],
    };
    const objRes = applyCustomTableMutation(
      objDef,
      [{ rowKey: 'main', values: { progress: { level: 1, exp: 0, nextLevelExp: 10 } } }],
      [{ op: 'advance_exp', expColumn: 'progress', expDelta: (MAX_LEVEL_UPS_PER_OP + 5) * 10 }],
    );
    expect(objRes.ok).toBe(false);
    expect(objRes.violations.some((v) => v.code === 'EXP_LEVEL_UP_LIMIT_EXCEEDED')).toBe(true);
  });

  it('returns TableMutationViolation instead of throwing on invalid/non-positive expPerLevelFormula', () => {
    const brokenFormulaDef: CustomWorldTableDefInput = {
      tableId: 'tbl-broken-exp-formula',
      name: '错误公式测试',
      category: 'system_panel',
      mode: 'singleton_kv',
      columns: [
        { key: 'level', label: '等级', type: 'number', min: 1, defaultValue: 1 },
        {
          key: 'exp',
          label: '经验',
          type: 'level_progress',
          levelColRef: 'level',
          expPerLevelFormula: '100 / (level - 1)',
        },
      ],
    };
    const divZeroRes = applyCustomTableMutation(
      brokenFormulaDef,
      [{ rowKey: 'main', values: { level: 1, exp: 0 } }],
      [{ op: 'advance_exp', expColumn: 'exp', expDelta: 50 }],
    );
    expect(divZeroRes.ok).toBe(false);
    expect(divZeroRes.violations.some((v) => v.code === 'FORMULA_EVAL_ERROR')).toBe(true);

    const zeroThresholdDef: CustomWorldTableDefInput = {
      tableId: 'tbl-zero-threshold',
      name: '非正阈值测试',
      category: 'system_panel',
      mode: 'singleton_kv',
      columns: [
        { key: 'level', label: '等级', type: 'number', min: 1, defaultValue: 1 },
        {
          key: 'exp',
          label: '经验',
          type: 'level_progress',
          levelColRef: 'level',
          expPerLevelFormula: '10 - level * 10',
        },
      ],
    };
    const zeroRes = applyCustomTableMutation(
      zeroThresholdDef,
      [{ rowKey: 'main', values: { level: 1, exp: 0 } }],
      [{ op: 'advance_exp', expColumn: 'exp', expDelta: 100 }],
    );
    expect(zeroRes.ok).toBe(false);
    expect(zeroRes.violations.some((v) => v.code === 'INVALID_EXP_THRESHOLD')).toBe(true);
  });
});

describe('Round 24 Micro P2-3: upgrade_schema identifier validation, empty-table guard, and reference integrity', () => {
  function makeLinkedDef(): CustomWorldTableDefInput {
    return {
      tableId: 'tbl-linked',
      schemaVersion: 1,
      name: '联动契约表',
      category: 'system_panel',
      mode: 'singleton_kv',
      columns: [
        { key: 'level', label: '等级', type: 'number', min: 1, defaultValue: 1 },
        {
          key: 'exp',
          label: '经验',
          type: 'level_progress',
          levelColRef: 'level',
          expPerLevelFormula: 'level * base_req',
          defaultValue: 0,
        },
        { key: 'base_req', label: '基础阈值', type: 'number', min: 10, defaultValue: 100 },
        {
          key: 'hp',
          label: '气血',
          type: 'bounded_meter',
          min: 0,
          maxColRef: 'max_hp',
          defaultValue: 80,
        },
        { key: 'max_hp', label: '气血上限', type: 'computed_formula', formula: '100 + level * 50' },
        { key: 'cd', label: '冷却', type: 'cooldown_timer', min: 0, defaultValue: 0 },
        {
          key: 'unlocked',
          label: '解锁态',
          type: 'enum',
          enumValues: ['no', 'yes'],
          defaultValue: 'yes',
        },
        { key: 'secret_val', label: '秘术值', type: 'number', min: 0, defaultValue: 1 },
      ],
      invariants: [
        { kind: 'maxColRef', column: 'hp', maxColRef: 'max_hp', min: 0 },
        {
          kind: 'requireUnlockedCol',
          column: 'secret_val',
          unlockedCol: 'unlocked',
          expectedValue: 'yes',
        },
        { kind: 'cooldown_ready', column: 'cd', watchedColumns: ['hp'] },
        { kind: 'assertion', expr: "unlocked == 'yes' && hp <= max_hp && max(hp, 0) >= 0" },
      ],
    };
  }

  it('rejects illegal or prototype-polluting identifiers in renameColumns[].to', () => {
    const def = makeLinkedDef();
    const rows: CustomTableRow[] = [
      {
        rowKey: 'main',
        values: { level: 1, exp: 0, base_req: 100, hp: 80, cd: 0, unlocked: 'yes', secret_val: 1 },
      },
    ];

    for (const badTo of ['123_bad', 'foo bar', 'a;DROP', '__proto__', 'constructor', 'prototype']) {
      expect(
        customTableOpSchema.safeParse({
          op: 'upgrade_schema',
          nextSchemaVersion: 2,
          renameColumns: [{ from: 'hp', to: badTo }],
        }).success,
      ).toBe(false);

      const res = applyCustomTableMutation(def, rows, [
        { op: 'upgrade_schema', nextSchemaVersion: 2, renameColumns: [{ from: 'hp', to: badTo }] },
      ]);
      expect(res.ok).toBe(false);
      expect(res.def.schemaVersion).toBe(1);
    }
  });

  it('rejects removeColumns that would empty the table to 0 columns', () => {
    const def: CustomWorldTableDefInput = {
      tableId: 'tbl-single-col',
      schemaVersion: 1,
      name: '单列表',
      category: 'attribute_sheet',
      mode: 'singleton_kv',
      columns: [{ key: 'only_col', label: '唯一列', type: 'number', defaultValue: 1 }],
    };
    const res = applyCustomTableMutation(
      def,
      [{ rowKey: 'main', values: { only_col: 1 } }],
      [{ op: 'upgrade_schema', nextSchemaVersion: 2, removeColumns: ['only_col'] }],
    );
    expect(res.ok).toBe(false);
    expect(res.violations.some((v) => v.code === 'INVALID_SCHEMA_UPGRADE')).toBe(true);
    expect(res.def.columns).toHaveLength(1);
  });

  it('synchronizes maxColRef, levelColRef, formula, expPerLevelFormula, and invariants on renameColumns', () => {
    const def = makeLinkedDef();
    const rows: CustomTableRow[] = [
      {
        rowKey: 'main',
        values: { level: 2, exp: 0, base_req: 100, hp: 120, cd: 0, unlocked: 'yes', secret_val: 1 },
      },
    ];

    const upgraded = applyCustomTableMutation(def, rows, [
      {
        op: 'upgrade_schema',
        nextSchemaVersion: 2,
        renameColumns: [
          { from: 'level', to: 'realm_lv' },
          { from: 'base_req', to: 'req_unit' },
          { from: 'hp', to: 'vitality' },
          { from: 'max_hp', to: 'vitality_cap' },
          { from: 'cd', to: 'cast_cd' },
          { from: 'unlocked', to: 'gate_open' },
          { from: 'secret_val', to: 'arts_val' },
        ],
      },
    ]);
    expect(upgraded.ok).toBe(true);
    expect(upgraded.def.schemaVersion).toBe(2);

    const byKey = new Map(upgraded.def.columns.map((c) => [c.key, c]));
    expect(byKey.get('exp')?.levelColRef).toBe('realm_lv');
    expect(byKey.get('exp')?.expPerLevelFormula).toBe('level * req_unit');
    expect(byKey.get('vitality')?.maxColRef).toBe('vitality_cap');
    expect(byKey.get('vitality_cap')?.formula).toBe('100 + realm_lv * 50');
    expect(upgraded.rows[0].values.vitality_cap).toBe(200);
    expect(upgraded.def.invariants).toEqual([
      { kind: 'maxColRef', column: 'vitality', maxColRef: 'vitality_cap', min: 0 },
      {
        kind: 'requireUnlockedCol',
        column: 'arts_val',
        unlockedCol: 'gate_open',
        expectedValue: 'yes',
      },
      { kind: 'cooldown_ready', column: 'cast_cd', watchedColumns: ['vitality'] },
      {
        kind: 'assertion',
        expr: "gate_open == 'yes' && vitality <= vitality_cap && max(vitality, 0) >= 0",
      },
    ]);

    // Post-upgrade advance_exp & formula recompute continue working seamlessly
    const leveled = applyCustomTableMutation(upgraded.def, upgraded.rows, [
      { op: 'advance_exp', expColumn: 'exp', expDelta: 250 },
    ]);
    expect(leveled.ok).toBe(true);
    expect(leveled.rows[0].values.realm_lv).toBe(3);
    expect(leveled.rows[0].values.exp).toBe(50);
    expect(leveled.rows[0].values.vitality_cap).toBe(250);
  });

  it('rejects destructive removeColumns when columns are still referenced by maxColRef, levelColRef, formula, or invariants', () => {
    const def = makeLinkedDef();
    const rows: CustomTableRow[] = [
      {
        rowKey: 'main',
        values: { level: 1, exp: 0, base_req: 100, hp: 80, cd: 0, unlocked: 'yes', secret_val: 1 },
      },
    ];

    // Deleting max_hp breaks hp.maxColRef and invariants
    const delMaxHp = applyCustomTableMutation(def, rows, [
      { op: 'upgrade_schema', nextSchemaVersion: 2, removeColumns: ['max_hp'] },
    ]);
    expect(delMaxHp.ok).toBe(false);
    expect(delMaxHp.violations.some((v) => v.code === 'INVALID_SCHEMA_UPGRADE')).toBe(true);

    // Deleting level breaks exp.levelColRef and max_hp.formula
    const delLevel = applyCustomTableMutation(def, rows, [
      { op: 'upgrade_schema', nextSchemaVersion: 2, removeColumns: ['level'] },
    ]);
    expect(delLevel.ok).toBe(false);
    expect(delLevel.violations.some((v) => v.code === 'INVALID_SCHEMA_UPGRADE')).toBe(true);

    // Deleting unlocked breaks requireUnlockedCol and assertion invariant
    const delUnlocked = applyCustomTableMutation(def, rows, [
      { op: 'upgrade_schema', nextSchemaVersion: 2, removeColumns: ['unlocked'] },
    ]);
    expect(delUnlocked.ok).toBe(false);
    expect(delUnlocked.violations.some((v) => v.code === 'INVALID_SCHEMA_UPGRADE')).toBe(true);

    // Deleting unlocked alongside updateInvariants that removes stale references succeeds
    const cleanDel = applyCustomTableMutation(def, rows, [
      {
        op: 'upgrade_schema',
        nextSchemaVersion: 2,
        removeColumns: ['unlocked', 'secret_val'],
        updateInvariants: [
          { kind: 'maxColRef', column: 'hp', maxColRef: 'max_hp', min: 0 },
          { kind: 'cooldown_ready', column: 'cd', watchedColumns: ['hp'] },
        ],
      },
    ]);
    expect(cleanDel.ok).toBe(true);
    expect(cleanDel.def.columns.some((c) => c.key === 'unlocked')).toBe(false);
  });
});
