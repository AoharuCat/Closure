import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  normalizePathForAllowCompare,
  type Json,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { isPlainObject } from './runBudget';
import type { BetterSqliteTransactionContext } from './sqliteAdapter';

export const AUTHOR_ABORT_RECOVERY_BINDING_HASH = 'author-abort-recovery-tombstone:v1';
const AUTHOR_ABORT_RECOVERY_KIND = 'author-abort-recovery-tombstone';

const refuse = (code: string): never => {
  throw new Error(`native-chapter-checkpoint-${code}`);
};

export const sameChapterOperation = (a: PiNativeOperationRef, b: PiNativeOperationRef): boolean =>
  sameCheckpointProjectPath(a.projectPath, b.projectPath) &&
  a.sessionId === b.sessionId &&
  a.originalRequestId === b.originalRequestId;

/** Complete control state only. None of these JSON fields can grant authority. */
export function parseChapterCheckpointSnapshot(
  value: unknown,
  projectPath: string,
  parentSessionId: string,
  operation: PiNativeOperationRef,
) {
  const json = JSON.stringify(value);
  if (typeof json !== 'string' || Buffer.byteLength(json) > 32 * 1024 * 1024)
    return refuse('snapshot-size-unsupported');
  const snapshot: unknown = JSON.parse(json);
  if (
    !isPlainObject(snapshot) ||
    typeof snapshot.runId !== 'string' ||
    !snapshot.runId ||
    snapshot.runId.length > 256 ||
    !sameCheckpointProjectPath(String(snapshot.projectPath ?? ''), projectPath) ||
    !['running', 'paused', 'completed', 'aborted', 'error', 'blocked'].includes(
      String(snapshot.status),
    ) ||
    (snapshot.currentNodeId !== null && typeof snapshot.currentNodeId !== 'string') ||
    !isPlainObject(snapshot.artifacts) ||
    !Array.isArray(snapshot.completedNodes) ||
    !Array.isArray(snapshot.pendingNodes) ||
    !['review', 'archive', 'delivery', 'feedback'].every(
      (key) =>
        Object.hasOwn(snapshot, key) && (snapshot[key] === null || isPlainObject(snapshot[key])),
    ) ||
    ![...snapshot.completedNodes, ...snapshot.pendingNodes].every(
      (id) => typeof id === 'string' && id.length > 0,
    ) ||
    new Set(snapshot.completedNodes).size !== snapshot.completedNodes.length ||
    new Set(snapshot.pendingNodes).size !== snapshot.pendingNodes.length ||
    snapshot.completedNodes.length + snapshot.pendingNodes.length > 2048 ||
    (snapshot.revisionCount !== undefined &&
      (!Number.isSafeInteger(snapshot.revisionCount) || Number(snapshot.revisionCount) < 0)) ||
    (snapshot.resumable !== undefined && typeof snapshot.resumable !== 'boolean') ||
    (snapshot.failedNodeId !== undefined &&
      snapshot.failedNodeId !== null &&
      typeof snapshot.failedNodeId !== 'string') ||
    (snapshot.completedNodeCount !== undefined &&
      (!Number.isSafeInteger(snapshot.completedNodeCount) ||
        Number(snapshot.completedNodeCount) < 0)) ||
    (snapshot.partialDraftSaved !== undefined && typeof snapshot.partialDraftSaved !== 'boolean')
  )
    return refuse('snapshot-invalid');
  const saved = snapshot.artifacts.native_chapter_operation;
  const execution = snapshot.artifacts.native_chain_execution;
  if (
    !isPlainObject(saved) ||
    saved.source !== 'chapter-chain' ||
    saved.attempt !== 1 ||
    saved.local !== true ||
    !isPlainObject(saved.operation) ||
    !sameChapterOperation(saved.operation as unknown as PiNativeOperationRef, operation) ||
    typeof saved.invocationKey !== 'string' ||
    (saved.invocationKey !== `chapter:${parentSessionId}` &&
      !saved.invocationKey.startsWith(`chapter:${parentSessionId}:leaf:`)) ||
    !isPlainObject(execution) ||
    execution.version !== 1 ||
    !sameCheckpointProjectPath(String(execution.projectPath ?? ''), projectPath) ||
    execution.parentSessionId !== parentSessionId ||
    execution.executionKey !== saved.invocationKey ||
    !isPlainObject(execution.nodes) ||
    !isPlainObject(execution.loops) ||
    Object.values(execution.loops).some(
      (loop) =>
        !isPlainObject(loop) ||
        typeof loop.from !== 'string' ||
        typeof loop.through !== 'string' ||
        !Number.isSafeInteger(loop.cap) ||
        Number(loop.cap) < 0 ||
        !Number.isSafeInteger(loop.count) ||
        Number(loop.count) < 0 ||
        Number(loop.count) > Number(loop.cap),
    ) ||
    execution.revisionCount !== snapshot.revisionCount ||
    Object.values(execution.nodes).some(
      (node) =>
        !isPlainObject(node) ||
        !Number.isSafeInteger(node.attempt) ||
        Number(node.attempt) < 1 ||
        typeof node.completed !== 'boolean' ||
        (node.failed !== undefined && typeof node.failed !== 'boolean'),
    )
  )
    return refuse('snapshot-operation-mismatch');
  return { snapshot, json, hash: canonicalJsonHash(snapshot as Json) };
}

