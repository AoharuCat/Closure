import { useMemo, useState, type ReactNode } from 'react';
import {
  isAscendingRiskColumn,
  type CustomColumnDef,
  type CustomTableRow,
  type CustomWorldTableDef,
} from '@closure/shared-contracts';
import { Badge, Button, FluentIcon, ProgressBar } from '../../../shared/components/fluent';
import type { Translate } from '../worldLabels';

export interface CompactSystemDataTableProps {
  def: CustomWorldTableDef;
  rows: readonly CustomTableRow[];
  readOnly: boolean;
  mutating: boolean;
  onRemoveRow?: (rowKey: string) => void;
  renderCellEditor: (row: CustomTableRow, col: CustomColumnDef, disabled: boolean) => ReactNode;
  t: Translate;
}

const SLUG_ID_VAL_RE = /^[a-z]{2,16}[-_][a-z0-9_-]+$/i;
const TECH_ID_COL_RE = /(?:^|_)id$/i;
const HUMAN_NAME_COL_RE = /(name|title|label|地标|名称|地点)/i;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Strip literal `col.unit` suffixes immediately following `{{col.key}}` in inline templates
 * so `renderCustomTableInline` (which already appends `col.unit`) never emits `μRμR` or `%%`.
 */
export function sanitizeInlineDefUnits(def: CustomWorldTableDef): CustomWorldTableDef {
  const ir = def.inlineRender;
  if (!ir || (!ir.fullTemplate && !ir.compactDeltaTemplate)) return def;
  const strip = (tpl?: string): string | undefined => {
    if (!tpl) return tpl;
    let out = tpl;
    for (const col of def.columns) {
      const unit = col.unit?.trim();
      if (!unit) continue;
      const pattern = new RegExp(
        `(\\{\\{\\s*${escapeRegExp(col.key)}\\s*\\}\\})\\s*${escapeRegExp(unit)}`,
        'g',
      );
      out = out.replace(pattern, '$1');
    }
    return out;
  };
  const nextFull = strip(ir.fullTemplate);
  const nextCompact = strip(ir.compactDeltaTemplate);
  if (nextFull === ir.fullTemplate && nextCompact === ir.compactDeltaTemplate) return def;
  return {
    ...def,
    inlineRender: {
      ...ir,
      ...(nextFull !== undefined ? { fullTemplate: nextFull } : {}),
      ...(nextCompact !== undefined ? { compactDeltaTemplate: nextCompact } : {}),
    },
  };
}

/**
 * Collapse duplicate `col.unit` suffixes in backend-rendered dry-run strings when a template
 * already attaches the unit right after `{{col.key}}`.
 */
export function dedupeRenderedInlineUnits(text: string, def: CustomWorldTableDef): string {
  if (!text) return text;
  const ir = def.inlineRender;
  const combinedTpl = `${ir?.fullTemplate ?? ''}\n${ir?.compactDeltaTemplate ?? ''}`;
  if (!combinedTpl.trim()) return text;
  let out = text;
  const seenUnits = new Set<string>();
  for (const col of def.columns) {
    const unit = col.unit?.trim();
    if (!unit || seenUnits.has(unit)) continue;
    const tplHasAttachedUnit = new RegExp(
      `\\{\\{\\s*${escapeRegExp(col.key)}\\s*\\}\\}\\s*${escapeRegExp(unit)}`,
    ).test(combinedTpl);
    if (!tplHasAttachedUnit) continue;
    seenUnits.add(unit);
    const escaped = escapeRegExp(unit);
    out = out.replace(new RegExp(`([^\\s])${escaped}${escaped}`, 'g'), `$1${unit}`);
  }
  return out;
}

/**
 * Promote a human-readable name column to the front and fold pure technical slug ID columns
 * (e.g. `location_id` = `loc-*`) when a human name column is present.
 */
