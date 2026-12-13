import type Database from 'better-sqlite3';
import {
  branchDryRunMergeReportSchema,
  deepInquiryBranchMergeStatusSchema,
  deepInquiryWorkspaceModeSchema,
  type BranchDryRunMergeReport,
  type DeepInquiryBranchMergeStatus,
  type DeepInquiryBranchMetadata,
  type DeepInquiryWorkspaceMode,
} from '@closure/shared-contracts';

/** Wave 20A: SQLite v22 branch metadata schema migration & CRUD helpers for `inquiry_runs`. */

export const INQUIRY_RUNS_V22_BRANCH_COLUMNS: ReadonlyArray<{
  readonly name: keyof InquiryRunBranchRowSlice;
  readonly ddl: string;
}> = Object.freeze([
  { name: 'workspace_mode', ddl: 'workspace_mode TEXT' },
  { name: 'branch_name', ddl: 'branch_name TEXT' },
  { name: 'base_commit_oid', ddl: 'base_commit_oid TEXT' },
  { name: 'head_commit_oid', ddl: 'head_commit_oid TEXT' },
  { name: 'shadow_workspace_path', ddl: 'shadow_workspace_path TEXT' },
  { name: 'merge_status', ddl: 'merge_status TEXT' },
  { name: 'commit_count', ddl: 'commit_count INTEGER NOT NULL DEFAULT 0' },
  { name: 'journal_op_count', ddl: 'journal_op_count INTEGER NOT NULL DEFAULT 0' },
  { name: 'merge_commit_oid', ddl: 'merge_commit_oid TEXT' },
  { name: 'pre_merge_snapshot_oid', ddl: 'pre_merge_snapshot_oid TEXT' },
  { name: 'last_dry_run_at', ddl: 'last_dry_run_at TEXT' },
  { name: 'merge_report_json', ddl: 'merge_report_json TEXT' },
]);

export interface InquiryRunBranchRowSlice {
  workspace_mode?: string | null;
  branch_name?: string | null;
  base_commit_oid?: string | null;
  head_commit_oid?: string | null;
  shadow_workspace_path?: string | null;
  merge_status?: string | null;
  commit_count?: number | null;
  journal_op_count?: number | null;
  merge_commit_oid?: string | null;
  pre_merge_snapshot_oid?: string | null;
  last_dry_run_at?: string | null;
  merge_report_json?: string | null;
}

export interface InquiryRunBranchColumnValues {
  workspace_mode: string | null;
  branch_name: string | null;
  base_commit_oid: string | null;
  head_commit_oid: string | null;
  shadow_workspace_path: string | null;
  merge_status: string | null;
  commit_count: number;
  journal_op_count: number;
  merge_commit_oid: string | null;
  pre_merge_snapshot_oid: string | null;
  last_dry_run_at: string | null;
  merge_report_json: string | null;
}

export interface DeepInquiryBranchMetadataPatch {
  workspaceMode?: DeepInquiryWorkspaceMode;
  branchName?: string | null;
  baseCommitOid?: string | null;
  headCommitOid?: string | null;
  shadowWorkspacePath?: string | null;
  mergeStatus?: DeepInquiryBranchMergeStatus;
  commitCount?: number;
  journalOpCount?: number;
  mergeCommitOid?: string | null;
  preMergeSnapshotOid?: string | null;
  lastDryRunAt?: string | null;
  mergeReport?: BranchDryRunMergeReport | null;
}

export interface ActiveBranchRunRecord {
  runId: string;
  branchMetadata: DeepInquiryBranchMetadata;
}

const ACTIVE_BRANCH_MERGE_STATUSES: ReadonlySet<DeepInquiryBranchMergeStatus> = new Set([
  'active',
  'ready_clean',
  'ready_conflict',
]);

function normalizeOptionalString(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeNonNegativeInt(raw: number | null | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.trunc(raw));
}

function parseMergeReportJson(raw: string | null | undefined): BranchDryRunMergeReport | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined;
  try {
    const validated = branchDryRunMergeReportSchema.safeParse(JSON.parse(raw));
    return validated.success ? validated.data : undefined;
  } catch {
    return undefined;
  }
}