export interface ChapterCurrentRow {
  project_path: string;
  run_id: string;
  revision: number;
  snapshot_hash: string;
  status: string;
  claim_id: string | null;
}

export interface ChapterHistoryRow {
  project_path: string;
  run_id: string;
  revision: number;
  snapshot_hash: string;
  snapshot_json: string;
  operation_json: string;
  binding_hash: string;
  actor: string;
  deadline_ms: number | null;
  created_at_ms: number;
}

/** Canonical cross-platform project path equality (case-folded on Windows, strict on POSIX). */
export function sameCheckpointProjectPath(a: string, b: string): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    normalizePathForAllowCompare(path.resolve(a)) === normalizePathForAllowCompare(path.resolve(b))
  );
}

export function findCurrentChapterRowInTx(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  parentSessionId: string,
): ChapterCurrentRow | undefined {
  const exact = tx.getSync<ChapterCurrentRow>(
    'SELECT project_path,run_id,revision,snapshot_hash,status,claim_id FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
    projectPath,
    parentSessionId,
  );
  if (exact) return exact;
  const candidates = tx
    .allSync<ChapterCurrentRow>(
      'SELECT project_path,run_id,revision,snapshot_hash,status,claim_id FROM closure_pi_chapter_current WHERE parent_session_id=?',
      parentSessionId,
    )
    .filter((row) => sameCheckpointProjectPath(row.project_path, projectPath));
  if (candidates.length === 0) return undefined;
  if (candidates.length === 1) return candidates[0];
  throw new Error('native-chapter-checkpoint-current-unavailable');
}

export function findLatestChapterHistoryInTx(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  parentSessionId: string,
): { readonly latest: ChapterHistoryRow; readonly maxRevision: number } | undefined {
  const rows = tx
    .allSync<ChapterHistoryRow>(
      'SELECT project_path,run_id,revision,snapshot_hash,snapshot_json,operation_json,binding_hash,actor,deadline_ms,created_at_ms FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? ORDER BY created_at_ms DESC, revision DESC',
      parentSessionId,
    )
    .filter((row) => sameCheckpointProjectPath(row.project_path, projectPath));
  if (rows.length === 0) return undefined;
  let maxRevision = 0;
  for (const row of rows) {
    if (Number.isSafeInteger(row.revision) && row.revision > maxRevision) {
      maxRevision = row.revision;
    }
  }
  return { latest: rows[0]!, maxRevision };
}

export function deleteCaseVariantCurrentRowsInTx(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  parentSessionId: string,
): void {
  const existing = tx.allSync<{ project_path: string }>(
    'SELECT project_path FROM closure_pi_chapter_current WHERE parent_session_id=?',
    parentSessionId,
  );
  for (const row of existing) {
    if (
      row.project_path !== projectPath &&
      sameCheckpointProjectPath(row.project_path, projectPath)
    ) {
      tx.runSync(
        'DELETE FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
        row.project_path,
        parentSessionId,
      );
    }
  }
}

export type TerminalCurrentAutoHealResult =
  | { readonly kind: 'no-history' }
  | { readonly kind: 'non-terminal-or-corrupt' }
  | { readonly kind: 'healed'; readonly row: ChapterCurrentRow };

