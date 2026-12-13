import { describe, expect, it } from 'vitest';
import {
  BUILTIN_CUSTOM_TABLE_PRESETS,
  applyCustomTableMutation,
  customTableRowSchema,
  customWorldTableDefSchema,
  getBuiltinCustomTablePreset,
  renderCustomTableInline,
  type CustomColumnDef,
} from '../src';

function assertCellMatchesColumnDef(col: CustomColumnDef, val: unknown, presetId: string): void {
  if (val === undefined) return;
  switch (col.type) {
    case 'text':
      expect(typeof val, `${presetId}.${col.key} should be string`).toBe('string');
      break;
    case 'enum':
      expect(typeof val, `${presetId}.${col.key} should be string enum`).toBe('string');
      if (col.enumValues && col.enumValues.length > 0) {
        expect(col.enumValues, `${presetId}.${col.key} enum mismatch`).toContain(val as string);
      }
      break;
    case 'number':
    case 'currency':
    case 'bounded_meter':
    case 'cooldown_timer':
    case 'computed_formula':
      expect(
        typeof val === 'number' && Number.isFinite(val),
        `${presetId}.${col.key} should be finite number`,
      ).toBe(true);
      break;
    case 'tag_list':
      expect(Array.isArray(val), `${presetId}.${col.key} should be string[]`).toBe(true);
      for (const item of val as unknown[]) {
        expect(typeof item, `${presetId}.${col.key} tag item should be string`).toBe('string');
      }
      break;
    case 'level_progress':
      if (col.levelColRef) {
        expect(
          typeof val === 'number' && Number.isFinite(val) && val >= 0,
          `${presetId}.${col.key} with levelColRef="${col.levelColRef}" must be non-negative number`,
        ).toBe(true);
      } else {
        const isNum = typeof val === 'number' && Number.isFinite(val) && val >= 0;
        const rec =
          val && typeof val === 'object' && !Array.isArray(val)
            ? (val as Record<string, unknown>)
            : null;
        const isObj = Boolean(
          rec &&
            typeof rec.level === 'number' &&
            Number.isFinite(rec.level) &&
            typeof rec.exp === 'number' &&
            Number.isFinite(rec.exp) &&
            rec.exp >= 0,
        );
        expect(isNum || isObj, `${presetId}.${col.key} must be valid level_progress value`).toBe(
          true,
        );
      }
      break;
  }
}

describe('Round 29 [Micro P1-1]: BUILTIN_CUSTOM_TABLE_PRESETS schema, formatting & advance_exp integrity', () => {
  it('validates every builtin preset sampleInitialRows against schema, column types, invariants, and inline rendering', () => {
    expect(BUILTIN_CUSTOM_TABLE_PRESETS.length).toBeGreaterThanOrEqual(6);

    for (const preset of BUILTIN_CUSTOM_TABLE_PRESETS) {
      const parsedDef = customWorldTableDefSchema.parse(preset.tableDef);
      expect(
        preset.sampleInitialRows.length,
        `${preset.presetId} must define sampleInitialRows`,
      ).toBeGreaterThan(0);

      for (const row of preset.sampleInitialRows) {
        customTableRowSchema.parse(row);
        for (const col of parsedDef.columns) {
          if (Object.hasOwn(row.values, col.key)) {
            assertCellMatchesColumnDef(col, row.values[col.key], preset.presetId);
          }
        }
      }

      // Dry-run mutation validates all column constraints, formulas, and table invariants
      const dryRes = applyCustomTableMutation(parsedDef, preset.sampleInitialRows, [], {
        dryRun: true,
      });
      expect(
        dryRes.ok,
        `${preset.presetId} dryRun failed: ${JSON.stringify(dryRes.violations)}`,
      ).toBe(true);
      expect(dryRes.violations).toEqual([]);

      // Both raw and computed renders in full/compact mode must never emit "[object Object]"
      for (const rows of [preset.sampleInitialRows, dryRes.rows]) {
        const fullText = renderCustomTableInline(parsedDef, rows, undefined, 'full');
        const compactText = renderCustomTableInline(parsedDef, rows, undefined, 'compact');
        expect(fullText, `${preset.presetId} full render leaked [object Object]`).not.toContain(
          '[object Object]',
        );
        expect(
          compactText,
          `${preset.presetId} compact render leaked [object Object]`,
        ).not.toContain('[object Object]');
      }
    }
  });

  it('stores scalar exp=20 in universal-litrpg-system-panel, preserves initial 20 XP on first advance_exp, and formats cleanly', () => {
    const preset = getBuiltinCustomTablePreset('universal-litrpg-system-panel');
    expect(preset).toBeDefined();
    const initialRow = preset!.sampleInitialRows[0]!;
    expect(initialRow.values.level).toBe(1);
    expect(initialRow.values.exp).toBe(20);

    // First advance_exp (+90): 20 + 90 = 110 >= 100 -> Lv.2 with 10 overflow XP, hp_max = 100 + 2*25 + 5*10 = 200
    const res = applyCustomTableMutation(preset!.tableDef, preset!.sampleInitialRows, [
      { op: 'advance_exp', expColumn: 'exp', expDelta: 90 },
    ]);
    expect(res.ok).toBe(true);
    expect(res.violations).toEqual([]);
    expect(res.rows[0]!.values.level).toBe(2);
    expect(res.rows[0]!.values.exp).toBe(10);
    expect(res.rows[0]!.values.hp_max).toBe(200);

    const fullAfter = renderCustomTableInline(preset!.tableDef, res.rows, undefined, 'full');
    const compactDelta = renderCustomTableInline(
      preset!.tableDef,
      res.rows,
      preset!.sampleInitialRows,
      'compact',
    );
    expect(fullAfter).not.toContain('[object Object]');
    expect(compactDelta).not.toContain('[object Object]');
    expect(compactDelta).toContain('等级+1');
  });

  it('rejects malformed object value in a level_progress column with levelColRef', () => {
    const preset = getBuiltinCustomTablePreset('universal-litrpg-system-panel')!;
    const badRes = applyCustomTableMutation(
      preset.tableDef,
      [
        {
          rowKey: 'host',
          values: {
            hero_id: '主角',
            level: 1,
            exp: { level: 1, currentExp: 20, nextLevelExp: 100 },
            vitality: 5,
            hp: 175,
            credits: 100,
            status_tags: [],
          },
        },
      ],
      [],
      { dryRun: true },
    );
    expect(badRes.ok).toBe(false);
    expect(
      badRes.violations.some((v) => v.code === 'INVALID_COLUMN_VALUE' && v.column === 'exp'),
    ).toBe(true);
  });
});
