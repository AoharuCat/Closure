import { randomUUID } from 'node:crypto';
import {
  applyCustomTableMutation,
  conformTableRowsToDef,
  customTableOpSchema,
  customTableRowSchema,
  customWorldTableDefSchema,
  recommendCustomTableRenderMode,
  renderCustomTableInline,
  type ClampedCellRecord,
  type CustomTableCategory,
  type CustomTableCellChange,
  type CustomTableDeltaRecord,
  type CustomTableInlineTrigger,
  type CustomTableMode,
  type CustomTableMutationPolicy,
  type CustomTableMutationResult,
  type CustomTableOp,
  type CustomTableOpInput,
  type CustomTableRow,
  type CustomWorldTableDef,
  type CustomWorldTableDefInput,
  type RejectedCustomTableOp,
  type TableMutationViolation,
} from '@closure/shared-contracts';
import {
  groupCustomTableMetricsByLocation,
  projectCustomTablesToAtlasLocations,
  type AtlasLocationMetricSummary,
  type AtlasWorkspace,
} from '@closure/shared-contracts/atlas';
import { getDb } from './index';
import {
  isRestrictedJsonRecord,
  pruneRestrictedJsonValue,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

// ── SQLite 行与对外领域类型 ──

interface CustomTableDbRow {
  project_id: string;
  table_id: string;
  schema_json: string;
  updated_at: string;
}

interface CustomTableListDbRow extends CustomTableDbRow {
  row_count: number;
  delta_count: number;
  latest_story_time: number | null;
}

interface CustomRowDbRow {
  row_id: string;
  data_json: string;
  sort_order: number;
  updated_at: string;
}

interface CustomDeltaDbRow {
  id: string;
  project_id: string;
  table_id: string;
  row_id: string;
  story_time: number;
  chapter_id: string | null;
  episode_id: string | null;
  op_json: string;
  before_json: string | null;
  after_json: string | null;
  source: string;
  created_at: string;
}

interface DeltaOpEnvelope {
  ops: CustomTableOp[];
  schemaVersion: number;
  changes: CustomTableCellChange[];
  generation?: number;
  beforeDef?: CustomWorldTableDef;
  afterDef?: CustomWorldTableDef;
}

export interface StoredCustomTableDelta {
  id: string;
  projectId: string;
  tableId: string;
  rowId: string;
  storyTime: number;
  chapterId?: string;
  episodeId?: string;
  source: string;
  createdAt: string;
  deltaRecord: CustomTableDeltaRecord;
}

export interface CustomWorldTableSummary {
  tableId: string;
  def: CustomWorldTableDef;
  rowCount: number;
  deltaCount: number;
  updatedAt: string;
  latestStoryTime: number | null;
}

export interface CustomWorldTableDetail {
  projectId: string;
  tableId: string;
  def: CustomWorldTableDef;
  rows: CustomTableRow[];
  recentDeltas: StoredCustomTableDelta[];
  updatedAt: string;
}

export interface CustomWorldTableAsOfSnapshot {
  projectId: string;
  tableId: string;
  atStoryTime: number;
  def: CustomWorldTableDef;
  rows: CustomTableRow[];
  deltaCountApplied: number;
  latestAppliedStoryTime: number | null;
  latestAppliedDeltaId: string | null;
  futureDeltaCount: number;
}

export interface MutateCustomWorldTableInput {
  projectId: string;
  tableId: string;
  op?: CustomTableOpInput | readonly CustomTableOpInput[];
  ops?: readonly CustomTableOpInput[];
  storyTime?: number;
  chapterId?: string;
  episodeId?: string;
  generation?: number;
  source?: string;
  dryRun?: boolean;
  allowDebt?: boolean;
  allowHistoricalEdit?: boolean;
  mutationPolicy?: CustomTableMutationPolicy;
  strict?: boolean;
  trigger?: CustomTableInlineTrigger;
  deltaId?: string;
}

export interface MutateCustomWorldTablePreview {
  def: CustomWorldTableDef;
  rows: CustomTableRow[];
  previousRows: CustomTableRow[];
  changes: CustomTableCellChange[];
  violations: TableMutationViolation[];
  applied: boolean;
  dryRun: boolean;
}

export interface MutateCustomWorldTableResult {
  ok: boolean;
  committed: boolean;
  dryRun: boolean;
  def: CustomWorldTableDef;
  rows: CustomTableRow[];
  previousRows: CustomTableRow[];
  changes: CustomTableCellChange[];
  violations: TableMutationViolation[];
  partial?: boolean;
  clampedCells?: ClampedCellRecord[];
  rejectedOps?: RejectedCustomTableOp[];
  error?: string;
  preview: MutateCustomWorldTablePreview;
  deltaRecord?: CustomTableDeltaRecord;
  storedDelta?: StoredCustomTableDelta;
  renderedFull: string;
  renderedCompact: string;
  renderRecommendation: 'full' | 'compact';
}

export interface CustomWorldTableQuestAlert {
  rowKey: string;
  label: string;
  status: string;
}

export interface CustomWorldTableBottleneck {
  rowKey: string;
  column: string;
  label: string;
  value: number;
  threshold?: number;
  reason: string;
}

export interface CustomWorldTableRadarEntry {
  tableId: string;
  name: string;
  category: CustomTableCategory;
  mode: CustomTableMode;
  promptTier: CustomWorldTableDef['promptTier'];
  ownerSubjectId?: string;
  rowCount: number;
  activeQuests: CustomWorldTableQuestAlert[];
  alerts: string[];
  resourceBottlenecks: CustomWorldTableBottleneck[];
  renderRecommendation: 'full' | 'compact';
  compactPreview: string;
  updatedAt: string;
}

export interface CustomWorldTablesRadarSummary {
  projectId: string;
  tableCount: number;
  tables: CustomWorldTableRadarEntry[];
  activeQuests: Array<CustomWorldTableQuestAlert & { tableId: string; tableName: string }>;
  alerts: Array<{ tableId: string; tableName: string; message: string }>;
  resourceBottlenecks: Array<CustomWorldTableBottleneck & { tableId: string; tableName: string }>;
  overallRenderRecommendation: 'full' | 'compact';
  promptText: string;
}

// ── 内部解析与校验辅助 ──

function requireNonEmptyId(value: string, fieldName: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) throw new Error(`${fieldName} 不能为空`);
  return trimmed;
}
function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  return raw ? (JSON.parse(raw) as T) : fallback;
}
function parseStoredDef(schemaJson: string): CustomWorldTableDef {
  return customWorldTableDefSchema.parse(JSON.parse(schemaJson));
}
function parseStoredRows(rows: readonly CustomRowDbRow[]): CustomTableRow[] {
  return rows.map((row) =>
    customTableRowSchema.parse({ rowKey: row.row_id, values: JSON.parse(row.data_json) }),
  );
}