export function resolveCompactDisplayColumns(
  def: CustomWorldTableDef,
  rows: readonly CustomTableRow[],
  readOnly: boolean,
): CustomColumnDef[] {
  const cols = def.columns;
  if (cols.length <= 1 || rows.length === 0) return [...cols];
  const humanNameCol = cols.find((col) => {
    if (col.type !== 'text' || TECH_ID_COL_RE.test(col.key)) return false;
    if (!HUMAN_NAME_COL_RE.test(`${col.key} ${col.label}`)) return false;
    return rows.some((r) => {
      const v = r.values[col.key];
      return typeof v === 'string' && v.trim().length > 0 && !SLUG_ID_VAL_RE.test(v.trim());
    });
  });
  if (!humanNameCol) return [...cols];

  const hiddenKeys = new Set<string>();
  for (const col of cols) {
    if (col.key === humanNameCol.key || col.type !== 'text') continue;
    const looksLikeTechId = TECH_ID_COL_RE.test(col.key) || col.key === def.primaryKeyColumn;
    if (!looksLikeTechId) continue;
    const allSlugs = rows.every((r) => {
      const v = r.values[col.key];
      return typeof v === 'string' && SLUG_ID_VAL_RE.test(v.trim());
    });
    const safeToHide =
      readOnly ||
      Boolean(col.locked) ||
      rows.every((r) => String(r.values[col.key] ?? '').trim() === r.rowKey);
    if (allSlugs && safeToHide) hiddenKeys.add(col.key);
  }

  const visible = cols.filter((c) => !hiddenKeys.has(c.key));
  const nameIdx = visible.findIndex((c) => c.key === humanNameCol.key);
  if (nameIdx > 0) {
    const [promoted] = visible.splice(nameIdx, 1);
    if (promoted) visible.unshift(promoted);
  }
  return visible;
}

/** Format value + unit tightly (`66%`, `0.34μR`) with zero extra spaces before compact units. */
export function formatCompactCellUnit(raw: unknown, col: CustomColumnDef): string {
  if (raw === null || raw === undefined || raw === '') return '—';
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const rounded = col.precision !== undefined ? raw.toFixed(col.precision) : String(raw);
    if (!col.unit) return rounded;
    return `${rounded}${col.unit}`;
  }
  if (Array.isArray(raw)) return raw.length ? raw.join('、') : '—';
  if (typeof raw === 'object') {
    const obj = raw as { level?: unknown; exp?: unknown; nextLevelExp?: unknown };
    if (typeof obj.level === 'number' && typeof obj.exp === 'number') {
      return `Lv.${obj.level} (${obj.exp}${typeof obj.nextLevelExp === 'number' ? `/${obj.nextLevelExp}` : ''})`;
    }
    return JSON.stringify(raw);
  }
  const str = String(raw);
  return col.unit && !str.endsWith(col.unit) ? `${str}${col.unit}` : str;
}

function isBoolEnumCol(col: CustomColumnDef): boolean {
  return (
    col.type === 'enum' &&
    Array.isArray(col.enumValues) &&
    col.enumValues.length === 2 &&
    col.enumValues.includes('true') &&
    col.enumValues.includes('false')
  );
}

function pickStatusColor(text: string): 'danger' | 'warning' | 'success' | 'informative' {
  if (/(临界|告警|危急|失控|danger|critical|alert)/i.test(text)) return 'danger';
  if (/(警戒|预警|注意|warn|caution|pending)/i.test(text)) return 'warning';
  if (/(正常|安全|稳定|ok|safe|normal|completed)/i.test(text)) return 'success';
  return 'informative';
}

export function resolveLegacyRowCardMeta(
  def: CustomWorldTableDef,
  row: CustomTableRow,
  readOnlyEditor: boolean,
): { displayRowTitle: string; visibleColumns: CustomColumnDef[] } {
  const isInternalRowId = /^(loc|char|subj|node|item|faction|org)[-_]/i.test(row.rowKey);
  const nameCol = def.columns.find((c) => {
    const raw = row.values[c.key];
    if (typeof raw !== 'string') return false;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === row.rowKey) return false;
    return (
      /(name|title|label|place|location|地标|地点|名称)/i.test(`${c.key} ${c.label}`) ||
      !/^(loc|char|subj|node)[-_]/i.test(trimmed)
    );
  });
  const displayRowTitle =
    isInternalRowId && nameCol && typeof row.values[nameCol.key] === 'string'
      ? String(row.values[nameCol.key]).trim()
      : row.rowKey;
  const visibleColumns = readOnlyEditor
    ? def.columns.filter((col) => {
        const raw = row.values[col.key];
        return !(typeof raw === 'string' && raw === row.rowKey && isInternalRowId);
      })
    : def.columns;
  return { displayRowTitle, visibleColumns };
}