function getInquiryRunsColumnSet(db: Database.Database): Set<string> {
  const cols = db.prepare('PRAGMA table_info(inquiry_runs)').all() as Array<{ name: string }>;
  return new Set(cols.map((c) => c.name));
}

export function hasInquiryRunsV22BranchColumns(db: Database.Database): boolean {
  const existing = getInquiryRunsColumnSet(db);
  return INQUIRY_RUNS_V22_BRANCH_COLUMNS.every((col) => existing.has(col.name));
}

/** Idempotent v21 -> v22 migration on `inquiry_runs`. */
export function ensureInquiryRunsV22BranchColumns(db: Database.Database): void {
  const existing = getInquiryRunsColumnSet(db);
  for (const col of INQUIRY_RUNS_V22_BRANCH_COLUMNS) {
    if (!existing.has(col.name)) {
      db.exec(`ALTER TABLE inquiry_runs ADD COLUMN ${col.ddl}`);
    }
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_inquiry_runs_branch_status ON inquiry_runs(project_path, workspace_mode, merge_status)',
  );
}

/** Maps `inquiry_runs` branch columns into `DeepInquiryBranchMetadata` (`undefined` for legacy rows). */
export function extractBranchMetadataFromRunRow(
  row: InquiryRunBranchRowSlice,
): DeepInquiryBranchMetadata | undefined {
  const rawMode = normalizeOptionalString(row.workspace_mode);
  const branchName = normalizeOptionalString(row.branch_name);
  const baseCommitOid = normalizeOptionalString(row.base_commit_oid);
  const headCommitOid = normalizeOptionalString(row.head_commit_oid);
  const shadowWorkspacePath = normalizeOptionalString(row.shadow_workspace_path);
  const rawMergeStatus = normalizeOptionalString(row.merge_status);
  const mergeCommitOid = normalizeOptionalString(row.merge_commit_oid);
  const preMergeSnapshotOid = normalizeOptionalString(row.pre_merge_snapshot_oid);
  const lastDryRunAt = normalizeOptionalString(row.last_dry_run_at);
  const mergeReport = parseMergeReportJson(row.merge_report_json);
  const commitCount = normalizeNonNegativeInt(row.commit_count);
  const journalOpCount = normalizeNonNegativeInt(row.journal_op_count);

  const hasAny =
    rawMode !== undefined ||
    branchName !== undefined ||
    baseCommitOid !== undefined ||
    headCommitOid !== undefined ||
    shadowWorkspacePath !== undefined ||
    rawMergeStatus !== undefined ||
    mergeCommitOid !== undefined ||
    preMergeSnapshotOid !== undefined ||
    lastDryRunAt !== undefined ||
    mergeReport !== undefined ||
    commitCount > 0 ||
    journalOpCount > 0;
  if (!hasAny) return undefined;

  const parsedMode = deepInquiryWorkspaceModeSchema.safeParse(rawMode);
  const workspaceMode: DeepInquiryWorkspaceMode = parsedMode.success
    ? parsedMode.data
    : branchName !== undefined || shadowWorkspacePath !== undefined
      ? 'branch_workspace'
      : 'readonly_research';

  const parsedStatus = deepInquiryBranchMergeStatusSchema.safeParse(rawMergeStatus);
  const mergeStatus: DeepInquiryBranchMergeStatus = parsedStatus.success
    ? parsedStatus.data
    : workspaceMode === 'branch_workspace'
      ? 'active'
      : 'none';

  return {
    workspaceMode,
    ...(branchName !== undefined ? { branchName } : {}),
    ...(baseCommitOid !== undefined ? { baseCommitOid } : {}),
    ...(headCommitOid !== undefined ? { headCommitOid } : {}),
    ...(shadowWorkspacePath !== undefined ? { shadowWorkspacePath } : {}),
    mergeStatus,
    commitCount,
    journalOpCount,
    ...(mergeCommitOid !== undefined ? { mergeCommitOid } : {}),
    ...(preMergeSnapshotOid !== undefined ? { preMergeSnapshotOid } : {}),
    ...(lastDryRunAt !== undefined ? { lastDryRunAt } : {}),
    ...(mergeReport !== undefined ? { mergeReport } : {}),
  };
}