function mapDeltaDbRow(row: CustomDeltaDbRow): StoredCustomTableDelta {
  const parsedOp = parseJsonSafe<DeltaOpEnvelope | CustomTableOp[]>(row.op_json, {
    ops: [],
    schemaVersion: 1,
    changes: [],
  });
  const opsRaw = Array.isArray(parsedOp) ? parsedOp : (parsedOp.ops ?? []);
  const ops = opsRaw.map((item) => customTableOpSchema.parse(item));
  const changes = Array.isArray(parsedOp) ? [] : (parsedOp.changes ?? []);
  const schemaVersion = Array.isArray(parsedOp) ? 1 : (parsedOp.schemaVersion ?? 1);
  const generation = Array.isArray(parsedOp) ? undefined : parsedOp.generation;
  const beforeRows = parseJsonSafe<CustomTableRow[]>(row.before_json, []).map((r) =>
    customTableRowSchema.parse(r),
  );
  const afterRows = parseJsonSafe<CustomTableRow[]>(row.after_json, []).map((r) =>
    customTableRowSchema.parse(r),
  );

  const deltaRecord: CustomTableDeltaRecord = {
    id: row.id,
    tableId: row.table_id,
    schemaVersion,
    ...(row.episode_id ? { episodeId: row.episode_id } : {}),
    storyTime: row.story_time,
    ...(generation !== undefined ? { generation } : {}),
    ops,
    changes,
    beforeRows,
    afterRows,
    dryRun: false,
    createdAt: row.created_at,
  };

  return {
    id: row.id,
    projectId: row.project_id,
    tableId: row.table_id,
    rowId: row.row_id,
    storyTime: row.story_time,
    ...(row.chapter_id ? { chapterId: row.chapter_id } : {}),
    ...(row.episode_id ? { episodeId: row.episode_id } : {}),
    source: row.source,
    createdAt: row.created_at,
    deltaRecord,
  };
}

function extractDeltaEnvelope(row: CustomDeltaDbRow): DeltaOpEnvelope | null {
  const raw = parseJsonSafe<DeltaOpEnvelope | CustomTableOp[] | null>(row.op_json, null);
  if (!raw || Array.isArray(raw)) return null;
  return raw;
}

function summarizeAffectedRowId(
  ops: readonly CustomTableOp[],
  changes: readonly CustomTableCellChange[],
): string {
  const rowKeys = new Set<string>();
  for (const c of changes) if (c.rowKey) rowKeys.add(c.rowKey);
  if (rowKeys.size === 1) return [...rowKeys][0]!;
  for (const op of ops)
    if ('rowKey' in op && typeof op.rowKey === 'string' && op.rowKey) rowKeys.add(op.rowKey);
  if (rowKeys.size === 1) return [...rowKeys][0]!;
  return rowKeys.size > 1 ? '*' : 'default';
}

function inferInlineTrigger(
  ops: readonly CustomTableOpInput[],
  changes: readonly CustomTableCellChange[],
): CustomTableInlineTrigger {
  if (ops.some((op) => op.op === 'upgrade_schema')) return 'major_breakthrough_or_upgrade';
  if (ops.some((op) => op.op === 'unlock')) return 'first_awakening_or_unlock';
  for (const ch of changes) {
    const b = (ch.before as { level?: unknown } | null)?.level;
    const a = (ch.after as { level?: unknown } | null)?.level;
    if (typeof b === 'number' && typeof a === 'number' && a > b)
      return 'major_breakthrough_or_upgrade';
  }
  return 'routine_delta';
}

function formatViolationError(violations: readonly TableMutationViolation[]): string {
  return violations.map((v) => `[${v.code}] ${v.message}`).join('；');
}

function loadRowsForTable(projectId: string, tableId: string): CustomTableRow[] {
  const rowRows = getDb()
    .prepare(
      'SELECT row_id, data_json, sort_order, updated_at FROM closure_world_custom_row WHERE project_id = ? AND table_id = ? ORDER BY sort_order ASC, row_id ASC',
    )
    .all(projectId, tableId) as CustomRowDbRow[];
  return parseStoredRows(rowRows);
}

function persistRowsInTx(
  projectId: string,
  tableId: string,
  rows: readonly CustomTableRow[],
  nowIso: string,
): void {
  const db = getDb();
  const existingOrderRows = db
    .prepare(
      'SELECT row_id, sort_order FROM closure_world_custom_row WHERE project_id = ? AND table_id = ?',
    )
    .all(projectId, tableId) as Array<{ row_id: string; sort_order: number }>;
  const orderMap = new Map<string, number>();
  let nextSortOrder = 0;
  for (const r of existingOrderRows) {
    orderMap.set(r.row_id, r.sort_order);
    if (r.sort_order >= nextSortOrder) nextSortOrder = r.sort_order + 1;
  }
  const upsertStmt = db.prepare(
    'INSERT INTO closure_world_custom_row (project_id, table_id, row_id, data_json, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, table_id, row_id) DO UPDATE SET data_json = excluded.data_json, sort_order = excluded.sort_order, updated_at = excluded.updated_at',
  );
  const keepKeys = new Set<string>();
  for (const row of rows) {
    keepKeys.add(row.rowKey);
    upsertStmt.run(
      projectId,
      tableId,
      row.rowKey,
      JSON.stringify(row.values),
      orderMap.get(row.rowKey) ?? nextSortOrder++,
      nowIso,
    );
  }
  for (const existing of existingOrderRows) {
    if (!keepKeys.has(existing.row_id)) {
      db.prepare(
        'DELETE FROM closure_world_custom_row WHERE project_id = ? AND table_id = ? AND row_id = ?',
      ).run(projectId, tableId, existing.row_id);
    }
  }
}

// ── CRUD 与投影查询 ──

function loadDeltasForTable(
  projectId: string,
  tableId: string,
  deltaLimit: number,
  maxStoryTime?: number,
): StoredCustomTableDelta[] {
  const timeClause = maxStoryTime !== undefined ? ' AND story_time <= ?' : '';
  const bindings: Array<string | number> =
    maxStoryTime !== undefined
      ? [projectId, tableId, maxStoryTime, deltaLimit]
      : [projectId, tableId, deltaLimit];
  const deltaRows = getDb()
    .prepare(
      `SELECT id, project_id, table_id, row_id, story_time, chapter_id, episode_id, op_json, before_json, after_json, source, created_at
     FROM closure_world_custom_delta WHERE project_id = ? AND table_id = ?${timeClause} ORDER BY story_time DESC, rowid DESC LIMIT ?`,
    )
    .all(...bindings) as CustomDeltaDbRow[];
  return deltaRows.map(mapDeltaDbRow);
}

