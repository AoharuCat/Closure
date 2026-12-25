import {
  applyCustomTableMutation,
  customWorldTableDefSchema,
  type CustomTableRow,
  type CustomWorldTableDef,
} from '@closure/shared-contracts';
import { getDb } from '@closure/storage-engine/db';
import {
  buildRestoredRowForLiveSchema,
  collectFormulaReferencedLiveColumns,
  defaultCustomColumnValue,
  hasFormulaEvaluationViolation,
  parseCustomSnapshotRows,
  parseDeltaEnvelope,
  persistCustomTableRowsInTx,
  tryReplayLaterCustomTableDeltas,
  type CustomDeltaRowWithRowid,
} from './customTableRollbackCore';
import { hasSqliteTable, isPlainRecord } from './typesAndSchemas';

function collectTouchedRowsAndColumns(deltas: readonly CustomDeltaRowWithRowid[]): {
  touchAllTable: boolean;
  touchedAllRows: Set<string>;
  touchedColsByRow: Map<string, Set<string>>;
} {
  let touchAllTable = false;
  const touchedAllRows = new Set<string>();
  const touchedColsByRow = new Map<string, Set<string>>();

  const markCell = (rowKey: string, column: string) => {
    if (!rowKey) return;
    if (column === '*') {
      touchedAllRows.add(rowKey);
      return;
    }
    let cols = touchedColsByRow.get(rowKey);
    if (!cols) {
      cols = new Set<string>();
      touchedColsByRow.set(rowKey, cols);
    }
    cols.add(column);
  };

  for (const delta of deltas) {
    let recordedAny = false;
    const env = parseDeltaEnvelope(delta.op_json);
    if (env && Array.isArray(env.changes)) {
      for (const ch of env.changes) {
        if (isPlainRecord(ch) && typeof ch.rowKey === 'string' && typeof ch.column === 'string') {
          markCell(ch.rowKey, ch.column);
          recordedAny = true;
        }
      }
    }
    if (env && Array.isArray(env.ops)) {
      for (const op of env.ops) {
        if (!isPlainRecord(op)) continue;
        if (op.op === 'upgrade_schema') {
          recordedAny = true;
          continue;
        }
        const rk = typeof op.rowKey === 'string' ? op.rowKey : undefined;
        if ((op.op === 'upsert_row' || op.op === 'remove_row') && rk) {
          touchedAllRows.add(rk);
          recordedAny = true;
        } else if (rk && typeof op.column === 'string') {
          markCell(rk, op.column);
          recordedAny = true;
        }
      }
    }

    const beforeSnap = parseCustomSnapshotRows(delta.before_json);
    const afterSnap = parseCustomSnapshotRows(delta.after_json);
    if (beforeSnap !== null && afterSnap !== null) {
      const beforeMap = new Map(beforeSnap.map((r) => [r.rowKey, r.values]));
      const afterMap = new Map(afterSnap.map((r) => [r.rowKey, r.values]));
      for (const [rk, afterVals] of afterMap) {
        const beforeVals = beforeMap.get(rk);
        if (!beforeVals) {
          touchedAllRows.add(rk);
          recordedAny = true;
          continue;
        }
        const colKeys = new Set([...Object.keys(beforeVals), ...Object.keys(afterVals)]);
        for (const col of colKeys) {
          if (JSON.stringify(beforeVals[col]) !== JSON.stringify(afterVals[col])) {
            markCell(rk, col);
            recordedAny = true;
          }
        }
      }
      for (const rk of beforeMap.keys()) {
        if (!afterMap.has(rk)) {
          touchedAllRows.add(rk);
          recordedAny = true;
        }
      }
    }

    if (!recordedAny) {
      const rowId = String(delta.row_id ?? '');
      if (rowId === '*') {
        touchAllTable = true;
      } else if (rowId) {
        touchedAllRows.add(rowId);
      }
    }
  }

  return { touchAllTable, touchedAllRows, touchedColsByRow };
}