export function serializeBranchMetadataForInsert(
  branchMetadata?: DeepInquiryBranchMetadata,
  fallbackWorkspaceMode?: DeepInquiryWorkspaceMode,
): InquiryRunBranchColumnValues {
  const empty: InquiryRunBranchColumnValues = {
    workspace_mode: fallbackWorkspaceMode ?? null,
    branch_name: null,
    base_commit_oid: null,
    head_commit_oid: null,
    shadow_workspace_path: null,
    merge_status: fallbackWorkspaceMode
      ? fallbackWorkspaceMode === 'branch_workspace'
        ? 'active'
        : 'none'
      : null,
    commit_count: 0,
    journal_op_count: 0,
    merge_commit_oid: null,
    pre_merge_snapshot_oid: null,
    last_dry_run_at: null,
    merge_report_json: null,
  };
  if (!branchMetadata) return empty;
  return {
    workspace_mode: branchMetadata.workspaceMode,
    branch_name: normalizeOptionalString(branchMetadata.branchName) ?? null,
    base_commit_oid: normalizeOptionalString(branchMetadata.baseCommitOid) ?? null,
    head_commit_oid: normalizeOptionalString(branchMetadata.headCommitOid) ?? null,
    shadow_workspace_path: normalizeOptionalString(branchMetadata.shadowWorkspacePath) ?? null,
    merge_status: branchMetadata.mergeStatus,
    commit_count: normalizeNonNegativeInt(branchMetadata.commitCount),
    journal_op_count: normalizeNonNegativeInt(branchMetadata.journalOpCount),
    merge_commit_oid: normalizeOptionalString(branchMetadata.mergeCommitOid) ?? null,
    pre_merge_snapshot_oid: normalizeOptionalString(branchMetadata.preMergeSnapshotOid) ?? null,
    last_dry_run_at: normalizeOptionalString(branchMetadata.lastDryRunAt) ?? null,
    merge_report_json: branchMetadata.mergeReport
      ? JSON.stringify(branchMetadata.mergeReport)
      : null,
  };
}

/** Pure-read lookup of branch metadata for a single run (safe on unmigrated v21 DBs). */
export function readRunBranchMetadata(
  db: Database.Database,
  runId: string,
): DeepInquiryBranchMetadata | undefined {
  const row = db.prepare('SELECT * FROM inquiry_runs WHERE run_id = ?').get(runId) as
    | InquiryRunBranchRowSlice
    | undefined;
  return row ? extractBranchMetadataFromRunRow(row) : undefined;
}

function resolveNullableTextPatch(
  patchVal: string | null | undefined,
  existingVal: string | null | undefined,
): string | null {
  if (patchVal === undefined) return existingVal ?? null;
  if (patchVal === null) return null;
  return normalizeOptionalString(patchVal) ?? null;
}