/**
 * When `closure_pi_chapter_current` has no row but `closure_pi_chapter_checkpoints` has history,
 * reconstruct `status='terminal'` ONLY when the latest historical row can be safely consumed on
 * the terminal path: valid `status === 'completed'`, verified `author-abort-recovery-tombstone`,
 * or non-resumable explicit `status === 'aborted'` with an existing predecessor revision.
 * `status === 'error'`, non-terminal, or corrupt history stays fail-closed with zero DB write so
 * callers refuse cleanly with `native-chapter-checkpoint-current-unavailable`.
 */
export function tryAutoHealTerminalCurrentRowInTx(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  parentSessionId: string,
): TerminalCurrentAutoHealResult {
  const history = findLatestChapterHistoryInTx(tx, projectPath, parentSessionId);
  if (!history) return { kind: 'no-history' };
  const { latest } = history;
  const candidateRow: ChapterCurrentRow = {
    project_path: latest.project_path,
    run_id: latest.run_id,
    revision: latest.revision,
    snapshot_hash: latest.snapshot_hash,
    status: 'terminal',
    claim_id: null,
  };
  let canHeal = false;
  if (latest.binding_hash === AUTHOR_ABORT_RECOVERY_BINDING_HASH) {
    canHeal = isVerifiedAuthorAbortRecoveryRowInTx(tx, projectPath, parentSessionId, candidateRow);
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(latest.snapshot_json);
    } catch {
      return { kind: 'non-terminal-or-corrupt' };
    }
    if (
      isPlainObject(parsed) &&
      parsed.runId === latest.run_id &&
      typeof latest.snapshot_hash === 'string' &&
      latest.snapshot_hash.length > 0 &&
      canonicalJsonHash(parsed as Json) === latest.snapshot_hash
    ) {
      if (parsed.status === 'completed') {
        canHeal = true;
      } else if (
        parsed.status === 'aborted' &&
        parsed.resumable !== true &&
        Number.isSafeInteger(latest.revision) &&
        latest.revision >= 2
      ) {
        const predecessor = tx.getSync<{ revision: number }>(
          'SELECT revision FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
          latest.project_path,
          parentSessionId,
          latest.run_id,
          latest.revision - 1,
        );
        canHeal = predecessor !== undefined;
      }
    }
  }
  if (!canHeal) return { kind: 'non-terminal-or-corrupt' };
  tx.runSync(
    "INSERT INTO closure_pi_chapter_current(project_path,parent_session_id,run_id,revision,snapshot_hash,status,claim_id) VALUES(?,?,?,?,?,'terminal',NULL)",
    latest.project_path,
    parentSessionId,
    latest.run_id,
    latest.revision,
    latest.snapshot_hash,
  );
  return { kind: 'healed', row: candidateRow };
}

/** Verifies an explicit author-abort recovery tombstone row against its immutable checkpoint record. */
export function isVerifiedAuthorAbortRecoveryRowInTx(
  tx: BetterSqliteTransactionContext,
  projectPath: string,
  parentSessionId: string,
  row: ChapterCurrentRow | undefined,
): boolean {
  if (!row || row.status !== 'terminal' || row.claim_id !== null) return false;
  const version = tx.getSync<{
    snapshot_hash: string;
    snapshot_json: string;
    binding_hash: string;
  }>(
    'SELECT snapshot_hash,snapshot_json,binding_hash FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? AND revision=?',
    row.project_path,
    parentSessionId,
    row.run_id,
    row.revision,
  );
  if (
    !version ||
    version.binding_hash !== AUTHOR_ABORT_RECOVERY_BINDING_HASH ||
    version.snapshot_hash !== row.snapshot_hash
  ) {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(version.snapshot_json);
  } catch {
    return false;
  }
  return (
    isPlainObject(parsed) &&
    parsed.kind === AUTHOR_ABORT_RECOVERY_KIND &&
    parsed.version === 1 &&
    parsed.status === 'aborted' &&
    parsed.resumable === false &&
    parsed.runId === row.run_id &&
    parsed.parentSessionId === parentSessionId &&
    typeof parsed.projectPath === 'string' &&
    sameCheckpointProjectPath(parsed.projectPath, projectPath) &&
    canonicalJsonHash(parsed as Json) === row.snapshot_hash
  );
}

