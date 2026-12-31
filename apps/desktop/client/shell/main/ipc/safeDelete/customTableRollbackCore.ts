import {
  applyCustomTableMutation,
  customTableOpSchema,
  customWorldTableDefSchema,
  extractFormulaDependencies,
  type CustomColumnDef,
  type CustomTableOp,
  type CustomTableRow,
  type CustomWorldTableDef,
  type TableMutationViolation,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import { isPlainRecord } from './typesAndSchemas';

export interface CustomDeltaRowWithRowid extends Record<string, unknown> {
  _rowid: number;
  id: string;
  project_id: string;
  table_id: string;
  row_id: string;
  story_time: number;
  chapter_id: string | null;
  episode_id: string | null;
  op_json: string | null;
  before_json: string | null;
  after_json: string | null;
  source: string;
  created_at: string;
}

export interface StoredDeltaOpEnvelope {
  ops?: unknown;
  schemaVersion?: unknown;
  changes?: unknown;
  generation?: unknown;
  beforeDef?: unknown;
  afterDef?: unknown;
}

export function parseCustomSnapshotRows(raw: string | null | undefined): CustomTableRow[] | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null') return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) return null;
    const rows: CustomTableRow[] = [];
    for (const item of parsed) {
      if (
        !isPlainRecord(item) ||
        typeof item.rowKey !== 'string' ||
        item.rowKey.trim().length === 0 ||
        !isPlainRecord(item.values)
      ) {
        return null;
      }
      rows.push({
        rowKey: item.rowKey,
        values: structuredClone(item.values),
      });
    }
    return rows;
  } catch {
    return null;
  }
}

export function parseDeltaEnvelope(raw: string | null | undefined): StoredDeltaOpEnvelope | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) return { ops: parsed };
    if (isPlainRecord(parsed)) return parsed as StoredDeltaOpEnvelope;
    return null;
  } catch {
    return null;
  }
}