/** 列出指定项目的全部自定义系统表定义及当前行/变更摘要。 */
export function listCustomWorldTables(
  projectId: string,
  opts?: { allowAdult?: boolean; adultSubjectIds?: ReadonlySet<string> },
): CustomWorldTableSummary[] {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const allowAdult = opts?.allowAdult === true;
  const rows = getDb()
    .prepare(
      `SELECT t.project_id, t.table_id, t.schema_json, t.updated_at,
            (SELECT COUNT(*) FROM closure_world_custom_row r WHERE r.project_id = t.project_id AND r.table_id = t.table_id) AS row_count,
            (SELECT COUNT(*) FROM closure_world_custom_delta d WHERE d.project_id = t.project_id AND d.table_id = t.table_id) AS delta_count,
            (SELECT MAX(d.story_time) FROM closure_world_custom_delta d WHERE d.project_id = t.project_id AND d.table_id = t.table_id) AS latest_story_time
     FROM closure_world_custom_table t WHERE t.project_id = ? ORDER BY t.updated_at DESC, t.table_id ASC`,
    )
    .all(pid) as CustomTableListDbRow[];

  const summaries: CustomWorldTableSummary[] = [];
  for (const row of rows) {
    const rawDef = parseStoredDef(row.schema_json);
    if (!allowAdult && isAdultCustomTableDef(rawDef, opts?.adultSubjectIds)) continue;
    if (allowAdult) {
      summaries.push({
        tableId: row.table_id,
        def: rawDef,
        rowCount: row.row_count,
        deltaCount: row.delta_count,
        updatedAt: row.updated_at,
        latestStoryTime: row.latest_story_time ?? null,
      });
      continue;
    }
    const safeRows = sanitizeRowsForAllAges(loadRowsForTable(pid, row.table_id));
    const safeDeltas = sanitizeDeltasForAllAges(loadDeltasForTable(pid, row.table_id, 500));
    summaries.push({
      tableId: row.table_id,
      def: pruneRestrictedJsonValue(rawDef, CUSTOM_TABLE_ADULT_PRUNE),
      rowCount: safeRows.length,
      deltaCount: safeDeltas.length,
      updatedAt: row.updated_at,
      latestStoryTime: safeDeltas.length > 0 ? safeDeltas[0]!.storyTime : null,
    });
  }
  return summaries;
}

/** 读取单张自定义系统表的 schema、当前行记录及最近变更流水。 */
export function getCustomWorldTable(
  projectId: string,
  tableId: string,
  opts?: {
    deltaLimit?: number;
    maxStoryTime?: number;
    allowAdult?: boolean;
    adultSubjectIds?: ReadonlySet<string>;
  },
): CustomWorldTableDetail | null {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const tid = requireNonEmptyId(tableId, 'tableId');
  const allowAdult = opts?.allowAdult === true;
  const deltaLimit = Math.max(1, Math.min(500, Math.floor(opts?.deltaLimit ?? 50)));
  const maxStoryTime = opts?.maxStoryTime;
  if (maxStoryTime !== undefined && !Number.isInteger(maxStoryTime)) {
    throw new Error(`maxStoryTime 必须为整数，收到 ${String(maxStoryTime)}`);
  }
  const tableRow = getDb()
    .prepare(
      `SELECT project_id, table_id, schema_json, updated_at FROM closure_world_custom_table WHERE project_id = ? AND table_id = ?`,
    )
    .get(pid, tid) as CustomTableDbRow | undefined;
  if (!tableRow) return null;

  const rawDef = parseStoredDef(tableRow.schema_json);
  if (!allowAdult && isAdultCustomTableDef(rawDef, opts?.adultSubjectIds)) return null;
  const def = allowAdult ? rawDef : pruneRestrictedJsonValue(rawDef, CUSTOM_TABLE_ADULT_PRUNE);
  const rawRows = loadRowsForTable(pid, tid);
  const rows = allowAdult ? rawRows : sanitizeRowsForAllAges(rawRows);
  const rawDeltas = loadDeltasForTable(
    pid,
    tid,
    allowAdult ? deltaLimit : Math.min(500, deltaLimit * 3),
    maxStoryTime,
  );
  const recentDeltas = allowAdult
    ? rawDeltas
    : sanitizeDeltasForAllAges(rawDeltas).slice(0, deltaLimit);
  return { projectId: pid, tableId: tid, def, rows, recentDeltas, updatedAt: tableRow.updated_at };
}

/** 新建或更新自定义系统表定义；传入 initialRows 时原子验证并重算衍生列。 */
export function upsertCustomWorldTable(
  projectId: string,
  defInput: CustomWorldTableDefInput,
  initialRows?: readonly CustomTableRow[],
): CustomWorldTableDetail {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const nowIso = new Date().toISOString();
  const parsedDef = customWorldTableDefSchema.parse({
    ...defInput,
    updatedAt: defInput.updatedAt ?? nowIso,
  });

  const db = getDb();
  const tx = db.transaction((): void => {
    const existing = db
      .prepare(
        'SELECT project_id, schema_json FROM closure_world_custom_table WHERE project_id = ? AND table_id = ?',
      )
      .get(pid, parsedDef.tableId) as { project_id: string; schema_json: string } | undefined;

    const existingRows =
      existing && initialRows === undefined ? loadRowsForTable(pid, parsedDef.tableId) : [];
    const conformed =
      existing && initialRows === undefined
        ? conformTableRowsToDef(parsedDef, existingRows, { pruneRemovedColumns: true })
        : undefined;
    const targetRows: CustomTableRow[] =
      initialRows !== undefined
        ? initialRows.map((r) => customTableRowSchema.parse(r))
        : (conformed?.rows ?? []);

    const validated = applyCustomTableMutation(parsedDef, targetRows, [], {
      dryRun: true,
      allowDebt: false,
    });
    if (!validated.ok) {
      throw new Error(
        `自定义系统表 '${parsedDef.tableId}' 定义/初始行校验失败: ${formatViolationError(validated.violations)}`,
      );
    }

    db.prepare(
      'INSERT INTO closure_world_custom_table (project_id, table_id, schema_json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(project_id, table_id) DO UPDATE SET schema_json = excluded.schema_json, updated_at = excluded.updated_at',
    ).run(pid, parsedDef.tableId, JSON.stringify(validated.def), nowIso);

    if (initialRows !== undefined) {
      db.prepare('DELETE FROM closure_world_custom_row WHERE project_id = ? AND table_id = ?').run(
        pid,
        parsedDef.tableId,
      );
      const insertRow = db.prepare(
        'INSERT INTO closure_world_custom_row (project_id, table_id, row_id, data_json, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      for (let i = 0; i < validated.rows.length; i++) {
        const row = validated.rows[i]!;
        insertRow.run(pid, parsedDef.tableId, row.rowKey, JSON.stringify(row.values), i, nowIso);
      }
    } else if (existing && validated.rows.length > 0) {
      persistRowsInTx(pid, parsedDef.tableId, validated.rows, nowIso);
      if (
        conformed &&
        (conformed.changed || JSON.stringify(existingRows) !== JSON.stringify(validated.rows))
      ) {
        const changes: CustomTableCellChange[] = conformed.adjustments.map((a) => ({
          rowKey: a.rowKey,
          column: a.column,
          before: a.before,
          after: a.after,
          op: 'schema_conform',
        }));
        const maxT = (
          db
            .prepare(
              'SELECT COALESCE(MAX(story_time), 0) AS t FROM closure_world_custom_delta WHERE project_id = ? AND table_id = ?',
            )
            .get(pid, parsedDef.tableId) as { t: number }
        ).t;
        const envelope: DeltaOpEnvelope = {
          ops: [],
          schemaVersion: validated.def.schemaVersion,
          changes,
          beforeDef: parseStoredDef(existing.schema_json),
          afterDef: validated.def,
        };
        db.prepare(
          'INSERT INTO closure_world_custom_delta (id, project_id, table_id, row_id, story_time, chapter_id, episode_id, op_json, before_json, after_json, source, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)',
        ).run(
          `${parsedDef.tableId}@conform:${randomUUID()}`,
          pid,
          parsedDef.tableId,
          summarizeAffectedRowId([], changes),
          maxT,
          JSON.stringify(envelope),
          JSON.stringify(existingRows),
          JSON.stringify(validated.rows),
          'schema_conform',
          nowIso,
        );
      }
    }
  });

  tx();
  const detail = getCustomWorldTable(pid, parsedDef.tableId, { allowAdult: true });
  if (!detail) throw new Error(`自定义系统表 '${parsedDef.tableId}' 持久化后回读失败`);
  return detail;
}