/** Atomically writes an explicit author-abort tombstone and seals `closure_pi_chapter_current` to `terminal`. */
export function sealAuthorAbortRecoveryInTx(
  tx: BetterSqliteTransactionContext,
  input: {
    readonly projectPath: string;
    readonly parentSessionId: string;
    readonly actor: string;
    readonly reason: string;
    readonly now: () => number;
  },
): {
  readonly runId: string;
  readonly revision: number;
  readonly snapshotHash: string;
  readonly priorOperation?: PiNativeOperationRef;
} {
  const { projectPath, parentSessionId, actor, reason, now } = input;
  const existingCurrentRows = tx
    .allSync<ChapterCurrentRow>(
      'SELECT project_path,run_id,revision,snapshot_hash,status,claim_id FROM closure_pi_chapter_current WHERE parent_session_id=?',
      parentSessionId,
    )
    .filter((row) => sameCheckpointProjectPath(row.project_path, projectPath));
  const history = findLatestChapterHistoryInTx(tx, projectPath, parentSessionId);
  const currentMaxRevision = existingCurrentRows.reduce(
    (max, row) => (Number.isSafeInteger(row.revision) && row.revision > max ? row.revision : max),
    0,
  );
  const runId =
    existingCurrentRows[0]?.run_id ??
    history?.latest.run_id ??
    `author-abort-recovery:${randomUUID()}`;
  const revision = Math.max(0, currentMaxRevision, history?.maxRevision ?? 0) + 1;
  const sealedAtMs = now();
  const tombstoneSnapshot = {
    kind: AUTHOR_ABORT_RECOVERY_KIND,
    version: 1,
    runId,
    projectPath,
    parentSessionId,
    status: 'aborted',
    resumable: false,
    reason,
    sealedAtMs,
  } as const;
  const snapshotJson = JSON.stringify(tombstoneSnapshot);
  const snapshotHash = canonicalJsonHash(tombstoneSnapshot as Json);
  const operationJson = JSON.stringify({
    projectPath,
    sessionId: parentSessionId,
    originalRequestId: `author-abort-recovery:${runId}:${revision}`,
  });

  for (const row of existingCurrentRows) {
    tx.runSync(
      'DELETE FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
      row.project_path,
      parentSessionId,
    );
  }
  tx.runSync(
    'INSERT INTO closure_pi_chapter_checkpoints(project_path,parent_session_id,run_id,revision,snapshot_hash,snapshot_json,operation_json,binding_hash,actor,deadline_ms,created_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    projectPath,
    parentSessionId,
    runId,
    revision,
    snapshotHash,
    snapshotJson,
    operationJson,
    AUTHOR_ABORT_RECOVERY_BINDING_HASH,
    actor,
    null,
    sealedAtMs,
  );
  tx.runSync(
    "INSERT INTO closure_pi_chapter_current(project_path,parent_session_id,run_id,revision,snapshot_hash,status,claim_id) VALUES(?,?,?,?,?,'terminal',NULL) ON CONFLICT(project_path,parent_session_id) DO UPDATE SET run_id=excluded.run_id,revision=excluded.revision,snapshot_hash=excluded.snapshot_hash,status='terminal',claim_id=NULL",
    projectPath,
    parentSessionId,
    runId,
    revision,
    snapshotHash,
  );

  let priorOperation: PiNativeOperationRef | undefined;
  if (history?.latest.operation_json) {
    try {
      const parsedOp = JSON.parse(history.latest.operation_json) as unknown;
      if (
        isPlainObject(parsedOp) &&
        typeof parsedOp.projectPath === 'string' &&
        typeof parsedOp.sessionId === 'string' &&
        typeof parsedOp.originalRequestId === 'string'
      ) {
        priorOperation = {
          projectPath: parsedOp.projectPath,
          sessionId: parsedOp.sessionId,
          originalRequestId: parsedOp.originalRequestId,
        };
      }
    } catch {
      // Corrupt prior operation_json is tolerated during explicit author-abort recovery.
    }
  }
  return {
    runId,
    revision,
    snapshotHash,
    ...(priorOperation ? { priorOperation } : {}),
  };
}