export function CompactSystemDataTable({
  def,
  rows,
  readOnly,
  mutating,
  onRemoveRow,
  renderCellEditor,
  t,
}: CompactSystemDataTableProps) {
  const [editingRowKey, setEditingRowKey] = useState<string | null>(null);
  const displayColumns = useMemo(
    () => resolveCompactDisplayColumns(def, rows, readOnly),
    [def, rows, readOnly],
  );

  return (
    <div className="ws-compact-table-wrap" data-testid="world-sys-compact-table">
      <table className="ws-compact-table">
        <thead>
          <tr>
            {displayColumns.map((col) => (
              <th key={col.key}>
                <span>{col.label}</span>
                {col.unit && col.type !== 'computed_formula' && (
                  <span className="ws-compact-table__unit">({col.unit})</span>
                )}
              </th>
            ))}
            {!readOnly && (
              <th className="ws-compact-table__ops" aria-label={t('characterGraph.edit')} />
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const isEditing = !readOnly && editingRowKey === row.rowKey;
            return (
              <tr
                key={row.rowKey}
                className={isEditing ? 'ws-compact-table__row--editing' : undefined}
                data-testid={`world-sys-row-${row.rowKey}`}
              >
                {displayColumns.map((col, colIdx) => {
                  const val = row.values[col.key];
                  if (isEditing && col.type !== 'computed_formula') {
                    return (
                      <td key={col.key} className="ws-compact-table__cell--edit">
                        {renderCellEditor(row, col, mutating)}
                      </td>
                    );
                  }
                  if (col.type === 'bounded_meter' && typeof val === 'number') {
                    const min = col.min ?? 0;
                    const max = col.max ?? 100;
                    const ratio =
                      max > min ? Math.max(0, Math.min(1, (val - min) / (max - min))) : 0;
                    const ascendingRisk = isAscendingRiskColumn(col);
                    const meterColor = ascendingRisk
                      ? ratio >= 0.85
                        ? 'error'
                        : ratio >= 0.6
                          ? 'warning'
                          : 'brand'
                      : ratio < 0.45
                        ? 'error'
                        : ratio < 0.7
                          ? 'warning'
                          : 'brand';
                    return (
                      <td key={col.key} className="ws-tabular">
                        <div className="ws-compact-meter">
                          <ProgressBar
                            value={ratio}
                            color={meterColor}
                            className="ws-compact-meter__bar"
                          />
                          <span>{formatCompactCellUnit(val, col)}</span>
                        </div>
                      </td>
                    );
                  }
                  if (col.type === 'enum' && isBoolEnumCol(col)) {
                    const on = val === true || val === 'true';
                    return (
                      <td key={col.key}>
                        <Badge
                          shape="rounded"
                          appearance="tint"
                          color={on ? 'success' : 'informative'}
                          size="small"
                        >
                          {on
                            ? t('worldState.systemTables.editor.boolTrue')
                            : t('worldState.systemTables.editor.boolFalse')}
                        </Badge>
                      </td>
                    );
                  }
                  if (
                    col.type === 'enum' ||
                    /(status|state|状态|警戒)/i.test(`${col.key} ${col.label}`)
                  ) {
                    const text = formatCompactCellUnit(val, col);
                    return (
                      <td key={col.key}>
                        {text === '—' ? (
                          <span className="ws-card__muted">—</span>
                        ) : (
                          <Badge
                            shape="rounded"
                            appearance="tint"
                            color={pickStatusColor(text)}
                            size="small"
                          >
                            {text}
                          </Badge>
                        )}
                      </td>
                    );
                  }
                  const isNumeric =
                    col.type === 'number' ||
                    col.type === 'currency' ||
                    col.type === 'computed_formula' ||
                    col.type === 'cooldown_timer';
                  return (
                    <td
                      key={col.key}
                      title={colIdx === 0 ? row.rowKey : undefined}
                      className={isNumeric ? 'ws-tabular ws-compact-table__num' : undefined}
                    >
                      {formatCompactCellUnit(val, col)}
                    </td>
                  );
                })}
                {!readOnly && (
                  <td className="ws-compact-table__ops">
                    <div className="ws-compact-table__actions">
                      <Button
                        size="small"
                        appearance="subtle"
                        icon={<FluentIcon name={isEditing ? 'check' : 'edit'} />}
                        aria-label={t('characterGraph.edit')}
                        onClick={() => setEditingRowKey(isEditing ? null : row.rowKey)}
                      />
                      {onRemoveRow && (
                        <Button
                          size="small"
                          appearance="subtle"
                          icon={<FluentIcon name="delete" />}
                          aria-label={t('worldState.systemTables.editor.removeRow')}
                          disabled={mutating}
                          onClick={() => onRemoveRow(row.rowKey)}
                        />
                      )}
                    </div>
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