/** 删除指定项目内的单张自定义系统表（包含行与变更流水）。 */
export function deleteCustomWorldTable(projectId: string, tableId: string): boolean {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const tid = requireNonEmptyId(tableId, 'tableId');
  const db = getDb();
  return db.transaction((): boolean => {
    db.prepare('DELETE FROM closure_world_custom_delta WHERE project_id = ? AND table_id = ?').run(
      pid,
      tid,
    );
    db.prepare('DELETE FROM closure_world_custom_row WHERE project_id = ? AND table_id = ?').run(
      pid,
      tid,
    );
    return (
      db
        .prepare('DELETE FROM closure_world_custom_table WHERE project_id = ? AND table_id = ?')
        .run(pid, tid).changes > 0
    );
  })();
}

/** 清空指定项目的全部自定义系统表、行记录与变更流水。 */
export function deleteCustomWorldTablesForProject(projectId: string): {
  deletedTables: number;
  deletedRows: number;
  deletedDeltas: number;
} {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const db = getDb();
  return db.transaction(() => ({
    deletedDeltas: db
      .prepare('DELETE FROM closure_world_custom_delta WHERE project_id = ?')
      .run(pid).changes,
    deletedRows: db.prepare('DELETE FROM closure_world_custom_row WHERE project_id = ?').run(pid)
      .changes,
    deletedTables: db
      .prepare('DELETE FROM closure_world_custom_table WHERE project_id = ?')
      .run(pid).changes,
  }))();
}

// ── 确定性变更执行与 Dry-Run 模拟 ──

function normalizeOpsInput(input: MutateCustomWorldTableInput): CustomTableOpInput[] {
  const list: CustomTableOpInput[] = [];
  if (input.op !== undefined) {
    if (Array.isArray(input.op)) {
      list.push(...(input.op as readonly CustomTableOpInput[]));
    } else {
      list.push(input.op as CustomTableOpInput);
    }
  }
  if (input.ops !== undefined) {
    list.push(...input.ops);
  }
  if (list.length === 0) {
    throw new Error('mutateCustomWorldTable 需要至少提供一条 op');
  }
  return list;
}

/**
 * 在 SQLite 事务边界内对自定义系统表执行确定性变更（或 dryRun 模拟）：
 * - 校验证据公式、币种下界/allowDebt、冷却定时器、经验升级、任务完成、schema 升级与表级不变量
 * - `!dryRun` 且零违规时原子更新 schema / 行记录并落盘 delta 审计流；任何异常或违规均不污染数据库
 */
export function mutateCustomWorldTable(
  input: MutateCustomWorldTableInput,
): MutateCustomWorldTableResult {
  const pid = requireNonEmptyId(input.projectId, 'projectId');
  const tid = requireNonEmptyId(input.tableId, 'tableId');
  const opsInput = normalizeOpsInput(input);
  const dryRun = input.dryRun === true;
  const storyTime = input.storyTime ?? 0;
  if (!Number.isInteger(storyTime)) {
    throw new Error(`storyTime 必须为整数，收到 ${String(input.storyTime)}`);
  }
  const source = requireNonEmptyId(input.source ?? 'manual', 'source');
  const nowIso = new Date().toISOString();
  const deltaId = input.deltaId ?? `${tid}@t${storyTime}:${randomUUID()}`;

  const db = getDb();

  const runMutationTx = db.transaction(
    (): {
      previousDef: CustomWorldTableDef;
      result: CustomTableMutationResult;
      storedDelta?: StoredCustomTableDelta;
    } => {
      const tableRow = db
        .prepare(
          `SELECT project_id, table_id, schema_json, updated_at
         FROM closure_world_custom_table
         WHERE project_id = ? AND table_id = ?`,
        )
        .get(pid, tid) as CustomTableDbRow | undefined;

      if (!tableRow) {
        throw new Error(`自定义系统表 '${tid}' 不存在于项目 '${pid}'`);
      }

      const previousDef = parseStoredDef(tableRow.schema_json);
      const currentRows = loadRowsForTable(pid, tid);

      const result = applyCustomTableMutation(previousDef, currentRows, opsInput, {
        dryRun,
        allowDebt: input.allowDebt,
        allowHistoricalEdit: input.allowHistoricalEdit,
        mutationPolicy: input.mutationPolicy ?? (input.strict ? 'strict' : undefined),
        episodeId: input.episodeId,
        storyTime,
        generation: input.generation,
        deltaId,
        createdAt: nowIso,
      });

      if (!result.ok || dryRun) return { previousDef, result };

      const nextDef: CustomWorldTableDef = { ...result.def, updatedAt: nowIso };
      db.prepare(
        'UPDATE closure_world_custom_table SET schema_json = ?, updated_at = ? WHERE project_id = ? AND table_id = ?',
      ).run(JSON.stringify(nextDef), nowIso, pid, tid);
      persistRowsInTx(pid, tid, result.rows, nowIso);

      const parsedOps = result.appliedOps ?? opsInput.map((op) => customTableOpSchema.parse(op));
      const affectedRowId = summarizeAffectedRowId(parsedOps, result.changes);
      const envelope: DeltaOpEnvelope = {
        ops: parsedOps,
        schemaVersion: nextDef.schemaVersion,
        changes: result.changes,
        ...(input.generation !== undefined ? { generation: input.generation } : {}),
        beforeDef: previousDef,
        afterDef: nextDef,
      };
      db.prepare(
        'INSERT INTO closure_world_custom_delta (id, project_id, table_id, row_id, story_time, chapter_id, episode_id, op_json, before_json, after_json, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(
        deltaId,
        pid,
        tid,
        affectedRowId,
        storyTime,
        input.chapterId ?? null,
        input.episodeId ?? null,
        JSON.stringify(envelope),
        JSON.stringify(result.previousRows),
        JSON.stringify(result.rows),
        source,
        nowIso,
      );

      const deltaRecord: CustomTableDeltaRecord = {
        id: deltaId,
        tableId: tid,
        schemaVersion: nextDef.schemaVersion,
        ...(input.episodeId ? { episodeId: input.episodeId } : {}),
        storyTime,
        ...(input.generation !== undefined ? { generation: input.generation } : {}),
        ops: parsedOps,
        changes: result.changes,
        beforeRows: result.previousRows,
        afterRows: result.rows,
        dryRun: false,
        createdAt: nowIso,
      };

      const storedDelta: StoredCustomTableDelta = {
        id: deltaId,
        projectId: pid,
        tableId: tid,
        rowId: affectedRowId,
        storyTime,
        ...(input.chapterId ? { chapterId: input.chapterId } : {}),
        ...(input.episodeId ? { episodeId: input.episodeId } : {}),
        source,
        createdAt: nowIso,
        deltaRecord,
      };

      return {
        previousDef,
        result: { ...result, def: nextDef, deltaRecord },
        storedDelta,
      };
    },
  );

  const { result, storedDelta } = runMutationTx();
  const trigger = input.trigger ?? inferInlineTrigger(opsInput, result.changes);
  const renderRecommendation = recommendCustomTableRenderMode(trigger);
  const renderedFull = renderCustomTableInline(
    result.def,
    result.rows,
    result.previousRows,
    'full',
  );
  const renderedCompact = renderCustomTableInline(
    result.def,
    result.rows,
    result.previousRows,
    'compact',
  );
  const committed = result.ok && !dryRun;
  const error = result.ok ? undefined : formatViolationError(result.violations);
  const preview: MutateCustomWorldTablePreview = {
    def: result.def,
    rows: result.rows,
    previousRows: result.previousRows,
    changes: result.changes,
    violations: result.violations,
    applied: result.applied,
    dryRun,
  };
  return {
    ok: result.ok,
    committed,
    dryRun,
    def: result.def,
    rows: result.rows,
    previousRows: result.previousRows,
    changes: result.changes,
    violations: result.violations,
    ...(result.partial ? { partial: true } : {}),
    ...(result.clampedCells?.length ? { clampedCells: result.clampedCells } : {}),
    ...(result.rejectedOps?.length ? { rejectedOps: result.rejectedOps } : {}),
    ...(error ? { error } : {}),
    preview,
    ...(result.deltaRecord ? { deltaRecord: result.deltaRecord } : {}),
    ...(storedDelta ? { storedDelta } : {}),
    renderedFull,
    renderedCompact,
    renderRecommendation,
  };
}