export function persistCustomTableRowsInTx(
  db: ReturnType<typeof getDb>,
  projectId: string,
  tableId: string,
  rows: readonly CustomTableRow[],
  nowIso: string,
): void {
  const existingOrderRows = db
    .prepare(
      `SELECT row_id, sort_order
       FROM closure_world_custom_row
       WHERE project_id = ? AND table_id = ?`,
    )
    .all(projectId, tableId) as Array<{ row_id: string; sort_order: number }>;

  const orderMap = new Map<string, number>();
  let nextSortOrder = 0;
  for (const existing of existingOrderRows) {
    orderMap.set(existing.row_id, existing.sort_order);
    if (existing.sort_order >= nextSortOrder) {
      nextSortOrder = existing.sort_order + 1;
    }
  }

  const upsertRowStmt = db.prepare(
    `INSERT INTO closure_world_custom_row (project_id, table_id, row_id, data_json, sort_order, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(project_id, table_id, row_id) DO UPDATE SET
       data_json = excluded.data_json,
       sort_order = excluded.sort_order,
       updated_at = excluded.updated_at`,
  );
  const delRowStmt = db.prepare(
    'DELETE FROM closure_world_custom_row WHERE project_id = ? AND table_id = ? AND row_id = ?',
  );

  const keepKeys = new Set<string>();
  for (const row of rows) {
    keepKeys.add(row.rowKey);
    const sortOrder = orderMap.get(row.rowKey) ?? nextSortOrder++;
    upsertRowStmt.run(
      projectId,
      tableId,
      row.rowKey,
      JSON.stringify(row.values),
      sortOrder,
      nowIso,
    );
  }
  for (const existing of existingOrderRows) {
    if (!keepKeys.has(existing.row_id)) {
      delRowStmt.run(projectId, tableId, existing.row_id);
    }
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`;
}

function parseCustomTableDefFromUnknown(raw: unknown): CustomWorldTableDef | null {
  if (!isPlainRecord(raw)) return null;
  const parsed = customWorldTableDefSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function normalizeCustomTableDefSignature(def: CustomWorldTableDef): string {
  const { updatedAt: _ignoredUpdatedAt, ...rest } = def;
  return canonicalJson(rest);
}

function normalizeCustomRowsSignature(rows: readonly CustomTableRow[]): string {
  const sorted = [...rows].sort((a, b) => (a.rowKey < b.rowKey ? -1 : a.rowKey > b.rowKey ? 1 : 0));
  return canonicalJson(sorted.map((r) => ({ rowKey: r.rowKey, values: r.values })));
}

export function defaultCustomColumnValue(col: CustomColumnDef): unknown {
  if (col.defaultValue !== undefined) return structuredClone(col.defaultValue);
  switch (col.type) {
    case 'number':
      if (col.min !== undefined) return col.min;
      if (col.max !== undefined && col.max < 0) return col.max;
      return 0;
    case 'currency':
      return col.min ?? 0;
    case 'cooldown_timer':
      return Math.max(0, col.min ?? 0);
    case 'bounded_meter':
      return col.max ?? col.min ?? 0;
    case 'level_progress':
      return col.levelColRef
        ? 0
        : {
            level: 1,
            exp: 0,
            ...(col.levelThresholds?.[0] ? { nextLevelExp: col.levelThresholds[0] } : {}),
          };
    case 'enum':
      return col.enumValues?.[0] ?? '';
    case 'text':
      return '';
    case 'tag_list':
      return [];
    case 'computed_formula':
      return 0;
  }
}

export function buildRestoredRowForLiveSchema(
  rawValues: Readonly<Record<string, unknown>>,
  liveDef: CustomWorldTableDef | null,
): Record<string, unknown> {
  if (!liveDef) return structuredClone(rawValues) as Record<string, unknown>;
  const conformed: Record<string, unknown> = {};
  for (const col of liveDef.columns) {
    if (Object.hasOwn(rawValues, col.key) && rawValues[col.key] !== undefined) {
      conformed[col.key] = structuredClone(rawValues[col.key]);
    } else if (col.type !== 'computed_formula') {
      conformed[col.key] = defaultCustomColumnValue(col);
    }
  }
  return conformed;
}

export function collectFormulaReferencedLiveColumns(
  def: CustomWorldTableDef,
  liveColMap: ReadonlyMap<string, CustomColumnDef>,
): CustomColumnDef[] {
  const seen = new Set<string>();
  const referenced: CustomColumnDef[] = [];
  for (const col of def.columns) {
    if (col.type !== 'computed_formula' || !col.formula || !col.formula.trim()) continue;
    try {
      for (const dep of extractFormulaDependencies(col.formula)) {
        if (seen.has(dep)) continue;
        const depCol = liveColMap.get(dep);
        if (depCol && depCol.type !== 'computed_formula') {
          seen.add(dep);
          referenced.push(depCol);
        }
      }
    } catch {
      // Invalid formula syntax will be reported by applyCustomTableMutation.
    }
  }
  return referenced;
}

export function hasFormulaEvaluationViolation(
  violations: readonly TableMutationViolation[],
): boolean {
  return violations.some(
    (v) =>
      v.code === 'FORMULA_EVAL_ERROR' ||
      v.code === 'MISSING_FORMULA' ||
      v.code === 'INVALID_FORMULA' ||
      v.code === 'CIRCULAR_FORMULA',
  );
}

export function tryReplayLaterCustomTableDeltas(input: {
  hasTableCatalog: boolean;
  currentTableDef: CustomWorldTableDef | null;
  currentDbRows: readonly CustomTableRow[] | null;
  priorDeltasAsc: readonly CustomDeltaRowWithRowid[];
  windowDeltasAsc: readonly CustomDeltaRowWithRowid[];
  targetDeltasAsc: readonly CustomDeltaRowWithRowid[];
  laterSurvivingDeltasAsc: readonly CustomDeltaRowWithRowid[];
}): {
  finalDef: CustomWorldTableDef;
  finalRows: CustomTableRow[];
  updatedLaterDeltas: Array<{
    id: string;
    opJson: string;
    beforeJson: string;
    afterJson: string;
  }>;
} | null {
  const firstTarget = input.targetDeltasAsc[0];
  if (!firstTarget) return null;
  if (
    input.windowDeltasAsc.length === 0 ||
    String(input.windowDeltasAsc[0]!.id) !== String(firstTarget.id)
  ) {
    return null;
  }
  if (input.currentDbRows === null) return null;
  if (input.hasTableCatalog && !input.currentTableDef) return null;

  const baseRows = parseCustomSnapshotRows(firstTarget.before_json);
  if (baseRows === null) return null;

  let baseDef: CustomWorldTableDef | null = null;
  const firstTargetEnv = parseDeltaEnvelope(firstTarget.op_json);
  if (firstTargetEnv && firstTargetEnv.beforeDef !== undefined) {
    baseDef = parseCustomTableDefFromUnknown(firstTargetEnv.beforeDef);
    if (!baseDef) return null;
  }
  if (!baseDef && input.priorDeltasAsc.length > 0) {
    const lastPrior = input.priorDeltasAsc[input.priorDeltasAsc.length - 1]!;
    const lastPriorEnv = parseDeltaEnvelope(lastPrior.op_json);
    if (lastPriorEnv && lastPriorEnv.afterDef !== undefined) {
      baseDef = parseCustomTableDefFromUnknown(lastPriorEnv.afterDef);
      if (!baseDef) return null;
    }
  }
  if (!baseDef && input.currentTableDef) {
    const hasSchemaUpgrade = input.windowDeltasAsc.some((d) => {
      const env = parseDeltaEnvelope(d.op_json);
      if (!env || !Array.isArray(env.ops)) return false;
      return env.ops.some((op) => isPlainRecord(op) && op.op === 'upgrade_schema');
    });
    if (!hasSchemaUpgrade) {
      baseDef = input.currentTableDef;
    }
  }
  if (!baseDef) return null;

  let prevAfterRows: CustomTableRow[] | null = null;
  let prevEffectiveAfterDef: CustomWorldTableDef = baseDef;

  for (let i = 0; i < input.windowDeltasAsc.length; i++) {
    const delta = input.windowDeltasAsc[i]!;
    const beforeRows = parseCustomSnapshotRows(delta.before_json);
    const afterRows = parseCustomSnapshotRows(delta.after_json);
    if (beforeRows === null || afterRows === null) return null;

    const env = parseDeltaEnvelope(delta.op_json);
    const hasExplicitBeforeDef = Boolean(env && env.beforeDef !== undefined);
    const hasExplicitAfterDef = Boolean(env && env.afterDef !== undefined);
    const beforeDef = hasExplicitBeforeDef ? parseCustomTableDefFromUnknown(env!.beforeDef) : null;
    const afterDef = hasExplicitAfterDef ? parseCustomTableDefFromUnknown(env!.afterDef) : null;
    if ((hasExplicitBeforeDef && !beforeDef) || (hasExplicitAfterDef && !afterDef)) {
      return null;
    }

    const hasSchemaUpgrade = Boolean(
      env &&
        Array.isArray(env.ops) &&
        env.ops.some((op) => isPlainRecord(op) && op.op === 'upgrade_schema'),
    );

    if (i > 0) {
      if (
        normalizeCustomRowsSignature(prevAfterRows!) !== normalizeCustomRowsSignature(beforeRows)
      ) {
        return null;
      }
      if (
        beforeDef &&
        normalizeCustomTableDefSignature(prevEffectiveAfterDef) !==
          normalizeCustomTableDefSignature(beforeDef)
      ) {
        return null;
      }
    }

    const effectiveBeforeDef = beforeDef ?? prevEffectiveAfterDef;
    let effectiveAfterDef: CustomWorldTableDef;
    if (afterDef) {
      if (
        !hasSchemaUpgrade &&
        normalizeCustomTableDefSignature(effectiveBeforeDef) !==
          normalizeCustomTableDefSignature(afterDef)
      ) {
        return null;
      }
      effectiveAfterDef = afterDef;
    } else {
      if (hasSchemaUpgrade) return null;
      effectiveAfterDef = effectiveBeforeDef;
    }

    prevAfterRows = afterRows;
    prevEffectiveAfterDef = effectiveAfterDef;
  }

  if (
    !prevAfterRows ||
    normalizeCustomRowsSignature(prevAfterRows) !==
      normalizeCustomRowsSignature(input.currentDbRows)
  ) {
    return null;
  }
  if (
    input.currentTableDef &&
    normalizeCustomTableDefSignature(prevEffectiveAfterDef) !==
      normalizeCustomTableDefSignature(input.currentTableDef)
  ) {
    return null;
  }

  let workingDef: CustomWorldTableDef = structuredClone(baseDef);
  let workingRows: CustomTableRow[] = structuredClone(baseRows);
  const updatedLaterDeltas: Array<{
    id: string;
    opJson: string;
    beforeJson: string;
    afterJson: string;
  }> = [];

  for (const later of input.laterSurvivingDeltasAsc) {
    const env = parseDeltaEnvelope(later.op_json);
    if (!env || !Array.isArray(env.ops) || env.ops.length === 0) return null;
    const parsedOps: CustomTableOp[] = [];
    for (const rawOp of env.ops) {
      const validOp = customTableOpSchema.safeParse(rawOp);
      if (!validOp.success) return null;
      parsedOps.push(validOp.data);
    }

    const replayRes = applyCustomTableMutation(workingDef, workingRows, parsedOps, {
      dryRun: true,
      allowDebt: false,
      mutationPolicy: 'strict',
      storyTime: Number(later.story_time),
      ...(typeof later.episode_id === 'string' && later.episode_id
        ? { episodeId: later.episode_id }
        : {}),
      ...(typeof env.generation === 'number' ? { generation: env.generation } : {}),
      deltaId: String(later.id),
      ...(typeof later.created_at === 'string' && later.created_at
        ? { createdAt: later.created_at }
        : {}),
    });
    if (!replayRes.ok || (replayRes.rejectedOps?.length ?? 0) > 0) return null;

    const nextDef: CustomWorldTableDef = {
      ...replayRes.def,
      ...(typeof later.created_at === 'string' && later.created_at
        ? { updatedAt: later.created_at }
        : {}),
    };
    updatedLaterDeltas.push({
      id: String(later.id),
      opJson: JSON.stringify({
        ops: parsedOps,
        schemaVersion: nextDef.schemaVersion,
        changes: replayRes.changes,
        ...(typeof env.generation === 'number' ? { generation: env.generation } : {}),
        beforeDef: workingDef,
        afterDef: nextDef,
      }),
      beforeJson: JSON.stringify(replayRes.previousRows),
      afterJson: JSON.stringify(replayRes.rows),
    });
    workingDef = nextDef;
    workingRows = replayRes.rows;
  }

  return {
    finalDef: workingDef,
    finalRows: workingRows,
    updatedLaterDeltas,
  };
}