/** Updates branch metadata columns on an existing `inquiry_runs` row (`null` clears, `undefined` preserves). */
export function updateRunBranchMetadata(
  db: Database.Database,
  runId: string,
  patch: DeepInquiryBranchMetadataPatch,
  updatedAtMs = Date.now(),
): DeepInquiryBranchMetadata | undefined {
  const existing = db.prepare('SELECT * FROM inquiry_runs WHERE run_id = ?').get(runId) as
    | InquiryRunBranchRowSlice
    | undefined;
  if (!existing) return undefined;

  const nextMode =
    patch.workspaceMode ??
    deepInquiryWorkspaceModeSchema.safeParse(existing.workspace_mode).data ??
    (normalizeOptionalString(patch.branchName ?? existing.branch_name)
      ? 'branch_workspace'
      : 'readonly_research');

  const nextStatus =
    patch.mergeStatus ??
    deepInquiryBranchMergeStatusSchema.safeParse(existing.merge_status).data ??
    (nextMode === 'branch_workspace' ? 'active' : 'none');

  db.prepare(
    `UPDATE inquiry_runs SET
      workspace_mode = ?, branch_name = ?, base_commit_oid = ?, head_commit_oid = ?,
      shadow_workspace_path = ?, merge_status = ?, commit_count = ?, journal_op_count = ?,
      merge_commit_oid = ?, pre_merge_snapshot_oid = ?, last_dry_run_at = ?, merge_report_json = ?,
      updated_at_ms = ?
     WHERE run_id = ?`,
  ).run(
    nextMode,
    resolveNullableTextPatch(patch.branchName, existing.branch_name),
    resolveNullableTextPatch(patch.baseCommitOid, existing.base_commit_oid),
    resolveNullableTextPatch(patch.headCommitOid, existing.head_commit_oid),
    resolveNullableTextPatch(patch.shadowWorkspacePath, existing.shadow_workspace_path),
    nextStatus,
    patch.commitCount !== undefined
      ? normalizeNonNegativeInt(patch.commitCount)
      : normalizeNonNegativeInt(existing.commit_count),
    patch.journalOpCount !== undefined
      ? normalizeNonNegativeInt(patch.journalOpCount)
      : normalizeNonNegativeInt(existing.journal_op_count),
    resolveNullableTextPatch(patch.mergeCommitOid, existing.merge_commit_oid),
    resolveNullableTextPatch(patch.preMergeSnapshotOid, existing.pre_merge_snapshot_oid),
    resolveNullableTextPatch(patch.lastDryRunAt, existing.last_dry_run_at),
    patch.mergeReport !== undefined
      ? patch.mergeReport === null
        ? null
        : JSON.stringify(patch.mergeReport)
      : (existing.merge_report_json ?? null),
    updatedAtMs,
    runId,
  );

  return readRunBranchMetadata(db, runId);
}

/** Pure-read listing of active branch workspaces for a project (safe on unmigrated v21 DBs). */
export function listActiveBranchRunRecords(
  db: Database.Database,
  projectPath: string,
): ActiveBranchRunRecord[] {
  if (!hasInquiryRunsV22BranchColumns(db)) return [];
  const rows = db
    .prepare(
      `SELECT * FROM inquiry_runs
       WHERE project_path = ? AND workspace_mode = 'branch_workspace'
         AND merge_status IN ('active', 'ready_clean', 'ready_conflict')
       ORDER BY updated_at_ms DESC, created_at_ms DESC`,
    )
    .all(projectPath) as Array<{ run_id: string } & InquiryRunBranchRowSlice>;

  const out: ActiveBranchRunRecord[] = [];
  for (const row of rows) {
    const branchMetadata = extractBranchMetadataFromRunRow(row);
    if (
      branchMetadata &&
      branchMetadata.workspaceMode === 'branch_workspace' &&
      ACTIVE_BRANCH_MERGE_STATUSES.has(branchMetadata.mergeStatus)
    ) {
      out.push({ runId: row.run_id, branchMetadata });
    }
  }
  return out;
}

export function countActiveBranchRuns(db: Database.Database, projectPath: string): number {
  return listActiveBranchRunRecords(db, projectPath).length;
}

/** Pure-read lookup of a run by `branch_name` (safe on unmigrated v21 DBs). */
export function findRunByBranchName(
  db: Database.Database,
  projectPath: string,
  branchName: string,
): ActiveBranchRunRecord | undefined {
  const normalized = normalizeOptionalString(branchName);
  if (!normalized || !hasInquiryRunsV22BranchColumns(db)) return undefined;
  const row = db
    .prepare(
      `SELECT * FROM inquiry_runs
       WHERE project_path = ? AND branch_name = ?
       ORDER BY updated_at_ms DESC LIMIT 1`,
    )
    .get(projectPath, normalized) as ({ run_id: string } & InquiryRunBranchRowSlice) | undefined;
  if (!row) return undefined;
  const branchMetadata = extractBranchMetadataFromRunRow(row);
  return branchMetadata ? { runId: row.run_id, branchMetadata } : undefined;
}