// ── 因果时点投影（H / as-of-T 零未来剧透）──

/**
 * 确定性重建自定义系统表在 `storyTime <= atStoryTime` 处的状态：
 * - 有 `<= atStoryTime` 变更流水时，取最后一个合法时点快照（含当时的 schema 版本）
 * - 若该表仅存在 `> atStoryTime` 的未来流水，取最早一条未来流水的 `before_json` / `beforeDef`，严禁泄露未来状态
 * - 完全无流水时返回当前存储行
 */
export function projectCustomWorldTableAtStoryTime(
  projectId: string,
  tableId: string,
  atStoryTime: number,
  opts?: { allowAdult?: boolean; adultSubjectIds?: ReadonlySet<string> },
): CustomWorldTableAsOfSnapshot | null {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const tid = requireNonEmptyId(tableId, 'tableId');
  const allowAdult = opts?.allowAdult === true;
  if (!Number.isInteger(atStoryTime)) {
    throw new Error(`atStoryTime 必须为整数，收到 ${String(atStoryTime)}`);
  }

  const db = getDb();
  const tableRow = db
    .prepare(
      `SELECT project_id, table_id, schema_json, updated_at FROM closure_world_custom_table WHERE project_id = ? AND table_id = ?`,
    )
    .get(pid, tid) as CustomTableDbRow | undefined;
  if (!tableRow) return null;

  const currentDef = parseStoredDef(tableRow.schema_json);
  if (!allowAdult && isAdultCustomTableDef(currentDef, opts?.adultSubjectIds)) return null;

  const finalize = (snap: CustomWorldTableAsOfSnapshot): CustomWorldTableAsOfSnapshot | null => {
    if (allowAdult) return snap;
    if (isAdultCustomTableDef(snap.def, opts?.adultSubjectIds)) return null;
    return {
      ...snap,
      def: pruneRestrictedJsonValue(snap.def, CUSTOM_TABLE_ADULT_PRUNE),
      rows: sanitizeRowsForAllAges(snap.rows),
    };
  };

  const counts = db
    .prepare(
      `SELECT
         SUM(CASE WHEN story_time <= ? THEN 1 ELSE 0 END) AS prior_count,
         SUM(CASE WHEN story_time > ? THEN 1 ELSE 0 END) AS future_count
       FROM closure_world_custom_delta
       WHERE project_id = ? AND table_id = ?`,
    )
    .get(atStoryTime, atStoryTime, pid, tid) as
    | { prior_count: number | null; future_count: number | null }
    | undefined;

  const deltaCountApplied = counts?.prior_count ?? 0;
  const futureDeltaCount = counts?.future_count ?? 0;

  if (deltaCountApplied > 0) {
    const latestPrior = db
      .prepare(
        `SELECT id, project_id, table_id, row_id, story_time, chapter_id, episode_id,
                op_json, before_json, after_json, source, created_at
         FROM closure_world_custom_delta
         WHERE project_id = ? AND table_id = ? AND story_time <= ?
         ORDER BY story_time DESC, rowid DESC
         LIMIT 1`,
      )
      .get(pid, tid, atStoryTime) as CustomDeltaDbRow;
    const envelope = extractDeltaEnvelope(latestPrior);
    const effectiveDef = envelope?.afterDef
      ? customWorldTableDefSchema.parse(envelope.afterDef)
      : currentDef;
    const effectiveRows = parseJsonSafe<CustomTableRow[]>(latestPrior.after_json, []).map((r) =>
      customTableRowSchema.parse(r),
    );
    return finalize({
      projectId: pid,
      tableId: tid,
      atStoryTime,
      def: effectiveDef,
      rows: effectiveRows,
      deltaCountApplied,
      latestAppliedStoryTime: latestPrior.story_time,
      latestAppliedDeltaId: latestPrior.id,
      futureDeltaCount,
    });
  }

  if (futureDeltaCount > 0) {
    const firstFuture = db
      .prepare(
        `SELECT id, project_id, table_id, row_id, story_time, chapter_id, episode_id,
                op_json, before_json, after_json, source, created_at
         FROM closure_world_custom_delta
         WHERE project_id = ? AND table_id = ? AND story_time > ?
         ORDER BY story_time ASC, rowid ASC
         LIMIT 1`,
      )
      .get(pid, tid, atStoryTime) as CustomDeltaDbRow;
    const envelope = extractDeltaEnvelope(firstFuture);
    const effectiveDef = envelope?.beforeDef
      ? customWorldTableDefSchema.parse(envelope.beforeDef)
      : currentDef;
    const effectiveRows = parseJsonSafe<CustomTableRow[]>(firstFuture.before_json, []).map((r) =>
      customTableRowSchema.parse(r),
    );
    return finalize({
      projectId: pid,
      tableId: tid,
      atStoryTime,
      def: effectiveDef,
      rows: effectiveRows,
      deltaCountApplied: 0,
      latestAppliedStoryTime: null,
      latestAppliedDeltaId: null,
      futureDeltaCount,
    });
  }

  return finalize({
    projectId: pid,
    tableId: tid,
    atStoryTime,
    def: currentDef,
    rows: loadRowsForTable(pid, tid),
    deltaCountApplied: 0,
    latestAppliedStoryTime: null,
    latestAppliedDeltaId: null,
    futureDeltaCount: 0,
  });
}

