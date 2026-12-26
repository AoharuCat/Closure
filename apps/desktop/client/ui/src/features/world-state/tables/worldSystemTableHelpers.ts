import {
  evaluateSafeFormula,
  type CustomColumnDef,
  type CustomTableInlineTrigger,
  type CustomTableRow,
  type CustomWorldTableDef,
  type LevelProgressValue,
} from '@closure/shared-contracts';
import type { AtlasSnapshotLocationBinding } from '../../../shared/api/atlasEcosystem';
import { isBooleanEnumColumn } from '../WorldTableDesignerDialog';

export const TRIGGERS: readonly CustomTableInlineTrigger[] = [
  'routine_delta',
  'first_awakening_or_unlock',
  'major_breakthrough_or_upgrade',
  'structural_arc_boundary',
];

export function isLevelProgressObj(val: unknown): val is LevelProgressValue {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    typeof (val as Record<string, unknown>).level === 'number' &&
    typeof (val as Record<string, unknown>).exp === 'number'
  );
}

function resolveNextLevelExpForDisplay(
  col: CustomColumnDef,
  level: number,
  rowValues: Readonly<Record<string, unknown>>,
  fallbackNextLevelExp?: number,
): number | undefined {
  if (col.maxLevel !== undefined && level >= col.maxLevel) return undefined;
  if (col.levelThresholds && level >= 1 && level <= col.levelThresholds.length) {
    return col.levelThresholds[level - 1];
  }
  if (col.expPerLevelFormula) {
    try {
      const computed = evaluateSafeFormula(col.expPerLevelFormula, { ...rowValues, level });
      if (Number.isFinite(computed) && computed > 0) {
        return computed;
      }
    } catch {
      // Ignore transient formula error during schema/row edits and fall back safely.
    }
  }
  return fallbackNextLevelExp;
}

export function resolveLevelProgressDisplay(
  col: CustomColumnDef,
  row: CustomTableRow,
  val: unknown,
): LevelProgressValue {
  if (isLevelProgressObj(val)) {
    const nextLevelExp = resolveNextLevelExpForDisplay(
      col,
      val.level,
      row.values,
      val.nextLevelExp,
    );
    return {
      level: val.level,
      exp: val.exp,
      ...(nextLevelExp !== undefined ? { nextLevelExp } : {}),
    };
  }
  const refVal = col.levelColRef ? row.values[col.levelColRef] : undefined;
  const level = typeof refVal === 'number' && Number.isFinite(refVal) ? Math.floor(refVal) : 1;
  const exp = typeof val === 'number' && Number.isFinite(val) ? val : 0;
  const nextLevelExp = resolveNextLevelExpForDisplay(col, level, row.values, undefined);
  return {
    level,
    exp,
    ...(nextLevelExp !== undefined ? { nextLevelExp } : {}),
  };
}

export function defaultCellForEditor(col: CustomColumnDef): unknown {
  if (col.defaultValue !== undefined) return col.defaultValue;
  if (isBooleanEnumColumn(col)) return 'false';
  switch (col.type) {
    case 'number':
    case 'currency':
    case 'cooldown_timer':
      return col.min ?? 0;
    case 'bounded_meter':
      return col.max ?? col.min ?? 0;
    case 'level_progress':
      return col.levelColRef ? 0 : { level: 1, exp: 0, nextLevelExp: 100 };
    case 'enum':
      return col.enumValues?.[0] ?? '';
    case 'tag_list':
      return [];
    case 'computed_formula':
      return 0;
    case 'text':
    default:
      return '';
  }
}

export function synthesizeDefaultSingletonRow(def: CustomWorldTableDef): CustomTableRow {
  const values: Record<string, unknown> = {};
  for (const col of def.columns) {
    values[col.key] = defaultCellForEditor(col);
  }
  return { rowKey: 'main', values };
}

export function formatAuditValue(val: unknown): string {
  if (val === undefined) return '∅';
  if (val === null) return 'null';
  if (isLevelProgressObj(val)) {
    return `Lv.${val.level}(${val.exp}${val.nextLevelExp !== undefined ? `/${val.nextLevelExp}` : ''})`;
  }
  if (Array.isArray(val)) return `[${val.join(', ')}]`;
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

export async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (!navigator.clipboard?.writeText) throw new Error('clipboard-unavailable');
    await navigator.clipboard.writeText(text);
    return true;
  } catch (err) {
    console.warn('WorldSystemTablesView: clipboard write failed', err);
    return false;
  }
}

export type SystemTableViewMode = 'table' | 'by-location';

export interface ProjectedMapMetricState {
  tableId: string;
  metricColumn: string;
  metricLabel: string;
  groupKey: string;
}

export interface LocationGroupBucket {
  groupKey: string;
  title: string;
  mapped: boolean;
  unassigned: boolean;
  binding: AtlasSnapshotLocationBinding | null;
  cardId: string | null;
  rows: CustomTableRow[];
}

const NUMERIC_METRIC_TYPES = new Set<CustomColumnDef['type']>([
  'number',
  'currency',
  'bounded_meter',
  'computed_formula',
  'level_progress',
  'cooldown_timer',
]);

export function resolvePrimaryMetricColumn(def: CustomWorldTableDef): CustomColumnDef | null {
  const configuredKey = def.spatialBinding?.primaryMetricKey;
  if (configuredKey) {
    const found = def.columns.find((c) => c.key === configuredKey);
    if (found) return found;
  }
  const locKey = def.spatialBinding?.locationColumnKey;
  const numeric = def.columns.find((c) => c.key !== locKey && NUMERIC_METRIC_TYPES.has(c.type));
  if (numeric) return numeric;
  return def.columns.find((c) => c.key !== locKey) ?? def.columns[0] ?? null;
}

export function resolveDisplayMetricColumns(
  def: CustomWorldTableDef,
  primaryCol: CustomColumnDef | null,
): CustomColumnDef[] {
  const locKey = def.spatialBinding?.locationColumnKey;
  const overlayKeys = def.spatialBinding?.overlayColumnKeys;
  const list: CustomColumnDef[] = [];
  const seen = new Set<string>();
  if (primaryCol) {
    list.push(primaryCol);
    seen.add(primaryCol.key);
  }
  if (overlayKeys && overlayKeys.length > 0) {
    for (const key of overlayKeys) {
      if (seen.has(key)) continue;
      const col = def.columns.find((c) => c.key === key);
      if (col) {
        list.push(col);
        seen.add(col.key);
      }
    }
    return list;
  }
  for (const col of def.columns) {
    if (col.key === locKey || seen.has(col.key)) continue;
    list.push(col);
    seen.add(col.key);
  }
  return list;
}
