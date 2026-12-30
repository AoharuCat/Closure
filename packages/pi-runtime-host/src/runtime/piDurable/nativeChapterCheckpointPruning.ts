import { isPlainObject } from './runBudget';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';

interface PruneCandidateRow {
  readonly revision: number;
  readonly snap_status: string | null;
  readonly has_pre_extract: number;
  readonly has_accept: number;
  readonly has_compile_report: number;
}

function collectReferencedCheckpointRevisionsInTx(
  tx: BetterSqliteTransactionContext,
  parentSessionId: string,
  runId: string,
): Set<number> | null {
  const hasDrafts =
    tx.getSync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='closure_pi_workbench_drafts'",
    ) !== undefined;
  if (!hasDrafts) return new Set();
  const rows = tx.allSync<{ record_json: string }>(
    'SELECT record_json FROM closure_pi_workbench_drafts WHERE session_id=?',
    parentSessionId,
  );
  const referenced = new Set<number>();
  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.record_json);
    } catch {
      return null;
    }
    if (!isPlainObject(parsed)) continue;
    const refLists: unknown[] = [];
    if (Array.isArray(parsed.checkpointRefs)) refLists.push(...parsed.checkpointRefs);
    if (isPlainObject(parsed.draft) && Array.isArray(parsed.draft.checkpointRefs)) {
      refLists.push(...parsed.draft.checkpointRefs);
    }
    for (const ref of refLists) {
      if (
        isPlainObject(ref) &&
        ref.runId === runId &&
        typeof ref.revision === 'number' &&
        Number.isSafeInteger(ref.revision)
      ) {
        referenced.add(ref.revision);
      }
    }
  }
  return referenced;
}

/**
 * Prune redundant, unreferenced intermediate `'running'` chapter checkpoints for a settled run
 * inside the settlement transaction while preserving all auditable/referenced checkpoints:
 * - latest terminal revision (and immediate predecessor `revision - 1` for `'aborted'` closeouts)
 * - any `'paused'` or non-`'running'` checkpoint (fail-closed on unreadable/corrupt snapshots)
 * - any revision carrying `native_manual_pre_extraction_landing`, `chapter_accept`, or `compile_report`
 * - any revision referenced by `closure_pi_workbench_drafts` (`checkpointRefs`)
 */
export function pruneSettledChapterCheckpointsInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    readonly projectPath: string;
    readonly parentSessionId: string;
    readonly runId: string;
    readonly currentRevision: number;
    readonly terminalStatus: string;
  },
): number {
  const pruneBefore =
    input.terminalStatus === 'aborted' ? input.currentRevision - 1 : input.currentRevision;
  if (pruneBefore <= 1) return 0;
  const referenced = collectReferencedCheckpointRevisionsInTx(
    tx,
    input.parentSessionId,
    input.runId,
  );
  if (referenced === null) return 0;
  const candidates = tx.allSync<PruneCandidateRow>(
    `SELECT
      revision,
      CASE WHEN json_valid(snapshot_json) THEN json_extract(snapshot_json, '$.status') ELSE NULL END AS snap_status,
      CASE WHEN json_valid(snapshot_json) AND json_extract(snapshot_json, '$.artifacts.native_manual_pre_extraction_landing') IS NOT NULL THEN 1 ELSE 0 END AS has_pre_extract,
      CASE WHEN json_valid(snapshot_json) AND json_extract(snapshot_json, '$.artifacts.chapter_accept') IS NOT NULL THEN 1 ELSE 0 END AS has_accept,
      CASE WHEN json_valid(snapshot_json) AND json_extract(snapshot_json, '$.artifacts.compile_report') IS NOT NULL THEN 1 ELSE 0 END AS has_compile_report
    FROM closure_pi_chapter_checkpoints
    WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision<?`,
    input.projectPath,
    input.parentSessionId,
    input.runId,
    pruneBefore,
  );
  let pruned = 0;
  for (const row of candidates) {
    if (
      row.snap_status !== 'running' ||
      row.has_pre_extract === 1 ||
      row.has_accept === 1 ||
      row.has_compile_report === 1 ||
      referenced.has(row.revision)
    ) {
      continue;
    }
    const res = tx.runSync(
      'DELETE FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
      input.projectPath,
      input.parentSessionId,
      input.runId,
      row.revision,
    );
    pruned += res.changes;
  }
  return pruned;
}