// ── LiveStoryRadar / L2 上下文紧凑摘要 ──

const ACTIVE_QUEST_STATUSES = new Set([
  'active',
  'in_progress',
  'accepted',
  'open',
  'pending',
  '进行中',
  '未完成',
  '已接取',
]);

function resolveRowDisplayLabel(def: CustomWorldTableDef, row: CustomTableRow): string {
  const candidates = ['title', 'name', 'label', def.primaryKeyColumn];
  for (const key of candidates) {
    const val = row.values[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return row.rowKey;
}

function inspectRowSignals(
  def: CustomWorldTableDef,
  row: CustomTableRow,
): {
  quests: CustomWorldTableQuestAlert[];
  alerts: string[];
  bottlenecks: CustomWorldTableBottleneck[];
} {
  const quests: CustomWorldTableQuestAlert[] = [];
  const alerts: string[] = [];
  const bottlenecks: CustomWorldTableBottleneck[] = [];
  const rowLabel = resolveRowDisplayLabel(def, row);

  for (const col of def.columns) {
    const val = row.values[col.key];

    if (
      (col.key === 'status' || col.key === 'quest_status' || def.category === 'quest_board') &&
      typeof val === 'string' &&
      ACTIVE_QUEST_STATUSES.has(val.trim().toLowerCase())
    ) {
      quests.push({ rowKey: row.rowKey, label: rowLabel, status: val.trim() });
    }

    if (col.type === 'cooldown_timer' && typeof val === 'number' && val > 0) {
      alerts.push(`${rowLabel}·${col.label} 冷却中 (${val}${col.cooldownUnit ?? col.unit ?? ''})`);
    }

    if (
      (col.type === 'currency' || col.type === 'bounded_meter') &&
      typeof val === 'number' &&
      Number.isFinite(val)
    ) {
      const floor = col.min ?? 0;
      const allowsNegativeFloor = col.min !== undefined && col.min < 0;
      const capFromCol = col.maxColRef ? row.values[col.maxColRef] : undefined;
      const cap =
        typeof capFromCol === 'number' && Number.isFinite(capFromCol) ? capFromCol : col.max;

      if (val < floor) {
        bottlenecks.push({
          rowKey: row.rowKey,
          column: col.key,
          label: col.label,
          value: val,
          threshold: floor,
          reason: `低于下限 (${val} < ${floor})`,
        });
      } else if (!allowsNegativeFloor && val <= 0) {
        bottlenecks.push({
          rowKey: row.rowKey,
          column: col.key,
          label: col.label,
          value: val,
          threshold: floor,
          reason: '已耗尽 (<= 0)',
        });
      } else if (typeof cap === 'number' && cap > floor) {
        const span = cap - floor;
        if ((val - floor) / span <= 0.2) {
          bottlenecks.push({
            rowKey: row.rowKey,
            column: col.key,
            label: col.label,
            value: val,
            threshold: cap,
            reason: floor === 0 ? `低余量 (${val}/${cap})` : `低余量 (${val}, ${floor}..${cap})`,
          });
        }
      }
    } else if (
      (col.type === 'number' || col.type === 'computed_formula') &&
      typeof val === 'number' &&
      Number.isFinite(val) &&
      col.min !== undefined &&
      val < col.min
    ) {
      bottlenecks.push({
        rowKey: row.rowKey,
        column: col.key,
        label: col.label,
        value: val,
        threshold: col.min,
        reason: `低于下限 (${val} < ${col.min})`,
      });
    }
  }

  return { quests, alerts, bottlenecks };
}

const CUSTOM_TABLE_ADULT_PRUNE = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const CUSTOM_ROW_LABEL_KEYS = new Set(['title', 'name', 'label']);

function hasAdultTableMarker(text: string | undefined): boolean {
  return Boolean(text && stripRestrictedTextBlocks(text, CUSTOM_TABLE_ADULT_PRUNE) !== text);
}

function matchesAdultSubjectId(
  id: string | undefined,
  adultSubjectIds?: ReadonlySet<string>,
): boolean {
  if (!id || !adultSubjectIds || adultSubjectIds.size === 0) return false;
  if (adultSubjectIds.has(id)) return true;
  const colon = id.indexOf(':');
  return colon > 0 && adultSubjectIds.has(id.slice(colon + 1));
}

function isAdultCustomTableDef(
  def: CustomWorldTableDef,
  adultSubjectIds?: ReadonlySet<string>,
): boolean {
  if (matchesAdultSubjectId(def.ownerSubjectId, adultSubjectIds)) return true;
  if (isRestrictedJsonRecord(def as unknown as Record<string, unknown>, CUSTOM_TABLE_ADULT_PRUNE))
    return true;
  if (hasAdultTableMarker(def.name) || hasAdultTableMarker(def.tableId)) return true;
  return Boolean(
    def.description &&
      hasAdultTableMarker(def.description) &&
      !stripRestrictedTextBlocks(def.description, CUSTOM_TABLE_ADULT_PRUNE),
  );
}

function sanitizeRowsForAllAges(rows: readonly CustomTableRow[]): CustomTableRow[] {
  const out: CustomTableRow[] = [];
  for (const row of rows) {
    if (
      hasAdultTableMarker(row.rowKey) ||
      isRestrictedJsonRecord(row.values as Record<string, unknown>, CUSTOM_TABLE_ADULT_PRUNE)
    )
      continue;
    const prunedValues = pruneRestrictedJsonValue(row.values, CUSTOM_TABLE_ADULT_PRUNE);
    let dropped = false;
    for (const [k, rawVal] of Object.entries(row.values)) {
      if (typeof rawVal === 'string' && rawVal.trim() && hasAdultTableMarker(rawVal)) {
        const cleaned = typeof prunedValues[k] === 'string' ? prunedValues[k].trim() : '';
        if (!cleaned && (Object.keys(row.values).length <= 2 || CUSTOM_ROW_LABEL_KEYS.has(k))) {
          dropped = true;
          break;
        }
      }
    }
    if (!dropped) out.push({ ...row, values: prunedValues });
  }
  return out;
}

function isAdultDeltaValue(val: unknown): boolean {
  if (
    val &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    isRestrictedJsonRecord(val as Record<string, unknown>, CUSTOM_TABLE_ADULT_PRUNE)
  )
    return true;
  return (
    typeof val === 'string' &&
    val.trim().length > 0 &&
    hasAdultTableMarker(val) &&
    !stripRestrictedTextBlocks(val, CUSTOM_TABLE_ADULT_PRUNE).trim()
  );
}

function sanitizeDeltasForAllAges(
  deltas: readonly StoredCustomTableDelta[],
): StoredCustomTableDelta[] {
  const out: StoredCustomTableDelta[] = [];
  for (const d of deltas) {
    if (
      hasAdultTableMarker(d.rowId) ||
      isRestrictedJsonRecord(d as unknown as Record<string, unknown>, CUSTOM_TABLE_ADULT_PRUNE)
    )
      continue;
    const dr = d.deltaRecord;
    const beforeRows = sanitizeRowsForAllAges(dr.beforeRows);
    const afterRows = sanitizeRowsForAllAges(dr.afterRows);
    const keptRowKeys = new Set([
      ...beforeRows.map((r) => r.rowKey),
      ...afterRows.map((r) => r.rowKey),
    ]);
    const rawRowKeys = new Set([
      ...dr.beforeRows.map((r) => r.rowKey),
      ...dr.afterRows.map((r) => r.rowKey),
    ]);
    const ops = dr.ops.flatMap((op) => {
      const rec = op as unknown as Record<string, unknown>;
      if (isRestrictedJsonRecord(rec, CUSTOM_TABLE_ADULT_PRUNE)) return [];
      const rk =
        typeof rec.rowKey === 'string'
          ? rec.rowKey
          : rec.row &&
              typeof rec.row === 'object' &&
              typeof (rec.row as { rowKey?: unknown }).rowKey === 'string'
            ? (rec.row as { rowKey: string }).rowKey
            : undefined;
      if (rk && (hasAdultTableMarker(rk) || (rawRowKeys.has(rk) && !keptRowKeys.has(rk))))
        return [];
      if ('value' in rec && isAdultDeltaValue(rec.value)) return [];
      if (
        rec.values &&
        typeof rec.values === 'object' &&
        !Array.isArray(rec.values) &&
        sanitizeRowsForAllAges([
          { rowKey: rk ?? 'row', values: rec.values as Record<string, unknown> },
        ]).length === 0
      )
        return [];
      if (
        rec.row &&
        typeof rec.row === 'object' &&
        !Array.isArray(rec.row) &&
        'values' in rec.row &&
        sanitizeRowsForAllAges([rec.row as CustomTableRow]).length === 0
      )
        return [];
      return [pruneRestrictedJsonValue(op, CUSTOM_TABLE_ADULT_PRUNE)];
    });
    const changes = dr.changes.flatMap((ch) => {
      if (
        hasAdultTableMarker(ch.rowKey) ||
        (rawRowKeys.has(ch.rowKey) && !keptRowKeys.has(ch.rowKey))
      )
        return [];
      if (isAdultDeltaValue(ch.after) || isAdultDeltaValue(ch.before)) return [];
      return [pruneRestrictedJsonValue(ch, CUSTOM_TABLE_ADULT_PRUNE)];
    });
    if ((dr.ops.length > 0 && ops.length === 0) || (dr.changes.length > 0 && changes.length === 0))
      continue;
    out.push({ ...d, deltaRecord: { ...dr, ops, changes, beforeRows, afterRows } });
  }
  return out;
}

/** 为 M1 LiveStoryRadar 与 Agent L2 切片生成自定义系统表紧凑态势摘要（支持 asOfStoryTime 投影与双轨过滤）。 */
export function summarizeCustomWorldTablesForRadar(
  projectId: string,
  opts?: {
    maxTables?: number;
    atStoryTime?: number;
    allowAdult?: boolean;
    adultSubjectIds?: ReadonlySet<string>;
  },
): CustomWorldTablesRadarSummary {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const maxTables = Math.max(1, Math.min(30, Math.floor(opts?.maxTables ?? 12)));
  const allowAdult = opts?.allowAdult === true;
  const trackOpts = {
    allowAdult,
    ...(opts?.adultSubjectIds ? { adultSubjectIds: opts.adultSubjectIds } : {}),
  };
  const asOfStoryTime =
    opts?.atStoryTime !== undefined && Number.isInteger(opts.atStoryTime)
      ? opts.atStoryTime
      : undefined;
  const summaries = listCustomWorldTables(pid, trackOpts);

  const tables: CustomWorldTableRadarEntry[] = [];
  const activeQuests: CustomWorldTablesRadarSummary['activeQuests'] = [];
  const alerts: CustomWorldTablesRadarSummary['alerts'] = [];
  const resourceBottlenecks: CustomWorldTablesRadarSummary['resourceBottlenecks'] = [];
  let visibleTableCount = 0;

  for (const summary of summaries) {
    const projected =
      asOfStoryTime !== undefined && tables.length < maxTables
        ? projectCustomWorldTableAtStoryTime(pid, summary.tableId, asOfStoryTime, trackOpts)
        : null;
    const detail = getCustomWorldTable(pid, summary.tableId, {
      deltaLimit: tables.length < maxTables ? 3 : 1,
      ...(asOfStoryTime !== undefined ? { maxStoryTime: asOfStoryTime } : {}),
      ...trackOpts,
    });
    if (!detail) continue;
    const effectiveDef = projected ? projected.def : detail.def;
    visibleTableCount += 1;
    if (tables.length >= maxTables) continue;
    const effectiveRows = projected ? projected.rows : detail.rows;
    const entryQuests: CustomWorldTableQuestAlert[] = [];
    const entryAlerts: string[] = [];
    const entryBottlenecks: CustomWorldTableBottleneck[] = [];

    for (const row of effectiveRows) {
      const sig = inspectRowSignals(effectiveDef, row);
      entryQuests.push(...sig.quests);
      entryAlerts.push(...sig.alerts);
      entryBottlenecks.push(...sig.bottlenecks);
    }

    const latestDelta = detail.recentDeltas[0]?.deltaRecord;
    const latestOps = latestDelta?.ops ?? [];
    const latestChanges = latestDelta?.changes ?? [];
    const renderMode =
      effectiveDef.inlineRender && latestOps.length === 0 && effectiveDef.promptTier === 'core'
        ? recommendCustomTableRenderMode('first_awakening_or_unlock')
        : latestOps.length > 0
          ? recommendCustomTableRenderMode(inferInlineTrigger(latestOps, latestChanges))
          : 'compact';
    const beforeRows = latestDelta?.beforeRows;
    const rawPreview = renderCustomTableInline(effectiveDef, effectiveRows, beforeRows, renderMode);
    const compactPreview = allowAdult
      ? rawPreview
      : stripRestrictedTextBlocks(rawPreview, CUSTOM_TABLE_ADULT_PRUNE);
    const cleanAlerts = allowAdult
      ? entryAlerts
      : entryAlerts
          .map((m) => stripRestrictedTextBlocks(m, CUSTOM_TABLE_ADULT_PRUNE))
          .filter(Boolean);

    for (const q of entryQuests)
      activeQuests.push({ ...q, tableId: detail.tableId, tableName: effectiveDef.name });
    for (const msg of cleanAlerts)
      alerts.push({ tableId: detail.tableId, tableName: effectiveDef.name, message: msg });
    for (const b of entryBottlenecks)
      resourceBottlenecks.push({ ...b, tableId: detail.tableId, tableName: effectiveDef.name });

    tables.push({
      tableId: detail.tableId,
      name: effectiveDef.name,
      category: effectiveDef.category,
      mode: effectiveDef.mode,
      promptTier: effectiveDef.promptTier,
      ...(effectiveDef.ownerSubjectId ? { ownerSubjectId: effectiveDef.ownerSubjectId } : {}),
      rowCount: effectiveRows.length,
      activeQuests: entryQuests,
      alerts: cleanAlerts,
      resourceBottlenecks: entryBottlenecks,
      renderRecommendation: renderMode,
      compactPreview,
      updatedAt: detail.updatedAt,
    });
  }

  const overallRenderRecommendation: 'full' | 'compact' = tables.some(
    (t) => t.renderRecommendation === 'full',
  )
    ? 'full'
    : 'compact';
  const lines: string[] = [];
  if (tables.length > 0) {
    lines.push(
      `自定义系统表 (${visibleTableCount})：${tables.map((t) => `${t.name}[${t.tableId}]`).join('、')}`,
    );
    if (activeQuests.length > 0)
      lines.push(
        `进行中任务 (${activeQuests.length})：${activeQuests
          .slice(0, 5)
          .map((q) => `${q.tableName}:${q.label}(${q.status})`)
          .join('；')}`,
      );
    if (resourceBottlenecks.length > 0)
      lines.push(
        `资源瓶颈 (${resourceBottlenecks.length})：${resourceBottlenecks
          .slice(0, 5)
          .map((b) => `${b.tableName}.${b.label} ${b.reason}`)
          .join('；')}`,
      );
    if (alerts.length > 0)
      lines.push(
        `冷却/预警 (${alerts.length})：${alerts
          .slice(0, 5)
          .map((a) => `${a.tableName}:${a.message}`)
          .join('；')}`,
      );
  }
  const rawPrompt = lines.join('\n');
  return {
    projectId: pid,
    tableCount: visibleTableCount,
    tables,
    activeQuests,
    alerts,
    resourceBottlenecks,
    overallRenderRecommendation,
    promptText: allowAdult
      ? rawPrompt
      : stripRestrictedTextBlocks(rawPrompt, CUSTOM_TABLE_ADULT_PRUNE),
  };
}

// ── Wave 8B：基于 `spatialBinding` 的地点聚合读取辅助 ──

export interface SpatialBoundCustomTableData {
  tableId: string;
  def: CustomWorldTableDef;
  rows: CustomTableRow[];
  updatedAt: string;
  atStoryTime?: number;
}

export interface CustomWorldTablesLocationAggregation {
  projectId: string;
  atStoryTime?: number;
  tables: SpatialBoundCustomTableData[];
  metrics: AtlasLocationMetricSummary[];
  byLocation: Record<string, AtlasLocationMetricSummary[]>;
}

/**
 * 读取指定项目中全部启用了 `spatialBinding` 的自定义系统表及其行快照。
 * 传入 `atStoryTime` 时严格走 `projectCustomWorldTableAtStoryTime` 因果截断，绝不泄露未来状态。
 */
export function listSpatialBoundCustomWorldTables(
  projectId: string,
  opts?: { atStoryTime?: number; allowAdult?: boolean; adultSubjectIds?: ReadonlySet<string> },
): SpatialBoundCustomTableData[] {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const allowAdult = opts?.allowAdult === true;
  const trackOpts = {
    allowAdult,
    ...(opts?.adultSubjectIds ? { adultSubjectIds: opts.adultSubjectIds } : {}),
  };
  const atStoryTime = opts?.atStoryTime;
  if (atStoryTime !== undefined && !Number.isInteger(atStoryTime)) {
    throw new Error(`atStoryTime 必须为整数，收到 ${String(atStoryTime)}`);
  }

  const summaries = listCustomWorldTables(pid, trackOpts);
  const results: SpatialBoundCustomTableData[] = [];
  for (const summary of summaries) {
    if (atStoryTime !== undefined) {
      const asOf = projectCustomWorldTableAtStoryTime(pid, summary.tableId, atStoryTime, trackOpts);
      if (!asOf || !asOf.def.spatialBinding || asOf.def.spatialBinding.enabled === false) continue;
      results.push({
        tableId: asOf.tableId,
        def: asOf.def,
        rows: asOf.rows,
        updatedAt: summary.updatedAt,
        atStoryTime,
      });
    } else {
      if (!summary.def.spatialBinding || summary.def.spatialBinding.enabled === false) continue;
      const rawRows = loadRowsForTable(pid, summary.tableId);
      results.push({
        tableId: summary.tableId,
        def: summary.def,
        rows: allowAdult ? rawRows : sanitizeRowsForAllAges(rawRows),
        updatedAt: summary.updatedAt,
      });
    }
  }
  return results;
}

/**
 * 按地点聚合读取启用了 `spatialBinding` 的自定义系统表指标（驻军/税率/灵气/宗门好感等），
 * 供 Atlas 生态投影 IPC 与世界状态「按地点聚合」视图共用。
 */
export function aggregateCustomWorldTablesByLocation(
  projectId: string,
  opts?: {
    atStoryTime?: number;
    allowAdult?: boolean;
    adultSubjectIds?: ReadonlySet<string>;
    workspace?: AtlasWorkspace;
    locationCards?: readonly { id: string; name: string; aliases?: readonly string[] }[];
  },
): CustomWorldTablesLocationAggregation {
  const pid = requireNonEmptyId(projectId, 'projectId');
  const allowAdult = opts?.allowAdult === true;
  const tables = listSpatialBoundCustomWorldTables(pid, {
    ...(opts?.atStoryTime !== undefined ? { atStoryTime: opts.atStoryTime } : {}),
    allowAdult,
    ...(opts?.adultSubjectIds ? { adultSubjectIds: opts.adultSubjectIds } : {}),
  });
  const rawMetrics = projectCustomTablesToAtlasLocations({
    tables: tables.map((t) => ({ def: t.def, rows: t.rows })),
    workspace: opts?.workspace,
    locationCards: opts?.locationCards,
  });
  const metrics = allowAdult
    ? rawMetrics
    : pruneRestrictedJsonValue(rawMetrics, CUSTOM_TABLE_ADULT_PRUNE);
  return {
    projectId: pid,
    ...(opts?.atStoryTime !== undefined ? { atStoryTime: opts.atStoryTime } : {}),
    tables,
    metrics,
    byLocation: groupCustomTableMetricsByLocation(metrics),
  };
}