/** Safe intermediate-chapter custom-table rollback via causal delta replay or selective undo. */
export function rollbackIntermediateCustomWorldTableDeltasInTx(
  db: ReturnType<typeof getDb>,
  projectId: string,
  tableId: string,
  priorDeltasAsc: readonly CustomDeltaRowWithRowid[],
  windowDeltasAsc: readonly CustomDeltaRowWithRowid[],
  targetDeltasAsc: readonly CustomDeltaRowWithRowid[],
  laterSurvivingDeltasAsc: readonly CustomDeltaRowWithRowid[],
  nowIso: string,
): number {
  const delDeltaStmt = db.prepare(
    'DELETE FROM closure_world_custom_delta WHERE project_id = ? AND id = ?',
  );
  const deleteTargetDeltas = (): number => {
    let removed = 0;
    for (const td of targetDeltasAsc) {
      removed += delDeltaStmt.run(projectId, String(td.id)).changes;
    }
    return removed;
  };

  const hasTableCatalog = hasSqliteTable(db, 'closure_world_custom_table');
  let currentTableDef: CustomWorldTableDef | null = null;
  if (hasTableCatalog) {
    const tableRow = db
      .prepare(
        `SELECT schema_json FROM closure_world_custom_table
         WHERE project_id = ? AND table_id = ?`,
      )
      .get(projectId, tableId) as { schema_json: string } | undefined;
    if (!tableRow) {
      return deleteTargetDeltas();
    }
    try {
      const parsed = customWorldTableDefSchema.safeParse(JSON.parse(tableRow.schema_json));
      if (parsed.success) currentTableDef = parsed.data;
    } catch {
      // Proceed to selective fallback if schema_json cannot be parsed.
    }
  }

  const rawCurrentDbRows = db
    .prepare(
      `SELECT row_id, data_json, sort_order
       FROM closure_world_custom_row
       WHERE project_id = ? AND table_id = ?
       ORDER BY sort_order ASC, row_id ASC`,
    )
    .all(projectId, tableId) as Array<{ row_id: string; data_json: string; sort_order: number }>;

  let currentDbRowsValid = true;
  const currentDbRows: CustomTableRow[] = [];
  const currentRowsMap = new Map<string, Record<string, unknown>>();
  for (const row of rawCurrentDbRows) {
    try {
      const parsed = JSON.parse(row.data_json) as unknown;
      if (isPlainRecord(parsed)) {
        currentRowsMap.set(row.row_id, structuredClone(parsed));
        currentDbRows.push({ rowKey: row.row_id, values: structuredClone(parsed) });
      } else {
        currentDbRowsValid = false;
      }
    } catch {
      currentDbRowsValid = false;
    }
  }

  const replayed = tryReplayLaterCustomTableDeltas({
    hasTableCatalog,
    currentTableDef,
    currentDbRows: currentDbRowsValid ? currentDbRows : null,
    priorDeltasAsc,
    windowDeltasAsc,
    targetDeltasAsc,
    laterSurvivingDeltasAsc,
  });
  if (replayed) {
    if (hasTableCatalog) {
      db.prepare(
        `UPDATE closure_world_custom_table
         SET schema_json = ?, updated_at = ?
         WHERE project_id = ? AND table_id = ?`,
      ).run(JSON.stringify(replayed.finalDef), nowIso, projectId, tableId);
    }
    persistCustomTableRowsInTx(db, projectId, tableId, replayed.finalRows, nowIso);
    const updateDeltaStmt = db.prepare(
      `UPDATE closure_world_custom_delta
       SET op_json = ?, before_json = ?, after_json = ?
       WHERE project_id = ? AND id = ?`,
    );
    for (const updated of replayed.updatedLaterDeltas) {
      updateDeltaStmt.run(
        updated.opJson,
        updated.beforeJson,
        updated.afterJson,
        projectId,
        updated.id,
      );
    }
    return deleteTargetDeltas();
  }

  const liveColumns = currentTableDef?.columns ?? null;
  const liveColKeys = liveColumns ? new Set(liveColumns.map((c) => c.key)) : null;
  const liveColMap = liveColumns ? new Map(liveColumns.map((c) => [c.key, c])) : null;

  const laterTouched = collectTouchedRowsAndColumns(laterSurvivingDeltasAsc);
  const isRowTouchedLater = (rowKey: string): boolean =>
    laterTouched.touchAllTable ||
    laterTouched.touchedAllRows.has(rowKey) ||
    (laterTouched.touchedColsByRow.get(rowKey)?.size ?? 0) > 0;
  const isCellTouchedLater = (rowKey: string, col: string): boolean =>
    laterTouched.touchAllTable ||
    laterTouched.touchedAllRows.has(rowKey) ||
    Boolean(laterTouched.touchedColsByRow.get(rowKey)?.has(col));

  for (let i = targetDeltasAsc.length - 1; i >= 0; i--) {
    const td = targetDeltasAsc[i]!;
    const beforeSnap = parseCustomSnapshotRows(td.before_json);
    const afterSnap = parseCustomSnapshotRows(td.after_json);
    if (beforeSnap !== null && afterSnap !== null) {
      const beforeMap = new Map(beforeSnap.map((r) => [r.rowKey, r.values]));
      const afterMap = new Map(afterSnap.map((r) => [r.rowKey, r.values]));

      for (const [rk, afterVals] of afterMap) {
        const beforeVals = beforeMap.get(rk);
        if (!beforeVals) {
          if (!isRowTouchedLater(rk)) currentRowsMap.delete(rk);
          continue;
        }
        const curVals = currentRowsMap.get(rk);
        if (!curVals) continue;
        const cols = new Set([...Object.keys(beforeVals), ...Object.keys(afterVals)]);
        for (const col of cols) {
          if (JSON.stringify(beforeVals[col]) !== JSON.stringify(afterVals[col])) {
            if (!isCellTouchedLater(rk, col)) {
              if (Object.hasOwn(beforeVals, col) && beforeVals[col] !== undefined) {
                if (!liveColKeys || liveColKeys.has(col)) {
                  curVals[col] = structuredClone(beforeVals[col]);
                }
              } else if (!liveColKeys || !liveColKeys.has(col)) {
                delete curVals[col];
              }
            }
          }
        }
      }

      for (const [rk, beforeVals] of beforeMap) {
        if (!afterMap.has(rk) && !isRowTouchedLater(rk) && !currentRowsMap.has(rk)) {
          currentRowsMap.set(rk, buildRestoredRowForLiveSchema(beforeVals, currentTableDef));
        }
      }
      continue;
    }

    const legacyRowId = String(td.row_id ?? '');
    if (legacyRowId && legacyRowId !== '*' && !isRowTouchedLater(legacyRowId)) {
      const rawBefore = typeof td.before_json === 'string' ? td.before_json.trim() : '';
      if (!rawBefore || rawBefore === 'null') {
        currentRowsMap.delete(legacyRowId);
      } else {
        try {
          const parsedBefore = JSON.parse(rawBefore) as unknown;
          if (isPlainRecord(parsedBefore)) {
            const keys = Object.keys(parsedBefore);
            const isEnvelope =
              typeof parsedBefore.rowKey === 'string' &&
              isPlainRecord(parsedBefore.values) &&
              keys.every((k) => k === 'rowKey' || k === 'values');
            const targetKey = isEnvelope ? (parsedBefore.rowKey as string) : legacyRowId;
            const targetValues = isEnvelope
              ? (parsedBefore.values as Record<string, unknown>)
              : parsedBefore;
            if (!isRowTouchedLater(targetKey)) {
              currentRowsMap.set(
                targetKey,
                buildRestoredRowForLiveSchema(targetValues, currentTableDef),
              );
            }
          }
        } catch {
          // Ignore unparseable legacy before_json.
        }
      }
    }
  }

  let finalRows: CustomTableRow[] = [...currentRowsMap.entries()].map(([rowKey, values]) => ({
    rowKey,
    values,
  }));
  if (currentTableDef && currentTableDef.columns.some((c) => c.type === 'computed_formula')) {
    const formulaReferencedCols = collectFormulaReferencedLiveColumns(currentTableDef, liveColMap!);
    for (const row of finalRows) {
      for (const col of formulaReferencedCols) {
        if (!Object.hasOwn(row.values, col.key) || row.values[col.key] === undefined) {
          row.values[col.key] = defaultCustomColumnValue(col);
        }
      }
    }

    const recomputed = applyCustomTableMutation(currentTableDef, finalRows, [], {
      dryRun: true,
      allowDebt: true,
    });
    if (recomputed.ok) {
      finalRows = recomputed.rows;
    } else if (!hasFormulaEvaluationViolation(recomputed.violations)) {
      const formulaOnlyDef: CustomWorldTableDef = {
        ...currentTableDef,
        invariants: [],
        columns: currentTableDef.columns.map((c) => ({
          ...c,
          min: undefined,
          max: undefined,
          maxColRef: undefined,
          enumValues: undefined,
        })),
      };
      const formulaOnlyRecomputed = applyCustomTableMutation(formulaOnlyDef, finalRows, [], {
        dryRun: true,
        allowDebt: true,
      });
      if (formulaOnlyRecomputed.ok) {
        finalRows = formulaOnlyRecomputed.rows;
      }
    }
  }

  persistCustomTableRowsInTx(db, projectId, tableId, finalRows, nowIso);
  return deleteTargetDeltas();
}
